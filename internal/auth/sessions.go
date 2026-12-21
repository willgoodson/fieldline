package auth

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"math"
	"math/big"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/secrets"
)

// Person sign-in sessions: refresh tokens per device, and one-time sign-in codes an admin hands out
// (src/auth/sessions.ts). A session is a family of refresh tokens. Each refresh rotates the token; presenting a
// replaced token again means it was copied, so the whole family is revoked. Access tokens issued from a session
// carry its id (`sid`), and authentication checks the session is still live.

// SignInCodeGrant is the grant_type for redeeming a sign-in code.
const SignInCodeGrant = "urn:fieldline:sign-in-code"

// legacySignInCodeGrant is the grant_type from before the rename; still accepted so installed field apps keep working.
const legacySignInCodeGrant = "urn:field-jms:sign-in-code"

const (
	codeAlphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ" // no 0/O, 1/I/L
	codeTTLHours = 24
	// CodeMaxAttempts locks a code after this many wrong tries.
	CodeMaxAttempts = 5
	// A refresh retried with the previous token this soon after rotating is not theft.
	rotationGraceSeconds = 30
	// CodeGrantLimit is code attempts per IP address per 15 minutes.
	CodeGrantLimit = 30
	// RefreshGrantLimit is refreshes per IP address per 15 minutes.
	RefreshGrantLimit = 300
	// ClientCredentialsFailureLimit is failed client_credentials attempts per IP address per 15 minutes. Once it is
	// reached, every client_credentials attempt from that address is refused until the window ends.
	ClientCredentialsFailureLimit = 30
)

var codeStrip = regexp.MustCompile(`[\s-]`)

// NormalizeCode upper-cases and drops spaces and dashes; "" unless 8 characters from the alphabet remain.
func NormalizeCode(raw string) string {
	c := codeStrip.ReplaceAllString(strings.ToUpper(raw), "")
	if len([]rune(c)) != 8 {
		return ""
	}
	for _, ch := range c {
		if !strings.ContainsRune(codeAlphabet, ch) {
			return ""
		}
	}
	return c
}

func formatCode(c string) string { return c[:4] + "-" + c[4:] }
func lookupHash(pepper, code string) string {
	return secrets.HmacSHA256Hex(pepper, "sign-in-code-lookup:"+code[:4])
}
func codeHash(pepper, code string) string { return secrets.HmacSHA256Hex(pepper, "sign-in-code:"+code) }

func sameHash(a, b string) bool {
	return len(a) == len(b) && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// IssuedCode is a new sign-in code (shown once).
type IssuedCode struct {
	Code      string `json:"code"`
	Link      string `json:"link"`
	ClientID  string `json:"clientId"`
	ExpiresAt string `json:"expiresAt"`
}

func randomCode() string {
	var b strings.Builder
	for range 8 {
		n, _ := rand.Int(rand.Reader, big.NewInt(int64(len(codeAlphabet))))
		b.WriteByte(codeAlphabet[n.Int64()])
	}
	return b.String()
}

// CreateSignInCode issues a one-time code for a person. Earlier unused codes stop working. nil when the client is missing.
func CreateSignInCode(ctx context.Context, pool db.TxBeginner, pepper, clientID string, actor Actor, requestID string) (*IssuedCode, error) {
	return db.InTx(ctx, pool, func(tx pgx.Tx) (*IssuedCode, error) {
		var role string
		var active bool
		err := tx.QueryRow(ctx, "SELECT role, active FROM api_clients WHERE id = $1 FOR UPDATE", clientID).Scan(&role, &active)
		if db.IsNoRows(err) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		if !active {
			return nil, httpx.Conflict("client_inactive", "This person is deactivated. Reactivate them before issuing a sign-in code.")
		}
		if !IsPerson(role) {
			return nil, httpx.BadRequest("not_a_person", "Sign-in codes are for people. Service clients sign in with their client ID and secret.")
		}
		if _, err := tx.Exec(ctx, "UPDATE sign_in_codes SET expires_at = LEAST(expires_at, now()) WHERE client_id = $1 AND used_at IS NULL", clientID); err != nil {
			return nil, err
		}
		code := ""
		for range 10 {
			code = randomCode()
			clash, err := db.Exists(ctx, tx, "SELECT 1 FROM sign_in_codes WHERE lookup_hash = $1 AND used_at IS NULL AND expires_at > now()", lookupHash(pepper, code))
			if err != nil {
				return nil, err
			}
			if !clash {
				break
			}
		}
		var createdBy *string
		if actor.ClientID != "system" {
			createdBy = &actor.ClientID
		}
		var expires time.Time
		if err := tx.QueryRow(ctx,
			`INSERT INTO sign_in_codes (id, lookup_hash, code_hash, client_id, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6)) RETURNING expires_at`,
			ids.New("sic"), lookupHash(pepper, code), codeHash(pepper, code), clientID, createdBy, codeTTLHours).Scan(&expires); err != nil {
			return nil, err
		}
		expiresAt := httpx.ISOTime(expires)
		if _, err := events.Emit(ctx, tx, events.New{Type: "sign_in_code.created", Subject: "client:" + clientID, Actor: actor, RequestID: requestID,
			Data: map[string]any{"clientId": clientID, "expiresAt": expiresAt}}); err != nil {
			return nil, err
		}
		f := formatCode(code)
		return &IssuedCode{Code: f, Link: "/signin/#code=" + f, ClientID: clientID, ExpiresAt: expiresAt}, nil
	})
}

// Code redemption failures.
const (
	CodeInvalid  = "invalid"
	CodeLocked   = "locked"
	CodeInactive = "inactive"
)

// RedeemSignInCode redeems a code once; it returns the client id, or a failure reason. A wrong code that matches a
// live code's first half counts as a failed attempt on that code.
func RedeemSignInCode(ctx context.Context, pool db.TxBeginner, pepper, raw string) (clientID, reason string, err error) {
	code := NormalizeCode(raw)
	if code == "" {
		return "", CodeInvalid, nil
	}
	type hit struct {
		id, codeHash, clientID, role string
		attempts                     int
		active                       bool
	}
	err = db.WithTx(ctx, pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx,
			`SELECT s.id, s.code_hash, s.client_id, s.attempts, c.active, c.role
         FROM sign_in_codes s JOIN api_clients c ON c.id = s.client_id
        WHERE s.lookup_hash = $1 AND s.used_at IS NULL AND s.expires_at > now()
        FOR UPDATE OF s`, lookupHash(pepper, code))
		if err != nil {
			return err
		}
		var all []hit
		for rows.Next() {
			var h hit
			if err := rows.Scan(&h.id, &h.codeHash, &h.clientID, &h.attempts, &h.active, &h.role); err != nil {
				rows.Close()
				return err
			}
			all = append(all, h)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		want := codeHash(pepper, code)
		var found *hit
		for i := range all {
			if sameHash(all[i].codeHash, want) {
				found = &all[i]
				break
			}
		}
		if found == nil {
			reason = CodeInvalid
			if len(all) > 0 {
				idList := make([]string, len(all))
				for i, h := range all {
					idList[i] = h.id
					if h.attempts+1 >= CodeMaxAttempts {
						reason = CodeLocked
					}
				}
				_, err := tx.Exec(ctx, "UPDATE sign_in_codes SET attempts = attempts + 1 WHERE id = ANY($1)", idList)
				return err
			}
			return nil
		}
		if found.attempts >= CodeMaxAttempts {
			reason = CodeLocked
			return nil
		}
		if !found.active || !IsPerson(found.role) {
			reason = CodeInactive
			return nil
		}
		if _, err := tx.Exec(ctx, "UPDATE sign_in_codes SET used_at = now() WHERE id = $1", found.id); err != nil {
			return err
		}
		clientID = found.clientID
		return nil
	})
	return clientID, reason, err
}

// NewSession is a session (a signed-in device) to start.
type NewSession struct {
	ClientID    string
	Method      string // client_credentials, sign_in_code (later: oidc)
	DeviceLabel *string
	Scope       []string // nil: no narrowing
	TTLDays     float64
	Actor       Actor
	RequestID   string
}

// IssuedRefresh is a refresh token handed out.
type IssuedRefresh struct {
	SessionID        string
	RefreshToken     string
	RefreshExpiresIn int
	Scope            []string
	ClientID         string
}

func refreshHash(token string) string { return secrets.SHA256Hex(token) }
func newRefreshToken() string         { return "rt_" + secrets.Random(32) }
func ttlSeconds(days float64) int     { return int(math.Round(days * 86400)) }

// CreateSession starts a session and returns its first refresh token.
func CreateSession(ctx context.Context, pool db.TxBeginner, s NewSession) (*IssuedRefresh, error) {
	return db.InTx(ctx, pool, func(tx pgx.Tx) (*IssuedRefresh, error) {
		familyID := ids.New("ses")
		token := newRefreshToken()
		if _, err := tx.Exec(ctx,
			`INSERT INTO auth_sessions (id, client_id, family_id, refresh_hash, device_label, auth_method, scope, expires_at)
       VALUES ($1, $2, $1, $3, $4, $5, $6, now() + make_interval(secs => $7))`,
			familyID, s.ClientID, refreshHash(token), s.DeviceLabel, s.Method, nilIfNil(s.Scope), ttlSeconds(s.TTLDays)); err != nil {
			return nil, err
		}
		if _, err := events.Emit(ctx, tx, events.New{Type: "session.created", Subject: "client:" + s.ClientID, Actor: s.Actor, RequestID: s.RequestID,
			Data: map[string]any{"clientId": s.ClientID, "sessionId": familyID, "deviceLabel": s.DeviceLabel, "method": s.Method}}); err != nil {
			return nil, err
		}
		return &IssuedRefresh{SessionID: familyID, RefreshToken: token, RefreshExpiresIn: ttlSeconds(s.TTLDays), Scope: s.Scope, ClientID: s.ClientID}, nil
	})
}

type sessionRow struct {
	id, clientID, familyID, authMethod string
	deviceLabel                        *string
	scope                              []string
	expiresAt                          time.Time
	revokedAt                          *time.Time
	replacedBy                         *string
}

const sessionColumns = "id, client_id, family_id, auth_method, device_label, scope, expires_at, revoked_at, replaced_by"

func (s *sessionRow) scan(dest ...any) []any {
	return append([]any{&s.id, &s.clientID, &s.familyID, &s.authMethod, &s.deviceLabel, &s.scope, &s.expiresAt, &s.revokedAt, &s.replacedBy}, dest...)
}

// Refresh failures.
const (
	RefreshInvalid = "invalid"
	RefreshReused  = "reused"
)

// RotateRefreshToken rotates a refresh token with sliding expiry. Presenting a replaced token revokes the whole
// session, except a retry within a few seconds whose replacement was never used.
func RotateRefreshToken(ctx context.Context, pool db.TxBeginner, token string, ttlDays float64, requestID string) (*IssuedRefresh, string, error) {
	var issued *IssuedRefresh
	var reason string
	err := db.WithTx(ctx, pool, func(tx pgx.Tx) error {
		var row sessionRow
		var active bool
		var role, name string
		err := tx.QueryRow(ctx, `SELECT s.id, s.client_id, s.family_id, s.auth_method, s.device_label, s.scope, s.expires_at, s.revoked_at, s.replaced_by,
        c.active, c.role, c.name FROM auth_sessions s JOIN api_clients c ON c.id = s.client_id
        WHERE s.refresh_hash = $1 FOR UPDATE OF s`, refreshHash(token)).Scan(row.scan(&active, &role, &name)...)
		if db.IsNoRows(err) {
			reason = RefreshInvalid
			return nil
		}
		if err != nil {
			return err
		}
		if row.revokedAt != nil {
			reason = RefreshInvalid
			return nil
		}
		actor := Actor{ClientID: row.clientID, Name: name, Role: role}
		if row.replacedBy != nil {
			var next sessionRow
			err := tx.QueryRow(ctx, `SELECT `+sessionColumns+` FROM auth_sessions WHERE id = $1 AND replaced_by IS NULL AND revoked_at IS NULL
            AND created_at > now() - make_interval(secs => $2) FOR UPDATE`, *row.replacedBy, rotationGraceSeconds).Scan(next.scan()...)
			if db.IsNoRows(err) {
				if _, err := RevokeFamily(ctx, tx, row.familyID, "refresh_token_reused", actor, requestID); err != nil {
					return err
				}
				reason = RefreshReused
				return nil
			}
			if err != nil {
				return err
			}
			row = next // retry: rotate from the unused replacement instead
		}
		now := time.Now()
		if !row.expiresAt.After(now) || !active || !IsPerson(role) {
			if row.expiresAt.After(now) {
				if _, err := RevokeFamily(ctx, tx, row.familyID, "client_inactive", AccessControlActor, requestID); err != nil {
					return err
				}
			}
			reason = RefreshInvalid
			return nil
		}
		fresh := newRefreshToken()
		freshID := ids.New("ses")
		if _, err := tx.Exec(ctx,
			`INSERT INTO auth_sessions (id, client_id, family_id, refresh_hash, device_label, auth_method, scope, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))`,
			freshID, row.clientID, row.familyID, refreshHash(fresh), row.deviceLabel, row.authMethod, nilIfNil(row.scope), ttlSeconds(ttlDays)); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "UPDATE auth_sessions SET replaced_by = $2, last_used_at = now() WHERE id = $1", row.id, freshID); err != nil {
			return err
		}
		issued = &IssuedRefresh{SessionID: row.familyID, RefreshToken: fresh, RefreshExpiresIn: ttlSeconds(ttlDays), Scope: row.scope, ClientID: row.clientID}
		return nil
	})
	return issued, reason, err
}

// RevokeFamily ends one session (device). False if it was not live.
func RevokeFamily(ctx context.Context, pool db.TxBeginner, familyID, reason string, actor Actor, requestID string) (bool, error) {
	return db.InTx(ctx, pool, func(tx pgx.Tx) (bool, error) {
		rows, err := tx.Query(ctx, `UPDATE auth_sessions SET revoked_at = now(), revoke_reason = $2
        WHERE family_id = $1 AND revoked_at IS NULL RETURNING client_id`, familyID, reason)
		if err != nil {
			return false, err
		}
		clients, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil || len(clients) == 0 {
			return false, err
		}
		_, err = events.Emit(ctx, tx, events.New{Type: "session.revoked", Subject: "client:" + clients[0], Actor: actor, RequestID: requestID,
			Data: map[string]any{"clientId": clients[0], "sessionIds": []string{familyID}, "reason": reason}})
		return err == nil, err
	})
}

// RevokeAllForClient ends every session a client has and voids their unused sign-in codes.
func RevokeAllForClient(ctx context.Context, pool db.TxBeginner, clientID, reason string, actor Actor, requestID string) (int, error) {
	return db.InTx(ctx, pool, func(tx pgx.Tx) (int, error) {
		rows, err := tx.Query(ctx, `UPDATE auth_sessions SET revoked_at = now(), revoke_reason = $2
        WHERE client_id = $1 AND revoked_at IS NULL RETURNING family_id`, clientID, reason)
		if err != nil {
			return 0, err
		}
		families, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return 0, err
		}
		if _, err := tx.Exec(ctx, "UPDATE sign_in_codes SET expires_at = LEAST(expires_at, now()) WHERE client_id = $1 AND used_at IS NULL", clientID); err != nil {
			return 0, err
		}
		seen := map[string]bool{}
		unique := []string{}
		for _, f := range families {
			if !seen[f] {
				seen[f] = true
				unique = append(unique, f)
			}
		}
		if len(unique) > 0 {
			if _, err := events.Emit(ctx, tx, events.New{Type: "session.revoked", Subject: "client:" + clientID, Actor: actor, RequestID: requestID,
				Data: map[string]any{"clientId": clientID, "sessionIds": unique, "reason": reason}}); err != nil {
				return 0, err
			}
		}
		return len(unique), nil
	})
}

// SessionView is a live session (device) as the API shows it.
type SessionView struct {
	ID          string  `json:"id"`
	ClientID    string  `json:"clientId"`
	DeviceLabel *string `json:"deviceLabel"`
	Method      string  `json:"method"`
	CreatedAt   string  `json:"createdAt"`
	LastUsedAt  string  `json:"lastUsedAt"`
	ExpiresAt   string  `json:"expiresAt"`
	Current     bool    `json:"current"`
}

// ListSessions lists a client's live sessions, most recently used first.
func ListSessions(ctx context.Context, q db.Querier, clientID, currentID string) ([]SessionView, error) {
	rows, err := q.Query(ctx,
		`SELECT s.family_id, s.client_id, s.device_label, s.auth_method, s.created_at, s.expires_at,
            (SELECT min(f.created_at) FROM auth_sessions f WHERE f.family_id = s.family_id) AS started_at
       FROM auth_sessions s
      WHERE s.client_id = $1 AND s.revoked_at IS NULL AND s.replaced_by IS NULL AND s.expires_at > now()
      ORDER BY s.created_at DESC`, clientID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SessionView{}
	for rows.Next() {
		var v SessionView
		var created, expires, started time.Time
		if err := rows.Scan(&v.ID, &v.ClientID, &v.DeviceLabel, &v.Method, &created, &expires, &started); err != nil {
			return nil, err
		}
		v.CreatedAt, v.LastUsedAt, v.ExpiresAt = httpx.ISOTime(started), httpx.ISOTime(created), httpx.ISOTime(expires)
		v.Current = v.ID == currentID
		out = append(out, v)
	}
	return out, rows.Err()
}

// liveSessionOwner is the client a live session belongs to, or "".
func liveSessionOwner(ctx context.Context, q db.Querier, familyID string) (string, error) {
	var owner string
	err := q.QueryRow(ctx, `SELECT client_id FROM auth_sessions WHERE family_id = $1 AND revoked_at IS NULL AND replaced_by IS NULL AND expires_at > now() LIMIT 1`, familyID).Scan(&owner)
	if db.IsNoRows(err) {
		return "", nil
	}
	return owner, err
}

var (
	uaIOS     = regexp.MustCompile(`iPhone|iPad`)
	uaAndroid = regexp.MustCompile(`Android`)
	uaWindows = regexp.MustCompile(`Windows`)
	uaMac     = regexp.MustCompile(`Mac OS X|Macintosh`)
	uaCrOS    = regexp.MustCompile(`CrOS`)
	uaLinux   = regexp.MustCompile(`Linux`)
)

// DeviceFromUserAgent is "Chrome on Android" from a User-Agent, as a default device name; nil if unknown.
func DeviceFromUserAgent(ua string) *string {
	if ua == "" {
		return nil
	}
	os := ""
	switch {
	case uaIOS.MatchString(ua):
		os = "iPhone"
		if strings.Contains(ua, "iPad") {
			os = "iPad"
		}
	case uaAndroid.MatchString(ua):
		os = "Android"
	case uaWindows.MatchString(ua):
		os = "Windows"
	case uaMac.MatchString(ua):
		os = "Mac"
	case uaCrOS.MatchString(ua):
		os = "ChromeOS"
	case uaLinux.MatchString(ua):
		os = "Linux"
	}
	browser := ""
	switch {
	case strings.Contains(ua, "Edg/"):
		browser = "Edge"
	case strings.Contains(ua, "Firefox/"):
		browser = "Firefox"
	case strings.Contains(ua, "Chrome/"):
		browser = "Chrome"
	case strings.Contains(ua, "Safari/"):
		browser = "Safari"
	}
	if os == "" && browser == "" {
		return nil
	}
	parts := []string{}
	for _, p := range []string{browser, os} {
		if p != "" {
			parts = append(parts, p)
		}
	}
	s := strings.Join(parts, " on ")
	return &s
}

// RateLimiter is a fixed-window counter per key (per server process, like the TypeScript one).
type RateLimiter struct {
	mu     sync.Mutex
	limit  int
	window time.Duration
	hits   map[string]*window
}

type window struct {
	start time.Time
	count int
}

// NewRateLimiter allows limit hits per key per window.
func NewRateLimiter(limit int, w time.Duration) *RateLimiter {
	return &RateLimiter{limit: limit, window: w, hits: map[string]*window{}}
}

// Wait returns 0 when key is under its limit, else the seconds until the window ends. It does not count a hit.
func (l *RateLimiter) Wait(key string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	h := l.hits[key]
	now := time.Now()
	if h == nil || now.Sub(h.start) >= l.window || h.count < l.limit {
		return 0
	}
	return int(math.Ceil(float64(h.start.Add(l.window).Sub(now)) / float64(time.Second)))
}

// Hit returns 0 when allowed, else the seconds until the key may try again.
func (l *RateLimiter) Hit(key string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if len(l.hits) > 10000 {
		for k, v := range l.hits {
			if now.Sub(v.start) >= l.window {
				delete(l.hits, k)
			}
		}
	}
	h := l.hits[key]
	if h == nil || now.Sub(h.start) >= l.window {
		l.hits[key] = &window{start: now, count: 1}
		return 0
	}
	if h.count >= l.limit {
		return int(math.Ceil(float64(h.start.Add(l.window).Sub(now)) / float64(time.Second)))
	}
	h.count++
	return 0
}
