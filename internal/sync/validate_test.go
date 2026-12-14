package sync

import (
	"encoding/json"
	"reflect"
	"testing"
)

func mustSchema(t *testing.T, src string) *schema {
	t.Helper()
	var s schema
	if err := json.Unmarshal([]byte(src), &s); err != nil {
		t.Fatal(err)
	}
	return &s
}

func problemsFor(t *testing.T, s *schema, payload string) []problem {
	t.Helper()
	v, ok := decodeOrdered([]byte(payload))
	if !ok {
		t.Fatalf("bad payload %s", payload)
	}
	var out []problem
	validate(s, v, "", &out)
	return out
}

// The messages and their order are what Ajv (allErrors) reports for the same payloads.
func TestPayloadProblemsWordedLikeAjv(t *testing.T) {
	task := mustSchema(t, updateTaskSchema)
	got := problemsFor(t, task, `{"status":"bogus","extra":1}`)
	want := []problem{
		{"/", "must NOT have additional properties"},
		{"/status", "must be equal to constant"}, {"/status", "must be equal to constant"},
		{"/status", "must be equal to constant"}, {"/status", "must be equal to constant"},
		{"/status", "must match a schema in anyOf"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
	if got := problemsFor(t, task, `{"status":"done","assignee":null}`); len(got) != 0 {
		t.Fatalf("valid payload rejected: %v", got)
	}

	hold := mustSchema(t, addHoldSchema)
	got = problemsFor(t, hold, `{"expectedClearAt":"soon"}`)
	want = []problem{
		{"/", "must have required property 'type'"},
		{"/expectedClearAt", "must be null"}, {"/expectedClearAt", `must match format "date-time"`},
		{"/expectedClearAt", "must match a schema in anyOf"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}

	tr := mustSchema(t, transitionSchema)
	got = problemsFor(t, tr, `{"nope":true}`)
	if !reflect.DeepEqual(got, []problem{{"/", "must have required property 'transition'"}}) {
		t.Fatalf("got %v", got)
	}
}

func TestOrderedPatchKeepsKeyOrder(t *testing.T) {
	p := orderedPatch(json.RawMessage(`{"title":"a","customData":{"x":1},"description":null}`))
	if !reflect.DeepEqual(p.Order, []string{"title", "customData", "description"}) {
		t.Fatalf("order %v", p.Order)
	}
	if _, ok := p.Fields["description"]; !ok {
		t.Fatal("null key dropped")
	}
}
