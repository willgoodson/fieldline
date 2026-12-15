package geocode

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const censusFixture = `{"result":{"addressMatches":[{"matchedAddress":"1600 PENNSYLVANIA AVE NW, WASHINGTON, DC, 20500",
"coordinates":{"x":-77.0365,"y":38.8977},"addressComponents":{"city":"WASHINGTON","state":"DC","zip":"20500"}}]}}`

const photonFixture = `{"features":[
{"geometry":{"coordinates":[-77.0366,38.8976]},"properties":{"countrycode":"US","osm_key":"place","type":"house","housenumber":"1600","street":"Pennsylvania Avenue Northwest","city":"Washington","state":"District of Columbia","postcode":"20500","extent":[1,2,3,4]}},
{"geometry":{"coordinates":[-77.04,38.9]},"properties":{"countrycode":"US","osm_key":"place","type":"house","housenumber":"1700","street":"Pennsylvania Avenue Northwest","city":"Washington","state":"District of Columbia"}},
{"geometry":{"coordinates":[-77.05,38.89]},"properties":{"countrycode":"US","osm_key":"highway","type":"street","name":"Pennsylvania Avenue Northwest","city":"Washington","state":"District of Columbia","postcode":"20004"}},
{"geometry":{"coordinates":[2.35,48.85]},"properties":{"countrycode":"FR","osm_key":"place","type":"house","housenumber":"1600","street":"Rue de Rivoli","city":"Paris"}},
{"geometry":{"coordinates":[0,0]},"properties":{"countrycode":"US","osm_key":"route","type":"street","street":"Some Route"}},
{"geometry":{"coordinates":[0,0]},"properties":{"countrycode":"US","osm_key":"place","type":"city","name":"Nowhere"}}]}`

const nominatimFixture = `{"address":{"house_number":"10","road":"Main Street","city":"Springfield","state":"Illinois","postcode":"62701","country_code":"us"}}`

// counts is a fake upstream's request counter.
type counts struct{ census, photon, nominatim atomic.Int32 }

// setup points the package at the given handlers (nil means 404), with fast limiters and empty caches.
func setup(t *testing.T, census, photon, nominatim http.HandlerFunc) *counts {
	t.Helper()
	c := &counts{}
	serve := func(n *atomic.Int32, h http.HandlerFunc) string {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			n.Add(1)
			if h == nil {
				http.NotFound(w, r)
				return
			}
			h(w, r)
		}))
		t.Cleanup(srv.Close)
		return srv.URL
	}
	oldC, oldP, oldN := censusURL, photonURL, nominatimURL
	oldCL, oldPL, oldNL, oldLookups, oldWait, oldClient := censusLimit, photonLimit, nominatimLimit, lookups, maxWait, client
	censusURL, photonURL, nominatimURL = serve(&c.census, census), serve(&c.photon, photon), serve(&c.nominatim, nominatim)
	censusLimit, photonLimit, nominatimLimit = newLimiter(0), newLimiter(0), newLimiter(0)
	lookups = newCache(cacheSize, cacheTTL)
	t.Cleanup(func() {
		censusURL, photonURL, nominatimURL = oldC, oldP, oldN
		censusLimit, photonLimit, nominatimLimit, lookups, maxWait, client = oldCL, oldPL, oldNL, oldLookups, oldWait, oldClient
	})
	return c
}

func body(s string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte(s)) }
}

func TestTitle(t *testing.T) {
	cases := map[string]string{
		"1600 PENNSYLVANIA AVE NW, WASHINGTON, DC, 20500": "1600 Pennsylvania Ave NW, Washington, DC, 20500",
		"12 S MAIN ST": "12 S Main St",
		"":             "",
	}
	for in, want := range cases {
		if got := title(in); got != want {
			t.Errorf("title(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestNormalize(t *testing.T) {
	if got := normalize("  12   Main  ST "); got != "12 main st" {
		t.Errorf("normalize = %q", got)
	}
}

func TestCensusParse(t *testing.T) {
	setup(t, body(censusFixture), nil, nil)
	got := fromCensus(context.Background(), "1600 Pennsylvania Ave")
	if len(got) != 1 {
		t.Fatalf("got %d results", len(got))
	}
	s := got[0]
	if s.Line1 != "1600 Pennsylvania Ave NW" || s.City != "Washington" || s.State != "DC" || s.Zip != "20500" ||
		s.Lat != 38.8977 || s.Lon != -77.0365 || !s.Exact || s.Label != "1600 Pennsylvania Ave NW, Washington, DC, 20500" {
		t.Errorf("unexpected suggestion %+v", s)
	}
}

func TestPhotonParse(t *testing.T) {
	setup(t, nil, body(photonFixture), nil)
	got := fromPhoton(context.Background(), "1600 Pennsylvania", "1600 Pennsylvania", 0, 0, false)
	// Kept: the exact 1600 house and the street (given the typed number). Dropped: house 1700, France, route, no street.
	if len(got) != 2 {
		t.Fatalf("got %d results: %+v", len(got), got)
	}
	if h := got[0]; h.Line1 != "1600 Pennsylvania Avenue Northwest" || !h.Exact || h.State != "DC" || h.Zip != "20500" ||
		h.Label != "1600 Pennsylvania Avenue Northwest, Washington, DC 20500" || h.Lat != 38.8976 || h.Lon != -77.0366 {
		t.Errorf("house = %+v", h)
	}
	if s := got[1]; s.Exact || s.Line1 != "1600 Pennsylvania Avenue Northwest" || !strings.HasSuffix(s.Label, "(street)") {
		t.Errorf("street = %+v", s)
	}
}

func TestPhotonSendsBias(t *testing.T) {
	var q string
	setup(t, nil, func(w http.ResponseWriter, r *http.Request) { q = r.URL.RawQuery; w.Write([]byte(`{"features":[]}`)) }, nil)
	fromPhoton(context.Background(), "main st", "main st", 38.89771, -77.03651, true)
	if !strings.Contains(q, "lat=38.898") || !strings.Contains(q, "lon=-77.037") || !strings.Contains(q, "location_bias_scale") {
		t.Errorf("query %q lacks the rounded bias", q)
	}
}

func TestReverseParse(t *testing.T) {
	setup(t, nil, nil, body(nominatimFixture))
	s := Reverse(context.Background(), 39.78, -89.65)
	if s == nil {
		t.Fatal("no result")
	}
	if s.Line1 != "10 Main Street" || s.City != "Springfield" || s.State != "IL" || s.Zip != "62701" || !s.Exact ||
		s.Lat != 39.78 || s.Lon != -89.65 || s.Label != "10 Main Street, Springfield, IL 62701" {
		t.Errorf("unexpected %+v", s)
	}
}

func TestReverseRejects(t *testing.T) {
	for name, fixture := range map[string]string{
		"other country": `{"address":{"road":"Rue","country_code":"fr"}}`,
		"no street":     `{"address":{"city":"X","country_code":"us"}}`,
		"no address":    `{"error":"Unable to geocode"}`,
	} {
		setup(t, nil, nil, body(fixture))
		if s := Reverse(context.Background(), 1, 2); s != nil {
			t.Errorf("%s: got %+v", name, s)
		}
	}
}

func TestSuggestMergeDedupeRank(t *testing.T) {
	setup(t, body(censusFixture), body(photonFixture), nil)
	got := Suggest(context.Background(), "1600 Pennsylvania", 0, 0, false)
	if len(got) != 2 {
		t.Fatalf("got %d: %+v", len(got), got)
	}
	// The Census house wins over Photon's duplicate of it (different street spelling is a different key, so check order).
	if got[0].Line1 != "1600 Pennsylvania Ave NW" || !got[0].Exact {
		t.Errorf("first should be the Census match, got %+v", got[0])
	}
}

func TestSuggestDedupesSameAddress(t *testing.T) {
	same := `{"features":[{"geometry":{"coordinates":[1,2]},"properties":{"countrycode":"US","housenumber":"5","street":"Oak St","city":"Town","state":"Ohio"}}]}`
	census := `{"result":{"addressMatches":[{"matchedAddress":"5 OAK ST, TOWN, OH, 44000","coordinates":{"x":3,"y":4},"addressComponents":{"city":"TOWN","state":"OH","zip":"44000"}}]}}`
	setup(t, body(census), body(same), nil)
	got := Suggest(context.Background(), "5 Oak St", 0, 0, false)
	if len(got) != 1 || got[0].Lat != 4 {
		t.Fatalf("want the single Census result, got %+v", got)
	}
}

func TestSuggestCapsAtSix(t *testing.T) {
	var sb strings.Builder
	sb.WriteString(`{"features":[`)
	for i := 0; i < 10; i++ {
		if i > 0 {
			sb.WriteString(",")
		}
		sb.WriteString(`{"geometry":{"coordinates":[1,2]},"properties":{"countrycode":"US","housenumber":"` + string(rune('1'+i)) + `","street":"Elm St","city":"T","state":"Ohio"}}`)
	}
	sb.WriteString(`]}`)
	setup(t, nil, body(sb.String()), nil)
	if got := Suggest(context.Background(), "elm", 0, 0, false); len(got) != 6 {
		t.Errorf("got %d, want 6", len(got))
	}
}

func TestRefineMovesStreetResultToHouse(t *testing.T) {
	street := `{"features":[{"geometry":{"coordinates":[9,9]},"properties":{"countrycode":"US","osm_key":"highway","type":"street","name":"Elm St","city":"Town","state":"Ohio"}}]}`
	census := func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Query().Get("address"), "42 Elm St") {
			w.Write([]byte(`{"result":{"addressMatches":[]}}`))
			return
		}
		w.Write([]byte(`{"result":{"addressMatches":[{"matchedAddress":"42 ELM ST, TOWN, OH, 44000","coordinates":{"x":5,"y":6},"addressComponents":{"city":"TOWN","state":"OH","zip":"44000"}}]}}`))
	}
	setup(t, census, body(street), nil)
	got := Suggest(context.Background(), "42 Elm St", 0, 0, false)
	if len(got) == 0 {
		t.Fatal("no results")
	}
	for _, s := range got {
		if s.Line1 == "42 Elm St" && (!s.Exact || s.Lat != 6 || s.Zip != "44000" || strings.Contains(s.Label, "(street)")) {
			t.Errorf("not refined: %+v", s)
		}
	}
}

func TestNonUSSkipsCensus(t *testing.T) {
	t.Setenv("FIELDLINE_GEOCODE_COUNTRY", "fr")
	c := setup(t, body(censusFixture), body(`{"features":[]}`), nil)
	Suggest(context.Background(), "1 rue de Rivoli", 0, 0, false)
	if c.census.Load() != 0 {
		t.Errorf("census called %d times", c.census.Load())
	}
}

func TestForwardCacheHits(t *testing.T) {
	c := setup(t, body(censusFixture), body(photonFixture), nil)
	ctx := context.Background()
	first := Suggest(ctx, "1600 Pennsylvania", 38.8971, -77.0361, true)
	census, photon := c.census.Load(), c.photon.Load()
	// Same query, different case and spacing, bias moved by a few metres: all served from cache.
	second := Suggest(ctx, "1600  PENNSYLVANIA", 38.89712, -77.03608, true)
	if c.census.Load() != census || c.photon.Load() != photon {
		t.Errorf("upstream hit again: census %d->%d photon %d->%d", census, c.census.Load(), photon, c.photon.Load())
	}
	if len(first) != len(second) {
		t.Errorf("results differ: %d vs %d", len(first), len(second))
	}
	// A bias far away is a different query.
	Suggest(ctx, "1600 Pennsylvania", 40, -80, true)
	if c.photon.Load() == photon {
		t.Error("distant bias should miss the cache")
	}
}

func TestCachedResultsAreIsolated(t *testing.T) {
	setup(t, nil, body(photonFixture), nil)
	ctx := context.Background()
	a := fromPhoton(ctx, "1600 Pennsylvania", "1600 Pennsylvania", 0, 0, false)
	a[0].Lat = 99 // as refine does
	b := fromPhoton(ctx, "1600 Pennsylvania", "1600 Pennsylvania", 0, 0, false)
	if b[0].Lat == 99 {
		t.Error("mutating a result leaked into the cache")
	}
}

func TestReverseCacheAndRounding(t *testing.T) {
	c := setup(t, nil, nil, body(nominatimFixture))
	ctx := context.Background()
	a := Reverse(ctx, 39.780001, -89.650001)
	b := Reverse(ctx, 39.780004, -89.650004) // same 5-decimal cell
	if c.nominatim.Load() != 1 {
		t.Errorf("nominatim hit %d times, want 1", c.nominatim.Load())
	}
	if a == nil || b == nil || b.Lat != 39.780004 {
		t.Errorf("got %+v %+v", a, b)
	}
	Reverse(ctx, 39.7801, -89.65)
	if c.nominatim.Load() != 2 {
		t.Errorf("a different cell should hit upstream, got %d", c.nominatim.Load())
	}
}

func TestErrorsNotCached(t *testing.T) {
	var fail atomic.Bool
	fail.Store(true)
	c := setup(t, nil, nil, func(w http.ResponseWriter, r *http.Request) {
		if fail.Load() {
			http.Error(w, "boom", 500)
			return
		}
		w.Write([]byte(nominatimFixture))
	})
	ctx := context.Background()
	if Reverse(ctx, 1, 2) != nil {
		t.Error("expected nil on upstream error")
	}
	fail.Store(false)
	if Reverse(ctx, 1, 2) == nil {
		t.Error("error was cached")
	}
	if c.nominatim.Load() != 2 {
		t.Errorf("hits = %d, want 2", c.nominatim.Load())
	}
}

func TestEmptySuccessIsCached(t *testing.T) {
	c := setup(t, body(`{"result":{"addressMatches":[]}}`), nil, nil)
	fromCensus(context.Background(), "1 Nowhere Rd")
	fromCensus(context.Background(), "1 Nowhere Rd")
	if c.census.Load() != 1 {
		t.Errorf("hits = %d, want 1", c.census.Load())
	}
}

func TestCacheLRUAndTTL(t *testing.T) {
	now := time.Unix(1000, 0)
	c := newCache(2, time.Hour)
	c.now = func() time.Time { return now }
	c.put("a", 1)
	c.put("b", 2)
	c.get("a") // b is now least recently used
	c.put("c", 3)
	if _, ok := c.get("b"); ok {
		t.Error("b should have been evicted")
	}
	if _, ok := c.get("a"); !ok {
		t.Error("a should remain")
	}
	now = now.Add(2 * time.Hour)
	if _, ok := c.get("a"); ok {
		t.Error("a should have expired")
	}
	if len(c.items) != 1 || c.order.Len() != 1 {
		t.Errorf("expired entry not dropped: %d items", len(c.items))
	}
}

func TestLimiterSpacesRequests(t *testing.T) {
	l := newLimiter(50 * time.Millisecond)
	start := time.Now()
	for i := 0; i < 4; i++ {
		if err := l.wait(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if d := time.Since(start); d < 150*time.Millisecond {
		t.Errorf("4 requests took %v, want at least 150ms", d)
	}
}

func TestLimiterRefusesLongWaits(t *testing.T) {
	old := maxWait
	maxWait = 100 * time.Millisecond
	defer func() { maxWait = old }()
	l := newLimiter(time.Hour)
	if err := l.wait(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := l.wait(context.Background()); err != errBusy {
		t.Errorf("got %v, want errBusy", err)
	}
}

func TestLimiterHonoursContext(t *testing.T) {
	l := newLimiter(time.Second)
	l.wait(context.Background())
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := l.wait(ctx); err != context.DeadlineExceeded {
		t.Errorf("got %v", err)
	}
}

func TestLimiterConcurrentSlotsAreDistinct(t *testing.T) {
	l := newLimiter(10 * time.Millisecond)
	var mu sync.Mutex
	var times []time.Time
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			l.wait(context.Background())
			mu.Lock()
			times = append(times, time.Now())
			mu.Unlock()
		}()
	}
	wg.Wait()
	first, last := times[0], times[0]
	for _, x := range times {
		if x.Before(first) {
			first = x
		}
		if x.After(last) {
			last = x
		}
	}
	if last.Sub(first) < 60*time.Millisecond {
		t.Errorf("8 concurrent waiters spanned only %v", last.Sub(first))
	}
}

func TestUpstreamLimitConfig(t *testing.T) {
	if nominatimLimit.interval < time.Second {
		t.Errorf("nominatim interval %v is under 1s", nominatimLimit.interval)
	}
	if photonLimit.interval < 100*time.Millisecond || censusLimit.interval < 100*time.Millisecond {
		t.Error("photon and census limits should stay modest")
	}
}

func TestNominatimOneRequestPerSecond(t *testing.T) {
	var mu sync.Mutex
	var stamps []time.Time
	setup(t, nil, nil, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		stamps = append(stamps, time.Now())
		mu.Unlock()
		w.Write([]byte(nominatimFixture))
	})
	nominatimLimit = newLimiter(time.Second)
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); Reverse(context.Background(), float64(i)+1, 5) }()
	}
	wg.Wait()
	if len(stamps) != 2 {
		t.Fatalf("got %d requests", len(stamps))
	}
	gap := stamps[1].Sub(stamps[0])
	if gap < 0 {
		gap = -gap
	}
	if gap < 990*time.Millisecond {
		t.Errorf("requests %v apart, want at least 1s", gap)
	}
}

func TestReverseSkippedWhenLimiterBusy(t *testing.T) {
	c := setup(t, nil, nil, body(nominatimFixture))
	nominatimLimit = newLimiter(time.Hour)
	if Reverse(context.Background(), 1, 1) == nil {
		t.Fatal("first request should go through")
	}
	start := time.Now()
	if Reverse(context.Background(), 2, 2) != nil {
		t.Error("second request should be skipped")
	}
	if time.Since(start) > time.Second || c.nominatim.Load() != 1 {
		t.Errorf("skip was slow (%v) or hit upstream (%d)", time.Since(start), c.nominatim.Load())
	}
}

func TestSingleflightCoalesces(t *testing.T) {
	release := make(chan struct{})
	c := setup(t, nil, nil, func(w http.ResponseWriter, r *http.Request) {
		<-release
		w.Write([]byte(nominatimFixture))
	})
	var wg sync.WaitGroup
	results := make([]*Suggestion, 20)
	for i := range results {
		wg.Add(1)
		go func() { defer wg.Done(); results[i] = Reverse(context.Background(), 7, 8) }()
	}
	deadline := time.Now().Add(5 * time.Second)
	for c.nominatim.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond) // let the rest queue behind the first
	close(release)
	wg.Wait()
	if c.nominatim.Load() != 1 {
		t.Errorf("upstream hit %d times, want 1", c.nominatim.Load())
	}
	for i, r := range results {
		if r == nil {
			t.Errorf("caller %d got nothing", i)
		}
	}
}

func TestSingleflightCallerCancelDoesNotFailOthers(t *testing.T) {
	release := make(chan struct{})
	c := setup(t, nil, nil, func(w http.ResponseWriter, r *http.Request) {
		<-release
		w.Write([]byte(nominatimFixture))
	})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan *Suggestion)
	go func() { done <- Reverse(ctx, 3, 4) }()
	for c.nominatim.Load() == 0 {
		time.Sleep(5 * time.Millisecond)
	}
	other := make(chan *Suggestion)
	go func() { other <- Reverse(context.Background(), 3, 4) }()
	time.Sleep(50 * time.Millisecond)
	cancel()
	if <-done != nil {
		t.Error("cancelled caller should get nothing")
	}
	close(release)
	if <-other == nil {
		t.Error("the other caller should still get its answer")
	}
}

func TestDegradesWhenCensusErrors(t *testing.T) {
	setup(t, func(w http.ResponseWriter, r *http.Request) { http.Error(w, "down", 503) }, body(photonFixture), nil)
	got := Suggest(context.Background(), "1600 Pennsylvania", 0, 0, false)
	if len(got) == 0 {
		t.Fatal("photon results should still come back")
	}
	for _, s := range got {
		if s.Line1 == "1600 Pennsylvania Ave NW" {
			t.Error("census result from a failing census")
		}
	}
}

func TestDegradesWhenPhotonSlow(t *testing.T) {
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	setup(t, body(censusFixture), func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}, nil)
	client = &http.Client{Timeout: 100 * time.Millisecond}
	start := time.Now()
	got := Suggest(context.Background(), "1600 Pennsylvania", 0, 0, false)
	if time.Since(start) > 2*time.Second {
		t.Errorf("took %v", time.Since(start))
	}
	if len(got) != 1 || got[0].Line1 != "1600 Pennsylvania Ave NW" {
		t.Errorf("want the census result alone, got %+v", got)
	}
}

func TestDegradesWhenPhotonBusy(t *testing.T) {
	c := setup(t, body(censusFixture), body(photonFixture), nil)
	photonLimit = newLimiter(time.Hour)
	photonLimit.wait(context.Background()) // use the only slot
	got := Suggest(context.Background(), "1600 Pennsylvania", 0, 0, false)
	if c.photon.Load() != 0 {
		t.Error("photon should have been skipped")
	}
	if len(got) != 1 {
		t.Errorf("want census only, got %+v", got)
	}
}

func TestSuggestReturnsEmptyListNotNil(t *testing.T) {
	setup(t, nil, nil, nil)
	if got := Suggest(context.Background(), "nothing here", 0, 0, false); got == nil || len(got) != 0 {
		t.Errorf("got %#v", got)
	}
}

func TestCancelledContextReturnsPromptly(t *testing.T) {
	c := setup(t, nil, func(w http.ResponseWriter, r *http.Request) { time.Sleep(300 * time.Millisecond) }, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	start := time.Now()
	Suggest(ctx, "main street", 0, 0, false)
	if time.Since(start) > 200*time.Millisecond {
		t.Errorf("took %v", time.Since(start))
	}
	for c.photon.Load() == 0 {
		time.Sleep(5 * time.Millisecond)
	}
	running.Wait() // the detached lookup must finish before setup's cleanup restores the globals
}
