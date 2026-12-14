// Package webhooks is outbound webhooks (src/webhooks): subscriptions, signed deliveries following the Standard
// Webhooks spec, the outbox relay and delivery workers, the test send and the delivery history.
package webhooks

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"strconv"
	"strings"
	"time"
)

// NewSecret is a signing secret of the form `whsec_<base64 key>`.
func NewSecret() string {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	return "whsec_" + base64.StdEncoding.EncodeToString(b)
}

// keyOf decodes the key the way Node's Buffer.from(s, 'base64') does: either alphabet, padding optional, stops at
// the first character that is not base64.
func keyOf(secret string) []byte {
	s := strings.TrimPrefix(secret, "whsec_")
	s = strings.NewReplacer("-", "+", "_", "/").Replace(s)
	end := 0
	for end < len(s) {
		c := s[end]
		if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '+' || c == '/' {
			end++
			continue
		}
		break
	}
	s = s[:end]
	if len(s)%4 == 1 {
		s = s[:len(s)-1]
	}
	b, err := base64.RawStdEncoding.DecodeString(s)
	if err != nil {
		return nil
	}
	return b
}

// Sign is `v1,<base64 HMAC-SHA256 of "id.timestamp.body">`.
func Sign(secret, id string, timestamp int64, body string) string {
	return signText(secret, id, strconv.FormatInt(timestamp, 10), body)
}

func signText(secret, id, timestamp, body string) string {
	m := hmac.New(sha256.New, keyOf(secret))
	m.Write([]byte(id + "." + timestamp + "." + body))
	return "v1," + base64.StdEncoding.EncodeToString(m.Sum(nil))
}

// Verify is receiver-side verification (used for inbound integrations). Headers are the webhook-* values; tolerance
// is 300 seconds.
func Verify(secret, id, timestamp, signatures, body string) bool {
	if id == "" || signatures == "" {
		return false
	}
	ts, err := strconv.ParseFloat(strings.TrimSpace(timestamp), 64)
	if err != nil || ts != ts {
		return false
	}
	now := float64(time.Now().UnixMilli()) / 1000
	if d := now - ts; d > 300 || d < -300 {
		return false
	}
	expected := signText(secret, id, strconv.FormatFloat(ts, 'f', -1, 64), body)
	for _, s := range strings.Split(signatures, " ") {
		if len(s) == len(expected) && hmac.Equal([]byte(s), []byte(expected)) {
			return true
		}
	}
	return false
}
