// Package alerts is the audience rule shared by the workflow notify action and job notes (src/comments/alerts.ts):
// who to alert about a job, and the notifications inbox rows.
package alerts

import (
	"context"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/ids"
)

// Audience is who to alert about a job. The same terms as the workflow `notify` action.
type Audience struct {
	// AssignedCrew: people in crews with a live (not cancelled or completed) booking on the job.
	AssignedCrew bool     `json:"assignedCrew,omitempty"`
	Departments  []string `json:"departments,omitempty"`
	Roles        []string `json:"roles,omitempty"`
}

// Job is the part of a job the rule needs.
type Job struct {
	ID            string
	AssignedOrgID *string
}

// ResolveAudience resolves an audience to active people. Contractors are only ever alerted about jobs assigned to
// their own org. exclude drops people (the author of a note).
func ResolveAudience(ctx context.Context, q db.Querier, job Job, to Audience, exclude []string) ([]string, error) {
	if exclude == nil {
		exclude = []string{}
	}
	departments, roles := to.Departments, to.Roles
	if departments == nil {
		departments = []string{}
	}
	if roles == nil {
		roles = []string{}
	}
	rows, err := q.Query(ctx,
		`SELECT DISTINCT c.id FROM api_clients c
     WHERE c.active AND (c.role <> 'contractor' OR c.org_id = $5) AND NOT (c.id = ANY($6::text[]))
       AND (
         ($2 AND c.id IN (SELECT m.client_id FROM assignments a JOIN crew_members m ON m.crew_id = a.crew_id
                          WHERE a.job_id = $1 AND a.status NOT IN ('cancelled', 'completed')))
         OR (c.departments && $3::text[])
         OR (c.role = ANY($4::text[]))
       )
     ORDER BY c.id`,
		job.ID, to.AssignedCrew, departments, roles, job.AssignedOrgID, exclude)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// WriteNotifications puts one alert per person in their inbox (GET /me/notifications). The text is fixed now, so
// it reads the same later.
func WriteNotifications(ctx context.Context, q db.Querier, recipients []string, jobID *string, message string, urgent bool) error {
	if len(recipients) == 0 {
		return nil
	}
	nids := make([]string, len(recipients))
	for i := range nids {
		nids[i] = ids.New("ntf")
	}
	_, err := q.Exec(ctx,
		`INSERT INTO notifications (id, recipient, job_id, message, urgent)
     SELECT r.id, r.recipient, $2, $3, $4 FROM unnest($1::text[], $5::text[]) AS r(recipient, id)`,
		recipients, jobID, message, urgent, nids)
	return err
}
