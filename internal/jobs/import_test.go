package jobs

import (
	"encoding/json"
	"reflect"
	"testing"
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
