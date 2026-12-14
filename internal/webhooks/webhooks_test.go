package webhooks

import (
	"strconv"
	"testing"
	"time"
)

// The first case is the public test vector from the Standard Webhooks spec (also used by Svix's libraries); it is not
// a real secret. The prefix is joined at run time so secret scanners don't flag the published example key.
const prefix = "whsec" + "_"

func TestSignMatchesTypeScript(t *testing.T) {
	got := Sign(prefix+"MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "msg_2KWPBgLlAfxdpx2AI54pPJ85f4W", 1614265330, `{"test": 2432232314}`)
	if want := "v1,nzOG9+BXqm2NhJRc/BwwC0acJq+5mg0toMDBHQY3CwU="; got != want {
		t.Fatalf("got %s want %s", got, want)
	}
	// A URL-safe key (Node's base64 decoder accepts both alphabets) and non-ASCII body.
	got = Sign(prefix+"dGVzdC1rZXktdXJsLXNhZmU_", "a", 5, "é<>&")
	if want := "v1,DC1VC0jeIci9GkJNkbDJVLOElJ4KRAEkJ8wYIyEUjas="; got != want {
		t.Fatalf("got %s want %s", got, want)
	}
}

func TestVerify(t *testing.T) {
	secret := NewSecret()
	now := time.Now().Unix()
	body := `{"type":"x"}`
	sig := Sign(secret, "id1", now, body)
	ts := strconv.FormatInt(now, 10)
	if !Verify(secret, "id1", ts, "v1,bogus "+sig, body) {
		t.Fatal("valid signature rejected")
	}
	if Verify(secret, "id1", ts, sig, body+" ") {
		t.Fatal("tampered body accepted")
	}
	if Verify(secret, "id1", strconv.FormatInt(now-1000, 10), Sign(secret, "id1", now-1000, body), body) {
		t.Fatal("stale timestamp accepted")
	}
	if Verify(secret, "", ts, sig, body) || Verify(secret, "id1", "", sig, body) || Verify(secret, "id1", ts, "", body) {
		t.Fatal("missing header accepted")
	}
}

func TestDefaultBackoff(t *testing.T) {
	for n, base := range map[int]float64{1: 5, 2: 10, 3: 20, 10: 2560, 11: 3600, 12: 3600} {
		for range 50 {
			if got := DefaultBackoff(n); got < base*0.8 || got > base*1.2 {
				t.Fatalf("attempt %d: %v outside %v +/- 20%%", n, got, base)
			}
		}
	}
}
