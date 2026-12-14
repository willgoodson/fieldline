package scheduling

import (
	"reflect"
	"testing"
)

func TestOrderStopsNearestNeighbourThen2Opt(t *testing.T) {
	// Stops on a line; the crew starts at one end, so the order should be by distance.
	pts := []pt{{0, 3}, {0, 1}, {0, 4}, {0, 2}}
	got := orderStops(pts, func(p pt) pt { return p }, &pt{0, 0})
	if !reflect.DeepEqual(got, []pt{{0, 1}, {0, 2}, {0, 3}, {0, 4}}) {
		t.Fatalf("with a start: %v", got)
	}
	// With no start point the first stop stays first.
	got = orderStops(pts, func(p pt) pt { return p }, nil)
	if got[0] != (pt{0, 3}) || len(got) != 4 {
		t.Fatalf("without a start: %v", got)
	}
	if one := orderStops(pts[:1], func(p pt) pt { return p }, nil); len(one) != 1 {
		t.Fatalf("single stop: %v", one)
	}
}

func TestParseWindowRefusesBadWindows(t *testing.T) {
	if _, _, err := parseWindow("2026-01-01T10:00:00Z", "2026-01-01T09:00:00Z"); err == nil {
		t.Fatal("end before start must fail")
	}
	s, e, err := parseWindow("2026-01-01T10:00:00.123456Z", "2026-01-01T11:00:00+01:00")
	if err == nil {
		t.Fatalf("a window ending before it starts must fail, got %v %v", s, e)
	}
	if _, _, err := parseWindow("2026-01-01T10:00:00Z", "2026-01-01T11:00:00Z"); err != nil {
		t.Fatal(err)
	}
}

func TestRound1(t *testing.T) {
	for in, want := range map[float64]float64{1.25: 1.3, 1.24: 1.2, 0: 0} {
		if got := round1(in); got != want {
			t.Fatalf("round1(%v) = %v, want %v", in, got, want)
		}
	}
}
