// Package attachments is the attachments module: uploads (presigned to S3, or through the server for local disk and
// FTP), completion checks, soft deletes, and the stored attachments that workflow guards count as evidence.
package attachments

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/storage"
	"github.com/willgoodson/fieldline/internal/workflow"
)

// Row is an attachments row.
type Row struct {
	ID               string
	JobID            string
	Kind             string
	Filename         string
	ContentType      string
	SizeBytes        int64
	StorageKey       string
	StorageBackend   string
	Status           string
	Tags             []string
	Caption          *string
	Location         json.RawMessage
	CapturedAt       *time.Time
	Stage            string
	FormSubmissionID *string
	UploadedBy       string
	CreatedAt        time.Time
	StoredAt         *time.Time
	DeletedAt        *time.Time
}

// View is the API shape of an attachment (field order as the TypeBox schema).
type View struct {
	ID               string          `json:"id"`
	JobID            string          `json:"jobId"`
	Kind             string          `json:"kind"`
	Filename         string          `json:"filename"`
	ContentType      string          `json:"contentType"`
	SizeBytes        int64           `json:"sizeBytes"`
	Status           string          `json:"status"`
	Tags             []string        `json:"tags"`
	Caption          *string         `json:"caption"`
	Location         json.RawMessage `json:"location"`
	CapturedAt       *string         `json:"capturedAt"`
	Stage            string          `json:"stage"`
	FormSubmissionID *string         `json:"formSubmissionId"`
	UploadedBy       string          `json:"uploadedBy"`
	CreatedAt        string          `json:"createdAt"`
	StoredAt         *string         `json:"storedAt"`
	DeletedAt        *string         `json:"deletedAt"`
}

// ViewOf renders an attachment.
func ViewOf(a *Row) View {
	tags := a.Tags
	if tags == nil {
		tags = []string{}
	}
	loc := a.Location
	if len(loc) == 0 {
		loc = json.RawMessage("null")
	}
	return View{ID: a.ID, JobID: a.JobID, Kind: a.Kind, Filename: a.Filename, ContentType: a.ContentType, SizeBytes: a.SizeBytes,
		Status: a.Status, Tags: tags, Caption: a.Caption, Location: loc, CapturedAt: httpx.ISOTimePtr(a.CapturedAt), Stage: a.Stage,
		FormSubmissionID: a.FormSubmissionID, UploadedBy: a.UploadedBy, CreatedAt: httpx.ISOTime(a.CreatedAt),
		StoredAt: httpx.ISOTimePtr(a.StoredAt), DeletedAt: httpx.ISOTimePtr(a.DeletedAt)}
}

const selectSQL = `SELECT a.id, a.job_id, a.kind, a.filename, a.content_type, a.size_bytes, a.storage_key, a.storage_backend, a.status, a.tags, a.caption,
  ST_AsGeoJSON(a.location)::jsonb, a.captured_at, a.stage, a.form_submission_id, a.uploaded_by, a.created_at, a.stored_at, a.deleted_at FROM attachments a`

func scan(s interface{ Scan(dest ...any) error }) (*Row, error) {
	var a Row
	if err := s.Scan(&a.ID, &a.JobID, &a.Kind, &a.Filename, &a.ContentType, &a.SizeBytes, &a.StorageKey, &a.StorageBackend, &a.Status, &a.Tags, &a.Caption,
		&a.Location, &a.CapturedAt, &a.Stage, &a.FormSubmissionID, &a.UploadedBy, &a.CreatedAt, &a.StoredAt, &a.DeletedAt); err != nil {
		return nil, err
	}
	if len(a.Location) == 0 {
		a.Location = nil
	}
	return &a, nil
}

var unsafeName = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

func safeName(name string) string {
	n := unsafeName.ReplaceAllString(name, "_")
	n = strings.TrimLeft(n, ".")
	if len(n) > 120 {
		n = n[:120]
	}
	if n == "" {
		return "file"
	}
	return n
}

// NewInput is the body of POST /jobs/{id}/attachments.
type NewInput struct {
	Kind             string          `json:"kind"`
	Filename         string          `json:"filename"`
	ContentType      string          `json:"contentType"`
	SizeBytes        int64           `json:"sizeBytes"`
	Tags             []string        `json:"tags"`
	Caption          *string         `json:"caption"`
	Location         json.RawMessage `json:"location"`
	CapturedAt       *string         `json:"capturedAt"`
	FormSubmissionID *string         `json:"formSubmissionId"`
}

// Upload is where and how a client uploads the bytes: a presigned PUT to S3 (via "storage") or a PUT to this server
// (via "server"). Either way: PUT the file to url with these headers, then complete.
type Upload struct {
	Via       string            `json:"via"`
	Method    string            `json:"method"`
	URL       string            `json:"url"`
	Headers   map[string]string `json:"headers"`
	ExpiresAt string            `json:"expiresAt"`
}

// StartUpload is step 1 of an upload: records a pending attachment and returns a presigned PUT URL.
func StartUpload(ctx context.Context, c jobs.Ctx, m *storage.Manager, jobID string, in NewInput) (*Row, *Upload, error) {
	contentType := strings.TrimSpace(strings.SplitN(strings.ToLower(in.ContentType), ";", 2)[0])
	ft, ok := storage.Types[contentType]
	if !ok {
		return nil, nil, httpx.Unprocessable("unsupported_content_type", fmt.Sprintf("content type '%s' is not accepted", contentType))
	}
	if in.Kind == "photo" && !strings.HasPrefix(contentType, "image/") {
		return nil, nil, httpx.Unprocessable("unsupported_content_type", "photos must be images")
	}
	if in.SizeBytes > ft.MaxBytes {
		return nil, nil, httpx.Unprocessable("too_large", fmt.Sprintf("%s files are limited to %d bytes", contentType, ft.MaxBytes))
	}
	var locText *string
	if len(in.Location) > 0 && string(in.Location) != "null" {
		var g any
		if err := json.Unmarshal(in.Location, &g); err != nil {
			return nil, nil, err
		}
		if err := jobs.AssertGeometry(g); err != nil {
			return nil, nil, err
		}
		if t, _ := g.(map[string]any)["type"].(string); t != "Point" {
			return nil, nil, httpx.Unprocessable("invalid_location", "attachment location must be a Point")
		}
		s := string(in.Location)
		locText = &s
	}
	job, err := jobs.FetchJob(ctx, c.DB, jobID, c.Principal)
	if err != nil {
		return nil, nil, err
	}
	if workflow.IsTerminal(job.StageCategory) {
		return nil, nil, httpx.Conflict("job_closed", "job is "+job.StageCategory)
	}
	if in.FormSubmissionID != nil && *in.FormSubmissionID != "" {
		ok, err := db.Exists(ctx, c.DB, "SELECT 1 FROM form_submissions WHERE id = $1 AND job_id = $2", *in.FormSubmissionID, jobID)
		if err != nil {
			return nil, nil, err
		}
		if !ok {
			return nil, nil, httpx.Unprocessable("invalid_reference", "formSubmissionId does not belong to this job")
		}
	}
	var captured *time.Time
	if in.CapturedAt != nil {
		t, err := time.Parse(time.RFC3339Nano, *in.CapturedAt)
		if err != nil {
			return nil, nil, httpx.BadRequest("invalid_captured_at", "capturedAt must be an ISO date-time")
		}
		captured = &t
	}
	var formID *string
	if in.FormSubmissionID != nil && *in.FormSubmissionID != "" {
		formID = in.FormSubmissionID
	}
	tags := in.Tags
	if tags == nil {
		tags = []string{}
	}
	kind, backend, err := m.Active(ctx)
	if err != nil {
		return nil, nil, err
	}
	id := ids.New("att")
	key := fmt.Sprintf("jobs/%s/%s/%s", jobID, id, safeName(in.Filename))
	if _, err := c.DB.Exec(ctx, `INSERT INTO attachments (id, job_id, kind, filename, content_type, size_bytes, storage_key, storage_backend, status, tags, caption, location, captured_at, stage, form_submission_id, uploaded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $15, 'pending', $8, $9,
             CASE WHEN $10::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON($10::text), 4326) END, $11, $12, $13, $14)`,
		id, jobID, in.Kind, in.Filename, contentType, in.SizeBytes, key, tags, in.Caption, locText, captured, job.Stage, formID, c.Principal.ClientID, kind); err != nil {
		return nil, nil, err
	}
	up := &Upload{Headers: map[string]string{"content-type": contentType}}
	if p, ok := backend.(storage.Presigner); ok {
		url, ttl, err := p.PresignPut(ctx, key, contentType)
		if err != nil {
			return nil, nil, err
		}
		up.Via, up.Method, up.URL, up.ExpiresAt = "storage", "PUT", url, httpx.ISOTime(time.Now().Add(ttl))
	} else {
		url, exp := m.UploadURL(storage.Claims{Backend: kind, Key: key, Type: contentType, Size: in.SizeBytes})
		up.Via, up.Method, up.URL, up.ExpiresAt = "server", "PUT", url, httpx.ISOTime(exp)
	}
	a, err := Get(ctx, c.DB, id, c.Principal)
	if err != nil {
		return nil, nil, err
	}
	return a, up, nil
}

// CompleteUpload is step 2: after the client PUTs the bytes, the server checks the object and marks it stored.
func CompleteUpload(ctx context.Context, c jobs.Ctx, m *storage.Manager, id string) (*Row, error) {
	cur, err := Get(ctx, c.DB, id, c.Principal)
	if err != nil {
		return nil, err
	}
	if cur.Status == "stored" {
		return cur, nil // idempotent
	}
	if cur.Status == "deleted" {
		return nil, httpx.Conflict("attachment_deleted", "attachment was deleted")
	}
	if cur.UploadedBy != c.Principal.ClientID && c.Principal.Role != "admin" {
		return nil, httpx.Forbidden("only the uploader can complete an upload")
	}
	store, err := m.Backend(ctx, cur.StorageBackend)
	if err != nil {
		return nil, err
	}
	head, err := store.Stat(ctx, cur.StorageKey)
	if err != nil {
		return nil, err
	}
	if head == nil {
		return nil, httpx.Conflict("upload_missing", "no uploaded bytes found; PUT the file to the upload URL first")
	}
	if head.Size != cur.SizeBytes {
		_ = store.Remove(ctx, cur.StorageKey)
		return nil, httpx.Unprocessable("size_mismatch", fmt.Sprintf("uploaded %d bytes but declared %d; upload again", head.Size, cur.SizeBytes))
	}
	if _, direct := store.(storage.Presigner); direct {
		// The server never saw these bytes (they went straight to the bucket), so check them against the declared type now.
		if err := checkStored(ctx, store, cur); err != nil {
			_ = store.Remove(ctx, cur.StorageKey)
			return nil, err
		}
	}
	return db.InTx(ctx, c.DB, func(tx pgx.Tx) (*Row, error) {
		tag, err := tx.Exec(ctx, `UPDATE attachments SET status = 'stored', stored_at = now() WHERE id = $1 AND status = 'pending'`, id)
		if err != nil {
			return nil, err
		}
		stored, err := Get(ctx, tx, id, c.Principal)
		if err != nil {
			return nil, err
		}
		if tag.RowsAffected() > 0 {
			if _, err := events.Emit(ctx, tx, events.New{Type: "attachment.added", JobID: stored.JobID, Actor: c.Principal.Actor(), RequestID: c.RequestID,
				Data: map[string]any{"attachment": ViewOf(stored)}}); err != nil {
				return nil, err
			}
		}
		return stored, nil
	})
}

// Get loads an attachment; 404 when missing or its job is outside the caller's scope.
func Get(ctx context.Context, q db.Querier, id string, p *httpx.Principal) (*Row, error) {
	a, err := scan(q.QueryRow(ctx, selectSQL+" WHERE a.id = $1", id))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, httpx.NotFound("Attachment")
		}
		return nil, err
	}
	if _, err := jobs.FetchJob(ctx, q, a.JobID, p); err != nil {
		return nil, err
	}
	return a, nil
}

// Filter narrows a job's attachment list.
type Filter struct {
	Kind           *string
	Tag            *string
	IncludePending bool
	IncludeDeleted bool
}

// List lists a job's attachments (stored ones by default), oldest first.
func List(ctx context.Context, q db.Querier, jobID string, p *httpx.Principal, f Filter) ([]*Row, error) {
	if _, err := jobs.FetchJob(ctx, q, jobID, p); err != nil {
		return nil, err
	}
	statuses := []string{"stored"}
	if f.IncludePending {
		statuses = append(statuses, "pending")
	}
	if f.IncludeDeleted {
		statuses = append(statuses, "deleted")
	}
	rows, err := q.Query(ctx, selectSQL+` WHERE a.job_id = $1 AND a.status = ANY($2) AND ($3::text IS NULL OR a.kind = $3) AND ($4::text IS NULL OR $4 = ANY(a.tags))
     ORDER BY a.created_at, a.id`, jobID, statuses, f.Kind, f.Tag)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Row{}
	for rows.Next() {
		a, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// Delete is a soft delete: the record and object are kept for audit; it no longer counts as evidence.
func Delete(ctx context.Context, c jobs.Ctx, id string) error {
	a, err := Get(ctx, c.DB, id, c.Principal)
	if err != nil {
		return err
	}
	p := c.Principal
	if a.UploadedBy != p.ClientID && p.Role != "admin" && p.Role != "dispatcher" && p.Role != "department_lead" {
		return httpx.Forbidden("only the uploader or a lead can delete an attachment")
	}
	if a.Status == "deleted" {
		return nil
	}
	return db.WithTx(ctx, c.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE attachments SET status = 'deleted', deleted_at = now(), deleted_by = $2 WHERE id = $1`, id, p.ClientID); err != nil {
			return err
		}
		_, err := events.Emit(ctx, tx, events.New{Type: "attachment.deleted", JobID: a.JobID, Actor: p.Actor(), RequestID: c.RequestID,
			Data: map[string]any{"attachmentId": id, "kind": a.Kind, "filename": a.Filename}})
		return err
	})
}

// PurgeStalePending removes uploads that were started but never completed.
func PurgeStalePending(ctx context.Context, q db.Querier, m *storage.Manager, olderThanHours int) (int, error) {
	rows, err := q.Query(ctx, `DELETE FROM attachments WHERE status = 'pending' AND created_at < now() - make_interval(hours => $1) RETURNING id, storage_key, storage_backend`, olderThanHours)
	if err != nil {
		return 0, err
	}
	type obj struct{ backend, key string }
	var keys []obj
	for rows.Next() {
		var id, key, backend string
		if err := rows.Scan(&id, &key, &backend); err != nil {
			rows.Close()
			return 0, err
		}
		keys = append(keys, obj{backend, key})
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	for _, k := range keys {
		if b, err := m.Backend(ctx, k.backend); err == nil {
			_ = b.Remove(ctx, k.key)
		}
	}
	return len(keys), nil
}

// checkStored reads the start of a stored object and compares it with the declared content type.
func checkStored(ctx context.Context, b storage.Backend, a *Row) error {
	rc, _, err := b.Open(ctx, a.StorageKey)
	if err != nil {
		return err
	}
	defer rc.Close()
	head, err := io.ReadAll(io.LimitReader(rc, storage.HeadBytes))
	if err != nil {
		return err
	}
	if err := storage.CheckContent(a.ContentType, head); err != nil {
		return httpx.Unprocessable("content_mismatch", "The file's content is not a "+a.ContentType+"; upload it again")
	}
	return nil
}

// DownloadURL is a short-lived link that serves the stored file: a presigned S3 URL, or a signed URL of this server.
func DownloadURL(ctx context.Context, m *storage.Manager, a *Row) (string, error) {
	b, err := m.Backend(ctx, a.StorageBackend)
	if err != nil {
		return "", err
	}
	if p, ok := b.(storage.Presigner); ok {
		return p.PresignGet(ctx, a.StorageKey, a.Filename)
	}
	return m.DownloadURL(storage.Claims{Backend: a.StorageBackend, Key: a.StorageKey, Type: a.ContentType, Name: a.Filename}), nil
}
