package scheduling

import (
	"context"
	"math"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
)

// Route ordering for one crew's day.
//
// Bookings already under way (en route, on site, completed) keep their place at the front. The bookings still
// `scheduled` are reordered to cut travel. The order starts with nearest-neighbour from where the crew will be, then
// 2-opt improves it. Bookings whose job has no location go last. Distances are straight-line km (haversine): good
// enough to rank orders, but not a drive time.

const maxRouteRange = 2 * day

// RouteRange is the query (and body) of the route endpoints.
type RouteRange struct {
	From     string   `json:"from"`
	To       string   `json:"to"`
	StartLat *float64 `json:"startLat"`
	StartLon *float64 `json:"startLon"`
}

type stop struct {
	assignmentID string
	jobID        string
	number       string
	title        string
	status       string
	windowStart  time.Time
	windowEnd    time.Time
	version      int
	lat, lon     *float64
}

// pt is a point on the globe.
type pt struct{ lat, lon float64 }

func haversineKm(a, b pt) float64 {
	const r = 6371.0
	rad := func(d float64) float64 { return d * math.Pi / 180 }
	dLat := rad(b.lat - a.lat)
	dLon := rad(b.lon - a.lon)
	h := math.Pow(math.Sin(dLat/2), 2) + math.Cos(rad(a.lat))*math.Cos(rad(b.lat))*math.Pow(math.Sin(dLon/2), 2)
	return 2 * r * math.Asin(math.Sqrt(h))
}

func (s stop) located() bool { return s.lat != nil && s.lon != nil }
func (s stop) pt() pt        { return pt{*s.lat, *s.lon} }

// pathKm is the total km of visiting stops in order, starting from start when given. Unlocated stops are skipped.
func pathKm(stops []stop, start *pt) float64 {
	km := 0.0
	prev := start
	for _, s := range stops {
		if !s.located() {
			continue
		}
		p := s.pt()
		if prev != nil {
			km += haversineKm(*prev, p)
		}
		prev = &p
	}
	return km
}

// orderStops is nearest neighbour then 2-opt on an open path. With no start point, the first stop (by time) stays first.
func orderStops[T any](stops []T, at func(T) pt, start *pt) []T {
	if len(stops) < 2 {
		return append([]T{}, stops...)
	}
	rest := append([]T{}, stops...)
	order := []T{}
	var cur pt
	if start != nil {
		cur = *start
	} else {
		order = append(order, rest[0])
		rest = rest[1:]
		cur = at(order[0])
	}
	for len(rest) > 0 {
		best := 0
		for i := 1; i < len(rest); i++ {
			if haversineKm(cur, at(rest[i])) < haversineKm(cur, at(rest[best])) {
				best = i
			}
		}
		next := rest[best]
		rest = append(rest[:best], rest[best+1:]...)
		cur = at(next)
		order = append(order, next)
	}
	// 2-opt: reverse a segment whenever that shortens the path. The first stop stays put when there was no start point.
	fixedHead := 1
	off := 0
	items := append([]T{}, order...)
	if start != nil {
		fixedHead, off = 0, 1
	}
	pts := func() []pt {
		out := make([]pt, 0, len(items)+off)
		if start != nil {
			out = append(out, *start)
		}
		for _, it := range items {
			out = append(out, at(it))
		}
		return out
	}
	// work on parallel slices: ps[i] is the point of the i-th element of seq (seq includes the start when given)
	ps := pts()
	seq := make([]*T, len(ps))
	for i := range items {
		seq[i+off] = &items[i]
	}
	improved := true
	for pass := 0; improved && pass < 50; pass++ {
		improved = false
		for i := fixedHead + off; i < len(ps)-1; i++ {
			for k := i + 1; k < len(ps); k++ {
				a, b, c := ps[i-1], ps[i], ps[k]
				before := haversineKm(a, b)
				after := haversineKm(a, c)
				if k+1 < len(ps) {
					d := ps[k+1]
					before += haversineKm(c, d)
					after += haversineKm(b, d)
				}
				if after+1e-9 < before {
					for l, r := i, k; l < r; l, r = l+1, r-1 {
						ps[l], ps[r] = ps[r], ps[l]
						seq[l], seq[r] = seq[r], seq[l]
					}
					improved = true
				}
			}
		}
	}
	out := make([]T, 0, len(items))
	for _, s := range seq[off:] {
		out = append(out, *s)
	}
	return out
}

func loadDay(ctx context.Context, q db.Querier, crewID string, from, to time.Time) ([]stop, error) {
	rows, err := q.Query(ctx, `SELECT a.id, a.job_id, a.status, a.window_start, a.window_end, a.version, j.number, j.title,
            ST_Y(ST_PointOnSurface(j.location)) AS lat, ST_X(ST_PointOnSurface(j.location)) AS lon
     FROM assignments a JOIN jobs j ON j.id = a.job_id
     WHERE a.crew_id = $1 AND a.status <> 'cancelled' AND a.window_start >= $2 AND a.window_start < $3
     ORDER BY a.window_start, a.id`, crewID, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []stop{}
	for rows.Next() {
		var s stop
		if err := rows.Scan(&s.assignmentID, &s.jobID, &s.status, &s.windowStart, &s.windowEnd, &s.version, &s.number, &s.title, &s.lat, &s.lon); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

func parseRange(r RouteRange) (time.Time, time.Time, error) {
	from, ok1 := parseDate(r.From)
	to, ok2 := parseDate(r.To)
	if !ok1 || !ok2 || !to.After(from) {
		return from, to, invalidRange()
	}
	if to.Sub(from) > maxRouteRange {
		return from, to, httpx.BadRequest("invalid_range", "a route covers at most 48 hours (one working day)")
	}
	return from, to, nil
}

func plan(stops []stop, start *pt) []stop {
	var done, todo []stop
	for _, s := range stops {
		if s.status != "scheduled" {
			done = append(done, s)
		} else {
			todo = append(todo, s)
		}
	}
	from := start
	for i := len(done) - 1; i >= 0; i-- {
		if done[i].located() {
			p := done[i].pt()
			from = &p
			break
		}
	}
	var locatedTodo, unlocated []stop
	for _, s := range todo {
		if s.located() {
			locatedTodo = append(locatedTodo, s)
		} else {
			unlocated = append(unlocated, s)
		}
	}
	suggested := append([]stop{}, done...)
	suggested = append(suggested, orderStops(locatedTodo, stop.pt, from)...)
	return append(suggested, unlocated...)
}

// RouteLocation is a stop's position.
type RouteLocation struct {
	Lat float64 `json:"lat"`
	Lon float64 `json:"lon"`
}

// RouteStop is one stop of a route.
type RouteStop struct {
	Position     int            `json:"position"`
	AssignmentID string         `json:"assignmentId"`
	JobID        string         `json:"jobId"`
	Number       string         `json:"number"`
	Title        string         `json:"title"`
	Status       string         `json:"status"`
	WindowStart  string         `json:"windowStart"`
	WindowEnd    string         `json:"windowEnd"`
	Location     *RouteLocation `json:"location"`
	LegKm        *float64       `json:"legKm"`
}

// RoutePath is an ordering with its length.
type RoutePath struct {
	Km    float64     `json:"km"`
	Stops []RouteStop `json:"stops"`
}

// Route is the body of GET /crews/{id}/route.
type Route struct {
	CrewID    string    `json:"crewId"`
	From      string    `json:"from"`
	To        string    `json:"to"`
	Distance  string    `json:"distance"`
	Current   RoutePath `json:"current"`
	Suggested RoutePath `json:"suggested"`
	SavedKm   float64   `json:"savedKm"`
	Changed   bool      `json:"changed"`
	Unlocated []string  `json:"unlocated"`
}

// round1 is Math.round(x * 10) / 10 (half up).
func round1(x float64) float64 { return math.Floor(x*10+0.5) / 10 }

func viewStops(stops []stop, start *pt) []RouteStop {
	prev := start
	out := make([]RouteStop, 0, len(stops))
	for i, s := range stops {
		var legKm *float64
		var loc *RouteLocation
		if s.located() {
			p := s.pt()
			if prev != nil {
				v := round1(haversineKm(*prev, p))
				legKm = &v
			}
			prev = &p
			loc = &RouteLocation{Lat: p.lat, Lon: p.lon}
		}
		out = append(out, RouteStop{Position: i + 1, AssignmentID: s.assignmentID, JobID: s.jobID, Number: s.number, Title: s.title, Status: s.status,
			WindowStart: httpx.ISOTime(s.windowStart), WindowEnd: httpx.ISOTime(s.windowEnd), Location: loc, LegKm: legKm})
	}
	return out
}

func startOf(r RouteRange) *pt {
	if r.StartLat != nil && r.StartLon != nil {
		return &pt{*r.StartLat, *r.StartLon}
	}
	return nil
}

// SuggestRoute suggests an order for a crew's day that cuts travel.
func SuggestRoute(ctx context.Context, q db.Querier, p *httpx.Principal, crewID string, r RouteRange) (*Route, error) {
	if _, err := GetCrew(ctx, q, crewID, p); err != nil {
		return nil, err
	}
	from, to, err := parseRange(r)
	if err != nil {
		return nil, err
	}
	start := startOf(r)
	stops, err := loadDay(ctx, q, crewID, from, to)
	if err != nil {
		return nil, err
	}
	suggested := plan(stops, start)
	currentKm := round1(pathKm(stops, start))
	suggestedKm := round1(pathKm(suggested, start))
	changed := false
	for i, s := range suggested {
		if s.assignmentID != stops[i].assignmentID {
			changed = true
		}
	}
	unlocated := []string{}
	for _, s := range stops {
		if !s.located() {
			unlocated = append(unlocated, s.jobID)
		}
	}
	return &Route{
		CrewID: crewID, From: httpx.ISOTime(from), To: httpx.ISOTime(to), Distance: "straight-line km between job locations",
		Current:   RoutePath{Km: currentKm, Stops: viewStops(stops, start)},
		Suggested: RoutePath{Km: suggestedKm, Stops: viewStops(suggested, start)},
		SavedKm:   round1(math.Max(0, currentKm-suggestedKm)), Changed: changed, Unlocated: unlocated,
	}, nil
}

// ApplyRange is the body of POST /crews/{id}/route/apply.
type ApplyRange struct {
	RouteRange
	Order []string `json:"order"`
}

// ApplyResult is the response of the apply endpoint.
type ApplyResult struct {
	Moved int    `json:"moved"`
	Route *Route `json:"route"`
}

// ApplyRoute re-times a crew's scheduled bookings for the day into `order`. Each booking keeps its length, and its new
// start is never earlier than the time slot it lands in. Bookings that are under way do not move.
func ApplyRoute(ctx context.Context, c Ctx, crewID string, r ApplyRange) (*ApplyResult, error) {
	if !isPlanner(c.Principal.Role) {
		return nil, httpx.Forbidden("only planners can reorder a crew's day")
	}
	if _, err := GetCrew(ctx, c.DB, crewID, c.Principal); err != nil {
		return nil, err
	}
	from, to, err := parseRange(r.RouteRange)
	if err != nil {
		return nil, err
	}
	stops, err := loadDay(ctx, c.DB, crewID, from, to)
	if err != nil {
		return nil, err
	}
	var todo []stop
	idSet := map[string]bool{}
	scheduled := []string{}
	for _, s := range stops {
		if s.status == "scheduled" {
			todo = append(todo, s)
			idSet[s.assignmentID] = true
			scheduled = append(scheduled, s.assignmentID)
		}
	}
	bad := len(r.Order) != len(idSet)
	uniq := map[string]bool{}
	for _, id := range r.Order {
		if !idSet[id] {
			bad = true
		}
		uniq[id] = true
	}
	if len(uniq) != len(r.Order) {
		bad = true
	}
	if bad {
		return nil, httpx.Conflict("route_changed", "order must list exactly the crew's scheduled bookings for the day; the day changed, so ask for a fresh route",
			map[string]any{"scheduled": scheduled})
	}
	byID := map[string]stop{}
	slots := make([]int64, len(todo))
	for i, s := range todo {
		byID[s.assignmentID] = s
		slots[i] = s.windowStart.UnixMilli()
	}
	sort.Slice(slots, func(i, j int) bool { return slots[i] < slots[j] })
	// Start no earlier than the end of whatever is already under way that day.
	prevEnd := int64(0)
	for _, s := range stops {
		if s.status != "scheduled" && s.status != "completed" && s.windowEnd.UnixMilli() > prevEnd {
			prevEnd = s.windowEnd.UnixMilli()
		}
	}
	type move struct {
		stop       stop
		start, end int64
	}
	moves := []move{}
	for i, id := range r.Order {
		s := byID[id]
		length := s.windowEnd.UnixMilli() - s.windowStart.UnixMilli()
		start := slots[i]
		if prevEnd > start {
			start = prevEnd
		}
		moves = append(moves, move{s, start, start + length})
		prevEnd = start + length
	}
	// Move bookings in an order that never leaves two of them sharing a slot mid-way: the ones moving later go first.
	sort.SliceStable(moves, func(i, j int) bool {
		return moves[i].start-moves[i].stop.windowStart.UnixMilli() > moves[j].start-moves[j].stop.windowStart.UnixMilli()
	})
	// All or nothing: if any booking changed meanwhile (412), none move and the dispatcher asks for a fresh route.
	moved, err := db.InTx(ctx, c.DB, func(tx pgx.Tx) (int, error) {
		if err := db.XactLockText(ctx, tx, "crew-day:"+crewID); err != nil {
			return 0, err
		}
		n := 0
		for _, m := range moves {
			if m.start == m.stop.windowStart.UnixMilli() && m.end == m.stop.windowEnd.UnixMilli() {
				continue
			}
			ws, we := time.UnixMilli(m.start).UTC().Format("2006-01-02T15:04:05.000Z"), time.UnixMilli(m.end).UTC().Format("2006-01-02T15:04:05.000Z")
			v := m.stop.version
			if _, _, err := UpdateAssignmentTx(ctx, c, tx, m.stop.assignmentID,
				UpdateAssignmentInput{WindowStart: &ws, WindowEnd: &we, HasWindowStart: true, HasWindowEnd: true}, &v); err != nil {
				return 0, err
			}
			n++
		}
		return n, nil
	})
	if err != nil {
		return nil, err
	}
	route, err := SuggestRoute(ctx, c.DB, c.Principal, crewID, r.RouteRange)
	if err != nil {
		return nil, err
	}
	return &ApplyResult{Moved: moved, Route: route}, nil
}
