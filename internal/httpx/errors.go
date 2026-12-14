package httpx

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"

	"github.com/jackc/pgx/v5/pgconn"
)

// Error is an API error rendered as RFC 9457 application/problem+json (the TypeScript ApiError).
// Handlers return it; the router renders it.
type Error struct {
	Status  int
	Code    string
	Title   string
	Detail  string
	Details map[string]any
}

func (e *Error) Error() string { return fmt.Sprintf("%d %s: %s", e.Status, e.Code, e.Title) }

// New makes an Error. details is optional (at most one map).
func New(status int, code, title string, details ...map[string]any) *Error {
	e := &Error{Status: status, Code: code, Title: title}
	if len(details) > 0 {
		e.Details = details[0]
	}
	return e
}

// Constructors matching src/lib/errors.ts.
func BadRequest(code, msg string, details ...map[string]any) *Error {
	return New(http.StatusBadRequest, code, msg, details...)
}

// Unauthorized defaults to "Authentication required".
func Unauthorized(msg ...string) *Error {
	m := "Authentication required"
	if len(msg) > 0 {
		m = msg[0]
	}
	return New(http.StatusUnauthorized, "unauthorized", m)
}

// Forbidden defaults to "Not allowed".
func Forbidden(msg ...string) *Error {
	m := "Not allowed"
	if len(msg) > 0 {
		m = msg[0]
	}
	return New(http.StatusForbidden, "forbidden", m)
}

// NotFound renders "<what> not found".
func NotFound(what string) *Error { return New(http.StatusNotFound, "not_found", what+" not found") }

func Conflict(code, msg string, details ...map[string]any) *Error {
	return New(http.StatusConflict, code, msg, details...)
}

func PreconditionFailed(msg string, details ...map[string]any) *Error {
	return New(http.StatusPreconditionFailed, "version_mismatch", msg, details...)
}

func PreconditionRequired(msg string) *Error {
	return New(http.StatusPreconditionRequired, "precondition_required", msg)
}

func Unprocessable(code, msg string, details ...map[string]any) *Error {
	return New(http.StatusUnprocessableEntity, code, msg, details...)
}

// NotImplemented answers routes of the contract that the Go server does not have yet.
func NotImplemented(method, path string) *Error {
	return New(http.StatusNotImplemented, "not_implemented", fmt.Sprintf("%s %s is not implemented in the Go server yet", method, path))
}

// Problem is the problem+json body. Same shape and field order as problem() in src/app.ts.
type Problem struct {
	Type    string         `json:"type"`
	Title   string         `json:"title"`
	Status  int            `json:"status"`
	Code    string         `json:"code"`
	Detail  string         `json:"detail,omitempty"`
	Details map[string]any `json:"details,omitzero"`
}

// ProblemOf builds a Problem; detail is omitted when empty, details when nil.
func ProblemOf(status int, code, title, detail string, details map[string]any) Problem {
	return Problem{Type: "https://field-jms.dev/problems/" + code, Title: title, Status: status, Code: code, Detail: detail, Details: details}
}

// WriteProblem sends a problem+json response.
func WriteProblem(w http.ResponseWriter, p Problem) {
	writeJSON(w, p.Status, "application/problem+json; charset=utf-8", p)
}

// Postgres errors that are the client's fault (src/app.ts PG_ERRORS).
var pgErrors = map[string]struct {
	status      int
	code, title string
}{
	"23503": {422, "invalid_reference", "A referenced record does not exist"},
	"23505": {409, "duplicate", "A record with this key already exists"},
	"23514": {422, "constraint_violation", "A value violates a constraint"},
	"22P02": {400, "invalid_value", "A value has an invalid format"},
	"22007": {400, "invalid_value", "A date/time value is invalid"},
	"22008": {400, "invalid_value", "A date/time value is out of range"},
}

// ProblemFor maps any error to the problem the TypeScript error handler would send.
func ProblemFor(err error) (Problem, bool) {
	var ae *Error
	if errors.As(err, &ae) {
		return ProblemOf(ae.Status, ae.Code, ae.Title, ae.Detail, ae.Details), true
	}
	var ve *ValidationError
	if errors.As(err, &ve) {
		return ve.Problem(), true
	}
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		if m, ok := pgErrors[pe.Code]; ok {
			return ProblemOf(m.status, m.code, m.title, pe.Detail, nil), true
		}
	}
	return ProblemOf(500, "internal_error", "Internal server error", "", nil), false
}

// WriteError renders err as problem+json; unexpected errors are logged and answer 500 internal_error.
func WriteError(w http.ResponseWriter, r *http.Request, log *slog.Logger, err error) {
	p, known := ProblemFor(err)
	if !known && log != nil {
		log.Error("unhandled error", "err", err, "method", r.Method, "url", r.URL.String(), "reqId", RequestID(r))
	}
	WriteProblem(w, p)
}
