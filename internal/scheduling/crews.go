// Package scheduling is the scheduling module (src/scheduling): crews and their members, crew bookings
// (assignments) with conflict warnings, the dispatch board, a field user's work view and route ordering.
package scheduling

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/events"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
)

// CrewMember is a member of a crew.
type CrewMember struct {
	ClientID string `json:"clientId"`
	Name     string `json:"name"`
	IsLead   bool   `json:"isLead"`
}

// CrewRow is a crew with its members.
type CrewRow struct {
	ID         string
	Key        string
	Name       string
	OrgID      string
	Department *string
	Active     bool
	CreatedAt  time.Time
	Members    []CrewMember
}

// CrewView is the API shape of a crew.
type CrewView struct {
	ID         string       `json:"id"`
	Key        string       `json:"key"`
	Name       string       `json:"name"`
	OrgID      string       `json:"orgId"`
	Department *string      `json:"department"`
	Active     bool         `json:"active"`
	Members    []CrewMember `json:"members"`
	CreatedAt  string       `json:"createdAt"`
}

// ViewOfCrew renders a crew.
func ViewOfCrew(c *CrewRow) CrewView {
	m := c.Members
	if m == nil {
		m = []CrewMember{}
	}
	return CrewView{ID: c.ID, Key: c.Key, Name: c.Name, OrgID: c.OrgID, Department: c.Department, Active: c.Active, Members: m,
		CreatedAt: httpx.ISOTime(c.CreatedAt)}
}

const crewSelect = `
  SELECT c.id, c.key, c.name, c.org_id, c.department, c.active, c.created_at,
         COALESCE((SELECT json_agg(json_build_object('clientId', m.client_id, 'name', ac.name, 'isLead', m.is_lead) ORDER BY m.is_lead DESC, ac.name)
                   FROM crew_members m JOIN api_clients ac ON ac.id = m.client_id WHERE m.crew_id = c.id), '[]') AS members
  FROM crews c`

func scanCrew(s interface{ Scan(dest ...any) error }) (*CrewRow, error) {
	var c CrewRow
	var members []byte
	if err := s.Scan(&c.ID, &c.Key, &c.Name, &c.OrgID, &c.Department, &c.Active, &c.CreatedAt, &members); err != nil {
		return nil, err
	}
	if err := json.Unmarshal(members, &c.Members); err != nil {
		return nil, err
	}
	return &c, nil
}

// CrewFilter is the query of GET /crews.
type CrewFilter struct {
	Department *string `json:"department"`
	Active     *bool   `json:"active"`
}

// ListCrews lists crews by key (contractors see their own org only).
func ListCrews(ctx context.Context, q db.Querier, p *httpx.Principal, f CrewFilter) ([]*CrewRow, error) {
	rows, err := q.Query(ctx, crewSelect+` WHERE ($1::text IS NULL OR c.org_id = $1) AND ($2::text IS NULL OR c.department = $2) AND ($3::boolean IS NULL OR c.active = $3)
     ORDER BY c.key`, p.OrgScope(), f.Department, f.Active)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*CrewRow{}
	for rows.Next() {
		c, err := scanCrew(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// GetCrew loads a crew; 404 when missing or (for p, when given) outside the caller's org.
func GetCrew(ctx context.Context, q db.Querier, id string, p *httpx.Principal) (*CrewRow, error) {
	c, err := scanCrew(q.QueryRow(ctx, crewSelect+" WHERE c.id = $1", id))
	if err != nil {
		if db.IsNoRows(err) {
			return nil, httpx.NotFound("Crew")
		}
		return nil, err
	}
	if p != nil {
		if org := p.OrgScope(); org != nil && c.OrgID != *org {
			return nil, httpx.NotFound("Crew")
		}
	}
	return c, nil
}

// Who did it, for the audit trail.
type Who struct {
	Actor     httpx.Actor
	RequestID string
}

func crewEvent(ctx context.Context, tx pgx.Tx, typ, crewID string, who Who, extra map[string]any) (*CrewRow, error) {
	crew, err := GetCrew(ctx, tx, crewID, nil)
	if err != nil {
		return nil, err
	}
	data := map[string]any{"crew": ViewOfCrew(crew)}
	for k, v := range extra {
		data[k] = v
	}
	if _, err := events.Emit(ctx, tx, events.New{Type: typ, Subject: "crew:" + crewID, Actor: who.Actor, RequestID: who.RequestID, Data: data}); err != nil {
		return nil, err
	}
	return crew, nil
}

func isUniqueViolation(err error) bool {
	var pe *pgconn.PgError
	return errors.As(err, &pe) && pe.Code == "23505"
}

// CrewInput is the body of POST /crews.
type CrewInput struct {
	Key        string  `json:"key"`
	Name       string  `json:"name"`
	OrgID      string  `json:"orgId"`
	Department *string `json:"department"`
}

// CreateCrew creates a crew.
func CreateCrew(ctx context.Context, pool db.TxBeginner, in CrewInput, who Who) (*CrewRow, error) {
	return db.InTx(ctx, pool, func(tx pgx.Tx) (*CrewRow, error) {
		id := ids.New("crw")
		if _, err := tx.Exec(ctx, "INSERT INTO crews (id, key, name, org_id, department) VALUES ($1, $2, $3, $4, $5)", id, in.Key, in.Name, in.OrgID, in.Department); err != nil {
			if isUniqueViolation(err) {
				return nil, httpx.Conflict("already_exists", fmt.Sprintf("crew '%s' already exists", in.Key))
			}
			return nil, err
		}
		return crewEvent(ctx, tx, "crew.created", id, who, nil)
	})
}

// CrewPatch is the body of PATCH /crews/{id}; Has says which keys the request carried.
type CrewPatch struct {
	Name       *string
	Department *string
	Active     *bool
	HasDept    bool
}

// UpdateCrew changes a crew.
func UpdateCrew(ctx context.Context, pool db.TxBeginner, id string, patch CrewPatch, who Who) (*CrewRow, error) {
	return db.InTx(ctx, pool, func(tx pgx.Tx) (*CrewRow, error) {
		before, err := GetCrew(ctx, tx, id, nil)
		if err != nil {
			return nil, err
		}
		if patch.Active != nil && !*patch.Active && before.Active {
			// A crew that is switched off disappears from the board, and its bookings with it: move them first.
			rows, err := tx.Query(ctx, `SELECT j.number FROM assignments a JOIN jobs j ON j.id = a.job_id
         WHERE a.crew_id = $1 AND a.status IN ('scheduled', 'en_route', 'on_site') ORDER BY a.window_start LIMIT 20`, id)
			if err != nil {
				return nil, err
			}
			numbers := []string{}
			for rows.Next() {
				var n string
				if err := rows.Scan(&n); err != nil {
					rows.Close()
					return nil, err
				}
				numbers = append(numbers, n)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return nil, err
			}
			if len(numbers) > 0 {
				count := fmt.Sprint(len(numbers))
				if len(numbers) == 20 {
					count = "20+"
				}
				first := numbers
				if len(first) > 5 {
					first = first[:5]
				}
				more := ""
				if len(numbers) > 5 {
					more = "…"
				}
				return nil, httpx.Conflict("crew_has_bookings",
					fmt.Sprintf("%s still has %s live booking(s) (%s%s). Move or cancel them on the dispatch board first.", before.Name, count, strings.Join(first, ", "), more),
					map[string]any{"jobs": numbers})
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE crews SET name = COALESCE($2, name), department = CASE WHEN $5 THEN $3 ELSE department END, active = COALESCE($4, active) WHERE id = $1`,
			id, patch.Name, patch.Department, patch.Active, patch.HasDept); err != nil {
			return nil, err
		}
		changes := map[string]any{}
		if patch.Name != nil && *patch.Name != before.Name {
			changes["name"] = map[string]any{"from": before.Name, "to": *patch.Name}
		}
		if patch.HasDept && !sameStrPtr(patch.Department, before.Department) {
			changes["department"] = map[string]any{"from": before.Department, "to": patch.Department}
		}
		if patch.Active != nil && *patch.Active != before.Active {
			changes["active"] = map[string]any{"from": before.Active, "to": *patch.Active}
		}
		if len(changes) == 0 {
			return before, nil
		}
		return crewEvent(ctx, tx, "crew.updated", id, who, map[string]any{"changes": changes})
	})
}

func sameStrPtr(a, b *string) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// SetCrewMember adds a member to a crew, or changes whether they lead it.
func SetCrewMember(ctx context.Context, pool db.TxBeginner, crewID, clientID string, isLead bool, who Who) (*CrewRow, error) {
	return db.InTx(ctx, pool, func(tx pgx.Tx) (*CrewRow, error) {
		crew, err := GetCrew(ctx, tx, crewID, nil)
		if err != nil {
			return nil, err
		}
		var role, name string
		var orgID *string
		var active bool
		if err := tx.QueryRow(ctx, "SELECT role, org_id, name, active FROM api_clients WHERE id = $1", clientID).Scan(&role, &orgID, &name, &active); err != nil {
			if db.IsNoRows(err) {
				return nil, httpx.NotFound("Client")
			}
			return nil, err
		}
		if role == "contractor" && (orgID == nil || *orgID != crew.OrgID) {
			return nil, httpx.Conflict("org_mismatch", "a contractor can only join their own org's crews")
		}
		if !active {
			return nil, httpx.Conflict("client_inactive", name+" is deactivated")
		}
		var was *CrewMember
		for i := range crew.Members {
			if crew.Members[i].ClientID == clientID {
				was = &crew.Members[i]
			}
		}
		if was != nil && was.IsLead == isLead {
			return crew, nil
		}
		if _, err := tx.Exec(ctx, `INSERT INTO crew_members (crew_id, client_id, is_lead) VALUES ($1, $2, $3)
       ON CONFLICT (crew_id, client_id) DO UPDATE SET is_lead = EXCLUDED.is_lead`, crewID, clientID, isLead); err != nil {
			return nil, err
		}
		change := "added"
		if was != nil {
			change = "lead_removed"
			if isLead {
				change = "made_lead"
			}
		}
		return crewEvent(ctx, tx, "crew.updated", crewID, who, map[string]any{"member": map[string]any{"clientId": clientID, "name": name, "change": change}})
	})
}

// RemoveCrewMember takes a member off a crew.
func RemoveCrewMember(ctx context.Context, pool db.TxBeginner, crewID, clientID string, who Who) (*CrewRow, error) {
	return db.InTx(ctx, pool, func(tx pgx.Tx) (*CrewRow, error) {
		var name string
		if err := tx.QueryRow(ctx, `DELETE FROM crew_members m USING api_clients c WHERE m.crew_id = $1 AND m.client_id = $2 AND c.id = m.client_id RETURNING c.name`,
			crewID, clientID).Scan(&name); err != nil {
			if db.IsNoRows(err) {
				return nil, httpx.NotFound("Crew member")
			}
			return nil, err
		}
		return crewEvent(ctx, tx, "crew.updated", crewID, who, map[string]any{"member": map[string]any{"clientId": clientID, "name": name, "change": "removed"}})
	})
}

// DeleteCrew removes a crew that was never booked and has no time & materials. Its members come off with it. A crew
// with history stays (deactivate it instead), because bookings and entries point at it.
func DeleteCrew(ctx context.Context, pool db.TxBeginner, id string, who Who) error {
	return db.WithTx(ctx, pool, func(tx pgx.Tx) error {
		crew, err := GetCrew(ctx, tx, id, nil)
		if err != nil {
			return err
		}
		var bookings, entries int
		if err := tx.QueryRow(ctx, `SELECT (SELECT count(*)::int FROM assignments WHERE crew_id = $1), (SELECT count(*)::int FROM usage_entries WHERE crew_id = $1)`,
			id).Scan(&bookings, &entries); err != nil {
			return err
		}
		if bookings > 0 || entries > 0 {
			var parts []string
			if bookings > 0 {
				parts = append(parts, fmt.Sprintf("%d booking(s)", bookings))
			}
			if entries > 0 {
				parts = append(parts, fmt.Sprintf("%d time & materials entr(ies)", entries))
			}
			return httpx.Conflict("crew_in_use", fmt.Sprintf("%s has %s, so it has to stay. Deactivate it instead.", crew.Name, strings.Join(parts, " and ")),
				map[string]any{"bookings": bookings, "usage": entries})
		}
		if _, err := tx.Exec(ctx, "DELETE FROM crews WHERE id = $1", id); err != nil {
			return err
		}
		_, err = events.Emit(ctx, tx, events.New{Type: "crew.deleted", Subject: "crew:" + id, Actor: who.Actor, RequestID: who.RequestID, Data: map[string]any{"crew": ViewOfCrew(crew)}})
		return err
	})
}
