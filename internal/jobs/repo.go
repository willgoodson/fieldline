package jobs

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
)

// Columns is the SELECT list that Scan reads, in order. Jobs are always read together with their workflow version
// (for the stage name) and their external refs and open holds.
const Columns = `j.id, j.number, j.job_type, j.workflow_id, w.key AS workflow_key, w.version AS workflow_version,
         j.stage, COALESCE((SELECT s->>'name' FROM jsonb_array_elements(w.definition->'stages') s WHERE s->>'key' = j.stage), j.stage) AS stage_name,
         j.stage_category, j.department, j.stage_entered_at, j.sla_due_at, j.title, j.description, j.priority,
         ST_AsGeoJSON(j.location)::jsonb AS location_json, j.address, j.parent_id, j.assigned_org_id, j.custom_data,
         j.version, j.created_by, j.created_at, j.updated_at, j.closed_at, j.site_contact,
         COALESCE((SELECT json_agg(json_build_object('system', r.system, 'externalId', r.external_id, 'snapshot', r.snapshot,
                                                     'syncedAt', to_char(r.synced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                                   ORDER BY r.system, r.external_id)
                   FROM job_external_refs r WHERE r.job_id = j.id), '[]'::json) AS external_refs,
         COALESCE((SELECT array_agg(h.type ORDER BY h.created_at) FROM holds h WHERE h.job_id = j.id AND h.cleared_at IS NULL), '{}') AS open_hold_types`

// From is the FROM clause that goes with Columns.
const From = "FROM jobs j JOIN workflows w ON w.id = j.workflow_id"

// Select is a complete SELECT of every job (add a WHERE).
const Select = "SELECT " + Columns + " " + From

type scanner interface{ Scan(dest ...any) error }

// ScanRow reads one row of Columns (plus the extra destinations, e.g. a sort value).
func ScanRow(s scanner, extra ...any) (*Row, error) {
	var r Row
	var refs []byte
	dest := []any{&r.ID, &r.Number, &r.JobType, &r.WorkflowID, &r.WorkflowKey, &r.WorkflowVersion,
		&r.Stage, &r.StageName, &r.StageCategory, &r.Department, &r.StageEnteredAt, &r.SLADueAt, &r.Title, &r.Description, &r.Priority,
		&r.Location, &r.Address, &r.ParentID, &r.AssignedOrgID, &r.CustomData,
		&r.Version, &r.CreatedBy, &r.CreatedAt, &r.UpdatedAt, &r.ClosedAt, &r.SiteContact, &refs, &r.OpenHoldTypes}
	if err := s.Scan(append(dest, extra...)...); err != nil {
		return nil, err
	}
	if err := json.Unmarshal(refs, &r.ExternalRefs); err != nil {
		return nil, fmt.Errorf("external refs: %w", err)
	}
	if len(r.Location) == 0 {
		r.Location = nil
	}
	if len(r.Address) == 0 {
		r.Address = nil
	}
	for i := range r.ExternalRefs {
		if len(r.ExternalRefs[i].Snapshot) == 0 {
			r.ExternalRefs[i].Snapshot = nil
		}
	}
	return &r, nil
}

// FetchJob loads a job; contractors get 404 for jobs outside their org (no existence leak). p may be nil.
func FetchJob(ctx context.Context, q db.Querier, id string, p *httpx.Principal) (*Row, error) {
	r, err := ScanRow(q.QueryRow(ctx, Select+" WHERE j.id = $1", id))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, httpx.NotFound("Job")
		}
		return nil, err
	}
	if p != nil {
		if org := p.OrgScope(); org != nil && (r.AssignedOrgID == nil || *r.AssignedOrgID != *org) {
			return nil, httpx.NotFound("Job")
		}
	}
	return r, nil
}

// FetchJobsByIDs loads jobs by id, ordered by id.
func FetchJobsByIDs(ctx context.Context, q db.Querier, ids []string) ([]*Row, error) {
	if ids == nil {
		ids = []string{}
	}
	return queryRows(ctx, q, Select+" WHERE j.id = ANY($1) ORDER BY j.id", ids)
}

func queryRows(ctx context.Context, q db.Querier, sql string, args ...any) ([]*Row, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*Row
	for rows.Next() {
		r, err := ScanRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// FindJobIDByExternalRef is the job linked to an external record, or "".
func FindJobIDByExternalRef(ctx context.Context, q db.Querier, system, externalID string) (string, error) {
	var id string
	err := q.QueryRow(ctx, "SELECT job_id FROM job_external_refs WHERE system = $1 AND external_id = $2", system, externalID).Scan(&id)
	if err != nil {
		if db.IsNoRows(err) {
			return "", nil
		}
		return "", err
	}
	return id, nil
}

// Filters are the GET /jobs query parameters.
type Filters struct {
	JobType       string `json:"jobType"`
	Stage         string `json:"stage"`
	Category      string `json:"category"`
	Department    string `json:"department"`
	Priority      string `json:"priority"`
	AssignedOrgID string `json:"assignedOrgId"`
	ParentID      string `json:"parentId"`
	ExternalRef   string `json:"externalRef"`
	OnHold        *bool  `json:"onHold"`
	// HasAssignment true: has a live booking; false: needs scheduling.
	HasAssignment *bool `json:"hasAssignment"`
	// Q is a case-insensitive match on job number, title, address text and external ref ids.
	Q             string `json:"q"`
	CreatedAfter  string `json:"createdAfter"`
	CreatedBefore string `json:"createdBefore"`
	UpdatedAfter  string `json:"updatedAfter"`
	BBox          string `json:"bbox"`
	Near          string `json:"near"`
	CustomData    string `json:"customData"`
	// Overdue is open or active work whose SLA due time has passed (a paused clock counts from when it paused).
	Overdue *bool `json:"overdue"`
	// SLADueBefore is SLA due before this time (overdue work included).
	SLADueBefore string `json:"slaDueBefore"`
	// CrewID is booked (any booking that isn't cancelled) to one of these crews, comma-separated.
	CrewID string `json:"crewId"`
	// ScheduledFrom and ScheduledTo are a window a booking (not cancelled) overlaps; combines with CrewID.
	ScheduledFrom string `json:"scheduledFrom"`
	ScheduledTo   string `json:"scheduledTo"`
	Sort          string `json:"sort"`
	Order         string `json:"order"`
	// Include is comma-separated: nextBooking.
	Include string `json:"include"`
	Limit   *int   `json:"limit"`
	Cursor  string `json:"cursor"`
}

type sortSpec struct {
	expr         func(order string) string
	cast         string
	defaultOrder string
}

// Each sort is a keyset on (value, id). Nulls (no SLA) always sort last. asc for priority means most urgent first.
var sorts = map[string]sortSpec{
	"created": {expr: func(string) string { return "j.created_at" }, cast: "timestamptz", defaultOrder: "desc"},
	"updated": {expr: func(string) string { return "j.updated_at" }, cast: "timestamptz", defaultOrder: "desc"},
	"slaDue": {
		expr: func(o string) string {
			inf := "-infinity"
			if o == "asc" {
				inf = "infinity"
			}
			return fmt.Sprintf("COALESCE(j.sla_due_at, '%s'::timestamptz)", inf)
		},
		cast: "timestamptz", defaultOrder: "asc",
	},
	"priority": {
		expr: func(string) string {
			return "(CASE j.priority WHEN 'emergency' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END)"
		},
		cast: "integer", defaultOrder: "asc",
	},
}

func csv(v string) []string {
	out := []string{}
	for _, s := range strings.Split(v, ",") {
		if s = strings.TrimSpace(s); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func numbers(v string, n int, name string) ([]float64, error) {
	parts := csv(v)
	out := make([]float64, 0, len(parts))
	for _, p := range parts {
		f, err := strconv.ParseFloat(p, 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			f = math.NaN()
		}
		out = append(out, f)
	}
	bad := len(out) != n
	for _, f := range out {
		if math.IsNaN(f) {
			bad = true
		}
	}
	if bad {
		return nil, httpx.BadRequest("invalid_filter", fmt.Sprintf("%s needs %d comma-separated numbers", name, n))
	}
	return out, nil
}

type sortCursor struct {
	S string `json:"s"`
	O string `json:"o"`
	V string `json:"v"`
	I string `json:"i"`
}

func decodeSortCursor(cursor, sort, order string) (*sortCursor, error) {
	bad := httpx.BadRequest("invalid_cursor", "cursor is not from this listing")
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(cursor, "="))
	if err != nil {
		return nil, bad
	}
	var c map[string]any
	if json.Unmarshal(raw, &c) != nil {
		return nil, bad
	}
	v, okV := c["v"].(string)
	i, okI := c["i"].(string)
	if !okV || !okI {
		return nil, bad
	}
	s, _ := c["s"].(string)
	o, _ := c["o"].(string)
	if s != sort || o != order {
		return nil, httpx.BadRequest("invalid_cursor", "cursor was made for a different sort or order")
	}
	return &sortCursor{S: s, O: o, V: v, I: i}, nil
}

// NextBooking is the next live crew booking of a job.
type NextBooking struct {
	ID          string `json:"id"`
	CrewID      string `json:"crewId"`
	CrewName    string `json:"crewName"`
	WindowStart string `json:"windowStart"`
	WindowEnd   string `json:"windowEnd"`
	Status      string `json:"status"`
}

// nextBookings is the next live booking (scheduled, en route or on site) per job: one not yet over first, then
// the earliest.
func nextBookings(ctx context.Context, q db.Querier, jobIDs []string) (map[string]NextBooking, error) {
	out := map[string]NextBooking{}
	if len(jobIDs) == 0 {
		return out, nil
	}
	rows, err := q.Query(ctx, `SELECT DISTINCT ON (a.job_id) a.job_id, a.id, a.crew_id, c.name AS crew_name, a.window_start, a.window_end, a.status
       FROM assignments a JOIN crews c ON c.id = a.crew_id
      WHERE a.job_id = ANY($1) AND a.status IN ('scheduled', 'en_route', 'on_site')
      ORDER BY a.job_id, (a.window_end < now()), a.window_start, a.id`, jobIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var jobID string
		var b NextBooking
		var start, end time.Time
		if err := rows.Scan(&jobID, &b.ID, &b.CrewID, &b.CrewName, &start, &end, &b.Status); err != nil {
			return nil, err
		}
		b.WindowStart, b.WindowEnd = httpx.ISOTime(start), httpx.ISOTime(end)
		out[jobID] = b
	}
	return out, rows.Err()
}

// ListItem is a job in a list with its next booking (GET /jobs?include=nextBooking).
type ListItem struct {
	JobView
	NextBooking *NextBooking `json:"nextBooking"`
}

// ListResult is a page of jobs. Items holds JobView, or ListItem with include=nextBooking.
type ListResult struct {
	Items      []any   `json:"items"`
	NextCursor *string `json:"nextCursor"`
}

var likeSpecial = regexp.MustCompile(`[\\%_]`)

// List is the filtered, cursor-paginated job listing. Without sort it is newest first by id (the original
// behaviour); with sort it is a keyset on (sort value, id), stable across pages while rows change.
func List(ctx context.Context, q db.Querier, f Filters, p *httpx.Principal) (*ListResult, error) {
	var where []string
	var params []any
	add := func(sql func(ph string) string, value any) {
		params = append(params, value)
		where = append(where, sql(fmt.Sprintf("$%d", len(params))))
	}
	ph := func() string { return fmt.Sprintf("$%d", len(params)) }

	if org := p.OrgScope(); org != nil {
		add(func(p string) string { return "j.assigned_org_id = " + p }, *org)
	}
	if f.JobType != "" {
		add(func(p string) string { return "j.job_type = ANY(" + p + ")" }, csv(f.JobType))
	}
	if f.Stage != "" {
		add(func(p string) string { return "j.stage = ANY(" + p + ")" }, csv(f.Stage))
	}
	if f.Category != "" {
		add(func(p string) string { return "j.stage_category = ANY(" + p + ")" }, csv(f.Category))
	}
	if f.Department != "" {
		add(func(p string) string { return "j.department = ANY(" + p + ")" }, csv(f.Department))
	}
	if f.Priority != "" {
		add(func(p string) string { return "j.priority = ANY(" + p + ")" }, csv(f.Priority))
	}
	if f.AssignedOrgID != "" {
		add(func(p string) string { return "j.assigned_org_id = " + p }, f.AssignedOrgID)
	}
	if f.ParentID != "" {
		add(func(p string) string { return "j.parent_id = " + p }, f.ParentID)
	}
	if f.CreatedAfter != "" {
		add(func(p string) string { return "j.created_at >= " + p }, f.CreatedAfter)
	}
	if f.CreatedBefore != "" {
		add(func(p string) string { return "j.created_at < " + p }, f.CreatedBefore)
	}
	if f.UpdatedAfter != "" {
		add(func(p string) string { return "j.updated_at >= " + p }, f.UpdatedAfter)
	}
	if f.OnHold != nil {
		not := "NOT "
		if *f.OnHold {
			not = ""
		}
		where = append(where, not+"EXISTS (SELECT 1 FROM holds h WHERE h.job_id = j.id AND h.cleared_at IS NULL)")
	}
	if f.HasAssignment != nil {
		// A live booking: one still to come or under way. A completed visit doesn't count (e.g. QA sent the work back).
		not := "NOT "
		if *f.HasAssignment {
			not = ""
		}
		where = append(where, not+"EXISTS (SELECT 1 FROM assignments a WHERE a.job_id = j.id AND a.status IN ('scheduled', 'en_route', 'on_site'))")
	}
	if f.Overdue != nil {
		late := "(j.stage_category IN ('open', 'active') AND j.sla_due_at IS NOT NULL AND j.sla_due_at < COALESCE(j.sla_paused_at, now()))"
		if *f.Overdue {
			where = append(where, late)
		} else {
			where = append(where, "NOT "+late)
		}
	}
	if f.SLADueBefore != "" {
		add(func(p string) string { return "j.sla_due_at < " + p }, f.SLADueBefore)
	}
	if f.CrewID != "" || f.ScheduledFrom != "" || f.ScheduledTo != "" {
		conds := []string{"a.job_id = j.id", "a.status <> 'cancelled'"}
		if f.CrewID != "" {
			params = append(params, csv(f.CrewID))
			conds = append(conds, "a.crew_id = ANY("+ph()+")")
		}
		if f.ScheduledFrom != "" {
			params = append(params, f.ScheduledFrom)
			conds = append(conds, "a.window_end > "+ph())
		}
		if f.ScheduledTo != "" {
			params = append(params, f.ScheduledTo)
			conds = append(conds, "a.window_start < "+ph())
		}
		where = append(where, "EXISTS (SELECT 1 FROM assignments a WHERE "+strings.Join(conds, " AND ")+")")
	}
	if f.Q != "" {
		add(func(p string) string { return "j.search_text ILIKE " + p }, "%"+likeSpecial.ReplaceAllString(f.Q, `\$0`)+"%")
	}
	if f.ExternalRef != "" {
		i := strings.Index(f.ExternalRef, ":")
		if i < 1 {
			return nil, httpx.BadRequest("invalid_filter", "externalRef must be system:externalId")
		}
		params = append(params, f.ExternalRef[:i], f.ExternalRef[i+1:])
		where = append(where, fmt.Sprintf("EXISTS (SELECT 1 FROM job_external_refs r WHERE r.job_id = j.id AND r.system = $%d AND r.external_id = $%d)", len(params)-1, len(params)))
	}
	if f.BBox != "" {
		n, err := numbers(f.BBox, 4, "bbox")
		if err != nil {
			return nil, err
		}
		params = append(params, n[0], n[1], n[2], n[3])
		c := len(params)
		where = append(where, fmt.Sprintf("j.location && ST_MakeEnvelope($%d, $%d, $%d, $%d, 4326)", c-3, c-2, c-1, c))
	}
	if f.Near != "" {
		n, err := numbers(f.Near, 3, "near (lon,lat,radiusMeters)")
		if err != nil {
			return nil, err
		}
		params = append(params, n[0], n[1], n[2])
		c := len(params)
		where = append(where, fmt.Sprintf("ST_DWithin(j.location::geography, ST_SetSRID(ST_MakePoint($%d, $%d), 4326)::geography, $%d)", c-2, c-1, c))
	}
	if f.CustomData != "" {
		var parsed any
		if err := json.Unmarshal([]byte(f.CustomData), &parsed); err != nil {
			return nil, httpx.BadRequest("invalid_filter", "customData must be a JSON object")
		}
		if _, ok := parsed.(map[string]any); !ok {
			return nil, httpx.BadRequest("invalid_filter", "customData must be a JSON object")
		}
		add(func(p string) string { return "j.custom_data @> " + p }, f.CustomData)
	}

	limit := 50
	if f.Limit != nil {
		limit = *f.Limit
	}
	if limit < 1 {
		limit = 1
	}
	if limit > 200 {
		limit = 200
	}
	var orderBy, sortCol string
	sort, hasSort := sorts[f.Sort]
	order := f.Order
	if order == "" {
		order = "desc"
		if hasSort {
			order = sort.defaultOrder
		}
	}
	if f.Sort != "" && hasSort {
		expr := sort.expr(order)
		dir := "DESC"
		cmp := "<"
		if order == "asc" {
			dir, cmp = "ASC", ">"
		}
		sortCol = fmt.Sprintf(", (%s)::text AS sort_value", expr)
		orderBy = fmt.Sprintf("%s %s, j.id %s", expr, dir, dir)
		if f.Cursor != "" {
			c, err := decodeSortCursor(f.Cursor, f.Sort, order)
			if err != nil {
				return nil, err
			}
			params = append(params, c.V, c.I)
			where = append(where, fmt.Sprintf("(%s, j.id) %s ($%d::%s, $%d)", expr, cmp, len(params)-1, sort.cast, len(params)))
		}
	} else {
		if f.Order == "asc" {
			return nil, httpx.BadRequest("invalid_filter", "order needs a sort (created, updated, slaDue or priority)")
		}
		orderBy = "j.id DESC"
		if f.Cursor != "" {
			raw, _ := base64.RawURLEncoding.DecodeString(strings.TrimRight(f.Cursor, "="))
			add(func(p string) string { return "j.id < " + p }, string(raw))
		}
	}

	params = append(params, limit+1)
	whereSQL := ""
	if len(where) > 0 {
		whereSQL = "WHERE " + strings.Join(where, " AND ")
	}
	sql := fmt.Sprintf("SELECT %s%s %s %s ORDER BY %s LIMIT $%d", Columns, sortCol, From, whereSQL, orderBy, len(params))
	rows, err := q.Query(ctx, sql, params...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var page []*Row
	var sortValues []string
	for rows.Next() {
		var sv string
		var r *Row
		if f.Sort != "" && hasSort {
			r, err = ScanRow(rows, &sv)
		} else {
			r, err = ScanRow(rows)
		}
		if err != nil {
			return nil, err
		}
		page = append(page, r)
		sortValues = append(sortValues, sv)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()

	hasMore := len(page) > limit
	if hasMore {
		page = page[:limit]
	}
	res := &ListResult{Items: []any{}}
	if hasMore {
		last := page[len(page)-1]
		var cur string
		if f.Sort != "" && hasSort {
			b, _ := json.Marshal(sortCursor{S: f.Sort, O: order, V: sortValues[len(page)-1], I: last.ID})
			cur = base64.RawURLEncoding.EncodeToString(b)
		} else {
			cur = base64.RawURLEncoding.EncodeToString([]byte(last.ID))
		}
		res.NextCursor = &cur
	}
	var bookings map[string]NextBooking
	for _, inc := range csv(f.Include) {
		if inc == "nextBooking" {
			ids := make([]string, len(page))
			for i, r := range page {
				ids[i] = r.ID
			}
			if bookings, err = nextBookings(ctx, q, ids); err != nil {
				return nil, err
			}
		}
	}
	for _, r := range page {
		if bookings != nil {
			item := ListItem{JobView: View(r)}
			if b, ok := bookings[r.ID]; ok {
				b := b
				item.NextBooking = &b
			}
			res.Items = append(res.Items, item)
		} else {
			res.Items = append(res.Items, View(r))
		}
	}
	return res, nil
}

const taskColumns = "id, job_id, department, title, description, status, assignee, due_at, stage, created_by, version, created_at, updated_at, completed_at"

func scanTask(s scanner) (*TaskRow, error) {
	var t TaskRow
	if err := s.Scan(&t.ID, &t.JobID, &t.Department, &t.Title, &t.Description, &t.Status, &t.Assignee, &t.DueAt, &t.Stage,
		&t.CreatedBy, &t.Version, &t.CreatedAt, &t.UpdatedAt, &t.CompletedAt); err != nil {
		return nil, err
	}
	return &t, nil
}

func collectTasks(rows interface {
	Next() bool
	Scan(...any) error
	Err() error
	Close()
}) ([]*TaskRow, error) {
	defer rows.Close()
	out := []*TaskRow{}
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// ListTasks is a job's tasks, oldest first.
func ListTasks(ctx context.Context, q db.Querier, jobID string) ([]*TaskRow, error) {
	rows, err := q.Query(ctx, "SELECT "+taskColumns+" FROM tasks WHERE job_id = $1 ORDER BY created_at, id", jobID)
	if err != nil {
		return nil, err
	}
	return collectTasks(rows)
}

// GetTaskRow loads a task by id, or nil.
func GetTaskRow(ctx context.Context, q db.Querier, id string, forUpdate bool) (*TaskRow, error) {
	sql := "SELECT " + taskColumns + " FROM tasks WHERE id = $1"
	if forUpdate {
		sql += " FOR UPDATE"
	}
	t, err := scanTask(q.QueryRow(ctx, sql, id))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, nil
		}
		return nil, err
	}
	return t, nil
}

const holdColumns = "id, job_id, type, reason, owner_department, expected_clear_at, created_by, created_at, cleared_at, cleared_by, clear_note"

func scanHold(s scanner) (*HoldRow, error) {
	var h HoldRow
	if err := s.Scan(&h.ID, &h.JobID, &h.Type, &h.Reason, &h.OwnerDepartment, &h.ExpectedClearAt, &h.CreatedBy, &h.CreatedAt,
		&h.ClearedAt, &h.ClearedBy, &h.ClearNote); err != nil {
		return nil, err
	}
	return &h, nil
}

func collectHolds(rows interface {
	Next() bool
	Scan(...any) error
	Err() error
	Close()
}) ([]*HoldRow, error) {
	defer rows.Close()
	out := []*HoldRow{}
	for rows.Next() {
		h, err := scanHold(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

// ListHolds is a job's holds, oldest first (only the open ones with openOnly).
func ListHolds(ctx context.Context, q db.Querier, jobID string, openOnly bool) ([]*HoldRow, error) {
	cond := ""
	if openOnly {
		cond = "AND cleared_at IS NULL"
	}
	rows, err := q.Query(ctx, "SELECT "+holdColumns+" FROM holds WHERE job_id = $1 "+cond+" ORDER BY created_at, id", jobID)
	if err != nil {
		return nil, err
	}
	return collectHolds(rows)
}
