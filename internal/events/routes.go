package events

import (
	"net/http"
	"strings"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/httpx"
)

// Register adds GET /events and GET /events/head.
// GET /jobs/{id}/history also reads the log but belongs to the jobs module (it checks the job and its org).
func Register(rt *httpx.Router, a *app.App) {
	pool := a.Pool
	rt.Get("/events/head", func(w http.ResponseWriter, r *http.Request) error {
		var seq int64
		if err := pool.QueryRow(r.Context(), "SELECT COALESCE(max(seq), 0) FROM events").Scan(&seq); err != nil {
			return err
		}
		return httpx.JSON(w, 200, map[string]any{"sequence": seq})
	}, "events:read")

	rt.Get("/events", func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			After int64  `json:"after"`
			Limit int    `json:"limit"`
			Types string `json:"types"`
			JobID string `json:"jobId"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		var types []string
		for _, t := range strings.Split(q.Types, ",") {
			if t = strings.TrimSpace(t); t != "" {
				types = append(types, t)
			}
		}
		rows, err := List(r.Context(), pool, Query{After: q.After, Limit: q.Limit, Types: types, JobID: q.JobID,
			OrgID: httpx.PrincipalOf(r).OrgScope()})
		if err != nil {
			return err
		}
		out := make([]CloudEvent, len(rows))
		for i, e := range rows {
			out[i] = ToCloudEvent(e)
		}
		next := q.After
		if len(rows) > 0 {
			next = rows[len(rows)-1].Seq
		}
		return httpx.JSON(w, 200, map[string]any{"events": out, "nextCursor": next})
	}, "events:read")
}
