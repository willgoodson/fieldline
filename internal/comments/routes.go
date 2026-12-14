package comments

import (
	"net/http"
	"time"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
)

// Register mounts the notes routes (src/comments/routes.ts) and the notifications inbox
// (GET /me/notifications, POST /me/notifications/read from src/actions/routes.ts).
func Register(rt *httpx.Router, a *app.App) {
	pool := a.Pool
	const (
		read  = "jobs:read"
		write = "jobs:write"
	)
	svcCtx := func(r *http.Request) jobs.Ctx {
		return jobs.Ctx{DB: pool, Principal: httpx.PrincipalOf(r), RequestID: httpx.RequestID(r)}
	}

	rt.Get("/jobs/{id}/comments", func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			After *string `json:"after"`
			Limit *int    `json:"limit"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		limit := 200
		if q.Limit != nil {
			limit = *q.Limit
		}
		rows, err := List(r.Context(), pool, r.PathValue("id"), httpx.PrincipalOf(r), ListOpts{After: q.After, Limit: limit})
		if err != nil {
			return err
		}
		items := make([]View, len(rows))
		for i, row := range rows {
			items[i] = ViewOf(row)
		}
		var next *string
		if len(rows) == limit {
			next = &rows[len(rows)-1].ID
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Items     []View  `json:"items"`
			NextAfter *string `json:"nextAfter"`
		}{items, next})
	}, read)

	rt.Post("/jobs/{id}/comments", func(w http.ResponseWriter, r *http.Request) error {
		var in AddInput
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		row, created, err := PostComment(r.Context(), svcCtx(r), r.PathValue("id"), in)
		if err != nil {
			return err
		}
		status := http.StatusOK
		if created {
			status = http.StatusCreated
		}
		return httpx.JSON(w, status, ViewOf(row))
	}, write)

	rt.Patch("/comments/{id}", func(w http.ResponseWriter, r *http.Request) error {
		var in struct {
			Body string `json:"body"`
		}
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		row, err := EditComment(r.Context(), svcCtx(r), r.PathValue("id"), in.Body)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, ViewOf(row))
	}, write)

	rt.Delete("/comments/{id}", func(w http.ResponseWriter, r *http.Request) error {
		row, err := DeleteComment(r.Context(), svcCtx(r), r.PathValue("id"))
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, ViewOf(row))
	}, write)

	// --- the caller's own alerts ---------------------------------------------------

	type notification struct {
		ID        string  `json:"id"`
		JobID     *string `json:"jobId"`
		JobNumber *string `json:"jobNumber"`
		Message   string  `json:"message"`
		Urgent    bool    `json:"urgent"`
		CreatedAt string  `json:"createdAt"`
		ReadAt    *string `json:"readAt"`
	}

	rt.Get("/me/notifications", func(w http.ResponseWriter, r *http.Request) error {
		var q struct {
			Unread *bool `json:"unread"`
			Limit  *int  `json:"limit"`
		}
		if err := httpx.BindQuery(r, &q); err != nil {
			return err
		}
		limit := 50
		if q.Limit != nil {
			limit = *q.Limit
		}
		me := httpx.PrincipalOf(r).ClientID
		rows, err := pool.Query(r.Context(),
			`SELECT n.id, n.job_id, j.number, n.message, n.urgent, n.created_at, n.read_at
       FROM notifications n LEFT JOIN jobs j ON j.id = n.job_id
       WHERE n.recipient = $1 AND (NOT $2 OR n.read_at IS NULL) ORDER BY n.created_at DESC, n.id DESC LIMIT $3`,
			me, q.Unread != nil && *q.Unread, limit)
		if err != nil {
			return err
		}
		defer rows.Close()
		items := []notification{}
		for rows.Next() {
			var n notification
			var created time.Time
			var readAt *time.Time
			if err := rows.Scan(&n.ID, &n.JobID, &n.JobNumber, &n.Message, &n.Urgent, &created, &readAt); err != nil {
				return err
			}
			n.CreatedAt, n.ReadAt = httpx.ISOTime(created), httpx.ISOTimePtr(readAt)
			items = append(items, n)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		rows.Close()
		var unread int
		if err := pool.QueryRow(r.Context(), `SELECT count(*)::int FROM notifications WHERE recipient = $1 AND read_at IS NULL`, me).Scan(&unread); err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Unread int            `json:"unread"`
			Items  []notification `json:"items"`
		}{unread, items})
	}, read)

	rt.Post("/me/notifications/read", func(w http.ResponseWriter, r *http.Request) error {
		var body struct {
			IDs []string `json:"ids"`
			All *bool    `json:"all"`
		}
		if err := httpx.Bind(r, &body); err != nil {
			return err
		}
		all := body.All != nil && *body.All
		if len(body.IDs) == 0 && !all {
			return httpx.BadRequest("selector_required", "give ids or all: true")
		}
		ids := body.IDs
		if ids == nil {
			ids = []string{}
		}
		tag, err := pool.Exec(r.Context(),
			`UPDATE notifications SET read_at = now() WHERE recipient = $1 AND read_at IS NULL AND ($2 OR id = ANY($3::text[]))`,
			httpx.PrincipalOf(r).ClientID, all, ids)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, struct {
			Marked int64 `json:"marked"`
		}{tag.RowsAffected()})
	}, read)
}
