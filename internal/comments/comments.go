// Package comments is the job notes module (src/comments): a conversation on each job between the office and the
// crews, plus the notifications inbox (GET /me/notifications, in src/actions/routes.ts in TypeScript).
package comments

import (
	"context"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/alerts"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/jobs"
)

// EditWindowMinutes is how long an author may correct a note.
const EditWindowMinutes = 15

// MaxBody is the longest note in characters.
const MaxBody = 5000

// IsField reports whether the role works in the field: they never see office-only notes and cannot write them.
func IsField(p *httpx.Principal) bool { return p.Role == "technician" || p.Role == "contractor" }

// Row is a job_comments row.
type Row struct {
	ID              string
	JobID           string
	AuthorClientID  string
	AuthorName      string
	AuthorRole      string
	Body            string
	Visibility      string
	AttachmentIDs   []string
	ClientCommentID *string
	CreatedAt       time.Time
	EditedAt        *time.Time
	DeletedAt       *time.Time
	DeletedBy       *string
}

const columns = `id, job_id, author_client_id, author_name, author_role, body, visibility, attachment_ids,
  client_comment_id, created_at, edited_at, deleted_at, deleted_by`

func scanRow(s interface{ Scan(dest ...any) error }) (*Row, error) {
	var r Row
	if err := s.Scan(&r.ID, &r.JobID, &r.AuthorClientID, &r.AuthorName, &r.AuthorRole, &r.Body, &r.Visibility, &r.AttachmentIDs,
		&r.ClientCommentID, &r.CreatedAt, &r.EditedAt, &r.DeletedAt, &r.DeletedBy); err != nil {
		return nil, err
	}
	return &r, nil
}

// AddInput is the body of POST /jobs/{id}/comments.
type AddInput struct {
	Body string `json:"body"`
	// Visibility is "everyone" (default) or "office".
	Visibility *string `json:"visibility"`
	// ClientCommentID is device-generated: posting the same id again returns the first note.
	ClientCommentID *string  `json:"clientCommentId"`
	AttachmentIDs   []string `json:"attachmentIds"`
}

// Author is who wrote a note, as they were when posting.
type Author struct {
	ClientID string `json:"clientId"`
	Name     string `json:"name"`
	Role     string `json:"role"`
}

// View is the API shape of a note. A deleted note keeps its place in the thread but shows no body.
type View struct {
	ID              string   `json:"id"`
	JobID           string   `json:"jobId"`
	Author          Author   `json:"author"`
	Body            *string  `json:"body"`
	Visibility      string   `json:"visibility"`
	AttachmentIDs   []string `json:"attachmentIds"`
	ClientCommentID *string  `json:"clientCommentId"`
	CreatedAt       string   `json:"createdAt"`
	EditedAt        *string  `json:"editedAt"`
	DeletedAt       *string  `json:"deletedAt"`
	EditableUntil   string   `json:"editableUntil"`
}

// ViewOf renders a note (commentView).
func ViewOf(r *Row) View {
	deleted := r.DeletedAt != nil
	v := View{
		ID: r.ID, JobID: r.JobID, Author: Author{ClientID: r.AuthorClientID, Name: r.AuthorName, Role: r.AuthorRole},
		Visibility: r.Visibility, AttachmentIDs: []string{}, ClientCommentID: r.ClientCommentID,
		CreatedAt: httpx.ISOTime(r.CreatedAt), EditedAt: httpx.ISOTimePtr(r.EditedAt), DeletedAt: httpx.ISOTimePtr(r.DeletedAt),
		EditableUntil: httpx.ISOTime(r.CreatedAt.Add(EditWindowMinutes * time.Minute)),
	}
	if !deleted {
		body := r.Body
		v.Body = &body
		if r.AttachmentIDs != nil {
			v.AttachmentIDs = r.AttachmentIDs
		}
	}
	return v
}

// eventView is the event payload. The change feed is readable by technicians and (for their own jobs) contractors,
// so an office-only note's text is left out of its events; the row keeps it.
type eventView struct {
	View
	BodyWithheld bool `json:"bodyWithheld"`
}

func emit(ctx context.Context, c jobs.Ctx, tx pgx.Tx, typ string, r *Row) error {
	v := ViewOf(r)
	ev := eventView{View: v}
	if r.Visibility == "office" {
		ev.Body, ev.BodyWithheld = nil, true
	}
	_, err := events.Emit(ctx, tx, events.New{Type: typ, JobID: r.JobID, Actor: c.Principal.Actor(), RequestID: c.RequestID,
		Data: map[string]any{"comment": ev}})
	return err
}

// ListOpts pages a job's notes.
type ListOpts struct {
	After *string
	Limit int
}

// ListJobComments is a job's notes, oldest first, as the caller may see them. The caller must already be allowed
// to see the job.
func ListJobComments(ctx context.Context, q db.Querier, jobID string, p *httpx.Principal, o ListOpts) ([]*Row, error) {
	limit := o.Limit
	if limit == 0 {
		limit = 1000
	}
	rows, err := q.Query(ctx,
		`SELECT `+columns+` FROM job_comments
     WHERE job_id = $1 AND ($2::text IS NULL OR id > $2) AND ($3 OR visibility = 'everyone')
     ORDER BY id LIMIT $4`, jobID, o.After, !IsField(p), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Row{}
	for rows.Next() {
		r, err := scanRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// List is GET /jobs/{id}/comments: the job's own scoping applies (contractors get 404 for other companies' jobs).
func List(ctx context.Context, q db.Querier, jobID string, p *httpx.Principal, o ListOpts) ([]*Row, error) {
	if _, err := jobs.FetchJob(ctx, q, jobID, p); err != nil {
		return nil, err
	}
	return ListJobComments(ctx, q, jobID, p, o)
}

// loadVisible loads a note the caller may see, or 404 (no existence leak for other companies' jobs or office notes).
func loadVisible(ctx context.Context, q db.Querier, id string, p *httpx.Principal, lock bool) (*Row, error) {
	sql := `SELECT ` + columns + ` FROM job_comments WHERE id = $1`
	if lock {
		sql += " FOR UPDATE"
	}
	row, err := scanRow(q.QueryRow(ctx, sql, id))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, httpx.NotFound("Note")
		}
		return nil, err
	}
	if row.Visibility == "office" && IsField(p) {
		return nil, httpx.NotFound("Note")
	}
	if _, err := jobs.FetchJob(ctx, q, row.JobID, p); err != nil {
		if he, ok := err.(*httpx.Error); ok && he.Status == 404 {
			return nil, httpx.NotFound("Note")
		}
		return nil, err
	}
	return row, nil
}

func cleanBody(body string) (string, error) {
	text := strings.TrimSpace(body)
	if text == "" {
		return "", httpx.BadRequest("empty_note", "A note needs some text")
	}
	if len(utf16.Encode([]rune(text))) > MaxBody {
		return "", httpx.BadRequest("note_too_long", "A note can be at most 5000 characters")
	}
	return text, nil
}

var spaces = regexp.MustCompile(`[\s\p{Zs}\x{2028}\x{2029}\x{feff}]+`)

func excerpt(s string, n int) string {
	one := spaces.ReplaceAllString(s, " ")
	u := utf16.Encode([]rune(one))
	if len(u) > n {
		return string(utf16.Decode(u[:n-1])) + "…"
	}
	return one
}

// alertFor: from the office, the crew booked on the job hears; from the field, the current stage's department
// (dispatch when the stage has none). Office-only notes alert no one, since the crew can't read them. Never the
// author.
func alertFor(ctx context.Context, c jobs.Ctx, tx pgx.Tx, job *jobs.Row, r *Row) error {
	if r.Visibility == "office" {
		return nil
	}
	var to alerts.Audience
	switch {
	case IsField(c.Principal) && job.Department != nil:
		to = alerts.Audience{Departments: []string{*job.Department}}
	case IsField(c.Principal):
		to = alerts.Audience{Roles: []string{"dispatcher"}}
	default:
		to = alerts.Audience{AssignedCrew: true}
	}
	recipients, err := alerts.ResolveAudience(ctx, tx, alerts.Job{ID: job.ID, AssignedOrgID: job.AssignedOrgID}, to, []string{c.Principal.ClientID})
	if err != nil {
		return err
	}
	return alerts.WriteNotifications(ctx, tx, recipients, &job.ID, r.AuthorName+" left a note on "+job.Number+": "+excerpt(r.Body, 120), false)
}

// AddComment adds a note to a job inside the caller's transaction: checks the caller may see the job,
// de-duplicates on clientCommentId, emits comment.added and alerts the other side. created is false (and the
// first note is returned) when the clientCommentId was already used.
func AddComment(ctx context.Context, tx pgx.Tx, c jobs.Ctx, jobID string, in AddInput) (*Row, bool, error) {
	p := c.Principal
	job, err := jobs.FetchJob(ctx, tx, jobID, p)
	if err != nil {
		return nil, false, err
	}
	body, err := cleanBody(in.Body)
	if err != nil {
		return nil, false, err
	}
	visibility := "everyone"
	if in.Visibility != nil {
		visibility = *in.Visibility
	}
	if visibility != "everyone" && visibility != "office" {
		return nil, false, httpx.BadRequest("invalid_visibility", "visibility must be 'everyone' or 'office'")
	}
	if visibility == "office" && IsField(p) {
		return nil, false, httpx.Forbidden("Only office users can post office-only notes")
	}
	clientID := in.ClientCommentID

	existing := func() (*Row, error) {
		row, err := scanRow(tx.QueryRow(ctx, `SELECT `+columns+` FROM job_comments WHERE author_client_id = $1 AND client_comment_id = $2`, p.ClientID, clientID))
		if err != nil {
			if db.IsNoRows(err) {
				return nil, nil
			}
			return nil, err
		}
		if row.JobID != jobID {
			return nil, httpx.Conflict("client_comment_id_reused", "This clientCommentId was already used for a note on another job")
		}
		return row, nil
	}
	if clientID != nil {
		row, err := existing()
		if err != nil {
			return nil, false, err
		}
		if row != nil {
			return row, false, nil
		}
	}

	seen := map[string]bool{}
	attachmentIDs := []string{}
	for _, id := range in.AttachmentIDs {
		if !seen[id] {
			seen[id] = true
			attachmentIDs = append(attachmentIDs, id)
		}
	}
	if len(attachmentIDs) > 0 {
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(*)::int FROM attachments WHERE id = ANY($1) AND job_id = $2 AND status <> 'deleted'`, attachmentIDs, jobID).Scan(&n); err != nil {
			return nil, false, err
		}
		if n != len(attachmentIDs) {
			return nil, false, httpx.Unprocessable("invalid_attachment", "Every attachment must belong to this job")
		}
	}

	row, err := scanRow(tx.QueryRow(ctx,
		`INSERT INTO job_comments (id, job_id, author_client_id, author_name, author_role, body, visibility, attachment_ids, client_comment_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (author_client_id, client_comment_id) WHERE client_comment_id IS NOT NULL DO NOTHING
     RETURNING `+columns,
		ids.New("cmt"), jobID, p.ClientID, p.Name, p.Role, body, visibility, attachmentIDs, clientID))
	if err != nil {
		if !db.IsNoRows(err) {
			return nil, false, err
		}
		row, err := existing() // lost a race with the same id
		return row, false, err
	}
	if err := emit(ctx, c, tx, "comment.added", row); err != nil {
		return nil, false, err
	}
	if err := alertFor(ctx, c, tx, job, row); err != nil {
		return nil, false, err
	}
	return row, true, nil
}

// PostComment is AddComment in its own transaction.
func PostComment(ctx context.Context, c jobs.Ctx, jobID string, in AddInput) (*Row, bool, error) {
	var row *Row
	var created bool
	err := db.WithTx(ctx, c.DB, func(tx pgx.Tx) error {
		var err error
		row, created, err = AddComment(ctx, tx, c, jobID, in)
		return err
	})
	if err != nil {
		return nil, false, err
	}
	return row, created, nil
}

// EditComment lets authors correct a note for 15 minutes. Earlier text is kept in edit_history.
func EditComment(ctx context.Context, c jobs.Ctx, id, body string) (*Row, error) {
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*Row, error) {
		row, err := loadVisible(ctx, tx, id, c.Principal, true)
		if err != nil {
			return nil, err
		}
		if row.AuthorClientID != c.Principal.ClientID {
			return nil, httpx.Forbidden("Only the author can edit a note")
		}
		if row.DeletedAt != nil {
			return nil, httpx.Conflict("note_deleted", "This note was deleted")
		}
		text, err := cleanBody(body)
		if err != nil {
			return nil, err
		}
		var open bool
		if err := tx.QueryRow(ctx, `SELECT now() <= $1::timestamptz + make_interval(mins => $2)`, row.CreatedAt, EditWindowMinutes).Scan(&open); err != nil {
			return nil, err
		}
		if !open {
			return nil, httpx.New(403, "edit_window_closed", "Notes can be edited for 15 minutes after posting")
		}
		if text == row.Body {
			return row, nil
		}
		updated, err := scanRow(tx.QueryRow(ctx,
			`UPDATE job_comments SET body = $2, edited_at = now(),
         edit_history = edit_history || jsonb_build_array(jsonb_build_object('body', body, 'replacedAt', now()))
       WHERE id = $1 RETURNING `+columns, id, text))
		if err != nil {
			return nil, err
		}
		return updated, emit(ctx, c, tx, "comment.edited", updated)
	})
}

// DeleteComment is a soft delete by the author or an admin. The thread shows "Note deleted"; the text stays in
// the database.
func DeleteComment(ctx context.Context, c jobs.Ctx, id string) (*Row, error) {
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*Row, error) {
		row, err := loadVisible(ctx, tx, id, c.Principal, true)
		if err != nil {
			return nil, err
		}
		if row.AuthorClientID != c.Principal.ClientID && c.Principal.Role != "admin" {
			return nil, httpx.Forbidden("Only the author or an admin can delete a note")
		}
		if row.DeletedAt != nil {
			return row, nil
		}
		updated, err := scanRow(tx.QueryRow(ctx, `UPDATE job_comments SET deleted_at = now(), deleted_by = $2 WHERE id = $1 RETURNING `+columns, id, c.Principal.ClientID))
		if err != nil {
			return nil, err
		}
		return updated, emit(ctx, c, tx, "comment.deleted", updated)
	})
}
