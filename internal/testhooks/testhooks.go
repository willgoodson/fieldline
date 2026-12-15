// Package testhooks exposes worker steps over HTTP for the parity test harness (FIELDLINE_TEST_HOOKS=1 only), standing
// in for tests that call TypeScript internals (see test/workers.ts):
//
//	POST /_test/relay                 relayOnce(batchSize)        → {"count": n}
//	POST /_test/deliver               deliverOnce(options)        → {"count": n}
//	POST /_test/sla/notify-breaches   notifyBreaches(limit)       → {"count": n}
//	POST /_test/integrations/poll-due one tick of the polling loop  → {"count": n}
package testhooks

import (
	"net/http"
	"time"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/integrations"
	"github.com/willgoodson/fieldline/internal/reports"
	"github.com/willgoodson/fieldline/internal/webhooks"
)

// DeliverOptions is the body of POST /_test/deliver (WorkerOptions, with backoff as a number of seconds).
type DeliverOptions struct {
	BatchSize        int      `json:"batchSize"`
	MaxAttempts      int      `json:"maxAttempts"`
	RequestTimeoutMs int      `json:"requestTimeoutMs"`
	BackoffSeconds   *float64 `json:"backoffSeconds"` // nil: the default exponential backoff
}

// Register adds the hooks when enabled.
func Register(rt *httpx.Router, a *app.App) {
	if !a.Config.TestHooks {
		return
	}
	count := func(w http.ResponseWriter, n int, err error) error {
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, map[string]int{"count": n})
	}

	rt.Post("/_test/relay", func(w http.ResponseWriter, r *http.Request) error {
		var in struct {
			BatchSize int `json:"batchSize"`
		}
		_ = httpx.Bind(r, &in)
		if in.BatchSize <= 0 {
			in.BatchSize = webhooks.DefaultWorkerOptions().BatchSize
		}
		n, err := webhooks.RelayOnce(r.Context(), a.Pool, in.BatchSize)
		return count(w, n, err)
	})

	rt.Post("/_test/deliver", func(w http.ResponseWriter, r *http.Request) error {
		var in DeliverOptions
		_ = httpx.Bind(r, &in)
		opts := webhooks.DefaultWorkerOptions()
		if in.BatchSize > 0 {
			opts.BatchSize = in.BatchSize
		}
		if in.MaxAttempts > 0 {
			opts.MaxAttempts = in.MaxAttempts
		}
		if in.RequestTimeoutMs > 0 {
			opts.RequestTimeout = time.Duration(in.RequestTimeoutMs) * time.Millisecond
		}
		if in.BackoffSeconds != nil {
			secs := *in.BackoffSeconds
			opts.Backoff = func(int) float64 { return secs }
		}
		n, err := webhooks.DeliverOnce(r.Context(), a.Pool, opts, a.Log)
		return count(w, n, err)
	})

	rt.Post("/_test/sla/notify-breaches", func(w http.ResponseWriter, r *http.Request) error {
		var in struct {
			Limit int `json:"limit"`
		}
		_ = httpx.Bind(r, &in)
		if in.Limit <= 0 {
			in.Limit = 100
		}
		n, err := reports.NotifyBreaches(r.Context(), a.Pool, in.Limit)
		return count(w, n, err)
	})

	rt.Post("/_test/integrations/poll-due", func(w http.ResponseWriter, r *http.Request) error {
		n, err := integrations.PollDue(r.Context(), a.Pool, integrations.SealKey(a.Config.TokenSecret), a.Log, 20)
		return count(w, n, err)
	})
}
