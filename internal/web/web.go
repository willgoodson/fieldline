// Package web serves the browser pages and / redirecting to the front page. The pages are the Vue frontend (frontend/,
// built by `npm run fe:build` into internal/web/dist and embedded in the binary): dist/<name>/index.html is served at
// /<name>/ and dist/assets/ at /assets/. Leaflet is bundled into those assets.
package web

import (
	"crypto/sha1"
	"embed"
	"encoding/hex"
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/willgoodson/fieldline/internal/httpx"
)

// APIPrefixes are first path segments the API uses. ("setup" is deliberately missing: GET /setup/status and POST /setup
// are API, but /setup/ is also the people page. The router prefers the exact API routes over the page's subtree mount, and
// the dev server proxies only those two, so they coexist.) A page folder with one of these names would shadow API routes
// (its asset URLs would hit them), so the server refuses to start.
var APIPrefixes = []string{"action-targets", "assignments", "attachments", "clients", "comments", "crews", "departments", "events", "exports",
	"form-submissions", "form-templates", "health", "integrations", "jobs", "job-types", "me", "oauth", "openapi.json", "orgs", "ready", "reports",
	"schedule", "scopes", "sessions", "sync", "tasks", "usage", "usage-codes", "webhooks", "workflows"}

//go:embed all:dist
var distFS embed.FS

// Dist is the built frontend, embedded at compile time (empty when the frontend was not built).
func Dist() fs.FS {
	sub, err := fs.Sub(distFS, "dist")
	if err != nil {
		return emptyFS{}
	}
	return sub
}

type emptyFS struct{}

func (emptyFS) Open(string) (fs.File, error) { return nil, fs.ErrNotExist }

func checkClash(prefix string, names []string) error {
	var clash []string
	for _, n := range names {
		if slices.Contains(APIPrefixes, n) {
			clash = append(clash, n)
		}
	}
	if len(clash) > 0 {
		return fmt.Errorf("%s%s: page folder names clash with API paths; rename them", prefix, strings.Join(clash, ", "+prefix))
	}
	return nil
}

// Built is what the frontend build provides: the pages (folders with an index.html) and the other top-level
// folders (assets/), all of which are served from the embedded files.
type Built struct{ Pages, Static []string }

// Inspect lists the built frontend's top-level folders, sorted, and fails on a clash with an API path.
func Inspect(dist fs.FS) (Built, error) {
	var b Built
	entries, err := fs.ReadDir(dist, ".")
	if err != nil {
		return b, nil // not built: no pages
	}
	var all []string
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		all = append(all, e.Name())
		if _, err := fs.Stat(dist, e.Name()+"/index.html"); err == nil {
			b.Pages = append(b.Pages, e.Name())
		} else {
			b.Static = append(b.Static, e.Name())
		}
	}
	return b, checkClash("frontend/dist/", all)
}

// Register mounts the pages and the / redirect, using the embedded frontend build.
func Register(rt *httpx.Router) error {
	return RegisterFS(rt, Dist())
}

// RegisterFS is Register with an explicit frontend build.
func RegisterFS(rt *httpx.Router, dist fs.FS) error {
	built, err := Inspect(dist)
	if err != nil {
		return err
	}
	for _, ui := range built.Pages {
		sub, err := fs.Sub(dist, ui)
		if err != nil {
			return err
		}
		rt.Mount("GET", "/"+ui+"/", FS(sub, "/"+ui+"/", false))
		rt.Mount("GET", "/"+ui, httpx.Redirect("/"+ui+"/"))
	}
	for _, s := range built.Static {
		sub, err := fs.Sub(dist, s)
		if err != nil {
			return err
		}
		// Built asset names carry a content hash, so they never change under the same URL.
		rt.Mount("GET", "/"+s+"/", FS(sub, "/"+s+"/", true))
	}
	front := "/board/"
	if slices.Contains(built.Pages, "home") {
		front = "/home/"
	}
	// The front door: /home/ routes each person to their page (or shows the sign-in form).
	rt.Mount("GET", "/", httpx.Redirect(front))
	return nil
}

var etags sync.Map // embedded file path -> ETag (embedded files have no modification time)

// FS serves a file system under prefix like @fastify/static did: index.html for a folder, no listings, no dotfiles, and a missing file answers the API's 404 problem. immutable marks content-hashed files that
// browsers may keep for a year.
func FS(fsys fs.FS, prefix string, immutable bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		name := strings.TrimPrefix(req.URL.Path, prefix)
		if name == "" || strings.HasSuffix(name, "/") {
			name += "index.html"
		}
		name = path.Clean(name)
		if !fs.ValidPath(name) || hasDotSegment(name) {
			notFound(w, req)
			return
		}
		f, err := fsys.Open(name)
		if err != nil {
			notFound(w, req)
			return
		}
		defer f.Close()
		st, err := f.Stat()
		if err != nil || st.IsDir() {
			notFound(w, req)
			return
		}
		rs, ok := f.(interface {
			Read([]byte) (int, error)
			Seek(int64, int) (int64, error)
		})
		if !ok {
			notFound(w, req)
			return
		}
		ct := mime.TypeByExtension(path.Ext(name))
		if ct == "" {
			ct = "application/octet-stream"
		}
		w.Header().Set("Content-Type", ct)
		if immutable {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "public, max-age=0")
		}
		w.Header().Set("ETag", etagOf(fsys, prefix+name, name, st))
		http.ServeContent(w, req, name, st.ModTime(), rs)
	})
}

// etagOf is size and modification time for files on disk, and a content hash for files without a time (embedded).
func etagOf(fsys fs.FS, key, name string, st fs.FileInfo) string {
	if !st.ModTime().IsZero() {
		return `W/"` + strconv.FormatInt(st.Size(), 16) + "-" + strconv.FormatInt(st.ModTime().UnixMilli(), 16) + `"`
	}
	if v, ok := etags.Load(key); ok {
		return v.(string)
	}
	b, _ := fs.ReadFile(fsys, name)
	sum := sha1.Sum(b)
	tag := `"` + hex.EncodeToString(sum[:8]) + `"`
	etags.Store(key, tag)
	return tag
}

func hasDotSegment(name string) bool {
	for _, seg := range strings.Split(name, "/") {
		if strings.HasPrefix(seg, ".") {
			return true
		}
	}
	return false
}

func notFound(w http.ResponseWriter, r *http.Request) {
	p, _, _ := strings.Cut(r.RequestURI, "?")
	httpx.WriteProblem(w, httpx.ProblemOf(404, "not_found", "No route for "+r.Method+" "+p, "", nil))
}
