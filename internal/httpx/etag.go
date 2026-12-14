package httpx

import (
	"net/http"
	"regexp"
	"strconv"
	"strings"
)

// ETag renders a row version as an ETag: `"3"` (src/jobs/routes.ts etag).
func ETag(version int) string { return `"` + strconv.Itoa(version) + `"` }

// SetETag sets the ETag header for a row version.
func SetETag(w http.ResponseWriter, version int) { w.Header().Set("ETag", ETag(version)) }

var ifMatchRe = regexp.MustCompile(`^(?:W/)?"?(\d+)"?$`)

// IfMatch parses the If-Match header (parseIfMatch): nil when absent, 400 invalid_if_match when malformed.
// Whether a missing header is allowed is the handler's call (PATCH answers 428 precondition_required).
func IfMatch(r *http.Request) (*int, error) {
	vals, ok := r.Header["If-Match"]
	if !ok || len(vals) == 0 {
		return nil, nil
	}
	m := ifMatchRe.FindStringSubmatch(strings.TrimSpace(vals[0]))
	if m == nil {
		return nil, BadRequest("invalid_if_match", `If-Match must be the ETag returned by the API, e.g. "3"`)
	}
	n, err := strconv.Atoi(m[1])
	if err != nil {
		return nil, BadRequest("invalid_if_match", `If-Match must be the ETag returned by the API, e.g. "3"`)
	}
	return &n, nil
}
