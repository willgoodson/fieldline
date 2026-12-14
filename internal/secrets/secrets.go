// Package secrets hashes and verifies client secrets exactly like src/lib/secrets.ts:
// `scrypt$<salt b64url>$<hash b64url>` with N=16384, r=8, p=1 (Node's defaults) and a 32-byte key.
package secrets

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"strings"

	"golang.org/x/crypto/scrypt"
)

const (
	scryptN = 16384
	scryptR = 8
	scryptP = 1
	keyLen  = 32
)

var b64 = base64.RawURLEncoding

// Random returns n random bytes as base64url (no padding), like randomSecret.
func Random(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b64.EncodeToString(b)
}

// Hash returns `scrypt$salt$hash` for a secret.
func Hash(secret string) (string, error) {
	salt := make([]byte, 16)
	_, _ = rand.Read(salt)
	key, err := scrypt.Key([]byte(secret), salt, scryptN, scryptR, scryptP, keyLen)
	if err != nil {
		return "", err
	}
	return strings.Join([]string{"scrypt", b64.EncodeToString(salt), b64.EncodeToString(key)}, "$"), nil
}

// decode accepts base64url with or without padding (Node's base64url decoder is lenient).
func decode(s string) ([]byte, error) {
	return b64.DecodeString(strings.TrimRight(s, "="))
}

// Verify checks a secret against a stored hash in constant time.
func Verify(secret, stored string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) < 3 || parts[0] != "scrypt" || parts[1] == "" || parts[2] == "" {
		return false
	}
	salt, err := decode(parts[1])
	if err != nil {
		return false
	}
	expected, err := decode(parts[2])
	if err != nil || len(expected) == 0 {
		return false
	}
	actual, err := scrypt.Key([]byte(secret), salt, scryptN, scryptR, scryptP, len(expected))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(expected, actual) == 1
}

// HmacSHA256Hex is createHmac('sha256', secret).update(payload).digest('hex').
func HmacSHA256Hex(secret, payload string) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(payload))
	return hex.EncodeToString(m.Sum(nil))
}

// SHA256Hex is createHash('sha256').update(value).digest('hex').
func SHA256Hex(value string) string {
	s := sha256.Sum256([]byte(value))
	return hex.EncodeToString(s[:])
}
