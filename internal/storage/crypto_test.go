package storage

import (
	"strings"
	"testing"
	"time"
)

func TestSealRoundTrip(t *testing.T) {
	key := deriveKey("a-token-secret-that-is-long-enough-123", "test")
	s, err := seal(key, "hunter2")
	if err != nil || !strings.HasPrefix(s, "enc:v1:") || strings.Contains(s, "hunter2") {
		t.Fatalf("seal = %q, %v", s, err)
	}
	if got, err := unseal(key, s); err != nil || got != "hunter2" {
		t.Fatalf("unseal = %q, %v", got, err)
	}
	if _, err := unseal(deriveKey("another-secret-another-secret-12345", "test"), s); err == nil {
		t.Fatal("decrypted with the wrong key")
	}
}

func TestSignedURLs(t *testing.T) {
	m := &Manager{signKey: deriveKey("a-token-secret-that-is-long-enough-123", "url")}
	tok, _ := m.Sign(Claims{Purpose: "download", Backend: Local, Key: "k", Type: "text/plain"}, time.Minute)
	if c, err := m.Verify(tok, "download"); err != nil || c.Key != "k" {
		t.Fatalf("verify = %v, %v", c, err)
	}
	if _, err := m.Verify(tok, "upload"); err == nil {
		t.Fatal("a download link worked as an upload link")
	}
	if _, err := m.Verify(tok[:len(tok)-2]+"xx", "download"); err == nil {
		t.Fatal("tampered token accepted")
	}
	old, _ := m.Sign(Claims{Purpose: "download"}, -time.Minute)
	if _, err := m.Verify(old, "download"); err != ErrExpiredToken {
		t.Fatalf("expired token = %v", err)
	}
}
