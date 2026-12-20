package netguard

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
)

func TestClassify(t *testing.T) {
	cases := []struct {
		ip   string
		want Class
	}{
		{"8.8.8.8", Public},
		{"1.1.1.1", Public},
		{"2606:4700:4700::1111", Public},
		{"127.0.0.1", Loopback},
		{"127.255.0.9", Loopback},
		{"::1", Loopback},
		{"::ffff:127.0.0.1", Loopback},
		{"10.1.2.3", Private},
		{"172.16.0.1", Private},
		{"172.31.255.255", Private},
		{"172.32.0.1", Public},
		{"192.168.1.1", Private},
		{"100.64.0.1", Private},
		{"fc00::1", Private},
		{"fd12:3456::1", Private},
		{"::ffff:10.0.0.1", Private},
		{"169.254.169.254", LinkLocal},
		{"169.254.0.1", LinkLocal},
		{"::ffff:169.254.169.254", LinkLocal},
		{"::ffff:a9fe:a9fe", LinkLocal},
		{"64:ff9b::169.254.169.254", LinkLocal},
		{"fe80::1", LinkLocal},
		{"fe80::1%eth0", LinkLocal},
		{"febf::1", LinkLocal},
		{"fd00:ec2::254", Metadata},
		{"100.100.100.200", Metadata},
		{"0.0.0.0", ThisNetwork},
		{"0.1.2.3", ThisNetwork},
		{"::", ThisNetwork},
		{"::ffff:0.0.0.0", ThisNetwork},
		{"224.0.0.1", Multicast},
		{"239.255.255.250", Multicast},
		{"ff02::1", Multicast},
		{"::ffff:224.0.0.1", Multicast},
		{"255.255.255.255", Reserved},
		{"240.0.0.1", Reserved},
		{"192.0.2.1", Reserved},
		{"2001:db8::1", Reserved},
		{"::127.0.0.1", Reserved}, // IPv4-compatible (deprecated)
		{"2002:a9fe:a9fe::1", Reserved},
	}
	for _, c := range cases {
		if got := Classify(netip.MustParseAddr(c.ip)); got != c.want {
			t.Errorf("Classify(%s) = %s, want %s", c.ip, got.Noun(), c.want.Noun())
		}
	}
}

func TestPolicyCheck(t *testing.T) {
	allow, err := ParseAllow("10.9.0.0/16, db.internal *.corp.example 192.168.1.5")
	if err != nil {
		t.Fatal(err)
	}
	open := Policy{}
	strict := Policy{BlockPrivate: true, Allow: allow}
	cases := []struct {
		p       Policy
		host    string
		ip      string
		blocked bool
	}{
		{open, "", "127.0.0.1", false},
		{open, "", "10.0.0.1", false},
		{open, "", "8.8.8.8", false},
		{open, "", "169.254.169.254", true},
		{open, "", "::ffff:169.254.169.254", true},
		{open, "", "fd00:ec2::254", true},
		{open, "", "0.0.0.0", true},
		{strict, "", "127.0.0.1", true},
		{strict, "", "::ffff:10.0.0.1", true},
		{strict, "", "10.9.3.4", false},
		{strict, "", "::ffff:10.9.3.4", false},
		{strict, "", "192.168.1.5", false},
		{strict, "", "192.168.1.6", true},
		{strict, "db.internal", "10.0.0.1", false},
		{strict, "DB.Internal.", "10.0.0.1", false},
		{strict, "x.corp.example", "10.0.0.1", false},
		{strict, "corp.example", "10.0.0.1", false},
		{strict, "evilcorp.example", "10.0.0.1", true},
		{strict, "8.8.8.8", "8.8.8.8", false},
		// The allowlist never opens always-blocked ranges.
		{Policy{BlockPrivate: true, Allow: mustAllow(t, "169.254.0.0/16")}, "", "169.254.169.254", true},
	}
	for _, c := range cases {
		err := c.p.Check(c.host, netip.MustParseAddr(c.ip))
		if (err != nil) != c.blocked {
			t.Errorf("Check(%q, %s) with block private=%v = %v, want blocked=%v", c.host, c.ip, c.p.BlockPrivate, err, c.blocked)
		}
	}
}

func mustAllow(t *testing.T, s string) Allowlist {
	a, err := ParseAllow(s)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func TestParseAllowRejects(t *testing.T) {
	for _, s := range []string{"10.0.0.0/33", "http://x", "user@host", "*."} {
		if _, err := ParseAllow(s); err == nil {
			t.Errorf("ParseAllow(%q) should fail", s)
		}
	}
	if a, err := ParseAllow(""); err != nil || !a.Empty() {
		t.Errorf("empty list: %v %v", a, err)
	}
}

func TestBlockedErrorWording(t *testing.T) {
	e := &BlockedError{Host: "example.internal", IP: netip.MustParseAddr("169.254.169.254"), Class: LinkLocal}
	want := "Blocked: example.internal resolves to 169.254.169.254, a link-local address (cloud metadata). Fieldline does not send to link-local addresses."
	if e.Error() != want {
		t.Errorf("got %q", e.Error())
	}
	lit := &BlockedError{IP: netip.MustParseAddr("169.254.169.254"), Class: LinkLocal}
	if !strings.HasPrefix(lit.Error(), "Blocked: 169.254.169.254 is a link-local address (cloud metadata).") {
		t.Errorf("got %q", lit.Error())
	}
	priv := (Policy{BlockPrivate: true}).Check("db.local", netip.MustParseAddr("10.0.0.1"))
	if priv == nil || !strings.Contains(priv.Error(), "FIELDLINE_OUTBOUND_ALLOW") || !strings.Contains(priv.Error(), "db.local resolves to 10.0.0.1, a private-network address") {
		t.Errorf("got %v", priv)
	}
}

func TestCheckLiteral(t *testing.T) {
	SetPolicy(Policy{})
	defer SetPolicy(Policy{})
	if err := CheckURL("http://169.254.169.254/latest/meta-data"); err == nil {
		t.Error("metadata IP literal should be refused")
	}
	if err := CheckURL("http://[::ffff:169.254.169.254]:8080/"); err == nil {
		t.Error("mapped metadata IP literal should be refused")
	}
	if err := CheckURL("http://127.0.0.1:9/"); err != nil {
		t.Errorf("loopback is allowed by default: %v", err)
	}
	if err := CheckURL("http://metadata.example/"); err != nil {
		t.Errorf("host names are not resolved at save time: %v", err)
	}
	if err := CheckLiteral("169.254.169.254:25"); err == nil {
		t.Error("host:port literal should be refused")
	}
	SetPolicy(Policy{BlockPrivate: true})
	if err := CheckURL("http://127.0.0.1:9/"); err == nil {
		t.Error("loopback should be refused with block private")
	}
}

type fakeResolver map[string][]netip.Addr

func (f fakeResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	if ips, ok := f[host]; ok {
		return ips, nil
	}
	return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
}

func withResolver(t *testing.T, r fakeResolver) {
	old := resolver
	resolver = r
	t.Cleanup(func() { resolver = old })
}

func TestDialRefuses(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer srv.Close()
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	withResolver(t, fakeResolver{
		"example.internal": {netip.MustParseAddr("169.254.169.254")},
		"mixed.example":    {netip.MustParseAddr("169.254.169.254"), netip.MustParseAddr("127.0.0.1")},
		"local.example":    {netip.MustParseAddr("127.0.0.1")},
	})
	defer SetPolicy(Policy{})
	SetPolicy(Policy{})
	ctx := context.Background()

	_, err := DialContext(ctx, "tcp", net.JoinHostPort("example.internal", port))
	b, ok := AsBlocked(err)
	if !ok || b.Host != "example.internal" || b.Class != LinkLocal {
		t.Fatalf("expected a link-local refusal, got %v", err)
	}
	if _, err := DialContext(ctx, "tcp", "169.254.169.254:80"); !isBlocked(err) {
		t.Errorf("IP literal: %v", err)
	}
	if _, err := DialContext(ctx, "tcp", "[::ffff:169.254.169.254]:80"); !isBlocked(err) {
		t.Errorf("mapped IP literal: %v", err)
	}
	// A name with one blocked and one allowed address connects to the allowed one.
	conn, err := DialContext(ctx, "tcp", net.JoinHostPort("mixed.example", port))
	if err != nil {
		t.Fatalf("mixed: %v", err)
	}
	conn.Close()
	conn, err = DialContext(ctx, "tcp", net.JoinHostPort("local.example", port))
	if err != nil {
		t.Fatalf("loopback is allowed by default: %v", err)
	}
	conn.Close()

	SetPolicy(Policy{BlockPrivate: true})
	if _, err := DialContext(ctx, "tcp", net.JoinHostPort("local.example", port)); !isBlocked(err) {
		t.Errorf("block private: %v", err)
	}
	SetPolicy(Policy{BlockPrivate: true, Allow: mustAllow(t, "local.example")})
	conn, err = DialContext(ctx, "tcp", net.JoinHostPort("local.example", port))
	if err != nil {
		t.Fatalf("allowlisted host: %v", err)
	}
	conn.Close()

	// The plain dialer's Control refuses too (FTP, anything dialling an IP).
	SetPolicy(Policy{BlockPrivate: true})
	if _, err := Dialer(0).Dial("tcp", srv.Listener.Addr().String()); !isBlocked(err) {
		t.Errorf("Control: %v", err)
	}
}

func isBlocked(err error) bool { _, ok := AsBlocked(err); return ok }

func TestClientRedirects(t *testing.T) {
	SetPolicy(Policy{})
	defer SetPolicy(Policy{})
	hops := 0
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/metadata":
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
		case "/loop":
			hops++
			http.Redirect(w, r, srv.URL+"/loop", http.StatusFound)
		default:
			w.WriteHeader(204)
		}
	}))
	defer srv.Close()
	c := &http.Client{Transport: Transport(), CheckRedirect: CheckRedirect}

	_, err := c.Get(srv.URL + "/metadata")
	if !isBlocked(err) {
		t.Errorf("redirect to metadata: %v", err)
	}
	_, err = c.Get(srv.URL + "/loop")
	if !errors.Is(err, ErrTooManyRedirects) || hops != MaxRedirects+1 {
		t.Errorf("redirect loop: hops=%d err=%v", hops, err)
	}
	res, err := c.Get(srv.URL + "/")
	if err != nil || res.StatusCode != 204 {
		t.Errorf("plain request: %v", err)
	}
}
