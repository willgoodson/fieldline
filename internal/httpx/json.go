package httpx

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strconv"
	"time"
)

func writeJSON(w http.ResponseWriter, status int, contentType string, v any) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		status, contentType = 500, "application/problem+json; charset=utf-8"
		buf.Reset()
		_ = json.NewEncoder(&buf).Encode(ProblemOf(500, "internal_error", "Internal server error", "", nil))
	}
	body := bytes.TrimRight(buf.Bytes(), "\n")
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

// JSON sends v as application/json with the given status. Field names and order come from v's struct tags:
// mirror the TypeBox response schema, because Fastify drops properties the schema does not list.
func JSON(w http.ResponseWriter, status int, v any) error {
	writeJSON(w, status, "application/json; charset=utf-8", v)
	return nil
}

// NoContent sends 204.
func NoContent(w http.ResponseWriter) error {
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// ISOTime formats like JavaScript's Date.toISOString(): UTC, millisecond precision.
func ISOTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// ISOTimePtr is ISOTime for nullable columns.
func ISOTimePtr(t *time.Time) *string {
	if t == nil {
		return nil
	}
	s := ISOTime(*t)
	return &s
}
