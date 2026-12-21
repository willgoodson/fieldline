package httpx

import (
	"net/http/httptest"
	"net/netip"
	"testing"
)

func TestClientIP(t *testing.T) {
	trusted := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("127.0.0.1/32"), netip.MustParsePrefix("::1/128")}
	cases := []struct {
		name, remote, xff string
		trusted           bool
		want              string
	}{
		{"no proxies configured ignores the header", "127.0.0.1:5000", "203.0.113.9", false, "127.0.0.1"},
		{"untrusted peer cannot set its address", "198.51.100.7:5000", "203.0.113.9", true, "198.51.100.7"},
		{"trusted proxy", "127.0.0.1:5000", "203.0.113.9", true, "203.0.113.9"},
		{"spoofed left entries are skipped", "127.0.0.1:5000", "1.2.3.4, 203.0.113.9", true, "203.0.113.9"},
		{"chain of trusted proxies", "127.0.0.1:5000", "203.0.113.9, 10.1.2.3", true, "203.0.113.9"},
		{"all hops trusted", "127.0.0.1:5000", "10.1.2.3", true, "10.1.2.3"},
		{"no header", "127.0.0.1:5000", "", true, "127.0.0.1"},
		{"malformed entry stops", "127.0.0.1:5000", "203.0.113.9, junk", true, "127.0.0.1"},
		{"IPv6 peer", "[::1]:5000", "2001:db8::5", true, "2001:db8::5"},
		{"entry with a port", "127.0.0.1:5000", "203.0.113.9:4444", true, "203.0.113.9"},
	}
	for _, c := range cases {
		r := httptest.NewRequest("POST", "/token", nil)
		r.RemoteAddr = c.remote
		if c.xff != "" {
			r.Header.Set("X-Forwarded-For", c.xff)
		}
		var tp = trusted
		if !c.trusted {
			tp = nil
		}
		if got := ClientIP(r, tp); got != c.want {
			t.Errorf("%s: got %s, want %s", c.name, got, c.want)
		}
	}
}
