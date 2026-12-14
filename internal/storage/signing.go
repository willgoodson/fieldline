package storage

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// URLTTL is how long the server's own upload and download URLs work.
const URLTTL = 15 * time.Minute

// Claims is what a signed URL grants: one upload of a known size and type to one key, or one download of one key.
type Claims struct {
	Purpose string `json:"p"` // "upload" or "download"
	Backend string `json:"b"`
	Key     string `json:"k"`
	Type    string `json:"t"`
	Size    int64  `json:"s,omitempty"`
	Name    string `json:"n,omitempty"`
	Exp     int64  `json:"e"`
}

var b64 = base64.RawURLEncoding

// Sign makes the token of a signed URL.
func (m *Manager) Sign(c Claims, ttl time.Duration) (string, time.Time) {
	exp := time.Now().Add(ttl)
	c.Exp = exp.Unix()
	payload, _ := json.Marshal(c)
	mac := hmac.New(sha256.New, m.signKey)
	mac.Write(payload)
	return b64.EncodeToString(payload) + "." + b64.EncodeToString(mac.Sum(nil)), exp
}

// Errors from Verify.
var (
	ErrBadToken     = errors.New("invalid link")
	ErrExpiredToken = errors.New("link expired")
)

// Verify checks a token's signature, purpose and expiry.
func (m *Manager) Verify(token, purpose string) (*Claims, error) {
	p, sig, ok := strings.Cut(token, ".")
	if !ok {
		return nil, ErrBadToken
	}
	payload, err1 := b64.DecodeString(p)
	want, err2 := b64.DecodeString(sig)
	if err1 != nil || err2 != nil {
		return nil, ErrBadToken
	}
	mac := hmac.New(sha256.New, m.signKey)
	mac.Write(payload)
	if !hmac.Equal(mac.Sum(nil), want) {
		return nil, ErrBadToken
	}
	var c Claims
	if err := json.Unmarshal(payload, &c); err != nil || c.Purpose != purpose {
		return nil, ErrBadToken
	}
	if time.Now().Unix() > c.Exp {
		return nil, ErrExpiredToken
	}
	return &c, nil
}

// UploadURL is the server's own upload URL for a pending attachment.
func (m *Manager) UploadURL(c Claims) (string, time.Time) {
	c.Purpose = "upload"
	t, exp := m.Sign(c, URLTTL)
	return m.publicURL + "/storage/upload/" + t, exp
}

// DownloadURL is a short-lived URL that serves one stored file without a bearer token (so <img src> works).
func (m *Manager) DownloadURL(c Claims) string {
	c.Purpose = "download"
	t, _ := m.Sign(c, URLTTL)
	return m.publicURL + "/storage/download/" + t
}
