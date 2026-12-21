package webhooks

// Secret credentials for outbound HTTP: what a receiver's API wants to see before it accepts a delivery (a bearer
// token, a user and password, an API key header, or a key it reads from the body). They belong to a subscription or
// action target, are stored sealed (AES-GCM, like the SMTP password) and are write-only in the API: reads show the
// type, the header they go in and at most the last 4 characters. They never appear in previews, test-send payloads,
// delivery errors or logs.

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/secrets"
	"github.com/willgoodson/fieldline/internal/transforms"
)

// Auth types.
const (
	AuthBearer = "bearer" // Authorization: Bearer <token>
	AuthBasic  = "basic"  // Authorization: Basic base64(username:password)
	AuthHeader = "header" // <name>: [<prefix> ]<value>, e.g. Authorization: GenieKey <key>, or X-Api-Key: <key>
	AuthSecret = "secret" // no header: the template reads it as {{ secret }} (PagerDuty's routing_key)
)

// Mask stands in for a secret wherever a payload or header is shown.
const Mask = "••••••"

// Auth is a destination's credential as given and as sealed. Only the fields of its type are used.
type Auth struct {
	Type     string `json:"type"`
	Token    string `json:"token,omitempty"`
	Username string `json:"username,omitempty"`
	Password string `json:"password,omitempty"`
	Name     string `json:"name,omitempty"`
	Prefix   string `json:"prefix,omitempty"`
	Value    string `json:"value,omitempty"`
}

// AuthView is what the API shows of a saved credential: never the secret, at most its last 4 characters.
type AuthView struct {
	Type          string  `json:"type"`
	Name          *string `json:"name"`          // the header (bearer and basic: Authorization; secret: none)
	Prefix        *string `json:"prefix"`        // the word before the value (Bearer, Basic, GenieKey)
	Last4         *string `json:"last4"`         // the secret's last 4 characters, when it is long enough to keep the rest safe
	UsernameLast4 *string `json:"usernameLast4"` // basic: the same for the user name
}

var (
	authKeyMu sync.RWMutex
	authKey   []byte
)

// ConfigureAuth sets the key credentials are sealed with (from the server's token secret).
func ConfigureAuth(tokenSecret string) {
	authKeyMu.Lock()
	authKey = secrets.DeriveKey(tokenSecret, "fieldline/webhook-auth/v1")
	signKey = secrets.DeriveKey(tokenSecret, "fieldline/webhook-signing/v1")
	authKeyMu.Unlock()
}

// signKey seals the HMAC signing secrets of subscriptions (set by ConfigureAuth, like authKey).
var signKey []byte

// SealSigningSecret encrypts a subscription's signing secret for the database.
func SealSigningSecret(plain string) (string, error) {
	authKeyMu.RLock()
	defer authKeyMu.RUnlock()
	return secrets.Seal(signKey, plain)
}

// OpenSigningSecret returns the usable signing secret of a stored value (a plain one from an older version is
// returned as is). It fails when the server's token secret changed since the secret was sealed.
func OpenSigningSecret(stored string) (string, error) {
	authKeyMu.RLock()
	defer authKeyMu.RUnlock()
	v, err := secrets.Unseal(signKey, stored)
	if err != nil {
		return "", errors.New("the signing secret cannot be decrypted (the server's token secret changed); recreate the webhook")
	}
	return v, nil
}

// SealPlainSigningSecrets seals signing secrets stored in plain text by older versions. Run at start; idempotent, and
// safe with several servers starting at once (a row only changes while it still holds the value that was read).
func SealPlainSigningSecrets(ctx context.Context, pool db.Querier, log *slog.Logger) {
	rows, err := pool.Query(ctx, `SELECT id, secret FROM webhook_subscriptions WHERE secret NOT LIKE 'enc:v1:%'`)
	if err != nil {
		if log != nil {
			log.Error("credentials: reading signing secrets failed", "err", err)
		}
		return
	}
	type plain struct{ id, secret string }
	var todo []plain
	for rows.Next() {
		var p plain
		if rows.Scan(&p.id, &p.secret) == nil {
			todo = append(todo, p)
		}
	}
	rows.Close()
	for _, p := range todo {
		sealed, err := SealSigningSecret(p.secret)
		if err == nil {
			_, err = pool.Exec(ctx, `UPDATE webhook_subscriptions SET secret = $3 WHERE id = $1 AND secret = $2 AND secret NOT LIKE 'enc:v1:%'`, p.id, p.secret, sealed)
		}
		if log != nil {
			if err != nil {
				log.Error("credentials: sealing a signing secret failed", "subscriptionId", p.id, "err", err)
			} else {
				log.Info("credentials: sealed a plain-text signing secret", "subscriptionId", p.id)
			}
		}
	}
}

func sealKey() []byte {
	authKeyMu.RLock()
	defer authKeyMu.RUnlock()
	return authKey
}

func bad(msg string) error { return httpx.BadRequest("invalid_auth", msg) }

func validHeaderName(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("!#$%&'*+-.^_`|~", r)) {
			return false
		}
	}
	return true
}

func validHeaderValue(s string) bool {
	for _, r := range s {
		if r < 0x20 && r != '\t' || r == 0x7f {
			return false
		}
	}
	return utf8.ValidString(s)
}

// Check validates a credential being saved and trims what is not secret.
func (a *Auth) Check() error {
	a.Name, a.Prefix = strings.TrimSpace(a.Name), strings.TrimSpace(a.Prefix)
	need := func(v, what string) error {
		if v == "" {
			return bad(what + " is required")
		}
		if !validHeaderValue(v) {
			return bad(what + " cannot hold line breaks or control characters")
		}
		return nil
	}
	switch a.Type {
	case AuthBearer:
		*a = Auth{Type: a.Type, Token: a.Token}
		return need(a.Token, "auth.token")
	case AuthBasic:
		*a = Auth{Type: a.Type, Username: a.Username, Password: a.Password}
		if strings.Contains(a.Username, ":") {
			return bad("auth.username cannot contain a colon (HTTP Basic uses it to separate the password)")
		}
		if err := need(a.Username, "auth.username"); err != nil {
			return err
		}
		return need(a.Password, "auth.password")
	case AuthHeader:
		*a = Auth{Type: a.Type, Name: a.Name, Prefix: a.Prefix, Value: a.Value}
		if !validHeaderName(a.Name) {
			return bad("auth.name must be an HTTP header name, like Authorization or X-Api-Key")
		}
		k := strings.ToLower(a.Name)
		if k == "content-type" || transforms.ReservedHeader(a.Name) != "" && k != "authorization" && k != "proxy-authorization" {
			return bad(fmt.Sprintf("auth.name: header %s is set by Fieldline and cannot hold a credential", a.Name))
		}
		if strings.ContainsAny(a.Prefix, " \t\r\n") {
			return bad("auth.prefix is one word, like GenieKey or Token")
		}
		return need(a.Value, "auth.value")
	case AuthSecret:
		*a = Auth{Type: a.Type, Value: a.Value}
		return need(a.Value, "auth.value")
	}
	return bad("auth.type must be bearer, basic, header or secret")
}

// Secret is the main secret: what {{ secret }} reads in a template.
func (a *Auth) Secret() string {
	if a == nil {
		return ""
	}
	switch a.Type {
	case AuthBearer:
		return a.Token
	case AuthBasic:
		return a.Password
	}
	return a.Value
}

// Headers are the HTTP headers the credential adds to a request.
func (a *Auth) Headers() map[string]string {
	if a == nil {
		return nil
	}
	switch a.Type {
	case AuthBearer:
		return map[string]string{"Authorization": "Bearer " + a.Token}
	case AuthBasic:
		return map[string]string{"Authorization": "Basic " + base64.StdEncoding.EncodeToString([]byte(a.Username+":"+a.Password))}
	case AuthHeader:
		v := a.Value
		if a.Prefix != "" {
			v = a.Prefix + " " + v
		}
		return map[string]string{a.Name: v}
	}
	return nil
}

func last4(s string) *string {
	// Showing 4 characters of a short secret gives away too much of it.
	if r := []rune(s); len(r) >= 12 {
		v := string(r[len(r)-4:])
		return &v
	}
	return nil
}

func ptr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// View is what the API shows.
func (a *Auth) View() AuthView {
	v := AuthView{Type: a.Type, Last4: last4(a.Secret())}
	switch a.Type {
	case AuthBearer:
		v.Name, v.Prefix = ptr("Authorization"), ptr("Bearer")
	case AuthBasic:
		v.Name, v.Prefix, v.UsernameLast4 = ptr("Authorization"), ptr("Basic"), last4(a.Username)
	case AuthHeader:
		v.Name, v.Prefix = ptr(a.Name), ptr(a.Prefix)
	}
	return v
}

// MaskedHeaders are the headers a credential of this shape adds, with the secret masked: for previews.
func MaskedHeaders(v *AuthView) map[string]string {
	if v == nil || v.Name == nil || *v.Name == "" {
		return nil
	}
	val := Mask
	if v.Last4 != nil {
		val = "••••" + *v.Last4
	}
	if v.Prefix != nil && *v.Prefix != "" {
		val = *v.Prefix + " " + val
	}
	return map[string]string{*v.Name: val}
}

// MaskedSecret is what {{ secret }} shows in a preview or a test send's payload.
func MaskedSecret(a *Auth) string {
	if a == nil {
		return ""
	}
	if l := last4(a.Secret()); l != nil {
		return "••••" + *l
	}
	return Mask
}

// Scrub removes the credential from a text that may echo it, such as a receiver's error answer.
func (a *Auth) Scrub(s string) string {
	if a == nil || s == "" {
		return s
	}
	var olds []string
	for _, v := range []string{a.Token, a.Password, a.Value} {
		if len(v) >= 4 {
			olds = append(olds, v)
		}
	}
	if a.Type == AuthBasic {
		olds = append(olds, base64.StdEncoding.EncodeToString([]byte(a.Username+":"+a.Password)))
	}
	for _, o := range olds {
		s = strings.ReplaceAll(s, o, Mask)
	}
	return s
}

// Seal encrypts a credential for storage, with the view stored beside it.
func (a *Auth) Seal() (sealed string, view []byte, err error) {
	b, err := json.Marshal(a)
	if err != nil {
		return "", nil, err
	}
	if sealed, err = secrets.Seal(sealKey(), string(b)); err != nil {
		return "", nil, err
	}
	view, err = json.Marshal(a.View())
	return sealed, view, err
}

// OpenAuth decrypts a stored credential; nil when there is none.
func OpenAuth(sealed *string) (*Auth, error) {
	if sealed == nil || *sealed == "" {
		return nil, nil
	}
	plain, err := secrets.Unseal(sealKey(), *sealed)
	if err != nil {
		return nil, fmt.Errorf("credentials: %w", err)
	}
	var a Auth
	if err := json.Unmarshal([]byte(plain), &a); err != nil {
		return nil, fmt.Errorf("credentials: %w", err)
	}
	return &a, nil
}

// AuthChange is an `auth` member of a create or update body: absent keeps the saved credential, null removes it, an
// object replaces it.
type AuthChange struct {
	Set  bool  // the member was given
	Auth *Auth // nil: remove
}

// ReadAuthChange reads the `auth` member of a request body and checks it against the destination.
func ReadAuthChange(body map[string]any, destination string) (AuthChange, error) {
	raw, ok := body["auth"]
	if !ok {
		return AuthChange{}, nil
	}
	if raw == nil {
		return AuthChange{Set: true}, nil
	}
	b, err := json.Marshal(raw)
	if err != nil {
		return AuthChange{}, err
	}
	var a Auth
	if err := json.Unmarshal(b, &a); err != nil {
		return AuthChange{}, bad("auth must be an object like {\"type\": \"bearer\", \"token\": \"…\"}")
	}
	if err := a.Check(); err != nil {
		return AuthChange{}, err
	}
	if strings.HasPrefix(strings.ToLower(destination), "mailto:") {
		return AuthChange{}, bad("email (mailto:) destinations take no credentials")
	}
	return AuthChange{Set: true, Auth: &a}, nil
}

// Columns are the SQL values for an AuthChange: the view (jsonb) and the sealed credential, both null to remove.
func (c AuthChange) Columns() (view, sealed any, err error) {
	if c.Auth == nil {
		return nil, nil, nil
	}
	s, v, err := c.Auth.Seal()
	if err != nil {
		return nil, nil, err
	}
	return string(v), s, nil
}

// MovePlainAuthHeaders seals Authorization headers that older templates kept in plain text (config.headers), so
// those webhooks keep working now that the template refuses them. Run at start; it finds nothing the second time.
func MovePlainAuthHeaders(ctx context.Context, pool db.Querier, log *slog.Logger) {
	rows, err := pool.Query(ctx, `SELECT id, transform_config FROM webhook_subscriptions WHERE auth_sealed IS NULL AND transform_config ? 'headers'`)
	if err != nil {
		if log != nil {
			log.Error("credentials: reading templates failed", "err", err)
		}
		return
	}
	type found struct {
		id  string
		cfg map[string]any
		a   Auth
	}
	var todo []found
	for rows.Next() {
		var f found
		var raw []byte
		if rows.Scan(&f.id, &raw) != nil || json.Unmarshal(raw, &f.cfg) != nil {
			continue
		}
		h, _ := f.cfg["headers"].(map[string]any)
		for k, v := range h {
			lk := strings.ToLower(k)
			s, isText := v.(string)
			if lk != "authorization" && lk != "proxy-authorization" || !isText || strings.Contains(s, "{{") {
				continue
			}
			f.a = Auth{Type: AuthHeader, Name: k, Value: s}
			if lk == "authorization" {
				if p, rest, ok := strings.Cut(s, " "); ok && !strings.Contains(p, "=") {
					f.a.Prefix, f.a.Value = p, strings.TrimSpace(rest)
					if strings.EqualFold(p, "bearer") {
						f.a = Auth{Type: AuthBearer, Token: f.a.Value}
					}
				}
			}
			delete(h, k)
			todo = append(todo, f)
			break
		}
	}
	rows.Close()
	for _, f := range todo {
		if f.a.Check() != nil {
			continue
		}
		view, sealed, err := AuthChange{Set: true, Auth: &f.a}.Columns()
		if err == nil {
			cfg, _ := json.Marshal(f.cfg)
			_, err = pool.Exec(ctx, `UPDATE webhook_subscriptions SET transform_config = $2, auth = $3, auth_sealed = $4 WHERE id = $1 AND auth_sealed IS NULL`,
				f.id, string(cfg), view, sealed)
		}
		if log != nil {
			if err != nil {
				log.Error("credentials: moving a plain Authorization header failed", "subscriptionId", f.id, "err", err)
			} else {
				log.Info("credentials: moved a plain-text Authorization header into sealed credentials", "subscriptionId", f.id)
			}
		}
	}
}
