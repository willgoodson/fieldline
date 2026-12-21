package jobs

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/willgoodson/fieldline/internal/httpx"
)

func TestCoerceCustomData(t *testing.T) {
	schema := json.RawMessage(`{"type":"object","properties":{
		"n":{"type":"number"},"i":{"type":["integer","null"]},"b":{"type":"boolean"},"o":{"type":"object"},
		"tags":{"type":"array","items":{"type":"string"}},"nums":{"type":"array","items":{"type":"number"}},"s":{"type":"string"}}}`)
	got := CoerceCustomData(schema, map[string]any{
		"n": " 12.5 ", "i": "7", "b": "No", "o": `{"a":1}`, "tags": "red, blue,", "nums": "[1,2]", "s": "42",
		"unknown": "x", "already": 3.0,
	})
	want := map[string]any{
		"n": 12.5, "i": 7.0, "b": false, "o": map[string]any{"a": 1.0}, "tags": []any{"red", "blue"}, "nums": []any{1.0, 2.0},
		"s": "42", "unknown": "x", "already": 3.0,
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v\nwant %#v", got, want)
	}
	// Text that does not convert is kept, for the schema check to report.
	bad := CoerceCustomData(schema, map[string]any{"n": "lots", "b": "maybe", "nums": "1,2"})
	if bad["n"] != "lots" || bad["b"] != "maybe" || bad["nums"] != "1,2" {
		t.Fatalf("unconvertible values changed: %#v", bad)
	}
}

func TestCanonicalAddress(t *testing.T) {
	got := canonicalAddress(map[string]any{"line1": "1 Main", "postalCode": "78701", "region": "TX", "zip": "00000", "postcode": "78702"})
	want := map[string]any{"line1": "1 Main", "postcode": "78702", "state": "TX"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v, want %#v", got, want)
	}
	if got := canonicalAddress(map[string]any{"zip": "78701"}); got["postcode"] != "78701" || len(got) != 1 {
		t.Fatalf("zip was not renamed: %#v", got)
	}
}

func TestUnknownJobTypeMessage(t *testing.T) {
	types := []*JobTypeRow{{Key: "fiber_cut", Name: "Fiber Cut / Outage", Active: true}, {Key: "old", Name: "Old", Active: false}, {Key: "drop_install", Name: "Residential Drop Install", Active: true}}
	got := unknownJobTypeMessage("splice", types)
	want := "unknown job type 'splice'; use one of: fiber_cut (Fiber Cut / Outage), drop_install (Residential Drop Install)"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	if !strings.Contains(unknownJobTypeMessage("x", nil), "no job types") {
		t.Fatal("an empty list should say so")
	}
}

func TestImportLocationError(t *testing.T) {
	problem := func(g any) string {
		err := importLocationError(g)
		var he *httpx.Error
		if err == nil {
			return ""
		}
		if !errors.As(err, &he) {
			t.Fatalf("not an API error: %v", err)
		}
		return he.Title + " " + he.Detail
	}
	point := func(lon, lat any) any { return map[string]any{"type": "Point", "coordinates": []any{lon, lat}} }
	if got := problem(point(-97.7, 30.2)); got != "" {
		t.Fatalf("a good point was refused: %s", got)
	}
	for _, c := range []struct {
		g    any
		want string
	}{
		{point(-97.7, 95.0), "latitude 95 must be between -90 and 90"},
		{point(-200.0, 30.0), "longitude -200 must be between -180 and 180"},
		{point(-97.7, "abc"), "latitude abc is not a number"},
		{map[string]any{"type": "Blob"}, "location.type must be one of"},
	} {
		if got := problem(c.g); !strings.Contains(got, c.want) {
			t.Errorf("got %q, want it to contain %q", got, c.want)
		}
	}
}
