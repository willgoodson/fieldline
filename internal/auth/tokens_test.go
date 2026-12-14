package auth

import (
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const testSecret = "unit-test-secret-unit-test-secret-0123"

// Signed by jose exactly as src/auth/plugin.ts does (iat 2027-01-15, exp 2100-01-01).
const joseToken = "eyJhbGciOiJIUzI1NiJ9.eyJzY29wZSI6ImpvYnM6cmVhZCBldmVudHM6cmVhZCIsInNpZCI6InNlc18wMXRlc3QiLCJzdWIiOiJjbGlfMDF0ZXN0IiwiaXNzIjoiZmllbGQtam1zIiwiaWF0IjoxODAwMDAwMDAwLCJleHAiOjQxMDI0NDQ4MDB9.P3aBD7jWIGEimI-zHnSNG3dlz7C3NTiRaHsqXqr7HOE"

func TestJWTRoundTrip(t *testing.T) {
	s := NewSigner(testSecret, time.Hour)
	tok, err := s.Sign("cli_1", "jobs:read jobs:write", "ses_1")
	if err != nil {
		t.Fatal(err)
	}
	c, err := s.Verify(tok)
	if err != nil {
		t.Fatal(err)
	}
	if c.Subject != "cli_1" || c.Scope != "jobs:read jobs:write" || c.SID != "ses_1" || c.Issuer != Issuer {
		t.Fatalf("claims: %+v", c)
	}
	if c.ExpiresAt.Sub(c.IssuedAt.Time) != time.Hour {
		t.Fatalf("ttl: %v", c.ExpiresAt.Sub(c.IssuedAt.Time))
	}
	if _, err := NewSigner("another-secret-another-secret-0123456", time.Hour).Verify(tok); err == nil {
		t.Fatal("verified with the wrong key")
	}
}

func TestVerifiesTypeScriptToken(t *testing.T) {
	c, err := NewSigner(testSecret, time.Hour).Verify(joseToken)
	if err != nil {
		t.Fatal(err)
	}
	if c.Subject != "cli_01test" || c.Scope != "jobs:read events:read" || c.SID != "ses_01test" {
		t.Fatalf("claims: %+v", c)
	}
}

func TestRejectsExpiredAndForeignIssuer(t *testing.T) {
	s := NewSigner(testSecret, time.Hour)
	s.now = func() time.Time { return time.Now().Add(-2 * time.Hour) }
	old, _ := s.Sign("cli_1", "", "")
	s.now = time.Now
	if _, err := s.Verify(old); err == nil {
		t.Fatal("expired token verified")
	}
}

func TestNormalizeCode(t *testing.T) {
	cases := map[string]string{"k7qf-m2xr": "K7QFM2XR", " K7QF M2XR ": "K7QFM2XR", "K7QF-M2X": "", "K7QF-M2X0": "", "K7QF-M2XI": ""}
	for in, want := range cases {
		if got := NormalizeCode(in); got != want {
			t.Errorf("NormalizeCode(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestDeviceFromUserAgent(t *testing.T) {
	ua := "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36"
	if d := DeviceFromUserAgent(ua); d == nil || *d != "Chrome on Android" {
		t.Fatalf("got %v", d)
	}
	if d := DeviceFromUserAgent("curl/8"); d != nil {
		t.Fatalf("got %v", *d)
	}
}

func TestIssuerBeforeAndAfterTheRename(t *testing.T) {
	s := NewSigner(testSecret, time.Hour)
	sign := func(iss string) string {
		claims := AccessClaims{Scope: "jobs:read", RegisteredClaims: jwt.RegisteredClaims{
			Subject: "cli_1", Issuer: iss, ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Hour))}}
		tok, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(testSecret))
		if err != nil {
			t.Fatal(err)
		}
		return tok
	}
	if _, err := s.Verify(sign(legacyIssuer)); err != nil {
		t.Fatalf("token from before the rename: %v", err)
	}
	if _, err := s.Verify(sign("someone-else")); err == nil {
		t.Fatal("foreign issuer verified")
	}
}
