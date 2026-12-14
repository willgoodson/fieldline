package scheduling

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
)

const (
	day          = 24 * time.Hour
	maxRangeDays = 31
)

func invalidRange() error {
	return httpx.BadRequest("invalid_range", "from/to must be ISO date-times with from < to")
}

func checkRange(from, to time.Time, okFrom, okTo bool) error {
	if !okFrom || !okTo || !to.After(from) {
		return invalidRange()
	}
	if to.Sub(from) > maxRangeDays*day {
		return httpx.BadRequest("invalid_range", fmt.Sprintf("range cannot exceed %d days", maxRangeDays))
	}
	return nil
}

// ScheduleQuery is the query of GET /schedule.
type ScheduleQuery struct {
	From             *string `json:"from"`
	To               *string `json:"to"`
	CrewID           *string `json:"crewId"`
	Department       *string `json:"department"`
	IncludeCancelled *bool   `json:"includeCancelled"`
}

type boardCrew struct {
	ID         string  `json:"id"`
	Key        string  `json:"key"`
	Name       string  `json:"name"`
	OrgID      string  `json:"orgId"`
	Department *string `json:"department"`
}

type boardJob struct {
	ID            string          `json:"id"`
	Number        string          `json:"number"`
	Title         string          `json:"title"`
	JobType       string          `json:"jobType"`
	Priority      string          `json:"priority"`
	Stage         string          `json:"stage"`
	StageCategory string          `json:"stageCategory"`
	Department    *string         `json:"department"`
	Location      json.RawMessage `json:"location"`
	Address       json.RawMessage `json:"address"`
	OnHold        bool            `json:"onHold"`
}

// ScheduleItem is a booking on the dispatch board.
type ScheduleItem struct {
	AssignmentView
	Crew boardCrew `json:"crew"`
	Job  boardJob  `json:"job"`
}

// ScheduleResult is the body of GET /schedule.
type ScheduleResult struct {
	From  string         `json:"from"`
	To    string         `json:"to"`
	Items []ScheduleItem `json:"items"`
}

// Schedule is the dispatch board: bookings overlapping a time range, with job and crew summaries.
func Schedule(ctx context.Context, q db.Querier, p *httpx.Principal, f ScheduleQuery) (*ScheduleResult, error) {
	var from, to time.Time
	okFrom, okTo := true, true
	if f.From != nil {
		from, okFrom = parseDate(*f.From)
	} else {
		from = time.Now().UTC().Truncate(day)
	}
	if f.To != nil {
		to, okTo = parseDate(*f.To)
	} else {
		to = from.Add(7 * day)
	}
	if err := checkRange(from, to, okFrom, okTo); err != nil {
		return nil, err
	}
	includeCancelled := f.IncludeCancelled != nil && *f.IncludeCancelled
	rows, err := q.Query(ctx, `SELECT a.id, a.job_id, a.crew_id, a.window_start, a.window_end, a.estimated_minutes, a.status, a.notes, a.created_by, a.version, a.created_at, a.updated_at,
            c.key, c.name, c.org_id, c.department,
            j.number, j.title, j.job_type, j.priority, j.stage, j.stage_category,
            j.department, ST_AsGeoJSON(j.location)::jsonb, j.address,
            EXISTS (SELECT 1 FROM holds h WHERE h.job_id = j.id AND h.cleared_at IS NULL)
     FROM assignments a JOIN crews c ON c.id = a.crew_id JOIN jobs j ON j.id = a.job_id
     WHERE tstzrange(a.window_start, a.window_end) && tstzrange($1, $2)
       AND ($3 OR a.status <> 'cancelled')
       AND ($4::text IS NULL OR a.crew_id = $4)
       AND ($5::text IS NULL OR c.department = $5)
       AND ($6::text IS NULL OR c.org_id = $6)
     ORDER BY c.key, a.window_start`, from, to, includeCancelled, f.CrewID, f.Department, p.OrgScope())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []ScheduleItem{}
	for rows.Next() {
		var a AssignmentRow
		var it ScheduleItem
		dest := append(assignmentDest(&a), &it.Crew.Key, &it.Crew.Name, &it.Crew.OrgID, &it.Crew.Department,
			&it.Job.Number, &it.Job.Title, &it.Job.JobType, &it.Job.Priority, &it.Job.Stage, &it.Job.StageCategory,
			&it.Job.Department, &it.Job.Location, &it.Job.Address, &it.Job.OnHold)
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		it.AssignmentView = ViewOfAssignment(&a)
		it.Crew.ID, it.Job.ID = a.CrewID, a.JobID
		items = append(items, it)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return &ScheduleResult{From: httpx.ISOTime(from), To: httpx.ISOTime(to), Items: items}, nil
}

// MyWorkQuery is the query of GET /me/work.
type MyWorkQuery struct {
	From *string `json:"from"`
	To   *string `json:"to"`
}

type workCrew struct {
	ID         string  `json:"id"`
	Key        string  `json:"key"`
	Name       string  `json:"name"`
	OrgID      string  `json:"orgId"`
	Department *string `json:"department"`
	IsLead     bool    `json:"isLead"`
}

type bookingCrew struct {
	ID   string `json:"id"`
	Key  string `json:"key"`
	Name string `json:"name"`
}

// Booking is one of a field user's bookings with its crew and full job.
type Booking struct {
	AssignmentView
	Crew bookingCrew  `json:"crew"`
	Job  jobs.JobView `json:"job"`
}

// MyWorkResult is the body of GET /me/work.
type MyWorkResult struct {
	From     string         `json:"from"`
	To       string         `json:"to"`
	Crews    []workCrew     `json:"crews"`
	Bookings []Booking      `json:"bookings"`
	OpenJobs []jobs.JobView `json:"openJobs"`
}

const openJobsLimit = 100

// MyWork is a field user's working view, in one call:
//   - crews: the active crews they are on. A contractor on no crew gets all of their company's crews, so a
//     contractor office login still sees the company's work.
//   - bookings: those crews' non-cancelled bookings overlapping [from, to), each with the full job.
//   - openJobs: open or active jobs not booked to those crews in the range, for my or my crews' departments (for
//     contractors every open job assigned to their company). Most urgent first.
func MyWork(ctx context.Context, q db.Querier, p *httpx.Principal, f MyWorkQuery) (*MyWorkResult, error) {
	var from, to time.Time
	okFrom, okTo := true, true
	if f.From != nil {
		from, okFrom = parseDate(*f.From)
	} else {
		from = time.Now().UTC().Add(-day).Truncate(time.Millisecond)
	}
	if f.To != nil {
		to, okTo = parseDate(*f.To)
	} else {
		to = from.Add(9 * day)
	}
	if err := checkRange(from, to, okFrom, okTo); err != nil {
		return nil, err
	}
	org := p.OrgScope()

	loadCrews := func(sql string, args ...any) ([]workCrew, error) {
		rows, err := q.Query(ctx, sql, args...)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		out := []workCrew{}
		for rows.Next() {
			var c workCrew
			if err := rows.Scan(&c.ID, &c.Key, &c.Name, &c.OrgID, &c.Department, &c.IsLead); err != nil {
				return nil, err
			}
			out = append(out, c)
		}
		return out, rows.Err()
	}
	crews, err := loadCrews(`SELECT c.id, c.key, c.name, c.org_id, c.department, m.is_lead
     FROM crews c JOIN crew_members m ON m.crew_id = c.id
     WHERE m.client_id = $1 AND c.active AND ($2::text IS NULL OR c.org_id = $2)
     ORDER BY c.name`, p.ClientID, org)
	if err != nil {
		return nil, err
	}
	if len(crews) == 0 && org != nil {
		crews, err = loadCrews(`SELECT id, key, name, org_id, department, false AS is_lead FROM crews WHERE org_id = $1 AND active ORDER BY name`, *org)
		if err != nil {
			return nil, err
		}
	}
	crewIDs := make([]string, len(crews))
	crewByID := map[string]workCrew{}
	for i, c := range crews {
		crewIDs[i] = c.ID
		crewByID[c.ID] = c
	}

	brows, err := q.Query(ctx, `SELECT `+assignmentColumns+` FROM assignments a
     WHERE a.crew_id = ANY($1) AND a.status <> 'cancelled' AND tstzrange(a.window_start, a.window_end) && tstzrange($2, $3)
     ORDER BY a.window_start, a.id`, crewIDs, from, to)
	if err != nil {
		return nil, err
	}
	var bookingRows []*AssignmentRow
	for brows.Next() {
		a, err := scanAssignment(brows)
		if err != nil {
			brows.Close()
			return nil, err
		}
		bookingRows = append(bookingRows, a)
	}
	brows.Close()
	if err := brows.Err(); err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	jobIDs := []string{}
	for _, b := range bookingRows {
		if !seen[b.JobID] {
			seen[b.JobID] = true
			jobIDs = append(jobIDs, b.JobID)
		}
	}
	jrows, err := jobs.FetchJobsByIDs(ctx, q, jobIDs)
	if err != nil {
		return nil, err
	}
	jobViews := map[string]jobs.JobView{}
	for _, j := range jrows {
		jobViews[j.ID] = jobs.View(j)
	}

	deptSeen := map[string]bool{}
	departments := []string{}
	for _, d := range p.Departments {
		if !deptSeen[d] {
			deptSeen[d] = true
			departments = append(departments, d)
		}
	}
	for _, c := range crews {
		if c.Department != nil && *c.Department != "" && !deptSeen[*c.Department] {
			deptSeen[*c.Department] = true
			departments = append(departments, *c.Department)
		}
	}
	orows, err := q.Query(ctx, jobs.Select+fmt.Sprintf(`
     WHERE j.stage_category IN ('open', 'active')
       AND NOT (j.id = ANY($1))
       AND (CASE WHEN $2::text IS NOT NULL THEN j.assigned_org_id = $2 ELSE j.department = ANY($3) END)
     ORDER BY CASE j.priority WHEN 'emergency' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
              j.sla_due_at NULLS LAST, j.created_at
     LIMIT %d`, openJobsLimit), jobIDs, org, departments)
	if err != nil {
		return nil, err
	}
	defer orows.Close()
	openJobs := []jobs.JobView{}
	for orows.Next() {
		r, err := jobs.ScanRow(orows)
		if err != nil {
			return nil, err
		}
		openJobs = append(openJobs, jobs.View(r))
	}
	if err := orows.Err(); err != nil {
		return nil, err
	}

	bookings := make([]Booking, 0, len(bookingRows))
	for _, b := range bookingRows {
		c := crewByID[b.CrewID]
		bookings = append(bookings, Booking{AssignmentView: ViewOfAssignment(b), Crew: bookingCrew{ID: c.ID, Key: c.Key, Name: c.Name}, Job: jobViews[b.JobID]})
	}
	return &MyWorkResult{From: httpx.ISOTime(from), To: httpx.ISOTime(to), Crews: crews, Bookings: bookings, OpenJobs: openJobs}, nil
}

// MyJobIDs are the jobs a field user works: those booked (non-cancelled) to any crew they belong to.
func MyJobIDs(ctx context.Context, q db.Querier, clientID string) ([]string, error) {
	rows, err := q.Query(ctx, `SELECT DISTINCT a.job_id FROM assignments a JOIN crew_members m ON m.crew_id = a.crew_id
     WHERE m.client_id = $1 AND a.status <> 'cancelled'`, clientID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}
