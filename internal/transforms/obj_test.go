package transforms

import "testing"

func TestObjKeepsOrderAndSpreadOverrides(t *testing.T) {
	b, err := Marshal(Obj{{"b", 1}, {"a", "<x>"}, {"c", nil}})
	if err != nil || string(b) != `{"b":1,"a":"<x>","c":null}` {
		t.Fatalf("%s %v", b, err)
	}
	m := Members([]byte(`{"z": 1, "a": {"y": 2, "b": 3}, "z": 4}`))
	b, _ = Marshal(m)
	if string(b) != `{"z":4,"a":{"y":2,"b":3}}` {
		t.Fatalf("%s", b)
	}
}
