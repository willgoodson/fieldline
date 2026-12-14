package mergepatch

import (
	"encoding/json"
	"reflect"
	"testing"
)

func parse(t *testing.T, s string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(s), &m); err != nil {
		t.Fatal(err)
	}
	return m
}

// Same case as test/workflow-engine.test.ts "merge patch follows RFC 7396".
func TestApplyFollowsRFC7396(t *testing.T) {
	target := parse(t, `{"a":1,"b":{"c":2,"d":3},"e":[1]}`)
	patch := parse(t, `{"a":null,"b":{"c":9},"e":[2],"f":"x"}`)
	got := Apply(target, patch)
	want := parse(t, `{"b":{"c":9,"d":3},"e":[2],"f":"x"}`)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
	if _, ok := target["a"]; !ok {
		t.Fatal("target was modified")
	}
}

func TestApplyReplacesScalarWithObject(t *testing.T) {
	got := Apply(parse(t, `{"a":1}`), parse(t, `{"a":{"b":null,"c":1}}`))
	if !reflect.DeepEqual(got, parse(t, `{"a":{"c":1}}`)) {
		t.Fatalf("got %v", got)
	}
}
