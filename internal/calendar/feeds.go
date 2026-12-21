package calendar

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/app"
	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/jobs"
	"github.com/willgoodson/fieldline/internal/secrets"
)

// What a feed covers: bookings that end after this long ago and start before this far ahead.
const (
	pastWindow   = 30 * 24 * time.Hour
	futureWindow = 180 * 24 * time.Hour
)

type feedRow struct {
	ID         string
	Scope      string
	ScopeID    string
	Sealed     string
	CreatedBy  string
	CreatedAt  time.Time
	LastUsedAt *time.Time
}

const feedColumns = "id, scope, scope_id, token_sealed, created_by, created_at, last_used_at"

func scanFeed(row pgx.Row) (*feedRow, error) {
	var f feedRow
	if err := row.Scan(&f.ID, &f.Scope, &f.ScopeID, &f.Sealed, &f.CreatedBy, &f.CreatedAt, &f.LastUsedAt); err != nil {
		return nil, err
	}
	return &f, nil
}

type feedView struct {
	ID         string  `json:"id"`
	Scope      string  `json:"scope"`
	ScopeID    string  `json:"scopeId"`
	Name       string  `json:"name"`
	URL        string  `json:"url"`
	WebcalURL  string  `json:"webcalUrl"`
	CreatedBy  string  `json:"createdBy"`
	CreatedAt  string  `json:"createdAt"`
	LastUsedAt *string `json:"lastUsedAt"`
}

type service struct {
	pool      *db.Pool
	key       []byte
	publicURL string
}

// base is the address the link is built on: FIELDLINE_PUBLIC_URL, else the address the request came to.
func (s *service) base(r *http.Request) string {
	if s.publicURL != "" {
		return s.publicURL
	}
	scheme := "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	host := r.Host
	if h := r.Header.Get("X-Forwarded-Host"); h != "" {
		host = h
	}
	return scheme + "://" + host
}

func (s *service) view(r *http.Request, f *feedRow, name string) (feedView, error) {
	token, err := secrets.Unseal(s.key, f.Sealed)
	if err != nil {
		return feedView{}, err
	}
	u := s.base(r) + "/calendar/" + token + ".ics"
	webcal := "webcal://" + strings.TrimPrefix(strings.TrimPrefix(u, "https://"), "http://")
	return feedView{ID: f.ID, Scope: f.Scope, ScopeID: f.ScopeID, Name: name, URL: u, WebcalURL: webcal, CreatedBy: f.CreatedBy,
		CreatedAt: httpx.ISOTime(f.CreatedAt), LastUsedAt: httpx.ISOTimePtr(f.LastUsedAt)}, nil
}

// target checks the caller may have a feed of this crew, person or department, and names it.
//   - person: yourself, or anyone with admin:clients;
//   - crew: its members, admins and dispatchers, and leads of its department;
//   - department: admins and dispatchers, and its own people (not contractors).
func (s *service) target(ctx context.Context, p *httpx.Principal, scope, id string) (string, error) {
	office := p.Role == "admin" || p.Role == "dispatcher"
	switch scope {
	case "person":
		var name string
		var active bool
		err := s.pool.QueryRow(ctx, "SELECT name, active FROM api_clients WHERE id = $1", id).Scan(&name, &active)
		if db.IsNoRows(err) || (err == nil && !active) {
			return "", httpx.NotFound("Person")
		}
		if err != nil {
			return "", err
		}
		if p.ClientID != id && !p.HasScope("admin:clients") {
			return "", httpx.Forbidden("only the person, or someone with admin:clients, can get their calendar link")
		}
		return name, nil
	case "crew":
		var name string
		var dept *string
		var member bool
		err := s.pool.QueryRow(ctx, `SELECT c.name, c.department, EXISTS (SELECT 1 FROM crew_members m WHERE m.crew_id = c.id AND m.client_id = $2)
                                 FROM crews c WHERE c.id = $1`, id, p.ClientID).Scan(&name, &dept, &member)
		if db.IsNoRows(err) {
			return "", httpx.NotFound("Crew")
		}
		if err != nil {
			return "", err
		}
		lead := p.Role == "department_lead" && dept != nil && slices.Contains(p.Departments, *dept)
		if !member && !office && !lead {
			return "", httpx.Forbidden("only the crew, admins, dispatchers and its department's leads can get its calendar link")
		}
		return name, nil
	case "department":
		var name string
		err := s.pool.QueryRow(ctx, "SELECT name FROM departments WHERE key = $1", id).Scan(&name)
		if db.IsNoRows(err) {
			return "", httpx.NotFound("Department")
		}
		if err != nil {
			return "", err
		}
		if !office && !(p.Role != "contractor" && slices.Contains(p.Departments, id)) {
			return "", httpx.Forbidden("only admins, dispatchers and the department's own people can get its calendar link")
		}
		return name, nil
	}
	return "", httpx.BadRequest("invalid_scope", "scope must be crew, person or department")
}

// create makes a new live feed for a target (the caller revoked any old one in the same transaction).
func (s *service) create(ctx context.Context, q db.Querier, scope, id, by string) (*feedRow, error) {
	token := secrets.Random(32)
	sealed, err := secrets.Seal(s.key, token)
	if err != nil {
		return nil, err
	}
	return scanFeed(q.QueryRow(ctx,
		`INSERT INTO calendar_feeds (id, scope, scope_id, token_hash, token_sealed, created_by) VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING `+feedColumns, ids.New("cal"), scope, id, secrets.SHA256Hex(token), sealed, by))
}

type booking struct {
	id, status, crew, jobID, number, title, priority, stage string
	start, end, updated                                     time.Time
	version                                                 int
	notes                                                   *string
	address                                                 json.RawMessage
	point                                                   *string
}

// bookings lists a feed's bookings.
func (s *service) bookings(ctx context.Context, f *feedRow) ([]booking, error) {
	var filter string
	switch f.Scope {
	case "crew":
		filter = "a.crew_id = $1"
	case "person":
		filter = "a.crew_id IN (SELECT crew_id FROM crew_members WHERE client_id = $1)"
	default:
		filter = "c.department = $1"
	}
	rows, err := s.pool.Query(ctx, `
    SELECT a.id, a.status, c.name, j.id, j.number, j.title, j.priority,
           COALESCE((SELECT st->>'name' FROM jsonb_array_elements(w.definition->'stages') st WHERE st->>'key' = j.stage), j.stage),
           a.window_start, a.window_end, a.updated_at, a.version, a.notes, j.address,
           CASE WHEN GeometryType(j.location) = 'POINT' THEN ST_Y(j.location)::text || ';' || ST_X(j.location)::text END
      FROM assignments a JOIN crews c ON c.id = a.crew_id JOIN jobs j ON j.id = a.job_id JOIN workflows w ON w.id = j.workflow_id
     WHERE `+filter+` AND a.status <> 'cancelled'
       AND a.window_end > now() - make_interval(secs => $2) AND a.window_start < now() + make_interval(secs => $3)
     ORDER BY a.window_start, a.id`, f.ScopeID, pastWindow.Seconds(), futureWindow.Seconds())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []booking
	for rows.Next() {
		var b booking
		if err := rows.Scan(&b.id, &b.status, &b.crew, &b.jobID, &b.number, &b.title, &b.priority, &b.stage,
			&b.start, &b.end, &b.updated, &b.version, &b.notes, &b.address, &b.point); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// render is the ICS file of a feed.
func (s *service) render(r *http.Request, f *feedRow, name string, list []booking) string {
	base := s.base(r)
	now := time.Now()
	events := make([]Event, 0, len(list))
	for _, b := range list {
		link := base + "/workorders/#job=" + b.jobID
		summary := b.number + " " + b.title
		if f.Scope != "crew" {
			summary += " (" + b.crew + ")"
		}
		lines := []string{
			"Job " + b.number + ": " + b.title,
			"Stage: " + b.stage,
			"Priority: " + b.priority,
			"Crew: " + b.crew,
			"Booking: " + strings.ReplaceAll(b.status, "_", " "),
		}
		if b.notes != nil && strings.TrimSpace(*b.notes) != "" {
			lines = append(lines, "Notes: "+*b.notes)
		}
		lines = append(lines, "", link)
		e := Event{
			UID: b.id + "@fieldline", Start: b.start, End: b.end, Stamp: now, LastModified: b.updated, Sequence: b.version,
			Summary: summary, Location: jobs.AddressLine(b.address), Description: strings.Join(lines, "\n"), URL: link,
			Categories: []string{"Fieldline", b.crew},
		}
		if b.point != nil {
			var lat, lon float64
			if _, err := fmt.Sscanf(*b.point, "%g;%g", &lat, &lon); err == nil {
				e.Geo = &[2]float64{lat, lon}
			}
		}
		events = append(events, e)
	}
	return Calendar("Fieldline: "+name, "Bookings from Fieldline, read only. Changes made here are not sent back.", events)
}

// nameOf names a feed's crew, person or department for the calendar title (no permission check).
func (s *service) nameOf(ctx context.Context, f *feedRow) (string, bool, error) {
	var name string
	var err error
	switch f.Scope {
	case "crew":
		err = s.pool.QueryRow(ctx, "SELECT name FROM crews WHERE id = $1", f.ScopeID).Scan(&name)
	case "person":
		// A deactivated person's link stops working.
		err = s.pool.QueryRow(ctx, "SELECT name FROM api_clients WHERE id = $1 AND active", f.ScopeID).Scan(&name)
	default:
		err = s.pool.QueryRow(ctx, "SELECT name FROM departments WHERE key = $1", f.ScopeID).Scan(&name)
	}
	if db.IsNoRows(err) {
		return "", false, nil
	}
	return name, err == nil, err
}

// Register mounts /calendar-feeds (signed in) and /calendar/{file} (the public link).
func Register(rt *httpx.Router, a *app.App) {
	s := &service{pool: a.Pool, key: secrets.DeriveKey(a.Config.TokenSecret, "fieldline/calendar-feed/v1"), publicURL: a.Config.Storage.PublicURL}
	const read = "jobs:read"

	// The live link for a crew, person or department, made on first request.
	rt.Post("/calendar-feeds", func(w http.ResponseWriter, r *http.Request) error {
		var in struct {
			Scope   string `json:"scope"`
			ScopeID string `json:"scopeId"`
		}
		if err := httpx.Bind(r, &in); err != nil {
			return err
		}
		p := httpx.PrincipalOf(r)
		name, err := s.target(r.Context(), p, in.Scope, in.ScopeID)
		if err != nil {
			return err
		}
		created := false
		f, err := db.InTx(r.Context(), s.pool, func(tx pgx.Tx) (*feedRow, error) {
			if err := db.XactLockText(r.Context(), tx, "calendar-feed:"+in.Scope+":"+in.ScopeID); err != nil {
				return nil, err
			}
			f, err := scanFeed(tx.QueryRow(r.Context(), "SELECT "+feedColumns+" FROM calendar_feeds WHERE scope = $1 AND scope_id = $2 AND revoked_at IS NULL", in.Scope, in.ScopeID))
			if err == nil || !db.IsNoRows(err) {
				return f, err
			}
			created = true
			return s.create(r.Context(), tx, in.Scope, in.ScopeID, p.Name)
		})
		if err != nil {
			return err
		}
		v, err := s.view(r, f, name)
		if err != nil {
			return err
		}
		status := http.StatusOK
		if created {
			status = http.StatusCreated
		}
		return httpx.JSON(w, status, v)
	}, read)

	// The existing link, if there is one; looking never makes one, so opening the dialog has no side effects.
	rt.Get("/calendar-feeds/current", func(w http.ResponseWriter, r *http.Request) error {
		scope, scopeID := r.URL.Query().Get("scope"), r.URL.Query().Get("scopeId")
		name, err := s.target(r.Context(), httpx.PrincipalOf(r), scope, scopeID)
		if err != nil {
			return err
		}
		f, err := scanFeed(s.pool.QueryRow(r.Context(), "SELECT "+feedColumns+" FROM calendar_feeds WHERE scope = $1 AND scope_id = $2 AND revoked_at IS NULL", scope, scopeID))
		if db.IsNoRows(err) {
			return httpx.NotFound("Calendar feed")
		}
		if err != nil {
			return err
		}
		v, err := s.view(r, f, name)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusOK, v)
	}, read)

	// owned loads a live feed the caller may manage.
	owned := func(r *http.Request) (*feedRow, string, error) {
		f, err := scanFeed(s.pool.QueryRow(r.Context(), "SELECT "+feedColumns+" FROM calendar_feeds WHERE id = $1 AND revoked_at IS NULL", r.PathValue("id")))
		if db.IsNoRows(err) {
			return nil, "", httpx.NotFound("Calendar feed")
		}
		if err != nil {
			return nil, "", err
		}
		name, err := s.target(r.Context(), httpx.PrincipalOf(r), f.Scope, f.ScopeID)
		if err != nil {
			return nil, "", err
		}
		return f, name, nil
	}

	// A new link: the old one stops working at once.
	rt.Post("/calendar-feeds/{id}/rotate", func(w http.ResponseWriter, r *http.Request) error {
		old, name, err := owned(r)
		if err != nil {
			return err
		}
		f, err := db.InTx(r.Context(), s.pool, func(tx pgx.Tx) (*feedRow, error) {
			if _, err := tx.Exec(r.Context(), "UPDATE calendar_feeds SET revoked_at = now() WHERE id = $1", old.ID); err != nil {
				return nil, err
			}
			return s.create(r.Context(), tx, old.Scope, old.ScopeID, httpx.PrincipalOf(r).Name)
		})
		if err != nil {
			return err
		}
		v, err := s.view(r, f, name)
		if err != nil {
			return err
		}
		return httpx.JSON(w, http.StatusCreated, v)
	}, read)

	rt.Delete("/calendar-feeds/{id}", func(w http.ResponseWriter, r *http.Request) error {
		f, _, err := owned(r)
		if err != nil {
			return err
		}
		if _, err := s.pool.Exec(r.Context(), "UPDATE calendar_feeds SET revoked_at = now() WHERE id = $1", f.ID); err != nil {
			return err
		}
		return httpx.NoContent(w)
	}, read)

	// Every live link, for admins to review and turn off.
	rt.Get("/calendar-feeds", func(w http.ResponseWriter, r *http.Request) error {
		rows, err := s.pool.Query(r.Context(), "SELECT "+feedColumns+" FROM calendar_feeds WHERE revoked_at IS NULL ORDER BY scope, created_at")
		if err != nil {
			return err
		}
		var list []*feedRow
		for rows.Next() {
			f, err := scanFeed(rows)
			if err != nil {
				rows.Close()
				return err
			}
			list = append(list, f)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		items := []feedView{}
		for _, f := range list {
			name, _, err := s.nameOf(r.Context(), f)
			if err != nil {
				return err
			}
			v, err := s.view(r, f, name)
			if err != nil {
				return err
			}
			v.URL, v.WebcalURL = "", "" // the list is for review; the link itself is shown to whoever opens it
			items = append(items, v)
		}
		return httpx.JSON(w, http.StatusOK, map[string]any{"items": items})
	}, "admin:config")

	// The feed itself: public, found by the token in its link. An unknown or revoked token is a plain 404.
	rt.Get("/calendar/{file}", func(w http.ResponseWriter, r *http.Request) error {
		token := strings.TrimSuffix(r.PathValue("file"), ".ics")
		if len(token) < 32 {
			return httpx.NotFound("Calendar feed")
		}
		f, err := scanFeed(s.pool.QueryRow(r.Context(), "SELECT "+feedColumns+" FROM calendar_feeds WHERE token_hash = $1 AND revoked_at IS NULL", secrets.SHA256Hex(token)))
		if db.IsNoRows(err) {
			return httpx.NotFound("Calendar feed")
		}
		if err != nil {
			return err
		}
		name, ok, err := s.nameOf(r.Context(), f)
		if err != nil {
			return err
		}
		if !ok {
			return httpx.NotFound("Calendar feed")
		}
		list, err := s.bookings(r.Context(), f)
		if err != nil {
			return err
		}
		if f.LastUsedAt == nil || time.Since(*f.LastUsedAt) > time.Hour {
			_, _ = s.pool.Exec(r.Context(), "UPDATE calendar_feeds SET last_used_at = now() WHERE id = $1", f.ID)
		}
		w.Header().Set("Content-Type", "text/calendar; charset=utf-8")
		w.Header().Set("Content-Disposition", `inline; filename="fieldline.ics"`)
		w.Header().Set("Cache-Control", "private, max-age=300")
		w.Header().Set("Referrer-Policy", "no-referrer")
		_, err = w.Write([]byte(s.render(r, f, name, list)))
		return err
	})
}
