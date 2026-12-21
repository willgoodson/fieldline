package auth

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/config"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
)

// Service authenticates requests and serves the auth routes.
type Service struct {
	pool          *pgxpool.Pool
	cfg           *config.Config
	signer        *Signer
	codeLimit     *RateLimiter
	passwordLimit *RateLimiter
	refreshLimit  *RateLimiter
	clientLimit   *RateLimiter // failed client_credentials attempts
}

// NewService makes the auth service.
func NewService(a *app.App) *Service {
	cfg := a.Config
	return &Service{
		pool: a.Pool, cfg: cfg,
		signer:        NewSigner(cfg.TokenSecret, time.Duration(cfg.TokenTTLSeconds)*time.Second),
		codeLimit:     NewRateLimiter(CodeGrantLimit, 15*time.Minute),
		passwordLimit: NewRateLimiter(PasswordGrantLimit, 15*time.Minute),
		refreshLimit:  NewRateLimiter(RefreshGrantLimit, 15*time.Minute),
		clientLimit:   NewRateLimiter(ClientCredentialsFailureLimit, 15*time.Minute),
	}
}

// Authenticate implements httpx.Authenticator. The client row (and the session) is re-read on every request, so
// deactivation and sign-out apply at once; the principal's scopes are those both granted in the token and still
// held by the client.
func (s *Service) Authenticate(ctx context.Context, token string) (*httpx.Principal, string, error) {
	claims, err := s.signer.Verify(token)
	if err != nil {
		return nil, "", err
	}
	p, err := LoadActivePrincipal(ctx, s.pool, claims.Subject, claims.SID)
	if err != nil || p == nil {
		return nil, "", err
	}
	granted := []string{}
	if claims.Scope != "" {
		granted = strings.Split(claims.Scope, " ")
	}
	scopes := []string{}
	for _, sc := range p.Scopes {
		if slices.Contains(granted, sc) {
			scopes = append(scopes, sc)
		}
	}
	p.Scopes = scopes
	return p, claims.SID, nil
}

// Register adds /oauth/token, /me, the client admin routes and the session routes.
func (s *Service) Register(rt *httpx.Router) {
	rt.Post("/oauth/token", s.token)
	rt.Handle(httpx.Route{Method: "GET", Path: "/me", Handler: s.me})

	const admin = "admin:clients"
	rt.Get("/clients", s.listClients, admin)
	rt.Post("/clients", s.createClient, admin)
	rt.Patch("/clients/{id}", s.updateClient, admin)
	rt.Post("/clients/{id}/secret", s.resetSecret, admin)
	rt.Get("/scopes", func(w http.ResponseWriter, r *http.Request) error {
		return httpx.JSON(w, 200, map[string]any{"items": Scopes})
	}, admin)

	rt.Post("/clients/{id}/sign-in-codes", s.createSignInCode, admin)
	rt.Put("/clients/{id}/password", s.setPassword, admin)
	rt.Get("/clients/{id}/sessions", s.clientSessions, admin)
	rt.Delete("/clients/{id}/sessions", s.signOutEverywhere, admin)
	signedIn := []string{}
	rt.Handle(httpx.Route{Method: "GET", Path: "/me/sessions", Scopes: signedIn, Handler: s.mySessions})
	rt.Handle(httpx.Route{Method: "DELETE", Path: "/me/sessions/current", Scopes: signedIn, Handler: s.signOutCurrent})
	rt.Handle(httpx.Route{Method: "DELETE", Path: "/sessions/{id}", Scopes: signedIn, Handler: s.signOutSession})
}

func (s *Service) me(w http.ResponseWriter, r *http.Request) error {
	p := httpx.PrincipalOf(r)
	if p == nil {
		return httpx.Unauthorized()
	}
	return httpx.JSON(w, 200, p)
}

// --- /oauth/token -------------------------------------------------------------

type tokenBody struct {
	GrantType    string  `json:"grant_type"`
	ClientID     *string `json:"client_id"`
	ClientSecret *string `json:"client_secret"`
	Scope        *string `json:"scope"`
	IssueRefresh bool    `json:"issue_refresh"`
	RefreshToken string  `json:"refresh_token"`
	Code         string  `json:"code"`
	Username     string  `json:"username"`
	Password     string  `json:"password"`
	DeviceLabel  string  `json:"device_label"`
}

type tokenResponse struct {
	AccessToken      string `json:"access_token"`
	TokenType        string `json:"token_type"`
	ExpiresIn        int    `json:"expires_in"`
	Scope            string `json:"scope"`
	RefreshToken     string `json:"refresh_token,omitempty"`
	RefreshExpiresIn int    `json:"refresh_expires_in,omitempty"`
}

func (s *Service) tokenResponse(w http.ResponseWriter, clientID string, scopes []string, refresh *IssuedRefresh) error {
	sid := ""
	if refresh != nil {
		sid = refresh.SessionID
	}
	scope := strings.Join(scopes, " ")
	at, err := s.signer.Sign(clientID, scope, sid)
	if err != nil {
		return err
	}
	res := tokenResponse{AccessToken: at, TokenType: "Bearer", ExpiresIn: s.cfg.TokenTTLSeconds, Scope: scope}
	if refresh != nil {
		res.RefreshToken, res.RefreshExpiresIn = refresh.RefreshToken, refresh.RefreshExpiresIn
	}
	return httpx.JSON(w, 200, res)
}

func grantError(w http.ResponseWriter, status int, code, description string) error {
	return httpx.JSON(w, status, map[string]string{"error": code, "error_description": description})
}

func limited(w http.ResponseWriter, wait int) error {
	w.Header().Set("retry-after", itoa(wait))
	minutes := (wait + 59) / 60
	return httpx.JSON(w, 429, map[string]string{"error": "too_many_requests",
		"error_description": "Too many sign-in attempts. Try again in " + itoa(minutes) + " minutes."})
}

// clientIP is the address rate limits count against (see httpx.ClientIP and FIELDLINE_TRUSTED_PROXIES).
func (s *Service) clientIP(r *http.Request) string { return httpx.ClientIP(r, s.cfg.TrustedProxies) }

func filterScopes(have, want []string) []string {
	out := []string{}
	for _, s := range have {
		if slices.Contains(want, s) {
			out = append(out, s)
		}
	}
	return out
}

func (s *Service) token(w http.ResponseWriter, r *http.Request) error {
	var body tokenBody
	if err := httpx.Bind(r, &body); err != nil {
		return err
	}
	w.Header().Set("cache-control", "no-store")
	ctx := r.Context()
	ttlDays := s.cfg.RefreshTTLDays
	deviceLabel := DeviceFromUserAgent(r.Header.Get("User-Agent"))
	if l := strings.TrimSpace(body.DeviceLabel); l != "" {
		if len([]rune(l)) > 80 {
			l = string([]rune(l)[:80])
		}
		deviceLabel = &l
	}

	switch body.GrantType {
	case "refresh_token":
		if wait := s.refreshLimit.Hit(s.clientIP(r)); wait > 0 {
			return limited(w, wait)
		}
		if body.RefreshToken == "" {
			return grantError(w, 400, "invalid_request", "refresh_token is required.")
		}
		issued, reason, err := RotateRefreshToken(ctx, s.pool, body.RefreshToken, ttlDays, httpx.RequestID(r))
		if err != nil {
			return err
		}
		if issued == nil {
			msg := "This sign-in has ended or expired. Sign in again."
			if reason == RefreshReused {
				msg = "This sign-in was already refreshed elsewhere, so it has been ended for safety. Sign in again."
			}
			return grantError(w, 400, "invalid_grant", msg)
		}
		// Scopes come from the client row now, narrowed to what the session asked for at sign-in.
		p, err := LoadActivePrincipal(ctx, s.pool, issued.ClientID, "")
		if err != nil {
			return err
		}
		if p == nil {
			return grantError(w, 400, "invalid_grant", "This sign-in has ended. Sign in again.")
		}
		scopes := p.Scopes
		if issued.Scope != nil {
			scopes = filterScopes(p.Scopes, issued.Scope)
		}
		return s.tokenResponse(w, p.ClientID, scopes, issued)

	case PasswordGrant:
		if wait := s.passwordLimit.Hit(s.clientIP(r)); wait > 0 {
			return limited(w, wait)
		}
		if body.Username == "" || body.Password == "" {
			return grantError(w, 400, "invalid_request", "username and password are required.")
		}
		p, err := AuthenticatePassword(ctx, s.pool, body.Username, body.Password)
		if err != nil {
			return err
		}
		if p == nil {
			return grantError(w, 400, "invalid_grant", "That login name or password is wrong, or this sign-in is switched off. Check them, or ask your admin.")
		}
		refresh, err := CreateSession(ctx, s.pool, NewSession{ClientID: p.ClientID, Method: "password", DeviceLabel: deviceLabel,
			TTLDays: ttlDays, Actor: p.Actor(), RequestID: httpx.RequestID(r)})
		if err != nil {
			return err
		}
		return s.tokenResponse(w, p.ClientID, p.Scopes, refresh)

	case SignInCodeGrant, legacySignInCodeGrant:
		if wait := s.codeLimit.Hit(s.clientIP(r)); wait > 0 {
			return limited(w, wait)
		}
		if body.Code == "" {
			return grantError(w, 400, "invalid_request", "code is required.")
		}
		clientID, reason, err := RedeemSignInCode(ctx, s.pool, s.cfg.TokenSecret, body.Code)
		if err != nil {
			return err
		}
		if clientID == "" {
			return grantError(w, 400, "invalid_grant", map[string]string{
				CodeInvalid:  "That code is wrong, has expired or was already used. Check it, or ask your admin for a new one.",
				CodeLocked:   "That code was tried too many times and no longer works. Ask your admin for a new one.",
				CodeInactive: "This sign-in is switched off. Ask your admin.",
			}[reason])
		}
		p, err := LoadActivePrincipal(ctx, s.pool, clientID, "")
		if err != nil {
			return err
		}
		if p == nil {
			return grantError(w, 400, "invalid_grant", "This sign-in is switched off. Ask your admin.")
		}
		refresh, err := CreateSession(ctx, s.pool, NewSession{ClientID: p.ClientID, Method: "sign_in_code", DeviceLabel: deviceLabel,
			TTLDays: ttlDays, Actor: p.Actor(), RequestID: httpx.RequestID(r)})
		if err != nil {
			return err
		}
		return s.tokenResponse(w, p.ClientID, p.Scopes, refresh)
	}

	// client_credentials. Only failures count against the address, so busy integrations are never slowed down,
	// but guessing secrets is.
	ip := s.clientIP(r)
	if wait := s.clientLimit.Wait(ip); wait > 0 {
		return limited(w, wait)
	}
	var id, secret string
	if body.ClientID != nil {
		id = *body.ClientID
	}
	if body.ClientSecret != nil {
		secret = *body.ClientSecret
	}
	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Basic ") {
		decoded := decodeBase64Lenient(h[6:])
		if i := strings.Index(decoded, ":"); i > 0 {
			var err1, err2 error
			id, err1 = url.PathUnescape(decoded[:i])
			secret, err2 = url.PathUnescape(decoded[i+1:])
			if err1 != nil || err2 != nil {
				return err1 // decodeURIComponent throws: the TypeScript server answers 500
			}
		}
	}
	var p *Principal
	if id != "" && secret != "" {
		var err error
		if p, err = AuthenticateClient(ctx, s.pool, id, secret); err != nil {
			return err
		}
	}
	if p == nil {
		s.clientLimit.Hit(ip)
		w.Header().Set("www-authenticate", `Basic realm="fieldline"`)
		return httpx.JSON(w, 401, map[string]string{"error": "invalid_client"})
	}
	scopes := p.Scopes
	var requested []string
	if body.Scope != nil {
		requested = []string{}
		for _, sc := range strings.Split(*body.Scope, " ") {
			if sc != "" {
				requested = append(requested, sc)
			}
		}
		scopes = filterScopes(p.Scopes, requested)
	}
	// Services keep plain client credentials: no refresh token, even if asked.
	var refresh *IssuedRefresh
	if body.IssueRefresh && IsPerson(p.Role) {
		var err error
		refresh, err = CreateSession(ctx, s.pool, NewSession{ClientID: p.ClientID, Method: "client_credentials", DeviceLabel: deviceLabel,
			Scope: requested, TTLDays: ttlDays, Actor: p.Actor(), RequestID: httpx.RequestID(r)})
		if err != nil {
			return err
		}
	}
	return s.tokenResponse(w, p.ClientID, scopes, refresh)
}

// decodeBase64Lenient decodes like Node's Buffer.from(s, 'base64'): padding optional, stops at bad input.
func decodeBase64Lenient(s string) string {
	s = strings.TrimRight(strings.TrimSpace(s), "=")
	if b, err := base64.RawStdEncoding.DecodeString(s); err == nil {
		return string(b)
	}
	if b, err := base64.RawURLEncoding.DecodeString(s); err == nil {
		return string(b)
	}
	return ""
}

func itoa(n int) string { return strconv.Itoa(n) }

// --- clients ----------------------------------------------------------------------

func (s *Service) listClients(w http.ResponseWriter, r *http.Request) error {
	items, err := ListClients(r.Context(), s.pool)
	if err != nil {
		return err
	}
	return httpx.JSON(w, 200, map[string]any{"items": items})
}

func (s *Service) createClient(w http.ResponseWriter, r *http.Request) error {
	var body NewClient
	if err := httpx.Bind(r, &body); err != nil {
		return err
	}
	c, err := CreateClient(r.Context(), s.pool, body)
	if err != nil {
		return err
	}
	return httpx.JSON(w, 201, c)
}

func (s *Service) updateClient(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		Name        *string  `json:"name"`
		Active      *bool    `json:"active"`
		Role        *string  `json:"role"`
		Scopes      []string `json:"scopes"`
		Departments []string `json:"departments"`
		OrgID       *string  `json:"orgId"`
		LoginName   *string  `json:"loginName"`
	}
	if err := httpx.Bind(r, &body); err != nil {
		return err
	}
	_, orgSet := httpx.BodyMap(r)["orgId"]
	_, loginSet := httpx.BodyMap(r)["loginName"]
	id := r.PathValue("id")
	p := httpx.PrincipalOf(r)
	// Never let an admin lock themselves out by accident.
	if id == p.ClientID && ((body.Active != nil && !*body.Active) || (body.Scopes != nil && !slices.Contains(body.Scopes, "admin:clients"))) {
		return httpx.Conflict("self_lockout", "You cannot deactivate yourself or remove your own admin:clients scope. Ask another admin.")
	}
	c, err := UpdateClient(r.Context(), s.pool, id, ClientPatch{Active: body.Active, Scopes: body.Scopes, Role: body.Role,
		Departments: body.Departments, Name: body.Name, OrgID: body.OrgID, OrgIDSet: orgSet, LoginName: body.LoginName, LoginNameSet: loginSet}, p.Actor(), httpx.RequestID(r))
	if err != nil {
		return err
	}
	if c == nil {
		return httpx.NotFound("Client")
	}
	return httpx.JSON(w, 200, c)
}

func (s *Service) resetSecret(w http.ResponseWriter, r *http.Request) error {
	c, err := ResetSecret(r.Context(), s.pool, r.PathValue("id"), httpx.PrincipalOf(r).Actor(), httpx.RequestID(r))
	if err != nil {
		return err
	}
	if c == nil {
		return httpx.NotFound("Client")
	}
	return httpx.JSON(w, 200, c)
}

// --- sessions -------------------------------------------------------------------

func (s *Service) createSignInCode(w http.ResponseWriter, r *http.Request) error {
	c, err := CreateSignInCode(r.Context(), s.pool, s.cfg.TokenSecret, r.PathValue("id"), httpx.PrincipalOf(r).Actor(), httpx.RequestID(r))
	if err != nil {
		return err
	}
	if c == nil {
		return httpx.NotFound("Client")
	}
	return httpx.JSON(w, 201, c)
}

func (s *Service) setPassword(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		LoginName *string `json:"loginName"`
		Password  string  `json:"password"`
	}
	if err := httpx.Bind(r, &body); err != nil {
		return err
	}
	c, err := SetPassword(r.Context(), s.pool, r.PathValue("id"), body.LoginName, body.Password, httpx.PrincipalOf(r).Actor(), httpx.RequestID(r))
	if err != nil {
		return err
	}
	if c == nil {
		return httpx.NotFound("Client")
	}
	return httpx.JSON(w, 200, map[string]any{"client": c})
}

func (s *Service) clientExists(r *http.Request) error {
	var one int
	err := s.pool.QueryRow(r.Context(), "SELECT 1 FROM api_clients WHERE id = $1", r.PathValue("id")).Scan(&one)
	if db.IsNoRows(err) {
		return httpx.NotFound("Client")
	}
	return err
}

func (s *Service) clientSessions(w http.ResponseWriter, r *http.Request) error {
	if err := s.clientExists(r); err != nil {
		return err
	}
	items, err := ListSessions(r.Context(), s.pool, r.PathValue("id"), httpx.SessionID(r))
	if err != nil {
		return err
	}
	return httpx.JSON(w, 200, map[string]any{"items": items})
}

func (s *Service) signOutEverywhere(w http.ResponseWriter, r *http.Request) error {
	if err := s.clientExists(r); err != nil {
		return err
	}
	n, err := RevokeAllForClient(r.Context(), s.pool, r.PathValue("id"), "signed_out_everywhere", httpx.PrincipalOf(r).Actor(), httpx.RequestID(r))
	if err != nil {
		return err
	}
	return httpx.JSON(w, 200, map[string]int{"revoked": n})
}

func (s *Service) mySessions(w http.ResponseWriter, r *http.Request) error {
	items, err := ListSessions(r.Context(), s.pool, httpx.PrincipalOf(r).ClientID, httpx.SessionID(r))
	if err != nil {
		return err
	}
	return httpx.JSON(w, 200, map[string]any{"items": items})
}

func (s *Service) signOutCurrent(w http.ResponseWriter, r *http.Request) error {
	if sid := httpx.SessionID(r); sid != "" {
		if _, err := RevokeFamily(r.Context(), s.pool, sid, "signed_out", httpx.PrincipalOf(r).Actor(), httpx.RequestID(r)); err != nil {
			return err
		}
	}
	return httpx.NoContent(w)
}

func (s *Service) signOutSession(w http.ResponseWriter, r *http.Request) error {
	p := httpx.PrincipalOf(r)
	id := r.PathValue("id")
	owner, err := liveSessionOwner(r.Context(), s.pool, id)
	if err != nil {
		return err
	}
	if owner == "" || (owner != p.ClientID && !p.HasScope("admin:clients")) {
		return httpx.NotFound("Session")
	}
	reason := "revoked_by_admin"
	if owner == p.ClientID {
		reason = "signed_out"
	}
	if _, err := RevokeFamily(r.Context(), s.pool, id, reason, p.Actor(), httpx.RequestID(r)); err != nil {
		return err
	}
	return httpx.NoContent(w)
}
