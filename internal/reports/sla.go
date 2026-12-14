package reports

import (
	"context"
	"fmt"
	"math"
	"strconv"
	"time"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
)

// AssertInternal: reports are internal; contractors see their own jobs' history, not company-wide performance.
func AssertInternal(p *httpx.Principal) error {
	if p.Role == "contractor" {
		return httpx.Forbidden("reports are not available to contractors")
	}
	return nil
}

var groupColumns = map[string]string{"department": "COALESCE(h.department, 'none')", "stage": "h.stage", "jobType": "j.job_type"}

// round2 is Math.round(n * 100) / 100.
func round2(n *float64) *float64 {
	if n == nil {
		return nil
	}
	v := math.Floor(*n*100+0.5) / 100
	return &v
}

// SLAQuery is a GET /reports/sla request after range defaults.
type SLAQuery struct {
	From, To   time.Time
	GroupBy    string
	Department *string
	JobType    *string
}

type slaItem struct {
	Key                string   `json:"key"`
	Stints             int      `json:"stints"`
	WithSLA            int      `json:"withSla"`
	Breached           int      `json:"breached"`
	BreachRate         *float64 `json:"breachRate"`
	MedianWorkingHours *float64 `json:"medianWorkingHours"`
	P90WorkingHours    *float64 `json:"p90WorkingHours"`
	AvgHoursOnHold     *float64 `json:"avgHoursOnHold"`
}

// SLASummary is the SLA performance of stage stints that ended in [from, to). Working time is wall-clock time in
// the stage minus time spent on hold. Only stages that have an SLA count towards breach rate; all count towards
// durations.
func SLASummary(ctx context.Context, q db.Querier, f SLAQuery) (any, error) {
	group := groupColumns[f.GroupBy]
	rows, err := q.Query(ctx,
		`SELECT `+group+` AS key,
            count(*)::int AS stints,
            count(*) FILTER (WHERE h.sla_due_at IS NOT NULL)::int AS with_sla,
            count(*) FILTER (WHERE h.breached)::int AS breached,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY w.hours) AS median_h,
            percentile_cont(0.9) WITHIN GROUP (ORDER BY w.hours) AS p90_h,
            (avg(h.paused_seconds) / 3600.0)::float8 AS avg_paused_h
     FROM job_stage_history h
     JOIN jobs j ON j.id = h.job_id
     CROSS JOIN LATERAL (SELECT greatest(0, extract(epoch FROM h.exited_at - h.entered_at) - h.paused_seconds) / 3600.0 AS hours) w
     WHERE h.exited_at >= $1 AND h.exited_at < $2 AND h.category IN ('open', 'active')
       AND ($3::text IS NULL OR h.department = $3) AND ($4::text IS NULL OR j.job_type = $4)
     GROUP BY 1 ORDER BY 1`, f.From, f.To, f.Department, f.JobType)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []slaItem{}
	for rows.Next() {
		var it slaItem
		var median, p90, avg *float64
		if err := rows.Scan(&it.Key, &it.Stints, &it.WithSLA, &it.Breached, &median, &p90, &avg); err != nil {
			return nil, err
		}
		if it.WithSLA > 0 {
			v := math.Floor(float64(it.Breached)/float64(it.WithSLA)*1000+0.5) / 1000
			it.BreachRate = &v
		}
		it.MedianWorkingHours, it.P90WorkingHours, it.AvgHoursOnHold = round2(median), round2(p90), round2(avg)
		items = append(items, it)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return struct {
		From    string    `json:"from"`
		To      string    `json:"to"`
		GroupBy string    `json:"groupBy"`
		Items   []slaItem `json:"items"`
	}{httpx.ISOTime(f.From), httpx.ISOTime(f.To), f.GroupBy, items}, nil
}

type atRiskItem struct {
	JobID         string   `json:"jobId"`
	Number        string   `json:"number"`
	Title         string   `json:"title"`
	JobType       string   `json:"jobType"`
	Stage         string   `json:"stage"`
	Department    *string  `json:"department"`
	Priority      string   `json:"priority"`
	SLADueAt      string   `json:"slaDueAt"`
	MinutesLeft   int64    `json:"minutesLeft"`
	Overdue       bool     `json:"overdue"`
	Paused        bool     `json:"paused"`
	OpenHoldTypes []string `json:"openHoldTypes"`
	InStageSince  string   `json:"inStageSince"`
}

// AtRisk lists open work that is overdue or due within withinHours, most urgent first. Paused jobs are listed but
// flagged.
func AtRisk(ctx context.Context, q db.Querier, withinHours float64, department, jobType *string, limit *int) (any, error) {
	lim := 200
	if limit != nil {
		lim = *limit
	}
	if lim > 1000 {
		lim = 1000
	}
	// make_interval(hours => int): a fractional value is the database's to refuse, as in the TypeScript server.
	var hours any = strconv.FormatFloat(withinHours, 'f', -1, 64)
	if withinHours == math.Trunc(withinHours) {
		hours = int(withinHours)
	}
	rows, err := q.Query(ctx,
		`SELECT j.id, j.number, j.title, j.job_type, j.stage, j.department, j.priority, j.sla_due_at, j.sla_paused_at, j.stage_entered_at,
            (SELECT array_agg(DISTINCT h.type) FROM holds h WHERE h.job_id = j.id AND h.cleared_at IS NULL) AS open_hold_types
     FROM jobs j
     WHERE j.stage_category IN ('open', 'active') AND j.sla_due_at IS NOT NULL
       AND j.sla_due_at < now() + make_interval(hours => $1)
       AND ($2::text IS NULL OR j.department = $2) AND ($3::text IS NULL OR j.job_type = $3)
     ORDER BY (j.sla_paused_at IS NOT NULL), j.sla_due_at LIMIT $4`, hours, department, jobType, lim)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	now := time.Now()
	items := []atRiskItem{}
	for rows.Next() {
		var it atRiskItem
		var due, entered time.Time
		var paused *time.Time
		var holds []string
		if err := rows.Scan(&it.JobID, &it.Number, &it.Title, &it.JobType, &it.Stage, &it.Department, &it.Priority, &due, &paused, &entered, &holds); err != nil {
			return nil, err
		}
		// While paused, the clock is frozen at the moment the pause began.
		effectiveNow := now
		if paused != nil {
			effectiveNow = *paused
		}
		it.MinutesLeft = int64(math.Floor(float64(due.Sub(effectiveNow).Milliseconds())/60000 + 0.5))
		it.SLADueAt, it.Overdue, it.Paused, it.InStageSince = httpx.ISOTime(due), it.MinutesLeft < 0, paused != nil, httpx.ISOTime(entered)
		if holds == nil {
			holds = []string{}
		}
		it.OpenHoldTypes = holds
		items = append(items, it)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return map[string]any{"items": items}, rows.Err()
}

type throughputItem struct {
	Bucket    string `json:"bucket"`
	JobType   string `json:"jobType"`
	Created   int    `json:"created"`
	Completed int    `json:"completed"`
	Cancelled int    `json:"cancelled"`
}

// Throughput counts jobs created, completed and cancelled per day or week.
func Throughput(ctx context.Context, q db.Querier, from, to time.Time, interval string, jobType *string) (any, error) {
	rows, err := q.Query(ctx,
		`WITH buckets AS (
       SELECT date_trunc($3, created_at) AS bucket, job_type, 1 AS created, 0 AS completed, 0 AS cancelled
       FROM jobs WHERE created_at >= $1 AND created_at < $2
       UNION ALL
       SELECT date_trunc($3, closed_at), job_type, 0, (stage_category = 'done')::int, (stage_category = 'cancelled')::int
       FROM jobs WHERE closed_at >= $1 AND closed_at < $2)
     SELECT bucket, job_type, sum(created)::int AS created, sum(completed)::int AS completed, sum(cancelled)::int AS cancelled
     FROM buckets WHERE ($4::text IS NULL OR job_type = $4) GROUP BY 1, 2 ORDER BY 1, 2`, from, to, interval, jobType)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []throughputItem{}
	for rows.Next() {
		var it throughputItem
		var bucket time.Time
		if err := rows.Scan(&bucket, &it.JobType, &it.Created, &it.Completed, &it.Cancelled); err != nil {
			return nil, err
		}
		it.Bucket = httpx.ISOTime(bucket)
		items = append(items, it)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return struct {
		Interval string           `json:"interval"`
		Items    []throughputItem `json:"items"`
	}{interval, items}, nil
}

// Range resolves from/to (RFC 3339 strings, either may be empty) to a period, default the last 30 days.
func Range(from, to *string) (time.Time, time.Time, error) {
	parse := func(s string) (time.Time, error) {
		for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05", "2006-01-02"} {
			if t, err := time.Parse(layout, s); err == nil {
				return t, nil
			}
		}
		return time.Time{}, fmt.Errorf("invalid date %q", s)
	}
	end := time.Now()
	if to != nil && *to != "" {
		t, err := parse(*to)
		if err != nil {
			return end, end, httpx.BadRequest("invalid_value", "A date/time value is invalid")
		}
		end = t
	}
	start := end.Add(-30 * 24 * time.Hour)
	if from != nil && *from != "" {
		t, err := parse(*from)
		if err != nil {
			return end, end, httpx.BadRequest("invalid_value", "A date/time value is invalid")
		}
		start = t
	}
	start, end = start.Truncate(time.Millisecond), end.Truncate(time.Millisecond)
	if !start.Before(end) {
		return start, end, httpx.BadRequest("invalid_range", "`from` must be before `to`")
	}
	if end.Sub(start) > 366*24*time.Hour {
		return start, end, httpx.BadRequest("invalid_range", "range is limited to 366 days")
	}
	return start, end, nil
}
