package httpx

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/willgoodson/fieldline/internal/secrets"
)

// Idempotency-Key support for every mutating request made by an authenticated client (src/lib/idempotency.ts).
// The first request with a key runs normally and its response is stored; a retry with the same key and body gets
// the stored response back (with Idempotent-Replayed: true); the same key with a different body is rejected
// (422 idempotency_key_reused). 5xx responses are not stored so the client can retry. A claim left in progress
// for more than 60 s can be taken over.

const idemStaleSeconds = 60

var replayedHeaders = []string{"etag", "location", "content-type"}

type idemClaim struct {
	clientID, key string
}

func isMutating(m string) bool {
	return m == http.MethodPost || m == http.MethodPut || m == http.MethodPatch || m == http.MethodDelete
}

func (rt *Router) beginIdempotent(w http.ResponseWriter, r *http.Request, p *Principal, in *Input) (*idemClaim, bool, error) {
	vals, ok := r.Header["Idempotency-Key"]
	if !ok || !isMutating(r.Method) {
		return nil, false, nil
	}
	key := vals[0]
	if len(vals) > 1 {
		key = vals[0] + ", " + vals[1] // Node joins repeated headers; anything but one value is malformed anyway
	}
	if len(key) < 1 || len(key) > 200 {
		return nil, false, BadRequest("invalid_idempotency_key", "Idempotency-Key must be 1-200 characters")
	}
	body, _ := json.Marshal(in.Body)
	hash := secrets.SHA256Hex(r.Method + " " + r.RequestURI + "\n" + string(body))
	ctx := r.Context()
	tag, err := rt.d.Pool.Exec(ctx,
		`INSERT INTO idempotency_keys (client_id, key, method, path, request_hash, state)
       VALUES ($1, $2, $3, $4, $5, 'in_progress')
       ON CONFLICT (client_id, key) DO UPDATE
         SET request_hash = EXCLUDED.request_hash, method = EXCLUDED.method, path = EXCLUDED.path, created_at = now()
         WHERE idempotency_keys.state = 'in_progress'
           AND idempotency_keys.created_at < now() - make_interval(secs => $6)`,
		p.ClientID, key, r.Method, r.RequestURI, hash, idemStaleSeconds)
	if err != nil {
		return nil, false, err
	}
	if tag.RowsAffected() == 1 {
		return &idemClaim{clientID: p.ClientID, key: key}, false, nil
	}
	var (
		reqHash, state string
		status         *int
		respBody       []byte
		respHeaders    map[string]string
	)
	err = rt.d.Pool.QueryRow(ctx,
		`SELECT request_hash, state, response_status, response_body, response_headers FROM idempotency_keys WHERE client_id = $1 AND key = $2`,
		p.ClientID, key).Scan(&reqHash, &state, &status, &respBody, &respHeaders)
	if err != nil {
		return nil, false, Conflict("idempotency_race", "Idempotency key state changed; retry")
	}
	if reqHash != hash {
		return nil, false, Unprocessable("idempotency_key_reused", "Idempotency-Key was already used for a different request")
	}
	if state == "in_progress" {
		return nil, false, Conflict("request_in_progress", "A request with this Idempotency-Key is still in progress")
	}
	for k, v := range respHeaders {
		w.Header().Set(k, v)
	}
	w.Header().Set("idempotent-replayed", "true")
	code := 200
	if status != nil {
		code = *status
	}
	// Fastify re-sends the stored JSON value: a string payload goes out as-is, anything else as JSON.
	var payload []byte
	var s string
	if json.Unmarshal(respBody, &s) == nil {
		payload = []byte(s)
	} else if len(respBody) > 0 && string(respBody) != "null" {
		// jsonb drops key order and adds spaces; send it compact (the TypeScript server re-serializes it too).
		var buf bytes.Buffer
		if json.Compact(&buf, respBody) == nil {
			payload = buf.Bytes()
		} else {
			payload = respBody
		}
	}
	if code == http.StatusNoContent {
		payload = nil
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
	w.WriteHeader(code)
	_, _ = w.Write(payload)
	return nil, true, nil
}

func (rt *Router) finishIdempotent(r *http.Request, c *idemClaim, rec *recorder) {
	ctx := context.WithoutCancel(r.Context())
	if rec.status >= 500 {
		_, _ = rt.d.Pool.Exec(ctx, "DELETE FROM idempotency_keys WHERE client_id = $1 AND key = $2", c.clientID, c.key)
		return
	}
	var body any
	if rec.buf.Len() > 0 {
		if err := json.Unmarshal(rec.buf.Bytes(), &body); err != nil {
			body = rec.buf.String()
		}
	}
	stored, _ := json.Marshal(body)
	headers := map[string]string{}
	for _, h := range replayedHeaders {
		if v := rec.Header().Get(h); v != "" {
			headers[h] = v
		}
	}
	if _, err := rt.d.Pool.Exec(ctx,
		`UPDATE idempotency_keys SET state = 'completed', response_status = $3, response_body = $4, response_headers = $5
       WHERE client_id = $1 AND key = $2`, c.clientID, c.key, rec.status, string(stored), headers); err != nil {
		rt.d.Log.Error("storing idempotent response", "err", err)
	}
}

// recorder buffers a response so it can be stored before it is sent.
type recorder struct {
	w      http.ResponseWriter
	status int
	buf    bytes.Buffer
}

func newRecorder(w http.ResponseWriter) *recorder { return &recorder{w: w, status: 200} }

func (r *recorder) Header() http.Header         { return r.w.Header() }
func (r *recorder) Write(b []byte) (int, error) { return r.buf.Write(b) }
func (r *recorder) WriteHeader(status int)      { r.status = status }
func (r *recorder) flush() {
	r.w.WriteHeader(r.status)
	_, _ = r.w.Write(r.buf.Bytes())
}
