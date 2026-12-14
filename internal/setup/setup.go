// Package setup is first-run setup: while the system has no active admin, a public endpoint creates the organization,
// the first admin (with a login name and password) and, if asked, the fiber starter set. Afterwards it answers 409.
package setup

import (
	"context"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/auth"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/seed"
)

const noAdmin = "NOT EXISTS (SELECT 1 FROM api_clients WHERE role = 'admin' AND active)"

// NeedsSetup reports whether the system has no active admin.
func NeedsSetup(ctx context.Context, q db.Querier) (bool, error) {
	var need bool
	err := q.QueryRow(ctx, "SELECT "+noAdmin).Scan(&need)
	return need, err
}

// Register adds GET /setup/status and POST /setup (both public).
func Register(rt *httpx.Router, a *app.App) {
	rt.Get("/setup/status", func(w http.ResponseWriter, r *http.Request) error {
		need, err := NeedsSetup(r.Context(), a.Pool)
		if err != nil {
			return err
		}
		return httpx.JSON(w, 200, map[string]any{"needsSetup": need, "minPasswordLength": auth.MinPasswordLength})
	})
	rt.Post("/setup", func(w http.ResponseWriter, r *http.Request) error {
		var body struct {
			OrganizationName string `json:"organizationName"`
			DisplayName      string `json:"displayName"`
			LoginName        string `json:"loginName"`
			Password         string `json:"password"`
			StarterSet       *bool  `json:"starterSet"`
		}
		if err := httpx.Bind(r, &body); err != nil {
			return err
		}
		org, name := strings.TrimSpace(body.OrganizationName), strings.TrimSpace(body.DisplayName)
		if org == "" || name == "" {
			return httpx.BadRequest("invalid_setup", "Give the organization and your own name.")
		}
		login, err := auth.NormalizeLoginName(body.LoginName)
		if err != nil {
			return err
		}
		if err := auth.CheckPassword(body.Password); err != nil {
			return err
		}
		starter := body.StarterSet == nil || *body.StarterSet
		out, err := db.InTx(r.Context(), a.Pool, func(tx pgx.Tx) (map[string]any, error) {
			return run(r.Context(), tx, org, name, login, body.Password, starter, httpx.RequestID(r))
		})
		if err != nil {
			return err
		}
		return httpx.JSON(w, 201, out)
	})
}

// run does the whole setup in one transaction, under an advisory lock so concurrent requests queue up and all but the
// first see an admin and answer 409.
func run(ctx context.Context, tx pgx.Tx, org, name, login, password string, starter bool, requestID string) (map[string]any, error) {
	if err := db.XactLock(ctx, tx, db.SetupLock); err != nil {
		return nil, err
	}
	need, err := NeedsSetup(ctx, tx)
	if err != nil {
		return nil, err
	}
	if !need {
		return nil, httpx.Conflict("already_set_up", "This system is already set up. Sign in instead.")
	}
	var orgID string
	if err := tx.QueryRow(ctx,
		`INSERT INTO orgs (id, key, name, kind) VALUES ($1, 'utility', $2, 'internal')
     ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name RETURNING id`, ids.New("org"), org).Scan(&orgID); err != nil {
		return nil, err
	}
	if starter {
		if err := seed.FiberTx(ctx, tx, nil, false); err != nil {
			return nil, err
		}
	}
	c, err := auth.CreateClient(ctx, tx, auth.NewClient{Name: name, Role: "admin", Scopes: append([]string{}, auth.Scopes...),
		LoginName: &login, Password: &password})
	if err != nil {
		return nil, err
	}
	actor := httpx.Actor{ClientID: c.Client.ID, Name: name, Role: "admin"}
	if _, err := events.Emit(ctx, tx, events.New{Type: "setup.completed", Subject: "client:" + c.Client.ID, Actor: actor, RequestID: requestID,
		Data: map[string]any{"organization": org, "adminId": c.Client.ID, "starterSet": starter}}); err != nil {
		return nil, err
	}
	return map[string]any{
		"client":       c.Client,
		"organization": map[string]any{"id": orgID, "name": org},
		"starterSet":   starter,
	}, nil
}
