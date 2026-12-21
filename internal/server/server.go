// Package server wires the modules into one HTTP handler.
package server

import (
	"net/http"
	"strings"

	"github.com/willgoodson/fieldline/internal/actions"
	"github.com/willgoodson/fieldline/internal/admin"
	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/attachments"
	"github.com/willgoodson/fieldline/internal/auth"
	"github.com/willgoodson/fieldline/internal/calendar"
	"github.com/willgoodson/fieldline/internal/comments"
	"github.com/willgoodson/fieldline/internal/email"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/forms"
	"github.com/willgoodson/fieldline/internal/geocode"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/integrations"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/projects"
	"github.com/willgoodson/fieldline/internal/reports"
	"github.com/willgoodson/fieldline/internal/scheduling"
	"github.com/willgoodson/fieldline/internal/setup"
	"github.com/willgoodson/fieldline/internal/sync"
	"github.com/willgoodson/fieldline/internal/testhooks"
	"github.com/willgoodson/fieldline/internal/usage"
	"github.com/willgoodson/fieldline/internal/web"
	"github.com/willgoodson/fieldline/internal/webhooks"
	"github.com/willgoodson/fieldline/openapi"
)

// Handler builds the HTTP handler: platform routes, every ported module, the pages, and 501 stubs for the rest of
// the contract.
func Handler(a *app.App) (http.Handler, error) {
	spec, err := httpx.LoadSpec(openapi.JSON)
	if err != nil {
		return nil, err
	}
	authSvc := auth.NewService(a)
	rt := httpx.NewRouter(httpx.Deps{Pool: a.Pool, Spec: spec, Auth: authSvc, Log: a.Log})

	registerPlatform(rt, a)
	authSvc.Register(rt)
	setup.Register(rt, a)
	geocode.Register(rt, a)
	events.Register(rt, a)
	jobs.Register(rt, a)
	admin.Register(rt, a)
	scheduling.Register(rt, a)
	forms.Register(rt, a)
	attachments.Register(rt, a)
	usage.Register(rt, a)
	projects.Register(rt, a)
	comments.Register(rt, a)
	sync.Register(rt, a)
	// Remaining module ports register here.
	webhooks.Register(rt, a)
	integrations.Register(rt, a)
	actions.Register(rt, a)
	email.Register(rt, a)
	calendar.Register(rt, a)
	reports.Register(rt, a)
	testhooks.Register(rt, a)

	if err := web.Register(rt); err != nil {
		return nil, err
	}
	registerStubs(rt)
	return rt, nil
}

func registerPlatform(rt *httpx.Router, a *app.App) {
	rt.Get("/health", func(w http.ResponseWriter, r *http.Request) error {
		return httpx.JSON(w, 200, map[string]string{"status": "ok"})
	})
	rt.Get("/ready", func(w http.ResponseWriter, r *http.Request) error {
		var one int
		if err := a.Pool.QueryRow(r.Context(), "SELECT 1").Scan(&one); err != nil {
			return httpx.JSON(w, 503, map[string]string{"status": "unavailable"})
		}
		return httpx.JSON(w, 200, map[string]string{"status": "ready"})
	})
	rt.Get("/openapi.json", func(w http.ResponseWriter, r *http.Request) error {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_, err := w.Write(rt.Spec().Raw)
		return err
	})
}

// registerStubs answers every contract operation no module has ported yet with 501 not_implemented, after the same
// validation and auth checks as the TypeScript route, so parity runs show what is missing.
func registerStubs(rt *httpx.Router) {
	stub := func(w http.ResponseWriter, r *http.Request) error {
		return httpx.NotImplemented(r.Method, r.URL.Path)
	}
	for _, op := range rt.Spec().Operations() {
		method, path, _ := strings.Cut(op, " ")
		if rt.Handled(method, path) {
			continue
		}
		scopes, known := tsRouteScopes[op]
		route := httpx.Route{Method: method, Path: path, Handler: stub}
		if known {
			route.Scopes = scopes
		}
		rt.Handle(route)
	}
}
