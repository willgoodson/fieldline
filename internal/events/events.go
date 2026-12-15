// Package events is the event log: emit inside a transaction (the transactional outbox), CloudEvents rendering,
// and the GET /events change feed (src/events).
package events

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
)

// Actor is who caused an event.
type Actor = httpx.Actor

// New is an event to append.
type New struct {
	Type string
	// JobID links the event to a job (and is the default subject).
	JobID string
	// Subject defaults to JobID; e.g. "workflow:drop_install", "client:cli_...".
	Subject   string
	Actor     Actor
	RequestID string
	// Data is the event payload; it must marshal to a JSON object.
	Data any
}

// Row is a stored event.
type Row struct {
	Seq        int64
	ID         string
	Type       string
	Subject    *string
	JobID      *string
	Actor      json.RawMessage
	RequestID  *string
	Data       json.RawMessage
	OccurredAt time.Time
}

func nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

const columns = "seq, id, type, subject, job_id, actor, request_id, data, occurred_at"

// Columns is the column list Scan reads.
const Columns = columns

// Scan reads one row of Columns.
func Scan(row pgx.Row) (Row, error) { return scanRow(row) }

func scanRow(row pgx.Row) (Row, error) {
	var e Row
	err := row.Scan(&e.Seq, &e.ID, &e.Type, &e.Subject, &e.JobID, &e.Actor, &e.RequestID, &e.Data, &e.OccurredAt)
	return e, err
}

// Emit appends an event inside the caller's transaction. It becomes visible to the feed and the webhook relay only
// if the transaction commits. The advisory lock serializes writers so `seq` order equals commit order
// (see migration 001); it is the same lock number the TypeScript server takes.
func Emit(ctx context.Context, tx pgx.Tx, e New) (Row, error) {
	if err := db.XactLock(ctx, tx, db.EventWriteLock); err != nil {
		return Row{}, err
	}
	subject := e.Subject
	if subject == "" {
		subject = e.JobID
	}
	data := e.Data
	if data == nil {
		data = map[string]any{}
	}
	dataJSON, err := json.Marshal(data)
	if err != nil {
		return Row{}, fmt.Errorf("event data: %w", err)
	}
	actorJSON, err := json.Marshal(e.Actor)
	if err != nil {
		return Row{}, err
	}
	return scanRow(tx.QueryRow(ctx,
		`INSERT INTO events (id, type, subject, job_id, actor, request_id, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING `+columns,
		ids.New("evt"), e.Type, nullable(subject), nullable(e.JobID), string(actorJSON), nullable(e.RequestID), string(dataJSON)))
}

// CloudEvent is the CloudEvents 1.0 structured-JSON form used by the API and webhooks. Field order as in TS.
type CloudEvent struct {
	SpecVersion     string         `json:"specversion"`
	ID              string         `json:"id"`
	Source          string         `json:"source"`
	Type            string         `json:"type"`
	Subject         *string        `json:"subject"`
	Time            string         `json:"time"`
	DataContentType string         `json:"datacontenttype"`
	Sequence        int64          `json:"sequence"`
	Data            map[string]any `json:"data"`
}

// ToCloudEvent renders a row; data is `{ actor, requestId, ...data }`.
func ToCloudEvent(e Row) CloudEvent {
	data := map[string]any{"actor": e.Actor, "requestId": e.RequestID}
	var payload map[string]json.RawMessage
	if json.Unmarshal(e.Data, &payload) == nil {
		for k, v := range payload {
			data[k] = v
		}
	}
	return CloudEvent{
		SpecVersion: "1.0", ID: e.ID, Source: "/fieldline", Type: e.Type, Subject: e.Subject,
		Time: httpx.ISOTime(e.OccurredAt), DataContentType: "application/json", Sequence: e.Seq, Data: data,
	}
}

// Query filters the log.
type Query struct {
	After int64
	Limit int
	// Types are exact types or prefixes written as `job.*`.
	Types []string
	JobID string
	// OrgID confines the feed to jobs assigned to this org (contractors).
	OrgID *string
}

// TypeMatches reports whether type matches any exact type or `prefix.*` pattern.
func TypeMatches(patterns []string, typ string) bool {
	for _, p := range patterns {
		if strings.HasSuffix(p, "*") {
			if strings.HasPrefix(typ, p[:len(p)-1]) {
				return true
			}
		} else if p == typ {
			return true
		}
	}
	return false
}

var likeSpecial = regexp.MustCompile(`[\\%_]`)

// List returns events after a cursor, in sequence (commit) order.
func List(ctx context.Context, q db.Querier, f Query) ([]Row, error) {
	where := []string{"e.seq > $1"}
	args := []any{f.After}
	if f.JobID != "" {
		args = append(args, f.JobID)
		where = append(where, fmt.Sprintf("e.job_id = $%d", len(args)))
	}
	if len(f.Types) > 0 {
		var exact, prefixes []string
		for _, t := range f.Types {
			if strings.HasSuffix(t, "*") {
				prefixes = append(prefixes, likeSpecial.ReplaceAllString(t[:len(t)-1], `\$0`)+"%")
			} else {
				exact = append(exact, t)
			}
		}
		var ors []string
		if len(exact) > 0 {
			args = append(args, exact)
			ors = append(ors, fmt.Sprintf("e.type = ANY($%d)", len(args)))
		}
		if len(prefixes) > 0 {
			args = append(args, prefixes)
			ors = append(ors, fmt.Sprintf("e.type LIKE ANY($%d)", len(args)))
		}
		where = append(where, "("+strings.Join(ors, " OR ")+")")
	}
	if f.OrgID != nil {
		args = append(args, *f.OrgID)
		where = append(where, fmt.Sprintf("EXISTS (SELECT 1 FROM jobs j WHERE j.id = e.job_id AND j.assigned_org_id = $%d)", len(args)))
	}
	args = append(args, f.Limit)
	rows, err := q.Query(ctx, fmt.Sprintf("SELECT %s FROM events e WHERE %s ORDER BY e.seq LIMIT $%d",
		prefixed(columns), strings.Join(where, " AND "), len(args)), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Row
	for rows.Next() {
		e, err := scanRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

func prefixed(cols string) string {
	parts := strings.Split(cols, ", ")
	for i, p := range parts {
		parts[i] = "e." + p
	}
	return strings.Join(parts, ", ")
}
