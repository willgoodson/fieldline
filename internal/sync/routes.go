package sync

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/attachments"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/usage"
)

type dbPool = pgxpool.Pool

// Register mounts GET /sync and POST /sync/commands (src/sync/routes.ts).
func Register(rt *httpx.Router, a *app.App) {
	if err := RegisterWith(rt, a, DefaultHooks()); err != nil {
		panic(err)
	}
}

// DefaultHooks wires sync to the attachments and usage modules.
func DefaultHooks() Hooks {
	return Hooks{
		Attachments: func(ctx context.Context, q db.Querier, jobID string, p *httpx.Principal) ([]any, error) {
			rows, err := attachments.List(ctx, q, jobID, p, attachments.Filter{})
			if err != nil {
				return nil, err
			}
			out := make([]any, len(rows))
			for i, r := range rows {
				out[i] = attachments.ViewOf(r)
			}
			return out, nil
		},
		UsageEntries: func(ctx context.Context, q db.Querier, jobID string, p *httpx.Principal) ([]any, error) {
			rows, err := usage.ListJob(ctx, q, jobID, p, false)
			if err != nil {
				return nil, err
			}
			out := make([]any, len(rows))
			for i, r := range rows {
				out[i] = usage.ViewOf(r)
			}
			return out, nil
		},
		UsageCodes: func(ctx context.Context, q db.Querier) ([]any, error) {
			active := true
			rows, err := usage.ListCodes(ctx, q, nil, &active)
			if err != nil {
				return nil, err
			}
			out := make([]any, len(rows))
			for i, r := range rows {
				out[i] = usage.ViewOfCode(r)
			}
			return out, nil
		},
		RecordUsage: func(ctx context.Context, c jobs.Ctx, jobID string, payload json.RawMessage, commandID string) (string, bool, error) {
			var in usage.RecordInput
			if err := json.Unmarshal(payload, &in); err != nil {
				return "", false, err
			}
			if in.ClientEntryID == nil {
				in.ClientEntryID = &commandID
			}
			row, created, err := usage.RecordUsage(ctx, c, jobID, in)
			if err != nil {
				return "", false, err
			}
			return row.JobID, created, nil
		},
		UpdateUsage: func(ctx context.Context, c jobs.Ctx, usageID string, payload json.RawMessage, baseVersion *int) (string, error) {
			var in usage.UpdateInput
			if err := json.Unmarshal(payload, &in); err != nil {
				return "", err
			}
			row, err := usage.UpdateUsage(ctx, c, usageID, in, baseVersion)
			if err != nil {
				return "", err
			}
			return row.JobID, nil
		},
	}
}

// RegisterWith is Register with the attachments and usage hooks given.
func RegisterWith(rt *httpx.Router, a *app.App, hooks Hooks) error {
	val, err := compileValidators(rt.Spec())
	if err != nil {
		return err
	}
	s := &service{db: a.Pool, hooks: hooks, val: val}

	rt.Get("/sync", func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			Cursor *int64 `json:"cursor"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		var cursor int64
		if q.Cursor != nil {
			cursor = *q.Cursor
		}
		res, err := s.pull(r.Context(), httpx.PrincipalOf(r), cursor)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, res)
	}, "jobs:read")

	rt.Post("/sync/commands", func(w http.ResponseWriter, r *http.Request) error {
		var body struct {
			Commands []Command `json:"commands"`
		}
		if err := httpx.Bind(r, &body); err != nil {
			return err
		}
		// Payloads keep the key order the device sent (an updateJob patch is applied in that order).
		var raw struct {
			Commands []struct {
				Payload json.RawMessage `json:"payload"`
			} `json:"commands"`
		}
		if in := httpx.InputOf(r); len(in.RawBody) > 0 && json.Unmarshal(in.RawBody, &raw) == nil && len(raw.Commands) == len(body.Commands) {
			for i := range body.Commands {
				body.Commands[i].Payload = raw.Commands[i].Payload
			}
		}
		results, err := s.apply(r.Context(), httpx.PrincipalOf(r), httpx.RequestID(r), body.Commands)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Results []json.RawMessage `json:"results"`
		}{results})
	}, "jobs:read")
	return nil
}
