package workers

import (
	"context"
	"log/slog"
	"time"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/integrations"
)

// PollingTick is how often the polling loop looks for integrations whose URL check is due. Checks themselves run at
// each integration's own interval (at least a minute).
const PollingTick = 15 * time.Second

// StartPolling runs the inbound polling loop until ctx is cancelled: integrations that check a URL are checked when
// due (see integrations.PollDue: a due integration is claimed with FOR UPDATE SKIP LOCKED and a lease, so any number
// of servers can run this loop). The returned function waits for the loop to stop.
func StartPolling(ctx context.Context, pool *db.Pool, sealKey []byte, log *slog.Logger) (wait func()) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		for ctx.Err() == nil {
			if _, err := integrations.PollDue(ctx, pool, sealKey, log, 20); err != nil && ctx.Err() == nil {
				log.Error("worker loop error", "worker", "integration polling", "err", err)
			}
			select {
			case <-ctx.Done():
			case <-time.After(PollingTick):
			}
		}
	}()
	return func() { <-done }
}
