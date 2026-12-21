package config

import (
	"strings"
	"testing"
)

func mapEnv(m map[string]string) Getenv {
	return func(k string) (string, bool) { v, ok := m[k]; return v, ok }
}

const secret = "0123456789abcdef0123456789abcdef"

func TestOldJMSNamesStillWorkAndWarnOncePerName(t *testing.T) {
	c, err := Load(mapEnv(map[string]string{"DATABASE_URL": "postgres://x", "JMS_TOKEN_SECRET": secret, "JMS_PORT": "57123", "JMS_RUN_WORKERS": "false"}))
	if err != nil {
		t.Fatal(err)
	}
	if c.Port != 57123 || c.RunWorkers || c.TokenSecret != secret {
		t.Fatalf("fallback not applied: %+v", c)
	}
	if len(c.Deprecations) != 3 {
		t.Fatalf("want 3 warnings, got %v", c.Deprecations)
	}
	for _, w := range c.Deprecations {
		if !strings.Contains(w, "JMS_") || !strings.Contains(w, "FIELDLINE_") {
			t.Fatalf("warning does not name both variables: %q", w)
		}
	}
}

func TestNewNamesWinAndDoNotWarn(t *testing.T) {
	c, err := Load(mapEnv(map[string]string{"DATABASE_URL": "postgres://x", "FIELDLINE_TOKEN_SECRET": secret, "FIELDLINE_PORT": "57124", "JMS_PORT": "57125"}))
	if err != nil {
		t.Fatal(err)
	}
	if c.Port != 57124 || len(c.Deprecations) != 0 {
		t.Fatalf("port %d, warnings %v", c.Port, c.Deprecations)
	}
}

func TestOutboundPolicy(t *testing.T) {
	base := map[string]string{"DATABASE_URL": "postgres://x", "FIELDLINE_TOKEN_SECRET": secret}
	c, err := Load(mapEnv(base))
	if err != nil {
		t.Fatal(err)
	}
	if c.Outbound.BlockPrivate || !c.Outbound.Allow.Empty() {
		t.Fatalf("default should allow private networks: %+v", c.Outbound)
	}
	base["FIELDLINE_OUTBOUND_PRIVATE"] = "block"
	base["FIELDLINE_OUTBOUND_ALLOW"] = "10.0.0.0/8, mail.internal"
	if c, err = Load(mapEnv(base)); err != nil || !c.Outbound.BlockPrivate || c.Outbound.Allow.Empty() {
		t.Fatalf("block with allowlist: %+v %v", c, err)
	}
	base["FIELDLINE_OUTBOUND_PRIVATE"] = "maybe"
	if _, err := Load(mapEnv(base)); err == nil || !strings.Contains(err.Error(), "FIELDLINE_OUTBOUND_PRIVATE") {
		t.Fatalf("bad mode: %v", err)
	}
	base["FIELDLINE_OUTBOUND_PRIVATE"] = "allow"
	base["FIELDLINE_OUTBOUND_ALLOW"] = "10.0.0.0/99"
	if _, err := Load(mapEnv(base)); err == nil || !strings.Contains(err.Error(), "FIELDLINE_OUTBOUND_ALLOW") {
		t.Fatalf("bad allowlist: %v", err)
	}
}

func TestTrustedProxies(t *testing.T) {
	for _, s := range []string{"proxy.example.com", "10.0.0.0/99", "1.2.3"} {
		if _, err := ParseTrustedProxies(s); err == nil {
			t.Errorf("%q: want an error", s)
		}
	}
	if p, err := ParseTrustedProxies(""); err != nil || len(p) != 0 {
		t.Errorf("empty: %v %v", p, err)
	}
	p, err := ParseTrustedProxies("10.0.0.0/8, 127.0.0.1 [::1] ::ffff:192.168.0.0/112")
	if err != nil || len(p) != 4 || p[3].String() != "192.168.0.0/16" {
		t.Fatalf("parse: %v %v", p, err)
	}
	base := map[string]string{"DATABASE_URL": "postgres://x", "FIELDLINE_TOKEN_SECRET": secret, "FIELDLINE_TRUSTED_PROXIES": "nope"}
	if _, err := Load(mapEnv(base)); err == nil || !strings.Contains(err.Error(), "FIELDLINE_TRUSTED_PROXIES") {
		t.Fatalf("bad value: %v", err)
	}
}
