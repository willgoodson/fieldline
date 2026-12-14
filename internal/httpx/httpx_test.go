package httpx

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/willgoodson/fieldline/openapi"
)

func render(t *testing.T, err error) (int, string, map[string]any) {
	t.Helper()
	rec := httptest.NewRecorder()
	WriteError(rec, httptest.NewRequest("GET", "/x", nil), nil, err)
	var body map[string]any
	if e := json.Unmarshal(rec.Body.Bytes(), &body); e != nil {
		t.Fatal(e)
	}
	return rec.Code, rec.Header().Get("Content-Type"), body
}

func TestProblemRendering(t *testing.T) {
	code, ct, body := render(t, Forbidden("missing scope: jobs:write"))
	if code != 403 || !strings.HasPrefix(ct, "application/problem+json") {
		t.Fatalf("%d %s", code, ct)
	}
	want := `{"code":"forbidden","status":403,"title":"missing scope: jobs:write","type":"https://field-jms.dev/problems/forbidden"}`
	if got, _ := json.Marshal(body); string(got) != want {
		t.Fatalf("got %s", got)
	}

	_, _, body = render(t, Conflict("duplicate_ref", "taken", map[string]any{"jobId": "job_1"}))
	if d := body["details"].(map[string]any); d["jobId"] != "job_1" {
		t.Fatalf("details: %v", body)
	}
	if _, ok := body["detail"]; ok {
		t.Fatal("empty detail must be omitted")
	}

	code, _, body = render(t, &pgconn.PgError{Code: "23503", Detail: "Key (org)=(x) is not present"})
	if code != 422 || body["code"] != "invalid_reference" || body["detail"] != "Key (org)=(x) is not present" {
		t.Fatalf("pg: %d %v", code, body)
	}

	code, _, body = render(t, errors.New("boom"))
	if code != 500 || body["code"] != "internal_error" || body["title"] != "Internal server error" {
		t.Fatalf("500: %d %v", code, body)
	}
}

func TestIfMatch(t *testing.T) {
	r := httptest.NewRequest("PATCH", "/", nil)
	if v, err := IfMatch(r); v != nil || err != nil {
		t.Fatal("absent header")
	}
	for in, want := range map[string]int{`"3"`: 3, `W/"12"`: 12, ` 7 `: 7} {
		r.Header.Set("If-Match", in)
		if v, err := IfMatch(r); err != nil || *v != want {
			t.Fatalf("%q: %v %v", in, v, err)
		}
	}
	r.Header.Set("If-Match", "abc")
	if _, err := IfMatch(r); err == nil {
		t.Fatal("malformed accepted")
	}
}

func testRouter(t *testing.T) *Router {
	t.Helper()
	spec, err := LoadSpec(openapi.JSON)
	if err != nil {
		t.Fatal(err)
	}
	return NewRouter(Deps{Spec: spec})
}

func TestValidationCoercesLikeAjv(t *testing.T) {
	rt := testRouter(t)
	var got map[string]any
	rt.Get("/events", func(w http.ResponseWriter, r *http.Request) error {
		got = InputOf(r).Query
		return NoContent(w)
	})
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, httptest.NewRequest("GET", "/events?after=5", nil))
	if rec.Code != 204 || got["after"] != float64(5) || got["limit"] != float64(100) {
		t.Fatalf("%d %v", rec.Code, got)
	}
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, httptest.NewRequest("GET", "/events?limit=0", nil))
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), `"validation_failed"`) {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
}

func TestBodyCoercionNullFirstUnion(t *testing.T) {
	rt := testRouter(t)
	var body map[string]any
	rt.Post("/clients", func(w http.ResponseWriter, r *http.Request) error {
		body = BodyMap(r)
		return NoContent(w)
	})
	req := httptest.NewRequest("POST", "/clients", strings.NewReader(`{"name":"x","role":"service","scopes":"jobs:read","orgId":""}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != 204 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if body["orgId"] != nil {
		t.Fatalf(`"" must become null in a null-first union, got %#v`, body["orgId"])
	}
	if s, ok := body["scopes"].([]any); !ok || len(s) != 1 || s[0] != "jobs:read" {
		t.Fatalf("scalar must become a one-element array, got %#v", body["scopes"])
	}

	req = httptest.NewRequest("POST", "/clients", strings.NewReader(`{"role":"service","scopes":[]}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "must have required property 'name'") {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
}

func TestRoutingAndNotFound(t *testing.T) {
	rt := NewRouter(Deps{})
	rt.Put("/jobs/{id}/dependencies/{dependsOnId}", func(w http.ResponseWriter, r *http.Request) error {
		return JSON(w, 200, map[string]string{"route": "dep", "id": r.PathValue("id")})
	})
	rt.Put("/jobs/by-external-ref/{system}/{externalId}", func(w http.ResponseWriter, r *http.Request) error {
		return JSON(w, 200, map[string]string{"route": "ext", "id": r.PathValue("externalId")})
	})
	for path, want := range map[string]string{
		"/jobs/job_1/dependencies/job_2":       `{"id":"job_1","route":"dep"}`,
		"/jobs/by-external-ref/bss/A%2F7":      `{"id":"A/7","route":"ext"}`,
		"/jobs/by-external-ref/dependencies/x": `{"id":"x","route":"ext"}`,
	} {
		rec := httptest.NewRecorder()
		rt.ServeHTTP(rec, httptest.NewRequest("PUT", path, nil))
		if strings.TrimSpace(rec.Body.String()) != want {
			t.Errorf("%s: %s", path, rec.Body)
		}
	}
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, httptest.NewRequest("GET", "/jobs/job_1/dependencies/job_2?x=1", nil))
	if rec.Code != 404 || !strings.Contains(rec.Body.String(), "No route for GET /jobs/job_1/dependencies/job_2") {
		t.Fatalf("method mismatch must be 404 like Fastify: %d %s", rec.Code, rec.Body)
	}
	if rec.Header().Get("x-request-id") == "" {
		t.Fatal("missing x-request-id")
	}
}

func TestScopesAndAuth(t *testing.T) {
	rt := NewRouter(Deps{})
	rt.Get("/secret", func(w http.ResponseWriter, r *http.Request) error { return NoContent(w) }, "jobs:read", "jobs:write")
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, httptest.NewRequest("GET", "/secret", nil))
	if rec.Code != 401 {
		t.Fatal(rec.Code)
	}
	rt.d.Auth = fakeAuth{&Principal{ClientID: "c", Scopes: []string{"jobs:read"}}}
	req := httptest.NewRequest("GET", "/secret", nil)
	req.Header.Set("Authorization", "Bearer x")
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != 403 || !strings.Contains(rec.Body.String(), `"missing scope: jobs:write"`) {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
}

type fakeAuth struct{ p *Principal }

func (f fakeAuth) Authenticate(_ context.Context, _ string) (*Principal, string, error) {
	return f.p, "", nil
}
