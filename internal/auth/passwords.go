package auth

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/secrets"
)

// Password sign-in: a person has a login name and a password, stored as a scrypt hash (the same format as client
// secrets). Signing in with them starts the same refresh-token session as a sign-in code does.

// PasswordGrant is the grant_type for signing in with a login name and password.
const PasswordGrant = "password"

const (
	// MinPasswordLength and MaxPasswordLength bound a password, in characters. The maximum keeps scrypt cheap to ask for.
	MinPasswordLength = 10
	MaxPasswordLength = 200
	// PasswordGrantLimit is password attempts per IP address per 15 minutes.
	PasswordGrantLimit = 30
)

var loginNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._@+-]{2,63}$`)

// NormalizeLoginName trims and lower-cases a login name and checks its shape: 3 to 64 letters, digits and . _ @ + -.
func NormalizeLoginName(raw string) (string, error) {
	n := strings.ToLower(strings.TrimSpace(raw))
	if !loginNameRe.MatchString(n) {
		return "", httpx.BadRequest("invalid_login_name",
			"A login name is 3 to 64 characters: letters, digits and . _ @ + - (starting with a letter or digit).")
	}
	return n, nil
}

// CheckPassword refuses passwords that are too short or too long.
func CheckPassword(pw string) error {
	n := utf8.RuneCountInString(pw)
	if n < MinPasswordLength {
		return httpx.BadRequest("weak_password", "The password must be at least "+itoa(MinPasswordLength)+" characters.")
	}
	if n > MaxPasswordLength {
		return httpx.BadRequest("weak_password", "The password must be at most "+itoa(MaxPasswordLength)+" characters.")
	}
	return nil
}

// newCredentials checks and hashes the optional login name and password of a new client. Both or neither.
func newCredentials(c NewClient) (login, hash *string, err error) {
	if c.LoginName == nil && c.Password == nil {
		return nil, nil, nil
	}
	if c.LoginName == nil || c.Password == nil {
		return nil, nil, httpx.BadRequest("login_incomplete", "Give both a login name and a password, or neither.")
	}
	if !IsPerson(c.Role) {
		return nil, nil, httpx.BadRequest("not_a_person", "Login names and passwords are for people. Service clients sign in with their client ID and secret.")
	}
	n, err := NormalizeLoginName(*c.LoginName)
	if err != nil {
		return nil, nil, err
	}
	if err := CheckPassword(*c.Password); err != nil {
		return nil, nil, err
	}
	h, err := secrets.Hash(*c.Password)
	if err != nil {
		return nil, nil, err
	}
	return &n, &h, nil
}

// loginNameTaken turns a unique-index violation on the login name into a 409; other errors pass through.
func loginNameTaken(err error) error {
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23505" && strings.Contains(pg.ConstraintName, "login_name") {
		return httpx.Conflict("login_name_taken", "Another person already uses that login name.")
	}
	return err
}

// SetPassword sets (or resets) a person's password, and their login name when one is given. Every sign-in session of
// theirs ends, so a stolen device does not outlive a reset. Returns nil when the client does not exist.
func SetPassword(ctx context.Context, pool db.TxBeginner, id string, loginName *string, password string, actor Actor, requestID string) (*ClientView, error) {
	if err := CheckPassword(password); err != nil {
		return nil, err
	}
	var login *string
	if loginName != nil {
		n, err := NormalizeLoginName(*loginName)
		if err != nil {
			return nil, err
		}
		login = &n
	}
	hash, err := secrets.Hash(password)
	if err != nil {
		return nil, err
	}
	return db.InTx(ctx, pool, func(tx pgx.Tx) (*ClientView, error) {
		cur, err := scanClient(tx.QueryRow(ctx, "SELECT "+clientColumns+" FROM api_clients WHERE id = $1 FOR UPDATE", id))
		if err != nil || cur == nil {
			return nil, err
		}
		if !IsPerson(cur.Role) {
			return nil, httpx.BadRequest("not_a_person", "Passwords are for people. Service clients sign in with their client ID and secret.")
		}
		if login == nil {
			login = cur.LoginName
		}
		if login == nil {
			return nil, httpx.BadRequest("login_name_required", "Give this person a login name too: a password alone cannot be used to sign in.")
		}
		row, err := scanClient(tx.QueryRow(ctx,
			"UPDATE api_clients SET login_name = $2, password_hash = $3 WHERE id = $1 RETURNING "+clientColumns, id, *login, hash))
		if err != nil {
			return nil, loginNameTaken(err)
		}
		if _, err := RevokeAllForClient(ctx, tx, id, "password_reset", actor, requestID); err != nil {
			return nil, err
		}
		if _, err := events.Emit(ctx, tx, events.New{Type: "client.password_set", Subject: "client:" + id, Actor: actor, RequestID: requestID,
			Data: map[string]any{"clientId": id, "loginName": *login}}); err != nil {
			return nil, err
		}
		v := row.view()
		return &v, nil
	})
}

var (
	dummyOnce sync.Once
	dummyHash string
)

// AuthenticatePassword checks a login name and password. A missing login still costs one hash check, so the answer
// takes about as long whether or not the name exists. Returns nil for any failure (wrong, unknown, inactive, a service).
func AuthenticatePassword(ctx context.Context, q db.Querier, login, password string) (*Principal, error) {
	n := strings.ToLower(strings.TrimSpace(login))
	if utf8.RuneCountInString(password) > MaxPasswordLength {
		return nil, nil
	}
	var row *clientRow
	var stored string
	err := q.QueryRow(ctx, "SELECT password_hash FROM api_clients WHERE login_name = $1 AND active AND password_hash IS NOT NULL", n).Scan(&stored)
	if err != nil && !db.IsNoRows(err) {
		return nil, err
	}
	if db.IsNoRows(err) {
		dummyOnce.Do(func() { dummyHash, _ = secrets.Hash("not-a-real-password") })
		secrets.Verify(password, dummyHash)
		return nil, nil
	}
	if !secrets.Verify(password, stored) {
		return nil, nil
	}
	row, err = scanClient(q.QueryRow(ctx, "SELECT "+clientColumns+" FROM api_clients WHERE login_name = $1 AND active", n))
	if err != nil || row == nil || !IsPerson(row.Role) {
		return nil, err
	}
	return row.principal(), nil
}
