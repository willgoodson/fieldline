package web

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/willgoodson/fieldline/internal/httpx"
)

// oldWeb makes a web/ folder with the given pages (each an index.html) and a shared/ folder.
func oldWeb(t *testing.T, pages ...string) string {
	t.Helper()
	dir := t.TempDir()
	for _, p := range append(pages, "shared") {
		if err := os.MkdirAll(filepath.Join(dir, p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, p, "index.html"), []byte("old "+p), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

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

func TestBuiltPagesReplaceOldOnesAndOthersFallBack(t *testing.T) {
	dist := fstest.MapFS{
		"signin/index.html":    {Data: []byte("new signin")},
		"assets/app-abc123.js": {Data: []byte("console.log(1)")},
	}
	rt := httpx.NewRouter(httpx.Deps{})
	if err := RegisterFS(rt, oldWeb(t, "signin", "board"), t.TempDir(), dist); err != nil {
		t.Fatal(err)
	}
	if body := get(rt, "/signin/").Body.String(); body != "new signin" {
		t.Errorf("/signin/ = %q, want the built page", body)
	}
	if body := get(rt, "/board/").Body.String(); body != "old board" {
		t.Errorf("/board/ = %q, want the old page", body)
	}
	if body := get(rt, "/shared/index.html").Body.String(); body != "old shared" {
		t.Errorf("/shared/ should still come from web/, got %q", body)
	}
	asset := get(rt, "/assets/app-abc123.js")
	if asset.Code != 200 || !strings.Contains(asset.Header().Get("Cache-Control"), "immutable") {
		t.Errorf("asset: status %d, cache-control %q", asset.Code, asset.Header().Get("Cache-Control"))
	}
	if get(rt, "/assets/missing.js").Code != 404 {
		t.Error("a missing asset should be a 404 problem")
	}
}

func TestRedirectsAndFrontDoor(t *testing.T) {
	dist := fstest.MapFS{"workorders/index.html": {Data: []byte("new")}}
	rt := httpx.NewRouter(httpx.Deps{})
	if err := RegisterFS(rt, oldWeb(t, "board"), t.TempDir(), dist); err != nil {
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
	if err := RegisterFS(rt, oldWeb(t), t.TempDir(), dist); err != nil {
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
	for name, tc := range map[string]struct {
		web  string
		dist fstest.MapFS
	}{
		"old page": {web: oldWeb(t, "jobs"), dist: fstest.MapFS{}},
		"built":    {web: oldWeb(t), dist: fstest.MapFS{"events/index.html": {Data: []byte("x")}}},
		"static":   {web: oldWeb(t), dist: fstest.MapFS{"reports/x.js": {Data: []byte("x")}}},
	} {
		if err := RegisterFS(httpx.NewRouter(httpx.Deps{}), tc.web, t.TempDir(), tc.dist); err == nil {
			t.Errorf("%s: a folder named like an API path should be refused", name)
		}
	}
}

func TestNoBuildFallsBackToOldPages(t *testing.T) {
	rt := httpx.NewRouter(httpx.Deps{})
	if err := RegisterFS(rt, oldWeb(t, "signin"), t.TempDir(), fstest.MapFS{}); err != nil {
		t.Fatal(err)
	}
	if body := get(rt, "/signin/").Body.String(); body != "old signin" {
		t.Errorf("/signin/ = %q", body)
	}
}
