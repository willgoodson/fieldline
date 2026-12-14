package reports

import (
	"bytes"
	"context"
	"encoding/json"
	"time"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/transforms"
)

// Datasets of the incremental warehouse export. The cursor is the event sequence, the same one the change feed uses,
// so a page never misses a change however transactions interleave. Each page returns the current rows of every job
// touched by the events in it: load them as upserts (jobs by id, stage stints by id, usage by id). Deleted usage
// entries keep their row with status `deleted`.
var Datasets = []string{"events", "jobs", "stage_history", "usage"}

// ExportPage is one page: NDJSON lines and the cursor to pass next.
type ExportPage struct {
	NextCursor int64
	HasMore    bool
	Rows       []any
}

// NDJSON renders the rows, one per line, with a trailing newline when there are any.
func (p *ExportPage) NDJSON() ([]byte, error) {
	var buf bytes.Buffer
	for i, r := range p.Rows {
		if i > 0 {
			buf.WriteByte('\n')
		}
		b, err := transforms.Marshal(r)
		if err != nil {
			return nil, err
		}
		buf.Write(b)
	}
	if len(p.Rows) > 0 {
		buf.WriteByte('\n')
	}
	return buf.Bytes(), nil
}

func iso(t *time.Time) any {
	if t == nil {
		return nil
	}
	return httpx.ISOTime(*t)
}

// Export reads one page of a dataset.
func Export(ctx context.Context, q db.Querier, dataset string, after int64, limit int) (*ExportPage, error) {
	type ev struct {
		seq   int64
		jobID *string
		full  transforms.Obj
	}
	var evs []ev
	if dataset == "events" {
		rows, err := q.Query(ctx, "SELECT seq, id, type, subject, job_id, actor, request_id, data, occurred_at FROM events WHERE seq > $1 ORDER BY seq LIMIT $2", after, limit)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var seq int64
			var id, typ string
			var subject, jobID, requestID *string
			var actor, data json.RawMessage
			var occurred time.Time
			if err := rows.Scan(&seq, &id, &typ, &subject, &jobID, &actor, &requestID, &data, &occurred); err != nil {
				return nil, err
			}
			evs = append(evs, ev{seq, jobID, transforms.Obj{{K: "seq", V: seq}, {K: "id", V: id}, {K: "type", V: typ}, {K: "subject", V: subject},
				{K: "job_id", V: jobID}, {K: "actor", V: actor}, {K: "request_id", V: requestID}, {K: "data", V: data}, {K: "occurred_at", V: httpx.ISOTime(occurred)}}})
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	} else {
		rows, err := q.Query(ctx, "SELECT seq, job_id FROM events WHERE seq > $1 ORDER BY seq LIMIT $2", after, limit)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var e ev
			if err := rows.Scan(&e.seq, &e.jobID); err != nil {
				return nil, err
			}
			evs = append(evs, e)
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	page := &ExportPage{NextCursor: after, HasMore: len(evs) == limit, Rows: []any{}}
	if len(evs) > 0 {
		page.NextCursor = evs[len(evs)-1].seq
	}
	if dataset == "events" {
		for _, e := range evs {
			page.Rows = append(page.Rows, e.full)
		}
		return page, nil
	}
	seen := map[string]bool{}
	jobIDs := []string{}
	for _, e := range evs {
		if e.jobID != nil && !seen[*e.jobID] {
			seen[*e.jobID] = true
			jobIDs = append(jobIDs, *e.jobID)
		}
	}
	if len(jobIDs) == 0 {
		return page, nil
	}

	switch dataset {
	case "jobs":
		rows, err := jobs.FetchJobsByIDs(ctx, q, jobIDs)
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			page.Rows = append(page.Rows, jobs.View(r))
		}
	case "stage_history":
		rows, err := q.Query(ctx,
			`SELECT h.id, h.job_id, w.key AS workflow_key, w.version AS workflow_version, h.stage, h.category, h.department, h.entered_at, h.exited_at,
              h.entered_by, h.exited_by, h.sla_due_at, h.paused_seconds, h.breached
       FROM job_stage_history h JOIN workflows w ON w.id = h.workflow_id WHERE h.job_id = ANY($1) ORDER BY h.id`, jobIDs)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var id int64
			var jobID, wfKey, stage, category string
			var wfVersion, paused int
			var department, enteredBy, exitedBy *string
			var entered time.Time
			var exited, due *time.Time
			var breached *bool
			if err := rows.Scan(&id, &jobID, &wfKey, &wfVersion, &stage, &category, &department, &entered, &exited, &enteredBy, &exitedBy, &due, &paused, &breached); err != nil {
				return nil, err
			}
			page.Rows = append(page.Rows, transforms.Obj{{K: "id", V: id}, {K: "job_id", V: jobID}, {K: "workflow_key", V: wfKey}, {K: "workflow_version", V: wfVersion},
				{K: "stage", V: stage}, {K: "category", V: category}, {K: "department", V: department}, {K: "entered_at", V: httpx.ISOTime(entered)},
				{K: "exited_at", V: iso(exited)}, {K: "entered_by", V: enteredBy}, {K: "exited_by", V: exitedBy}, {K: "sla_due_at", V: iso(due)},
				{K: "paused_seconds", V: paused}, {K: "breached", V: breached}})
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	default: // usage
		rows, err := q.Query(ctx,
			`SELECT u.id, u.job_id, j.number AS job_number, j.job_type, u.org_id, o.key AS org_key, u.crew_id, u.code, u.kind, u.unit,
            u.quantity::float8 AS quantity, u.work_date::text AS work_date, u.worker, u.status, u.stage, u.submitted_by, u.submitted_at,
            u.reviewed_by, u.reviewed_at, u.review_note, u.updated_at
     FROM usage_entries u JOIN jobs j ON j.id = u.job_id LEFT JOIN orgs o ON o.id = u.org_id
     WHERE u.job_id = ANY($1) ORDER BY u.id`, jobIDs)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var id, jobID, jobNumber, jobType, orgID, code, kind, unit, workDate, status, stage, submittedBy string
			var orgKey, crewID, worker, reviewedBy, reviewNote *string
			var quantity float64
			var submitted, updated time.Time
			var reviewed *time.Time
			if err := rows.Scan(&id, &jobID, &jobNumber, &jobType, &orgID, &orgKey, &crewID, &code, &kind, &unit, &quantity, &workDate, &worker, &status, &stage,
				&submittedBy, &submitted, &reviewedBy, &reviewed, &reviewNote, &updated); err != nil {
				return nil, err
			}
			page.Rows = append(page.Rows, transforms.Obj{{K: "id", V: id}, {K: "job_id", V: jobID}, {K: "job_number", V: jobNumber}, {K: "job_type", V: jobType},
				{K: "org_id", V: orgID}, {K: "org_key", V: orgKey}, {K: "crew_id", V: crewID}, {K: "code", V: code}, {K: "kind", V: kind}, {K: "unit", V: unit},
				{K: "quantity", V: quantity}, {K: "work_date", V: workDate}, {K: "worker", V: worker}, {K: "status", V: status}, {K: "stage", V: stage},
				{K: "submitted_by", V: submittedBy}, {K: "submitted_at", V: httpx.ISOTime(submitted)}, {K: "reviewed_by", V: reviewedBy},
				{K: "reviewed_at", V: iso(reviewed)}, {K: "review_note", V: reviewNote}, {K: "updated_at", V: httpx.ISOTime(updated)}})
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return page, nil
}
