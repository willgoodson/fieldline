package secrets

import "testing"

// Hashed by the TypeScript server's hashSecret (src/lib/secrets.ts).
const tsHash = "scrypt$iif4Bk4lFQdJwfHnR7U1Ug$Q8I6u7qTYG92yvds_vBZttRWD-O6_U7Qak-MI5YYo10"

func TestVerifyTypeScriptHash(t *testing.T) {
	if !Verify("correct horse battery staple", tsHash) {
		t.Fatal("secret hashed by the TypeScript server did not verify")
	}
	if Verify("wrong", tsHash) {
		t.Fatal("wrong secret verified")
	}
	for _, bad := range []string{"", "scrypt$$", "bcrypt$a$b", "scrypt$!!$!!"} {
		if Verify("x", bad) {
			t.Fatalf("malformed hash %q verified", bad)
		}
	}
}

func TestHashRoundTrip(t *testing.T) {
	h, err := Hash("s3cret")
	if err != nil {
		t.Fatal(err)
	}
	if !Verify("s3cret", h) || Verify("other", h) {
		t.Fatalf("round trip failed for %s", h)
	}
}

func TestDigests(t *testing.T) {
	if got := SHA256Hex("abc"); got != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
		t.Fatal(got)
	}
	if got := HmacSHA256Hex("key", "The quick brown fox jumps over the lazy dog"); got != "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8" {
		t.Fatal(got)
	}
}
