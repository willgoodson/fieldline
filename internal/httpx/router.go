package httpx

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
)

// HandlerFunc is an API handler. Return an error (usually *Error) to answer with problem+json.
type HandlerFunc func(w http.ResponseWriter, r *http.Request) error

// Route is one API operation. Path uses the OpenAPI form ("/jobs/{id}"), which is also the net/http pattern.
type Route struct {
	Method string
	Path   string
	// Scopes the caller must hold (requireScope). A non-nil empty slice, or Auth, means "signed in, any scope".
	Scopes []string
	Auth   bool
	// Raw skips body parsing: the handler reads Input.RawBody (signed inbound webhooks).
	Raw bool
	// OptionalBody accepts a request with no body even where the contract marks one required (TS `req.body ??= {}`).
	OptionalBody bool
	Handler      HandlerFunc
}

// Authenticator turns a bearer token into a principal; nil means unauthenticated (never an error to the client).
type Authenticator interface {
	Authenticate(ctx context.Context, token string) (p *Principal, sessionID string, err error)
}

// Deps is what the router needs.
type Deps struct {
	Pool *pgxpool.Pool
	Spec *Spec
	Auth Authenticator
	Log  *slog.Logger
}

// Router dispatches requests. It runs the request pipeline of the TypeScript server, in Fastify's order:
// request id → bearer auth → route match (404 problem) → body parse → validation (400) → idempotency → scopes
// (401/403) → handler → idempotency store.
type Router struct {
	d       Deps
	routes  tree
	handled map[string]bool
}

// NewRouter makes a router.
func NewRouter(d Deps) *Router {
	if d.Log == nil {
		d.Log = slog.Default()
	}
	return &Router{d: d, handled: map[string]bool{}}
}

// Spec is the compiled contract.
func (rt *Router) Spec() *Spec { return rt.d.Spec }

// Handle registers an API route. Routes in openapi.json are validated against it.
func (rt *Router) Handle(route Route) {
	key := route.Method + " " + route.Path
	if rt.handled[key] {
		panic("httpx: route registered twice: " + key)
	}
	rt.handled[key] = true
	var op *operation
	if rt.d.Spec != nil {
		op = rt.d.Spec.ops[key]
	}
	if route.OptionalBody && op != nil {
		cp := *op
		cp.bodyReq = false
		op = &cp
	}
	rt.routes.add(route.Method, route.Path, rt.wrap(route, op), false)
}

// Get, Post, Put, Patch and Delete register a route needing the given scopes (none: public).
func (rt *Router) Get(path string, h HandlerFunc, scopes ...string) {
	rt.Handle(Route{Method: http.MethodGet, Path: path, Scopes: scopes, Handler: h})
}
func (rt *Router) Post(path string, h HandlerFunc, scopes ...string) {
	rt.Handle(Route{Method: http.MethodPost, Path: path, Scopes: scopes, Handler: h})
}
func (rt *Router) Put(path string, h HandlerFunc, scopes ...string) {
	rt.Handle(Route{Method: http.MethodPut, Path: path, Scopes: scopes, Handler: h})
}
func (rt *Router) Patch(path string, h HandlerFunc, scopes ...string) {
	rt.Handle(Route{Method: http.MethodPatch, Path: path, Scopes: scopes, Handler: h})
}
func (rt *Router) Delete(path string, h HandlerFunc, scopes ...string) {
	rt.Handle(Route{Method: http.MethodDelete, Path: path, Scopes: scopes, Handler: h})
}

// Mount registers a plain http.Handler (static files, redirects) outside the API pipeline. A path ending in "/"
// serves that whole subtree ("/board/"); otherwise the match is exact ("/board", "/").
func (rt *Router) Mount(method, path string, h http.Handler) {
	rt.routes.add(method, path, h, path != "/" && strings.HasSuffix(path, "/"))
}

// Handled reports whether METHOD path has a route.
func (rt *Router) Handled(method, path string) bool { return rt.handled[method+" "+path] }

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func (rt *Router) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	id := newUUID()
	if vals, ok := r.Header["X-Request-Id"]; ok && len(vals) == 1 && len(vals[0]) <= 100 {
		id = vals[0]
	}
	r = withValue(r, keyRequestID, id)
	w.Header().Set("x-request-id", id)

	// Bearer auth on every request (Fastify onRequest hook). A bad token just leaves the request unauthenticated.
	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") && rt.d.Auth != nil {
		if p, sid, err := rt.d.Auth.Authenticate(r.Context(), h[7:]); err == nil && p != nil {
			r = withValue(r, keyPrincipal, p)
			if sid != "" {
				r = withValue(r, keySession, sid)
			}
		}
	}

	h, params := rt.routes.lookup(r.Method, r.URL.EscapedPath())
	if h == nil {
		path, _, _ := strings.Cut(r.RequestURI, "?")
		WriteProblem(w, ProblemOf(404, "not_found", fmt.Sprintf("No route for %s %s", r.Method, path), "", nil))
		return
	}
	for _, p := range params {
		r.SetPathValue(p.name, p.value)
	}
	h.ServeHTTP(w, r)
}

func (rt *Router) wrap(route Route, op *operation) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		in := &Input{Query: queryObject(r), Params: map[string]any{}}
		if err := readBody(r, in, route.Raw); err != nil {
			WriteError(w, r, rt.d.Log, err)
			return
		}
		if op != nil {
			if err := rt.d.Spec.validateRequest(r.Context(), op, r, in); err != nil {
				WriteError(w, r, rt.d.Log, err)
				return
			}
		}
		r = withValue(r, keyInput, in)

		var claim *idemClaim
		if p := PrincipalOf(r); p != nil && rt.d.Pool != nil {
			var replayed bool
			var err error
			claim, replayed, err = rt.beginIdempotent(w, r, p, in)
			if err != nil {
				WriteError(w, r, rt.d.Log, err)
				return
			}
			if replayed {
				return
			}
		}
		out := w
		var rec *recorder
		if claim != nil {
			rec = newRecorder(w)
			out = rec
		}
		err := checkScopes(r, route)
		if err == nil {
			err = route.Handler(out, r)
		}
		if err != nil {
			WriteError(out, r, rt.d.Log, err)
		}
		if claim != nil {
			rt.finishIdempotent(r, claim, rec)
			rec.flush()
		}
	})
}

func checkScopes(r *http.Request, route Route) error {
	if route.Scopes == nil && !route.Auth {
		return nil
	}
	p := PrincipalOf(r)
	if p == nil {
		return Unauthorized()
	}
	var missing []string
	for _, s := range route.Scopes {
		if !p.HasScope(s) {
			missing = append(missing, s)
		}
	}
	if len(missing) > 0 {
		return Forbidden("missing scope: " + strings.Join(missing, ", "))
	}
	return nil
}

// BodyLimit is Fastify's default bodyLimit.
const BodyLimit = 1 << 20

func fastifyError(status int, code, msg string) *Error { return New(status, code, msg) }

// readBody parses the body the way Fastify's content-type parsers do: JSON, text/plain (a string) and, for
// /oauth/token, form-encoded. Anything else answers 415.
func readBody(r *http.Request, in *Input, raw bool) error {
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		return nil
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, BodyLimit+1))
	if err != nil {
		return fastifyError(400, "FST_ERR_CTP_INVALID_CONTENT_LENGTH", "Request body size did not match Content-Length")
	}
	if len(data) > BodyLimit {
		return fastifyError(413, "FST_ERR_CTP_BODY_TOO_LARGE", "Request body is too large")
	}
	ct := r.Header.Get("Content-Type")
	bodyMethod := r.Method == http.MethodPost || r.Method == http.MethodPut || r.Method == http.MethodPatch
	if ct == "" {
		if len(data) == 0 {
			return nil
		}
		if !bodyMethod {
			return nil
		}
		return fastifyError(415, "FST_ERR_CTP_INVALID_MEDIA_TYPE", "Unsupported Media Type")
	}
	if !bodyMethod && len(data) == 0 {
		return nil
	}
	in.RawBody = data
	if raw {
		in.BodyPresent = true
		return nil
	}
	mt, _, _ := mime.ParseMediaType(ct)
	switch mt {
	case "application/json":
		if len(strings.TrimSpace(string(data))) == 0 {
			return fastifyError(400, "FST_ERR_CTP_EMPTY_JSON_BODY", "Body cannot be empty when content-type is set to 'application/json'")
		}
		var v any
		if err := json.Unmarshal(data, &v); err != nil {
			return fastifyError(400, "FST_ERR_CTP_INVALID_JSON_BODY", "Body is not valid JSON but content-type is set to 'application/json'")
		}
		in.Body, in.BodyPresent = v, true
	case "text/plain":
		in.Body, in.BodyPresent = string(data), true
	case "application/x-www-form-urlencoded":
		vals, _ := url.ParseQuery(string(data))
		m := map[string]any{}
		for k, vs := range vals {
			m[k] = vs[len(vs)-1]
		}
		in.Body, in.BodyPresent = m, true
	default:
		return fastifyError(415, "FST_ERR_CTP_INVALID_MEDIA_TYPE", "Unsupported Media Type")
	}
	return nil
}

// Redirect answers 302 with an empty body, like Fastify's reply.redirect.
func Redirect(to string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Location", to)
		w.WriteHeader(http.StatusFound)
	})
}
