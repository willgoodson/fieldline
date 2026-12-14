package scheduling

import (
	"math"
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

// A street of stops 0.01 degrees of longitude apart (about 1 km at Austin's latitude).
func street(i int) pt { return pt{30.27, -97.74 + float64(i)*0.01} }

func TestOrderStopsFixesAnOutOfSequenceStreet(t *testing.T) {
	order := []int{0, 3, 1, 4, 2}
	got := orderStops(order, func(i int) pt { return street(i) }, nil)
	if !reflect.DeepEqual(got, []int{0, 1, 2, 3, 4}) {
		t.Fatalf("from the first stop: %v", got)
	}
}

func TestOrderStopsStartsFromADepotWhenGiven(t *testing.T) {
	depot := street(3)
	got := orderStops([]int{0, 1, 2}, func(i int) pt { return street(i) }, &depot)
	if !reflect.DeepEqual(got, []int{2, 1, 0}) {
		t.Fatalf("from a depot: %v", got)
	}
}

func TestHaversineMeasuresKm(t *testing.T) {
	if km := haversineKm(street(0), street(1)); math.Abs(km-0.96) > 0.05 {
		t.Fatalf("got %v km, want about 0.96", km)
	}
}
