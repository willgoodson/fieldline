// Package workers runs the background loops of `fieldline serve` (src/webhooks/workers.ts startWorkers): the outbox
// relay, webhook delivery, the SLA breach tick and the idempotency-key purge.
package workers

import (
	"context"
	"log/slog"
	"time"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/reports"
	"github.com/willgoodson/fieldline/internal/webhooks"
)

// PurgeIdempotencyKeys deletes idempotency keys older than the given number of hours.
func PurgeIdempotencyKeys(ctx context.Context, pool *db.Pool, hours int) (int64, error) {
	tag, err := pool.Exec(ctx, "DELETE FROM idempotency_keys WHERE created_at < now() - make_interval(hours => $1)", hours)
	return tag.RowsAffected(), err
}

// Start runs the loops until ctx is cancelled; the returned function waits for them to stop. extra are periodic
// jobs other modules want on the 10 minute tick (for example the stale upload cleanup).
func Start(ctx context.Context, pool *db.Pool, log *slog.Logger, opts webhooks.WorkerOptions, extra ...func(context.Context) error) (wait func()) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		var lastPurge, lastSLA time.Time
		for ctx.Err() == nil {
			busy := func() bool {
				relayed, err := webhooks.RelayOnce(ctx, pool, opts.BatchSize)
				if err != nil {
					if ctx.Err() == nil {
						log.Error("worker loop error", "err", err)
					}
					return false
				}
				delivered, err := webhooks.DeliverOnce(ctx, pool, opts, log)
				if err != nil {
					if ctx.Err() == nil {
						log.Error("worker loop error", "err", err)
					}
					return false
				}
				if time.Since(lastSLA) > 30*time.Second {
					lastSLA = time.Now()
					for {
						n, err := reports.NotifyBreaches(ctx, pool, 100)
						if err != nil {
							if ctx.Err() == nil {
								log.Error("worker loop error", "err", err)
							}
							break
						}
						if n == 0 {
							break
						}
					}
				}
				if time.Since(lastPurge) > 10*time.Minute {
					lastPurge = time.Now()
					if _, err := PurgeIdempotencyKeys(ctx, pool, 24); err != nil && ctx.Err() == nil {
						log.Error("worker loop error", "err", err)
					}
					for _, f := range extra {
						if err := f(ctx); err != nil && ctx.Err() == nil {
							log.Error("worker loop error", "err", err)
						}
					}
				}
				return relayed > 0 || delivered > 0 // keep draining
			}()
			if busy {
				continue
			}
			select {
			case <-ctx.Done():
			case <-time.After(opts.PollInterval):
			}
		}
	}()
	return func() { <-done }
}
