package httpx

import "testing"

func TestAjvNumber(t *testing.T) {
	for in, want := range map[string]string{"1.048576×10⁰⁸": "104857600", "1,000": "1000", "5": "5", "0.5": "0.5", "x": "x"} {
		if got := ajvNumber(in); got != want {
			t.Errorf("%s: got %s want %s", in, got, want)
		}
	}
}
