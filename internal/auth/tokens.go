package auth

import (
	"errors"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// Issuer is the `iss` of every access token.
const Issuer = "fieldline"

// legacyIssuer is the `iss` of tokens issued before the rename. They are still accepted until they expire.
const legacyIssuer = "field-jms"

// AccessClaims are the claims of an access token (src/auth/plugin.ts): sub = client id, scope = granted scopes
// separated by spaces, sid = the sign-in session for tokens issued from one.
type AccessClaims struct {
	Scope string `json:"scope"`
	SID   string `json:"sid,omitempty"`
	jwt.RegisteredClaims
}

// Signer signs and verifies HS256 access tokens with FIELDLINE_TOKEN_SECRET.
type Signer struct {
	key []byte
	ttl time.Duration
	now func() time.Time
}

// NewSigner makes a signer; ttl is FIELDLINE_TOKEN_TTL_SECONDS.
func NewSigner(secret string, ttl time.Duration) *Signer {
	return &Signer{key: []byte(secret), ttl: ttl, now: time.Now}
}

// Sign issues an access token.
func (s *Signer) Sign(clientID string, scope, sid string) (string, error) {
	now := s.now()
	claims := AccessClaims{Scope: scope, SID: sid, RegisteredClaims: jwt.RegisteredClaims{
		Subject:   clientID,
		Issuer:    Issuer,
		IssuedAt:  jwt.NewNumericDate(time.Unix(now.Unix(), 0)),
		ExpiresAt: jwt.NewNumericDate(time.Unix(now.Unix()+int64(s.ttl/time.Second), 0)),
	}}
	t := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	t.Header = map[string]any{"alg": "HS256"} // like jose: no `typ`
	return t.SignedString(s.key)
}

// Verify checks signature, algorithm, issuer and expiry.
func (s *Signer) Verify(token string) (*AccessClaims, error) {
	var c AccessClaims
	_, err := jwt.ParseWithClaims(token, &c, func(*jwt.Token) (any, error) { return s.key, nil },
		jwt.WithValidMethods([]string{"HS256"}), jwt.WithTimeFunc(s.now), jwt.WithExpirationRequired())
	if err != nil {
		return nil, err
	}
	if c.Issuer != Issuer && c.Issuer != legacyIssuer {
		return nil, errors.New("token has the wrong issuer")
	}
	if c.Subject == "" {
		return nil, errors.New("token has no subject")
	}
	return &c, nil
}
