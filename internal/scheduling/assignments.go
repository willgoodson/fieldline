package scheduling

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/workflow"
)

// Allowed assignment status moves; completed and cancelled are final.
var statusFlow = map[string][]string{
	"scheduled": {"en_route", "on_site", "completed", "cancelled"},
	"en_route":  {"scheduled", "on_site", "cancelled"},
	"on_site":   {"completed", "cancelled"},
	"completed": {},
	"cancelled": {},
}

// Roles that plan work (create and move assignments) rather than only report progress on them.
var planners = []string{"admin", "dispatcher", "department_lead", "service"}

func isPlanner(role string) bool { return slices.Contains(planners, role) }

// AssignmentRow is a crew booking.
type AssignmentRow struct {
	ID               string
	JobID            string
	CrewID           string
	WindowStart      time.Time
	WindowEnd        time.Time
	EstimatedMinutes *int
	Status           string
	Notes            *string
	CreatedBy        string
	Version          int
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

// AssignmentView is the API shape of a booking.
type AssignmentView struct {
	ID               string  `json:"id"`
	JobID            string  `json:"jobId"`
	CrewID           string  `json:"crewId"`
	WindowStart      string  `json:"windowStart"`
	WindowEnd        string  `json:"windowEnd"`
	EstimatedMinutes *int    `json:"estimatedMinutes"`
	Status           string  `json:"status"`
	Notes            *string `json:"notes"`
	CreatedBy        string  `json:"createdBy"`
	Version          int     `json:"version"`
	CreatedAt        string  `json:"createdAt"`
	UpdatedAt        string  `json:"updatedAt"`
}

// ViewOfAssignment renders a booking.
func ViewOfAssignment(a *AssignmentRow) AssignmentView {
	return AssignmentView{ID: a.ID, JobID: a.JobID, CrewID: a.CrewID, WindowStart: httpx.ISOTime(a.WindowStart), WindowEnd: httpx.ISOTime(a.WindowEnd),
		EstimatedMinutes: a.EstimatedMinutes, Status: a.Status, Notes: a.Notes, CreatedBy: a.CreatedBy, Version: a.Version,
		CreatedAt: httpx.ISOTime(a.CreatedAt), UpdatedAt: httpx.ISOTime(a.UpdatedAt)}
}

// assignmentColumns is the column list scanAssignment reads (prefix it with an alias when joining).
const assignmentColumns = "id, job_id, crew_id, window_start, window_end, estimated_minutes, status, notes, created_by, version, created_at, updated_at"

func assignmentDest(a *AssignmentRow) []any {
	return []any{&a.ID, &a.JobID, &a.CrewID, &a.WindowStart, &a.WindowEnd, &a.EstimatedMinutes, &a.Status, &a.Notes, &a.CreatedBy, &a.Version, &a.CreatedAt, &a.UpdatedAt}
}

func scanAssignment(s interface{ Scan(dest ...any) error }) (*AssignmentRow, error) {
	var a AssignmentRow
	if err := s.Scan(assignmentDest(&a)...); err != nil {
		return nil, err
	}
	return &a, nil
}

// Conflict is another live booking of the same crew that overlaps a window (a warning only).
type Conflict struct {
	AssignmentID string `json:"assignmentId"`
	JobID        string `json:"jobId"`
	JobNumber    string `json:"jobNumber"`
	WindowStart  string `json:"windowStart"`
	WindowEnd    string `json:"windowEnd"`
}

// Result is a booking with the overlaps it caused.
type Result struct {
	Assignment AssignmentView `json:"assignment"`
	Conflicts  []Conflict     `json:"conflicts"`
	// Transitioned names the workflow step the booking ran by itself (a transition marked onBooking), if any.
	Transitioned string `json:"transitioned,omitempty"`
}

// findConflicts lists other active bookings of the same crew that overlap the window (double-booking is a warning,
// not an error).
func findConflicts(ctx context.Context, q db.Querier, crewID string, start, end time.Time, excludeID string) ([]Conflict, error) {
	var excl *string
	if excludeID != "" {
		excl = &excludeID
	}
	rows, err := q.Query(ctx, `SELECT a.id, a.job_id, j.number, a.window_start, a.window_end FROM assignments a JOIN jobs j ON j.id = a.job_id
     WHERE a.crew_id = $1 AND a.status NOT IN ('cancelled', 'completed') AND a.id IS DISTINCT FROM $4
       AND tstzrange(a.window_start, a.window_end) && tstzrange($2, $3)
     ORDER BY a.window_start`, crewID, start, end, excl)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Conflict{}
	for rows.Next() {
		var c Conflict
		var s, e time.Time
		if err := rows.Scan(&c.AssignmentID, &c.JobID, &c.JobNumber, &s, &e); err != nil {
			return nil, err
		}
		c.WindowStart, c.WindowEnd = httpx.ISOTime(s), httpx.ISOTime(e)
		out = append(out, c)
	}
	return out, rows.Err()
}

// parseDate is JavaScript's `new Date(s)` for the ISO date-times the contract allows, at millisecond precision.
func parseDate(s string) (time.Time, bool) {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999", "2006-01-02"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC().Truncate(time.Millisecond), true
		}
	}
	return time.Time{}, false
}

func parseWindow(start, end string) (time.Time, time.Time, error) {
	s, ok1 := parseDate(start)
	e, ok2 := parseDate(end)
	if !ok1 || !ok2 {
		return s, e, httpx.BadRequest("invalid_window", "windowStart and windowEnd must be ISO date-times")
	}
	if !e.After(s) {
		return s, e, httpx.BadRequest("invalid_window", "windowEnd must be after windowStart")
	}
	return s, e, nil
}

// Ctx is who is calling and from which request.
type Ctx = jobs.Ctx

func emit(ctx context.Context, c Ctx, tx pgx.Tx, typ, jobID string, data map[string]any) error {
	_, err := events.Emit(ctx, tx, events.New{Type: typ, JobID: jobID, Actor: c.Principal.Actor(), RequestID: c.RequestID, Data: data})
	return err
}

// A cancelled job keeps no live crew bookings: those not yet on site are cancelled with it, so they leave the crew's
// calendar, the board and calendar feeds. A crew already on site is left alone; they close the visit themselves.
func init() {
	jobs.OnCancelled(func(ctx context.Context, c Ctx, tx pgx.Tx, jobID string) error {
		rows, err := tx.Query(ctx, `UPDATE assignments SET status = 'cancelled', version = version + 1, updated_at = now()
         WHERE job_id = $1 AND status IN ('scheduled', 'en_route') RETURNING `+assignmentColumns, jobID)
		if err != nil {
			return err
		}
		var cancelled []*AssignmentRow
		for rows.Next() {
			a, err := scanAssignment(rows)
			if err != nil {
				rows.Close()
				return err
			}
			cancelled = append(cancelled, a)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, a := range cancelled {
			if err := emit(ctx, c, tx, "assignment.cancelled", jobID, map[string]any{"assignment": ViewOfAssignment(a),
				"changes": map[string]any{"status": map[string]any{"to": "cancelled"}}, "conflicts": []Conflict{}, "reason": "job cancelled"}); err != nil {
				return err
			}
		}
		return nil
	})
}

// CreateAssignmentInput is the body of POST /jobs/{id}/assignments.
type CreateAssignmentInput struct {
	CrewID           string  `json:"crewId"`
	WindowStart      string  `json:"windowStart"`
	WindowEnd        string  `json:"windowEnd"`
	EstimatedMinutes *int    `json:"estimatedMinutes"`
	Notes            *string `json:"notes"`
	// ReassignOrg allows booking a crew from a different org than the job is assigned to (reassigns the job).
	ReassignOrg bool `json:"reassignOrg"`
	// Advance runs the job's onBooking workflow step after booking (the pages always ask for it).
	Advance bool `json:"advance"`
}

func moveJobToOrg(ctx context.Context, c Ctx, tx pgx.Tx, job *jobs.Row, orgID string) error {
	if _, err := tx.Exec(ctx, "UPDATE jobs SET assigned_org_id = $2, version = version + 1, updated_at = now() WHERE id = $1", job.ID, orgID); err != nil {
		return err
	}
	updated, err := jobs.FetchJob(ctx, tx, job.ID, nil)
	if err != nil {
		return err
	}
	return emit(ctx, c, tx, "job.assigned", job.ID, map[string]any{"job": jobs.View(updated), "assignedOrgId": orgID, "previousOrgId": job.AssignedOrgID})
}

// CreateAssignment books a crew onto a job for a time window.
func CreateAssignment(ctx context.Context, c Ctx, jobID string, in CreateAssignmentInput) (*AssignmentRow, []Conflict, error) {
	if !isPlanner(c.Principal.Role) {
		return nil, nil, httpx.Forbidden(fmt.Sprintf("role '%s' cannot schedule crews", c.Principal.Role))
	}
	start, end, err := parseWindow(in.WindowStart, in.WindowEnd)
	if err != nil {
		return nil, nil, err
	}
	var conflicts []Conflict
	a, err := db.InTx(ctx, c.DB, func(tx pgx.Tx) (*AssignmentRow, error) {
		if _, err := tx.Exec(ctx, "SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE", jobID); err != nil {
			return nil, err
		}
		job, err := jobs.FetchJob(ctx, tx, jobID, c.Principal)
		if err != nil {
			return nil, err
		}
		// A department lead books crews only for jobs in their own departments.
		if c.Principal.Role == "department_lead" {
			if err := jobs.AssertMayChangeJob(ctx, tx, c.Principal, job, "book crews"); err != nil {
				return nil, err
			}
		}
		if workflow.IsTerminal(job.StageCategory) {
			return nil, httpx.Conflict("job_closed", "job is "+job.StageCategory)
		}
		crew, err := GetCrew(ctx, tx, in.CrewID, nil)
		if err != nil {
			return nil, err
		}
		if !crew.Active {
			return nil, httpx.Conflict("crew_inactive", fmt.Sprintf("crew '%s' is inactive", crew.Key))
		}
		// Booking a crew makes the job visible to (and workable by) the crew's org.
		if job.AssignedOrgID == nil || *job.AssignedOrgID != crew.OrgID {
			if job.AssignedOrgID != nil && !in.ReassignOrg {
				return nil, httpx.Conflict("org_mismatch", "job is assigned to another org; pass reassignOrg: true to move it to the crew's org",
					map[string]any{"jobOrgId": *job.AssignedOrgID, "crewOrgId": crew.OrgID})
			}
			if err := moveJobToOrg(ctx, c, tx, job, crew.OrgID); err != nil {
				return nil, err
			}
		}
		conflicts, err = findConflicts(ctx, tx, crew.ID, start, end, "")
		if err != nil {
			return nil, err
		}
		a, err := scanAssignment(tx.QueryRow(ctx, `INSERT INTO assignments (id, job_id, crew_id, window_start, window_end, estimated_minutes, status, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'scheduled', $7, $8) RETURNING `+assignmentColumns,
			ids.New("asg"), jobID, crew.ID, start, end, in.EstimatedMinutes, in.Notes, c.Principal.ClientID))
		if err != nil {
			return nil, err
		}
		err = emit(ctx, c, tx, "assignment.created", jobID, map[string]any{"assignment": ViewOfAssignment(a),
			"crew": map[string]any{"id": crew.ID, "key": crew.Key, "name": crew.Name}, "conflicts": conflicts})
		return a, err
	})
	if err != nil {
		return nil, nil, err
	}
	return a, conflicts, nil
}

// GetAssignment loads a booking; 404 when missing or its job is outside the caller's scope.
func GetAssignment(ctx context.Context, q db.Querier, id string, p *httpx.Principal) (*AssignmentRow, error) {
	a, err := scanAssignment(q.QueryRow(ctx, "SELECT "+assignmentColumns+" FROM assignments WHERE id = $1", id))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, httpx.NotFound("Assignment")
		}
		return nil, err
	}
	if _, err := jobs.FetchJob(ctx, q, a.JobID, p); err != nil { // scoping
		return nil, err
	}
	return a, nil
}

// UpdateAssignmentInput is a PATCH of a booking; the Has flags say which keys the request carried (`k in patch`).
type UpdateAssignmentInput struct {
	CrewID           *string
	WindowStart      *string
	WindowEnd        *string
	EstimatedMinutes *int
	Status           *string
	Notes            *string
	// ReassignOrg: moving to a crew from a different org moves the job to that org too (as when booking).
	ReassignOrg *bool

	HasCrewID, HasWindowStart, HasWindowEnd, HasEstimated, HasReassign, HasNotes bool
}

func (p UpdateAssignmentInput) planning() bool {
	return p.HasCrewID || p.HasWindowStart || p.HasWindowEnd || p.HasEstimated || p.HasReassign
}

// UpdateAssignment reschedules, re-crews or reports progress on a booking.
func UpdateAssignment(ctx context.Context, c Ctx, id string, patch UpdateAssignmentInput, expected *int) (*AssignmentRow, []Conflict, error) {
	var conflicts []Conflict
	a, err := db.InTx(ctx, c.DB, func(tx pgx.Tx) (*AssignmentRow, error) {
		a, cf, err := UpdateAssignmentTx(ctx, c, tx, id, patch, expected)
		conflicts = cf
		return a, err
	})
	if err != nil {
		return nil, nil, err
	}
	return a, conflicts, nil
}

func isCrewMember(ctx context.Context, q db.Querier, crewID, clientID string) (bool, error) {
	return db.Exists(ctx, q, "SELECT 1 FROM crew_members WHERE crew_id = $1 AND client_id = $2", crewID, clientID)
}

// UpdateAssignmentTx is UpdateAssignment inside a caller's transaction (e.g. re-timing a whole day at once).
func UpdateAssignmentTx(ctx context.Context, c Ctx, tx pgx.Tx, id string, patch UpdateAssignmentInput, expected *int) (*AssignmentRow, []Conflict, error) {
	p := c.Principal
	current, err := scanAssignment(tx.QueryRow(ctx, "SELECT "+assignmentColumns+" FROM assignments WHERE id = $1 FOR UPDATE", id))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, nil, httpx.NotFound("Assignment")
		}
		return nil, nil, err
	}
	job, err := jobs.FetchJob(ctx, tx, current.JobID, p)
	if err != nil {
		return nil, nil, err
	}
	// A department lead re-plans or cancels bookings only on jobs in their own departments.
	if p.Role == "department_lead" {
		if err := jobs.AssertMayChangeJob(ctx, tx, p, job, "change bookings"); err != nil {
			return nil, nil, err
		}
	}
	if expected != nil && *expected != current.Version {
		return nil, nil, httpx.PreconditionFailed(fmt.Sprintf("assignment is at version %d, request expected %d", current.Version, *expected),
			map[string]any{"currentVersion": current.Version})
	}
	if !isPlanner(p.Role) {
		// Crew members report progress on their own bookings; they cannot re-plan them.
		if patch.planning() {
			return nil, nil, httpx.Forbidden("only planners can move or re-crew an assignment")
		}
		member, err := isCrewMember(ctx, tx, current.CrewID, p.ClientID)
		if err != nil {
			return nil, nil, err
		}
		if !member {
			return nil, nil, httpx.Forbidden("you are not on this crew")
		}
	}
	if current.Status == "completed" || current.Status == "cancelled" {
		return nil, nil, httpx.Conflict("assignment_closed", "assignment is "+current.Status)
	}
	if patch.Status != nil && *patch.Status != current.Status && !slices.Contains(statusFlow[current.Status], *patch.Status) {
		return nil, nil, httpx.Conflict("invalid_status_change", fmt.Sprintf("cannot go from '%s' to '%s'", current.Status, *patch.Status),
			map[string]any{"allowed": statusFlow[current.Status]})
	}

	crewID := current.CrewID
	if patch.CrewID != nil {
		crewID = *patch.CrewID
	}
	if patch.CrewID != nil && *patch.CrewID != "" && *patch.CrewID != current.CrewID {
		crew, err := GetCrew(ctx, tx, *patch.CrewID, nil)
		if err != nil {
			return nil, nil, err
		}
		job, err := jobs.FetchJob(ctx, tx, current.JobID, nil)
		if err != nil {
			return nil, nil, err
		}
		if !crew.Active {
			return nil, nil, httpx.Conflict("crew_inactive", fmt.Sprintf("crew '%s' is inactive", crew.Key))
		}
		if job.AssignedOrgID == nil || *job.AssignedOrgID != crew.OrgID {
			if job.AssignedOrgID != nil && !(patch.ReassignOrg != nil && *patch.ReassignOrg) {
				return nil, nil, httpx.Conflict("org_mismatch",
					"the new crew belongs to a different org than the job; pass reassignOrg: true to move the job to the crew's org",
					map[string]any{"jobOrgId": *job.AssignedOrgID, "crewOrgId": crew.OrgID})
			}
			if err := moveJobToOrg(ctx, c, tx, job, crew.OrgID); err != nil {
				return nil, nil, err
			}
		}
	}
	ws, we := httpx.ISOTime(current.WindowStart), httpx.ISOTime(current.WindowEnd)
	if patch.WindowStart != nil {
		ws = *patch.WindowStart
	}
	if patch.WindowEnd != nil {
		we = *patch.WindowEnd
	}
	start, end, err := parseWindow(ws, we)
	if err != nil {
		return nil, nil, err
	}

	next, err := scanAssignment(tx.QueryRow(ctx, `UPDATE assignments SET crew_id = $2, window_start = $3, window_end = $4,
              estimated_minutes = CASE WHEN $8 THEN $5 ELSE estimated_minutes END,
              status = COALESCE($6, status), notes = CASE WHEN $9 THEN $7 ELSE notes END,
              version = version + 1, updated_at = now()
       WHERE id = $1 RETURNING `+assignmentColumns, id, crewID, start, end, patch.EstimatedMinutes, patch.Status, patch.Notes, patch.HasEstimated, patch.HasNotes))
	if err != nil {
		return nil, nil, err
	}
	before, after := ViewOfAssignment(current), ViewOfAssignment(next)
	changes := map[string]any{}
	diff := func(k string, a, b any) {
		if a != b {
			changes[k] = map[string]any{"from": a, "to": b}
		}
	}
	diff("crewId", before.CrewID, after.CrewID)
	diff("windowStart", before.WindowStart, after.WindowStart)
	diff("windowEnd", before.WindowEnd, after.WindowEnd)
	diff("estimatedMinutes", intPtr(before.EstimatedMinutes), intPtr(after.EstimatedMinutes))
	diff("status", before.Status, after.Status)
	diff("notes", strPtr(before.Notes), strPtr(after.Notes))
	conflicts := []Conflict{}
	if next.Status != "cancelled" {
		conflicts, err = findConflicts(ctx, tx, next.CrewID, next.WindowStart, next.WindowEnd, next.ID)
		if err != nil {
			return nil, nil, err
		}
	}
	if len(changes) > 0 {
		typ := "assignment.updated"
		if next.Status == "cancelled" {
			typ = "assignment.cancelled"
		}
		if err := emit(ctx, c, tx, typ, next.JobID, map[string]any{"assignment": after, "changes": changes, "conflicts": conflicts}); err != nil {
			return nil, nil, err
		}
	}
	return next, conflicts, nil
}

func intPtr(p *int) any {
	if p == nil {
		return nil
	}
	return *p
}

func strPtr(p *string) any {
	if p == nil {
		return nil
	}
	return *p
}

// ListJobAssignments lists a job's bookings by start.
func ListJobAssignments(ctx context.Context, q db.Querier, jobID string, p *httpx.Principal) ([]*AssignmentRow, error) {
	if _, err := jobs.FetchJob(ctx, q, jobID, p); err != nil {
		return nil, err
	}
	rows, err := q.Query(ctx, "SELECT "+assignmentColumns+" FROM assignments WHERE job_id = $1 ORDER BY window_start", jobID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*AssignmentRow{}
	for rows.Next() {
		a, err := scanAssignment(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}
