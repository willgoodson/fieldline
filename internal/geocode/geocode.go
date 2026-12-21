// Package geocode suggests addresses for the Create job dialog. It asks the US Census geocoder first (exact house
// numbers along every street, US only, needs a fairly complete address) and fills in with Photon (OpenStreetMap,
// matches partial text), keeping only results in the configured country and near the dispatcher's map.
package geocode

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/version"
)

// Suggestion is one address the user can pick.
type Suggestion struct {
	Label string  `json:"label"`
	Line1 string  `json:"line1"`
	City  string  `json:"city"`
	State string  `json:"state"`
	Zip   string  `json:"zip"`
	Lat   float64 `json:"lat"`
	Lon   float64 `json:"lon"`
	// Exact is true when the house number itself was matched (not just the street).
	Exact bool `json:"exact"`
}

var client = &http.Client{Timeout: 5 * time.Second}

var leadingNumber = regexp.MustCompile(`^\s*(\d+[A-Za-z]?)\s+\S`)

// country is the ISO code results must be in (FIELDLINE_GEOCODE_COUNTRY, default US).
func country() string {
	if c := strings.TrimSpace(os.Getenv("FIELDLINE_GEOCODE_COUNTRY")); c != "" {
		return strings.ToUpper(c)
	}
	return "US"
}

// Register adds GET /geocode.
func Register(rt *httpx.Router, _ *app.App) {
	rt.Get("/geocode", func(w http.ResponseWriter, r *http.Request) error {
		q := strings.TrimSpace(r.URL.Query().Get("q"))
		if len(q) < 3 {
			return httpx.JSON(w, 200, map[string]any{"items": []Suggestion{}})
		}
		lat, errLat := strconv.ParseFloat(r.URL.Query().Get("lat"), 64)
		lon, errLon := strconv.ParseFloat(r.URL.Query().Get("lon"), 64)
		near := errLat == nil && errLon == nil
		return httpx.JSON(w, 200, map[string]any{"items": Suggest(r.Context(), q, lat, lon, near)})
	}, "jobs:write")
	rt.Get("/geocode/reverse", func(w http.ResponseWriter, r *http.Request) error {
		lat, errLat := strconv.ParseFloat(r.URL.Query().Get("lat"), 64)
		lon, errLon := strconv.ParseFloat(r.URL.Query().Get("lon"), 64)
		if errLat != nil || errLon != nil || lat < -90 || lat > 90 || lon < -180 || lon > 180 {
			return httpx.BadRequest("invalid_point", "Give lat and lon.")
		}
		return httpx.JSON(w, 200, map[string]any{"item": Reverse(r.Context(), lat, lon)})
	}, "jobs:write")
}

// Reverse returns the address at a point, or nil when there is none. It uses Nominatim, which in the US interpolates
// house numbers along streets (TIGER data), so a click between mapped houses still gets a number. One request per
// pin drop fits Nominatim's usage policy (no autocomplete there).
func Reverse(ctx context.Context, lat, lon float64) *Suggestion {
	// Points are rounded to 5 decimals (about a metre) so nearby clicks share a cached answer.
	rl, rn := strconv.FormatFloat(lat, 'f', 5, 64), strconv.FormatFloat(lon, 'f', 5, 64)
	s, err := memo(ctx, "rev|"+country()+"|"+rl+"|"+rn, func(ctx context.Context) (*Suggestion, error) {
		return reverse(ctx, rl, rn)
	})
	if err != nil || s == nil {
		return nil
	}
	out := *s
	out.Lat, out.Lon = lat, lon
	return &out
}

// reverse asks Nominatim for the address at the point. A nil result with no error means nothing usable is there.
func reverse(ctx context.Context, lat, lon string) (*Suggestion, error) {
	v := url.Values{"lat": {lat}, "lon": {lon}, "format": {"jsonv2"}, "addressdetails": {"1"}, "zoom": {"18"}}
	var body struct {
		Address map[string]string `json:"address"`
	}
	if err := getJSON(ctx, nominatimLimit, nominatimURL+"?"+v.Encode(), &body); err != nil {
		return nil, err
	}
	if body.Address == nil {
		return nil, nil
	}
	ad := body.Address
	if !strings.EqualFold(ad["country_code"], country()) {
		return nil, nil
	}
	line1 := strings.TrimSpace(ad["house_number"] + " " + first(ad["road"], ad["pedestrian"], ad["footway"]))
	if line1 == "" {
		return nil, nil
	}
	city, state := first(ad["city"], ad["town"], ad["village"], ad["hamlet"], ad["county"]), abbrev(ad["state"])
	return &Suggestion{Label: strings.Join(nonEmpty(line1, city, strings.TrimSpace(state+" "+ad["postcode"])), ", "),
		Line1: line1, City: city, State: state, Zip: ad["postcode"], Exact: ad["house_number"] != ""}, nil
}

type photonResult struct {
	Features []struct {
		Geometry struct {
			Coordinates [2]float64 `json:"coordinates"`
		} `json:"geometry"`
		Props map[string]any `json:"properties"`
	} `json:"features"`
}

// props keeps the text properties (Photon also sends numbers and arrays, such as extent).
func props(m map[string]any) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		if s, ok := v.(string); ok {
			out[k] = s
		}
	}
	return out
}

// Suggest returns up to 6 suggestions, exact matches first.
func Suggest(ctx context.Context, q string, lat, lon float64, near bool) []Suggestion {
	var census, photon []Suggestion
	var wg sync.WaitGroup
	if country() == "US" && leadingNumber.MatchString(q) {
		wg.Add(1)
		go func() { defer wg.Done(); census = fromCensus(ctx, q) }()
	}
	// OpenStreetMap often lacks the house number; Photon then matches nothing (or something far away), so the
	// street alone is searched too and the typed number is put back on its results.
	var streetOnly []Suggestion
	wg.Add(1)
	go func() { defer wg.Done(); photon = fromPhoton(ctx, q, q, lat, lon, near) }()
	if m := leadingNumber.FindStringSubmatchIndex(q); m != nil {
		wg.Add(1)
		go func() { defer wg.Done(); streetOnly = fromPhoton(ctx, strings.TrimSpace(q[m[3]:]), q, lat, lon, near) }()
	}
	wg.Wait()
	photon = append(photon, streetOnly...)
	refine(ctx, photon)

	out := []Suggestion{}
	seen := map[string]bool{}
	for _, list := range [][]Suggestion{census, photon} {
		for _, s := range list {
			k := strings.ToLower(s.Line1 + "|" + s.City + "|" + s.State)
			if seen[k] || len(out) >= 6 {
				continue
			}
			seen[k] = true
			out = append(out, s)
		}
	}
	return out
}

// refine asks the Census for the exact spot of street-only results that carry a typed house number (OpenStreetMap
// knows the street but not that house), so the pin lands on the house rather than mid-street.
func refine(ctx context.Context, list []Suggestion) {
	if country() != "US" {
		return
	}
	var wg sync.WaitGroup
	n := 0
	for i := range list {
		s := &list[i]
		if s.Exact || !leadingNumber.MatchString(s.Line1) || n >= 3 {
			continue
		}
		n++
		wg.Add(1)
		go func() {
			defer wg.Done()
			m := fromCensus(ctx, strings.Join(nonEmpty(s.Line1, s.City, strings.TrimSpace(s.State+" "+s.Zip)), ", "))
			if len(m) == 0 {
				return
			}
			s.Lat, s.Lon, s.Exact = m[0].Lat, m[0].Lon, true
			if s.Zip == "" {
				s.Zip = m[0].Zip
			}
			s.Label = strings.TrimSuffix(s.Label, " (street)")
		}()
	}
	wg.Wait()
}

// fromCensus returns the Census matches for an address, or nothing when the Census is slow, busy or down.
func fromCensus(ctx context.Context, q string) []Suggestion {
	out, err := memo(ctx, "census|"+normalize(q), func(ctx context.Context) ([]Suggestion, error) {
		return censusLookup(ctx, q)
	})
	if err != nil {
		return nil
	}
	return append([]Suggestion(nil), out...)
}

// normalize lower-cases a query and collapses its spacing so equivalent typing shares a cache entry.
func normalize(q string) string { return strings.ToLower(strings.Join(strings.Fields(q), " ")) }

func censusLookup(ctx context.Context, q string) ([]Suggestion, error) {
	u := censusURL + "?" + url.Values{
		"address": {q}, "benchmark": {"Public_AR_Current"}, "format": {"json"}}.Encode()
	var body struct {
		Result struct {
			AddressMatches []struct {
				MatchedAddress string `json:"matchedAddress"`
				Coordinates    struct{ X, Y float64 }
				Components     struct {
					City  string `json:"city"`
					State string `json:"state"`
					Zip   string `json:"zip"`
				} `json:"addressComponents"`
			} `json:"addressMatches"`
		} `json:"result"`
	}
	if err := getJSON(ctx, censusLimit, u, &body); err != nil {
		return nil, err
	}
	var out []Suggestion
	for _, m := range body.Result.AddressMatches {
		line1, _, _ := strings.Cut(m.MatchedAddress, ",")
		out = append(out, Suggestion{Label: title(m.MatchedAddress), Line1: title(line1), City: title(m.Components.City),
			State: m.Components.State, Zip: m.Components.Zip, Lat: m.Coordinates.Y, Lon: m.Coordinates.X, Exact: true})
	}
	return out, nil
}

// fromPhoton returns the Photon matches, or nothing when Photon is slow, busy or down. The map bias is rounded to
// 3 decimals (about 100 m) so small pans share a cache entry.
func fromPhoton(ctx context.Context, search, typed string, lat, lon float64, near bool) []Suggestion {
	bias := ""
	if near {
		bias = strconv.FormatFloat(lat, 'f', 3, 64) + "," + strconv.FormatFloat(lon, 'f', 3, 64)
	}
	key := "photon|" + country() + "|" + normalize(search) + "|" + normalize(typed) + "|" + bias
	out, err := memo(ctx, key, func(ctx context.Context) ([]Suggestion, error) {
		return photonLookup(ctx, search, typed, bias)
	})
	if err != nil {
		return nil
	}
	return append([]Suggestion(nil), out...)
}

func photonLookup(ctx context.Context, search, typed, bias string) ([]Suggestion, error) {
	v := url.Values{"q": {search}, "limit": {"15"}, "lang": {"en"}, "layer": {"house", "street"}}
	if bias != "" {
		lat, lon, _ := strings.Cut(bias, ",")
		v.Set("lat", lat)
		v.Set("lon", lon)
		v.Set("location_bias_scale", "0.5")
	}
	var body photonResult
	if err := getJSON(ctx, photonLimit, photonURL+"?"+v.Encode(), &body); err != nil {
		return nil, err
	}
	typedNumber := ""
	if m := leadingNumber.FindStringSubmatch(typed); m != nil {
		typedNumber = m[1]
	}
	want := country()
	var out []Suggestion
	for _, f := range body.Features {
		p := props(f.Props)
		if !strings.EqualFold(p["countrycode"], want) || p["osm_key"] == "route" {
			continue
		}
		street := p["street"]
		if street == "" && p["type"] == "street" {
			street = p["name"]
		}
		if street == "" {
			continue
		}
		number, exact := p["housenumber"], p["housenumber"] != ""
		if !exact {
			number = typedNumber // the street matched; keep the number the user typed
		} else if typedNumber != "" && !strings.EqualFold(number, typedNumber) {
			continue // a different house on that street
		}
		line1 := strings.TrimSpace(number + " " + street)
		city := first(p["city"], p["town"], p["village"], p["county"])
		state := abbrev(p["state"])
		label := strings.Join(nonEmpty(line1, city, strings.TrimSpace(state+" "+p["postcode"])), ", ")
		if !exact {
			label += " (street)"
		}
		out = append(out, Suggestion{Label: label, Line1: line1, City: city, State: state, Zip: p["postcode"],
			Lat: f.Geometry.Coordinates[1], Lon: f.Geometry.Coordinates[0], Exact: exact})
	}
	return out, nil
}

// getJSON waits for the upstream's rate limit, then fetches u and decodes the JSON answer.
func getJSON(ctx context.Context, lim *limiter, u string, into any) error {
	if err := lim.wait(ctx); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "Fieldline/"+version.Version+" (self-hosted field job management)")
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("geocoder answered %d", res.StatusCode)
	}
	return json.NewDecoder(res.Body).Decode(into)
}

func first(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

func nonEmpty(v ...string) []string {
	var out []string
	for _, s := range v {
		if strings.TrimSpace(s) != "" {
			out = append(out, s)
		}
	}
	return out
}

// title turns the Census's "1600 PENNSYLVANIA AVE NW" into "1600 Pennsylvania Ave Nw" style, keeping short
// direction and state codes upper case.
func title(s string) string {
	words := strings.Fields(strings.ToLower(s))
	for i, w := range words {
		bare := strings.TrimSuffix(w, ",")
		switch {
		case len(bare) <= 2 && !isNumber(bare) && i > 0 && strings.HasSuffix(words[i-1], ","):
			words[i] = strings.ToUpper(w) // state code after a comma
		case bare == "ne" || bare == "nw" || bare == "se" || bare == "sw" || bare == "n" || bare == "s" || bare == "e" || bare == "w":
			words[i] = strings.ToUpper(w)
		default:
			words[i] = strings.ToUpper(w[:1]) + w[1:]
		}
	}
	return strings.Join(words, " ")
}

func isNumber(s string) bool { _, err := strconv.Atoi(s); return err == nil }

var states = map[string]string{"alabama": "AL", "alaska": "AK", "arizona": "AZ", "arkansas": "AR", "california": "CA",
	"colorado": "CO", "connecticut": "CT", "delaware": "DE", "district of columbia": "DC", "florida": "FL", "georgia": "GA",
	"hawaii": "HI", "idaho": "ID", "illinois": "IL", "indiana": "IN", "iowa": "IA", "kansas": "KS", "kentucky": "KY",
	"louisiana": "LA", "maine": "ME", "maryland": "MD", "massachusetts": "MA", "michigan": "MI", "minnesota": "MN",
	"mississippi": "MS", "missouri": "MO", "montana": "MT", "nebraska": "NE", "nevada": "NV", "new hampshire": "NH",
	"new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND", "ohio": "OH",
	"oklahoma": "OK", "oregon": "OR", "pennsylvania": "PA", "rhode island": "RI", "south carolina": "SC",
	"south dakota": "SD", "tennessee": "TN", "texas": "TX", "utah": "UT", "vermont": "VT", "virginia": "VA",
	"washington": "WA", "west virginia": "WV", "wisconsin": "WI", "wyoming": "WY", "puerto rico": "PR"}

func abbrev(state string) string {
	if a, ok := states[strings.ToLower(state)]; ok {
		return a
	}
	return state
}
