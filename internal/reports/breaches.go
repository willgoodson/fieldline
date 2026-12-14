// Package reports is the SLA module's reporting side (src/sla/clock.ts notifyBreaches, src/sla/reports.ts,
// src/sla/routes.ts) and the warehouse export (src/exports). The clock itself (stints, pause, resume) is in
// internal/sla, which internal/jobs depends on.
package reports

import (
	"context"
	"math"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/transforms"
)

// NotifyBreaches emits `job.sla_breached` once per stint whose due time has passed while the clock is running. Safe
// to run from several workers (SKIP LOCKED). Returns how many it notified.
func NotifyBreaches(ctx context.Context, pool db.TxBeginner, limit int) (int, error) {
	return db.InTx(ctx, pool, func(tx pgx.Tx) (int, error) {
		type breach struct {
			id    int64
			jobID string
			stage string
			due   time.Time
		}
		rows, err := tx.Query(ctx,
			`SELECT h.id, h.job_id, h.stage, j.sla_due_at FROM job_stage_history h JOIN jobs j ON j.id = h.job_id
       WHERE h.exited_at IS NULL AND h.breach_notified_at IS NULL AND j.sla_paused_at IS NULL
         AND j.sla_due_at < now() AND j.stage_category IN ('open', 'active')
       ORDER BY j.sla_due_at LIMIT $1 FOR UPDATE OF h SKIP LOCKED`, limit)
		if err != nil {
			return 0, err
		}
		var found []breach
		for rows.Next() {
			var b breach
			if err := rows.Scan(&b.id, &b.jobID, &b.stage, &b.due); err != nil {
				rows.Close()
				return 0, err
			}
			found = append(found, b)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return 0, err
		}
		for _, b := range found {
			job, err := jobs.FetchJob(ctx, tx, b.jobID, nil)
			if err != nil {
				return 0, err
			}
			overdue := math.Floor(float64(time.Since(b.due).Milliseconds())/60000 + 0.5)
			if _, err := events.Emit(ctx, tx, events.New{
				Type:  "job.sla_breached",
				JobID: b.jobID,
				Actor: httpx.Actor{ClientID: "system", Name: "sla-monitor", Role: "service"},
				Data: transforms.Obj{
					{K: "job", V: jobs.View(job)},
					{K: "stage", V: b.stage},
					{K: "department", V: job.Department},
					{K: "slaDueAt", V: httpx.ISOTime(b.due)},
					{K: "overdueMinutes", V: int64(overdue)},
				},
			}); err != nil {
				return 0, err
			}
			if _, err := tx.Exec(ctx, "UPDATE job_stage_history SET breach_notified_at = now() WHERE id = $1", b.id); err != nil {
				return 0, err
			}
		}
		return len(found), nil
	})
}
