package web

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/willgoodson/fieldline/internal/httpx"
)

func get(rt *httpx.Router, path string, hdr ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("GET", path, nil)
	req.RequestURI = path
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	return rec
}

func TestBuiltPagesAndAssetsAreServed(t *testing.T) {
	dist := fstest.MapFS{
		"signin/index.html":    {Data: []byte("new signin")},
		"assets/app-abc123.js": {Data: []byte("console.log(1)")},
	}
	rt := httpx.NewRouter(httpx.Deps{})
	if err := RegisterFS(rt, dist); err != nil {
		t.Fatal(err)
	}
	if body := get(rt, "/signin/").Body.String(); body != "new signin" {
		t.Errorf("/signin/ = %q, want the built page", body)
	}
	asset := get(rt, "/assets/app-abc123.js")
	if asset.Code != 200 || !strings.Contains(asset.Header().Get("Cache-Control"), "immutable") {
		t.Errorf("asset: status %d, cache-control %q", asset.Code, asset.Header().Get("Cache-Control"))
	}
	if get(rt, "/assets/missing.js").Code != 404 {
		t.Error("a missing asset should be a 404 problem")
	}
	if get(rt, "/signin/.hidden").Code != 404 {
		t.Error("dotfiles must not be served")
	}
}

func TestRedirectsAndFrontDoor(t *testing.T) {
	dist := fstest.MapFS{"workorders/index.html": {Data: []byte("new")}, "board/index.html": {Data: []byte("b")}}
	rt := httpx.NewRouter(httpx.Deps{})
	if err := RegisterFS(rt, dist); err != nil {
		t.Fatal(err)
	}
	for path, to := range map[string]string{"/workorders": "/workorders/", "/board": "/board/", "/": "/board/"} {
		rec := get(rt, path)
		if rec.Code < 300 || rec.Code > 399 || rec.Header().Get("Location") != to {
			t.Errorf("%s: status %d location %q, want redirect to %s", path, rec.Code, rec.Header().Get("Location"), to)
		}
	}
}

func TestEmbeddedFilesRevalidateByContentHash(t *testing.T) {
	dist := fstest.MapFS{"etagpage/index.html": {Data: []byte("hello")}}
	rt := httpx.NewRouter(httpx.Deps{})
	if err := RegisterFS(rt, dist); err != nil {
		t.Fatal(err)
	}
	first := get(rt, "/etagpage/")
	tag := first.Header().Get("ETag")
	if tag == "" || first.Header().Get("Cache-Control") != "public, max-age=0" {
		t.Fatalf("etag %q cache-control %q", tag, first.Header().Get("Cache-Control"))
	}
	if again := get(rt, "/etagpage/", "If-None-Match", tag); again.Code != http.StatusNotModified {
		t.Errorf("revalidation answered %d, want 304", again.Code)
	}
}

func TestClashWithAPIPathsIsRefused(t *testing.T) {
	for name, dist := range map[string]fstest.MapFS{
		"built":  {"events/index.html": {Data: []byte("x")}},
		"static": {"reports/x.js": {Data: []byte("x")}},
	} {
		if err := RegisterFS(httpx.NewRouter(httpx.Deps{}), dist); err == nil {
			t.Errorf("%s: a folder named like an API path should be refused", name)
		}
	}
}
