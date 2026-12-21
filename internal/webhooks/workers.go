package webhooks

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math"
	"math/rand/v2"
	"net/http"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/email"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/netguard"
	"github.com/willgoodson/fieldline/internal/transforms"
)

// TestEvent is sent on request from /ops to check a receiver; never fanned out to other subscriptions.
const TestEvent = "webhook.test"

// targeted are the events a workflow action addresses to one set-up target.
var targeted = map[string]bool{"job.sent": true, "job.notified": true}

// WorkerOptions are the delivery worker settings (src/webhooks/workers.ts).
type WorkerOptions struct {
	PollInterval time.Duration
	BatchSize    int
	MaxAttempts  int
	// Backoff is the wait before attempt n+1 after n failures (n is 1-based), in seconds.
	Backoff        func(attempt int) float64
	RequestTimeout time.Duration
}

// DefaultBackoff is 5s, 10s, 20s ... capped at 1h with +/-20% jitter: roughly 3 hours of retries before a
// delivery goes dead.
func DefaultBackoff(n int) float64 {
	return math.Min(5*math.Pow(2, float64(n-1)), 3600) * (0.8 + rand.Float64()*0.4)
}

// DefaultWorkerOptions are the production settings.
func DefaultWorkerOptions() WorkerOptions {
	return WorkerOptions{PollInterval: 500 * time.Millisecond, BatchSize: 100, MaxAttempts: 12, Backoff: DefaultBackoff, RequestTimeout: 10 * time.Second}
}

// client keeps a 3xx answer as the answer (fetch's redirect: 'manual'), so a delivery never follows a redirect. Its
// connections go through netguard: link-local, cloud metadata and reserved addresses are refused when dialled (and
// loopback and private networks with FIELDLINE_OUTBOUND_PRIVATE=block).
var client = &http.Client{Transport: netguard.Transport(), CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

// PostResult is what came back from a POST: a status, or an error when the receiver was not reached.
type PostResult struct {
	Status *int
	Error  *string
}

// PostSigned POSTs one signed body (Standard Webhooks headers). Used by the delivery worker and by test sends, so
// a test is signed exactly like a real delivery. A network failure comes back as Error.
func PostSigned(ctx context.Context, url, secret, webhookID, body, contentType string, timeout time.Duration) PostResult {
	return PostSignedWith(ctx, url, secret, webhookID, body, contentType, nil, timeout)
}

// PostSignedWith is PostSigned with extra headers (a template's), set before the signature headers so they cannot
// replace them.
func PostSignedWith(ctx context.Context, url, secret, webhookID, body, contentType string, headers map[string]string, timeout time.Duration) PostResult {
	ts := time.Now().Unix()
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader([]byte(body)))
	if err != nil {
		msg := "the URL cannot be used: " + err.Error()
		return PostResult{Error: &msg}
	}
	req.Header.Set("content-type", contentType)
	req.Header.Set("user-agent", "fieldline-webhooks/1")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	req.Header.Set("webhook-id", webhookID)
	req.Header.Set("webhook-timestamp", strconv.FormatInt(ts, 10))
	req.Header.Set("webhook-signature", Sign(secret, webhookID, ts, body))
	res, err := client.Do(req)
	if err != nil {
		msg := describeError(err, timeout)
		return PostResult{Error: &msg}
	}
	answer, _ := io.ReadAll(io.LimitReader(res.Body, 1<<16))
	res.Body.Close()
	s := res.StatusCode
	if s < 200 || s >= 300 {
		msg := describeStatus(s, res.Header.Get("content-type"), answer)
		return PostResult{Status: &s, Error: &msg}
	}
	return PostResult{Status: &s}
}

// CloudEventJSON renders the CloudEvents 1.0 structured form with members in the order JSON.stringify gives
// toCloudEvent: data is `{ actor, requestId, ...data }`.
func CloudEventJSON(e events.Row) (string, error) {
	data := transforms.Obj{{K: "actor", V: json.RawMessage(e.Actor)}, {K: "requestId", V: e.RequestID}}
	for _, kv := range transforms.Members(e.Data) {
		data = data.Set(kv.K, kv.V)
	}
	b, err := transforms.Marshal(transforms.Obj{
		{K: "specversion", V: "1.0"}, {K: "id", V: e.ID}, {K: "source", V: "/fieldline"}, {K: "type", V: e.Type},
		{K: "subject", V: e.Subject}, {K: "time", V: httpx.ISOTime(e.OccurredAt)}, {K: "datacontenttype", V: "application/json"},
		{K: "sequence", V: e.Seq}, {K: "data", V: data},
	})
	return string(b), err
}

// RelayOnce is the outbox relay: it reads committed events after its cursor and creates one pending delivery per
// matching active subscription. Because events are committed in seq order (see events.Emit), advancing the cursor
// never skips an event. Returns the number of events relayed.
func RelayOnce(ctx context.Context, pool db.TxBeginner, batchSize int) (int, error) {
	return db.InTx(ctx, pool, func(tx pgx.Tx) (int, error) {
		var last int64
		if err := tx.QueryRow(ctx, "SELECT last_seq FROM outbox_relay_state FOR UPDATE").Scan(&last); err != nil {
			return 0, err
		}
		type ev struct {
			seq    int64
			typ    string
			target *string
		}
		rows, err := tx.Query(ctx, "SELECT seq, type, data ->> 'target' AS target FROM events WHERE seq > $1 ORDER BY seq LIMIT $2", last, batchSize)
		if err != nil {
			return 0, err
		}
		var evs []ev
		for rows.Next() {
			var e ev
			if err := rows.Scan(&e.seq, &e.typ, &e.target); err != nil {
				rows.Close()
				return 0, err
			}
			evs = append(evs, e)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return 0, err
		}
		if len(evs) == 0 {
			return 0, nil
		}
		type sub struct {
			id         string
			eventTypes []string
			targetKey  *string
		}
		srows, err := tx.Query(ctx, "SELECT id, event_types, target_key FROM webhook_subscriptions WHERE active")
		if err != nil {
			return 0, err
		}
		var subs []sub
		for srows.Next() {
			var s sub
			if err := srows.Scan(&s.id, &s.eventTypes, &s.targetKey); err != nil {
				srows.Close()
				return 0, err
			}
			subs = append(subs, s)
		}
		srows.Close()
		if err := srows.Err(); err != nil {
			return 0, err
		}
		var dids, subIDs []string
		var seqs []int64
		for _, e := range evs {
			// A test event goes only to the subscription it tests; POST /webhooks/{id}/test records that delivery itself.
			if e.typ == TestEvent {
				continue
			}
			for _, s := range subs {
				hit := s.targetKey != nil && targeted[e.typ] && e.target != nil && *e.target == *s.targetKey
				if hit || events.TypeMatches(s.eventTypes, e.typ) {
					dids = append(dids, ids.New("dlv"))
					subIDs = append(subIDs, s.id)
					seqs = append(seqs, e.seq)
				}
			}
		}
		if len(dids) > 0 {
			if _, err := tx.Exec(ctx,
				`INSERT INTO webhook_deliveries (id, subscription_id, event_seq, status)
         SELECT * , 'pending' FROM unnest($1::text[], $2::text[], $3::bigint[])
         ON CONFLICT (subscription_id, event_seq) DO NOTHING`, dids, subIDs, seqs); err != nil {
				return 0, err
			}
		}
		if _, err := tx.Exec(ctx, "UPDATE outbox_relay_state SET last_seq = $1", evs[len(evs)-1].seq); err != nil {
			return 0, err
		}
		return len(evs), nil
	})
}

type claimed struct {
	id             string
	subscriptionID string
	attempts       int
	url            string
	secret         string
	transform      *string
	config         map[string]any
	authSealed     *string
	event          events.Row
}

func truncate(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

// DeliverOnce claims due deliveries (lease via next_attempt_at, SKIP LOCKED so several workers can run) and sends
// them. Returns how many it claimed.
func DeliverOnce(ctx context.Context, pool *db.Pool, opts WorkerOptions, log *slog.Logger) (int, error) {
	leaseSeconds := math.Ceil(opts.RequestTimeout.Seconds()) + 30
	rows, err := pool.Query(ctx,
		`WITH due AS (
       SELECT id FROM webhook_deliveries
       WHERE status = 'pending' AND next_attempt_at <= now()
       ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     UPDATE webhook_deliveries d SET next_attempt_at = now() + make_interval(secs => $2)
     FROM due, webhook_subscriptions s, events e
     WHERE d.id = due.id AND s.id = d.subscription_id AND e.seq = d.event_seq
     RETURNING d.id, d.subscription_id, d.attempts, s.url, s.secret, s.transform, s.transform_config, s.auth_sealed,
               e.seq, e.id, e.type, e.subject, e.job_id, e.actor, e.request_id, e.data, e.occurred_at`,
		opts.BatchSize, leaseSeconds)
	if err != nil {
		return 0, err
	}
	var batch []claimed
	for rows.Next() {
		var c claimed
		var cfg []byte
		e := &c.event
		if err := rows.Scan(&c.id, &c.subscriptionID, &c.attempts, &c.url, &c.secret, &c.transform, &cfg, &c.authSealed,
			&e.Seq, &e.ID, &e.Type, &e.Subject, &e.JobID, &e.Actor, &e.RequestID, &e.Data, &e.OccurredAt); err != nil {
			rows.Close()
			return 0, err
		}
		_ = json.Unmarshal(cfg, &c.config)
		if c.config == nil {
			c.config = map[string]any{}
		}
		batch = append(batch, c)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	// One receiver sees its events in order (oldest first); different receivers are served in parallel.
	sort.SliceStable(batch, func(i, j int) bool { return batch[i].event.Seq < batch[j].event.Seq })
	bySub := map[string][]claimed{}
	for _, c := range batch {
		bySub[c.subscriptionID] = append(bySub[c.subscriptionID], c)
	}
	var wg sync.WaitGroup
	for _, group := range bySub {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for _, c := range group {
				if err := deliver(ctx, pool, opts, log, c); err != nil && log != nil {
					log.Error("webhook delivery bookkeeping failed", "deliveryId", c.id, "err", err)
				}
			}
		}()
	}
	wg.Wait()
	return len(batch), nil
}

func deliver(ctx context.Context, pool *db.Pool, opts WorkerOptions, log *slog.Logger, d claimed) error {
	var status *int
	var errMsg *string
	auth, authErr := OpenAuth(d.authSealed)
	signing, signErr := OpenSigningSecret(d.secret)
	if signErr != nil {
		// Readable cause in the delivery log; the delivery is retried (and goes dead) like any other failure.
		m := signErr.Error()
		errMsg = &m
		if log != nil {
			log.Error("webhook delivery cannot be signed", "deliveryId", d.id, "subscriptionId", d.subscriptionID, "err", signErr)
		}
	} else if authErr != nil {
		m := authErr.Error()
		errMsg = &m
	} else if email.IsMailto(d.url) {
		res, _ := SendEmail(ctx, pool, d.url, d.transform, d.event, d.config, opts.RequestTimeout)
		status, errMsg = res.Status, res.Error
	} else if d.transform != nil && *d.transform != "" {
		rendered, err := transforms.Render(ctx, pool, *d.transform, d.event, d.config, auth.Secret())
		if err != nil {
			m := "transform failed: " + err.Error()
			errMsg = &m
		} else if rendered == nil {
			_, err := pool.Exec(ctx, `UPDATE webhook_deliveries SET status = 'skipped', attempts = $2, last_error = NULL WHERE id = $1`, d.id, d.attempts+1)
			return err
		} else {
			res, err := SendRendered(ctx, d.url, signing, d.event.ID, rendered, auth, opts.RequestTimeout)
			if err != nil {
				m := "transform failed: " + err.Error()
				errMsg = &m
			} else {
				status, errMsg = res.Status, res.Error
			}
		}
	} else {
		payload, err := CloudEventJSON(d.event)
		if err != nil {
			return err
		}
		res := PostSignedWith(ctx, d.url, signing, d.event.ID, payload, "application/cloudevents+json", auth.Headers(), opts.RequestTimeout)
		status, errMsg = res.Status, res.Error
	}
	if errMsg != nil {
		// A receiver may echo what it was sent: the delivery log and the server log never hold the credential.
		m := auth.Scrub(*errMsg)
		errMsg = &m
	}
	attempts := d.attempts + 1
	if status != nil && *status >= 200 && *status < 300 {
		_, err := pool.Exec(ctx,
			`UPDATE webhook_deliveries SET status = 'delivered', attempts = $2, last_status_code = $3, last_error = NULL, delivered_at = now() WHERE id = $1`,
			d.id, attempts, *status)
		return err
	}
	dead := attempts >= opts.MaxAttempts
	if errMsg == nil {
		m := fmt.Sprintf("HTTP %d", *status)
		errMsg = &m
	}
	if log != nil {
		log.Warn("webhook delivery failed", "deliveryId", d.id, "attempts", attempts, "status", status, "error", *errMsg, "dead", dead)
	}
	next := "pending"
	wait := 0.0
	if dead {
		next = "dead"
	} else {
		wait = opts.Backoff(attempts)
	}
	_, err := pool.Exec(ctx,
		`UPDATE webhook_deliveries SET status = $2, attempts = $3, last_status_code = $4, last_error = $5,
                next_attempt_at = now() + make_interval(secs => $6) WHERE id = $1`,
		d.id, next, attempts, status, truncate(*errMsg, 1000), wait)
	return err
}
