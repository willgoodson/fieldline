// Package sla holds the SLA clock (src/sla/clock.ts). Each stint in a stage is a row in job_stage_history. While a
// job has an open hold the clock is paused (jobs.sla_paused_at); when the last hold clears, the due time moves out
// by the paused duration. A stint is breached if it ends after its (pushed-out) due time.
//
// This file is the part transitions, holds and workflow migration need. Breach notification and the reports live
// in the SLA module port.
package sla

import (
	"context"
	"math"
	"time"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
)

// OpenStint starts a stint for the job's current stage. Call after the job row reflects the new stage.
func OpenStint(ctx context.Context, q db.Querier, jobID string, enteredBy *string) error {
	_, err := q.Exec(ctx,
		`INSERT INTO job_stage_history (job_id, workflow_id, stage, category, department, entered_at, entered_by, sla_due_at)
     SELECT id, workflow_id, stage, stage_category, department, stage_entered_at, $2, sla_due_at FROM jobs WHERE id = $1`,
		jobID, enteredBy)
	return err
}

// CloseStint ends the current stint (resuming any pause first, so paused time never counts against it).
func CloseStint(ctx context.Context, q db.Querier, jobID string, exitedBy *string) error {
	if err := resume(ctx, q, jobID); err != nil {
		return err
	}
	_, err := q.Exec(ctx,
		`UPDATE job_stage_history SET exited_at = now(), exited_by = $2, breached = (sla_due_at IS NOT NULL AND sla_due_at < now())
     WHERE job_id = $1 AND exited_at IS NULL`, jobID, exitedBy)
	return err
}

func resume(ctx context.Context, q db.Querier, jobID string) error {
	_, err := q.Exec(ctx,
		`WITH paused AS (
       SELECT id, greatest(0, extract(epoch FROM now() - sla_paused_at))::int AS secs FROM jobs WHERE id = $1 AND sla_paused_at IS NOT NULL
     ), job AS (
       UPDATE jobs j SET sla_due_at = j.sla_due_at + make_interval(secs => p.secs), sla_paused_at = NULL
       FROM paused p WHERE j.id = p.id RETURNING j.id, j.sla_due_at, p.secs
     )
     UPDATE job_stage_history h SET sla_due_at = job.sla_due_at, paused_seconds = h.paused_seconds + job.secs
     FROM job WHERE h.job_id = job.id AND h.exited_at IS NULL`, jobID)
	return err
}

// SyncPause pauses or resumes the clock to match whether the job has open holds. Call after any hold or stage
// change.
func SyncPause(ctx context.Context, q db.Querier, jobID string) error {
	var openHolds int
	var paused, live bool
	err := q.QueryRow(ctx,
		`SELECT (SELECT count(*)::int FROM holds WHERE job_id = j.id AND cleared_at IS NULL) AS open_holds,
            j.sla_paused_at IS NOT NULL AS paused, j.stage_category IN ('open', 'active') AS live
     FROM jobs j WHERE j.id = $1`, jobID).Scan(&openHolds, &paused, &live)
	if err != nil {
		if db.IsNoRows(err) {
			return nil
		}
		return err
	}
	if openHolds > 0 && !paused && live {
		_, err = q.Exec(ctx, "UPDATE jobs SET sla_paused_at = now() WHERE id = $1", jobID)
		return err
	}
	if (openHolds == 0 || !live) && paused {
		return resume(ctx, q, jobID)
	}
	return nil
}

// StageStintView is one stint in GET /jobs/{id}/stage-history (src/sla/reports.ts stageHistory).
type StageStintView struct {
	Stage       string  `json:"stage"`
	Category    string  `json:"category"`
	Department  *string `json:"department"`
	EnteredAt   string  `json:"enteredAt"`
	ExitedAt    *string `json:"exitedAt"`
	EnteredBy   *string `json:"enteredBy"`
	ExitedBy    *string `json:"exitedBy"`
	SLADueAt    *string `json:"slaDueAt"`
	HoursOnHold float64 `json:"hoursOnHold"`
	Breached    *bool   `json:"breached"`
}

// StageHistory lists every stage stint for a job, oldest first. Callers check job access first.
func StageHistory(ctx context.Context, q db.Querier, jobID string) ([]StageStintView, error) {
	rows, err := q.Query(ctx,
		`SELECT stage, category, department, entered_at, exited_at, entered_by, exited_by, sla_due_at, paused_seconds, breached
		 FROM job_stage_history WHERE job_id = $1 ORDER BY entered_at, id`, jobID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []StageStintView{}
	for rows.Next() {
		var (
			v                  StageStintView
			enteredAt          time.Time
			exitedAt, slaDueAt *time.Time
			pausedSeconds      int
		)
		if err := rows.Scan(&v.Stage, &v.Category, &v.Department, &enteredAt, &exitedAt, &v.EnteredBy, &v.ExitedBy, &slaDueAt, &pausedSeconds, &v.Breached); err != nil {
			return nil, err
		}
		v.EnteredAt = httpx.ISOTime(enteredAt)
		v.ExitedAt = httpx.ISOTimePtr(exitedAt)
		v.SLADueAt = httpx.ISOTimePtr(slaDueAt)
		v.HoursOnHold = math.Floor((float64(pausedSeconds)/3600)*100+0.5) / 100
		out = append(out, v)
	}
	return out, rows.Err()
}
