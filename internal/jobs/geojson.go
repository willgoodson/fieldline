package jobs

import (
	"fmt"
	"math"
	"sort"
	"strings"

	"github.com/willgoodson/fieldline/internal/httpx"
)

func isPosition(p any) bool {
	a, ok := p.([]any)
	if !ok || (len(a) != 2 && len(a) != 3) {
		return false
	}
	nums := make([]float64, len(a))
	for i, v := range a {
		f, ok := v.(float64)
		if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
			return false
		}
		nums[i] = f
	}
	return math.Abs(nums[0]) <= 180 && math.Abs(nums[1]) <= 90
}

func allMatch(c any, check func(any) bool) ([]any, bool) {
	a, ok := c.([]any)
	if !ok {
		return nil, false
	}
	for _, v := range a {
		if !check(v) {
			return a, false
		}
	}
	return a, true
}

func isLine(l any) bool {
	a, ok := allMatch(l, isPosition)
	return ok && len(a) >= 2
}

func isRing(r any) bool {
	a, ok := allMatch(r, isPosition)
	if !ok || len(a) < 4 {
		return false
	}
	first, last := a[0].([]any), a[len(a)-1].([]any)
	return first[0] == last[0] && first[1] == last[1]
}

func isPolygon(p any) bool {
	a, ok := allMatch(p, isRing)
	return ok && len(a) >= 1
}

func nonEmpty(check func(any) bool) func(any) bool {
	return func(c any) bool {
		a, ok := allMatch(c, check)
		return ok && len(a) > 0
	}
}

var geometryChecks = map[string]func(any) bool{
	"Point":           isPosition,
	"LineString":      isLine,
	"Polygon":         isPolygon,
	"MultiPoint":      nonEmpty(isPosition),
	"MultiLineString": nonEmpty(isLine),
	"MultiPolygon":    nonEmpty(isPolygon),
}

// AssertGeometry validates a WGS84 GeoJSON geometry (lon, lat order) before it reaches PostGIS. g is parsed JSON.
func AssertGeometry(g any) error {
	m, _ := g.(map[string]any)
	typ, _ := m["type"].(string)
	check := geometryChecks[typ]
	if m == nil || check == nil {
		names := make([]string, 0, len(geometryChecks))
		for k := range geometryChecks {
			names = append(names, k)
		}
		// Same order as the TypeScript object literal.
		order := []string{"Point", "LineString", "Polygon", "MultiPoint", "MultiLineString", "MultiPolygon"}
		sort.Slice(names, func(i, j int) bool { return indexOf(order, names[i]) < indexOf(order, names[j]) })
		return httpx.BadRequest("invalid_location", "location.type must be one of "+strings.Join(names, ", "))
	}
	if !check(m["coordinates"]) {
		return httpx.BadRequest("invalid_location", fmt.Sprintf("location.coordinates are not a valid %s in WGS84 [lon, lat]", typ))
	}
	return nil
}

func indexOf(list []string, s string) int {
	for i, x := range list {
		if x == s {
			return i
		}
	}
	return len(list)
}
