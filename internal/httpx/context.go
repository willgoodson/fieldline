package httpx

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
)

// Principal is the authenticated caller (src/auth/principal.ts). Its JSON is the GET /me body.
type Principal struct {
	ClientID    string   `json:"clientId"`
	Name        string   `json:"name"`
	Role        string   `json:"role"`
	Scopes      []string `json:"scopes"`
	OrgID       *string  `json:"orgId"`
	Departments []string `json:"departments"`
}

// HasScope reports whether the principal was granted scope.
func (p *Principal) HasScope(scope string) bool { return slices.Contains(p.Scopes, scope) }

// Actor is how a principal is recorded on events (actorOf).
func (p *Principal) Actor() Actor { return Actor{ClientID: p.ClientID, Name: p.Name, Role: p.Role} }

// OrgScope is the org a contractor is confined to, or nil for everyone else (orgScope).
func (p *Principal) OrgScope() *string {
	if p.Role == "contractor" {
		return p.OrgID
	}
	return nil
}

// Actor is who did something, as stored in events.actor.
type Actor struct {
	ClientID string `json:"clientId"`
	Name     string `json:"name"`
	Role     string `json:"role"`
}

type ctxKey int

const (
	keyRequestID ctxKey = iota
	keyPrincipal
	keySession
	keyInput
)

// RequestID is the request's id (the x-request-id header if the client sent one of at most 100 characters).
func RequestID(r *http.Request) string {
	s, _ := r.Context().Value(keyRequestID).(string)
	return s
}

// PrincipalOf is the authenticated caller, or nil. Behind a Route with Auth or Scopes it is never nil.
func PrincipalOf(r *http.Request) *Principal {
	p, _ := r.Context().Value(keyPrincipal).(*Principal)
	return p
}

// SessionID is the sign-in session (device) the access token was issued from, or "".
func SessionID(r *http.Request) string {
	s, _ := r.Context().Value(keySession).(string)
	return s
}

func withValue(r *http.Request, k ctxKey, v any) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), k, v))
}

// Input is the request after validation: Ajv-style coerced and defaulted values.
type Input struct {
	// Body is the parsed body (map[string]any, []any, scalar or nil). For Raw routes it is nil; read RawBody.
	Body any
	// BodyPresent is false when the request had no body at all (Fastify's `req.body === undefined`).
	BodyPresent bool
	RawBody     []byte
	// Query holds coerced query values (strings, float64 numbers, bools or []any) with schema defaults applied.
	Query map[string]any
	// Params holds coerced path parameters.
	Params map[string]any
}

// InputOf returns the validated input (never nil inside a Route handler).
func InputOf(r *http.Request) *Input {
	in, _ := r.Context().Value(keyInput).(*Input)
	if in == nil {
		return &Input{Query: map[string]any{}, Params: map[string]any{}}
	}
	return in
}

// Bind decodes the validated body into dst (a struct with json tags). Coercion has already happened, so
// `{"limit":"5"}` against an integer schema arrives as 5.
func Bind(r *http.Request, dst any) error {
	b, err := json.Marshal(InputOf(r).Body)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, dst)
}

// BindQuery decodes the validated query string into dst.
func BindQuery(r *http.Request, dst any) error {
	b, err := json.Marshal(InputOf(r).Query)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, dst)
}

// BodyMap is the validated body as an object, for handlers that need key presence (`'orgId' in patch`).
func BodyMap(r *http.Request) map[string]any {
	m, _ := InputOf(r).Body.(map[string]any)
	return m
}
