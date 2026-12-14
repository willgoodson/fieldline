package auth

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/httpx"
	"github.com/willgoodson/fieldline/internal/ids"
	"github.com/willgoodson/fieldline/internal/secrets"
)

// Actor is who did something.
type Actor = httpx.Actor

// Principal is the authenticated caller.
type Principal = httpx.Principal

type clientRow struct {
	ID          string
	Name        string
	SecretHash  string
	Role        string
	Scopes      []string
	OrgID       *string
	Departments []string
	Active      bool
	CreatedAt   time.Time
	LoginName   *string
	HasPassword bool
}

const clientColumns = "id, name, secret_hash, role, scopes, org_id, departments, active, created_at, login_name, (password_hash IS NOT NULL)"

func scanClient(row pgx.Row) (*clientRow, error) {
	var c clientRow
	if err := row.Scan(&c.ID, &c.Name, &c.SecretHash, &c.Role, &c.Scopes, &c.OrgID, &c.Departments, &c.Active, &c.CreatedAt, &c.LoginName, &c.HasPassword); err != nil {
		if db.IsNoRows(err) {
			return nil, nil
		}
		return nil, err
	}
	if c.Scopes == nil {
		c.Scopes = []string{}
	}
	if c.Departments == nil {
		c.Departments = []string{}
	}
	return &c, nil
}

func (c *clientRow) principal() *Principal {
	return &Principal{ClientID: c.ID, Name: c.Name, Role: c.Role, Scopes: c.Scopes, OrgID: c.OrgID, Departments: c.Departments}
}

// ClientView is the API shape of a client.
type ClientView struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Role        string   `json:"role"`
	Scopes      []string `json:"scopes"`
	OrgID       *string  `json:"orgId"`
	Departments []string `json:"departments"`
	Active      bool     `json:"active"`
	CreatedAt   string   `json:"createdAt"`
	LoginName   *string  `json:"loginName"`
	HasPassword bool     `json:"hasPassword"`
}

func (c *clientRow) view() ClientView {
	return ClientView{ID: c.ID, Name: c.Name, Role: c.Role, Scopes: c.Scopes, OrgID: c.OrgID, Departments: c.Departments,
		Active: c.Active, CreatedAt: httpx.ISOTime(c.CreatedAt), LoginName: c.LoginName, HasPassword: c.HasPassword}
}

// NewClient is a client to create.
type NewClient struct {
	Name        string   `json:"name"`
	Role        string   `json:"role"`
	Scopes      []string `json:"scopes"`
	OrgID       *string  `json:"orgId"`
	Departments []string `json:"departments"`
	// LoginName and Password let a person sign in with them; both or neither.
	LoginName *string `json:"loginName"`
	Password  *string `json:"password"`
}

// CreatedClient carries the plaintext secret, shown exactly once.
type CreatedClient struct {
	Client ClientView `json:"client"`
	Secret string     `json:"secret"`
}

func checkScopes(scopes []string) error {
	var unknown []string
	for _, s := range scopes {
		if !slices.Contains(Scopes, s) {
			unknown = append(unknown, s)
		}
	}
	if len(unknown) > 0 {
		return httpx.BadRequest("unknown_scope", "unknown scopes: "+strings.Join(unknown, ", "))
	}
	return nil
}

// CreateClient creates a client and returns it with its plaintext secret.
func CreateClient(ctx context.Context, q db.Querier, c NewClient) (*CreatedClient, error) {
	if err := checkScopes(c.Scopes); err != nil {
		return nil, err
	}
	if c.Role == "contractor" && (c.OrgID == nil || *c.OrgID == "") {
		return nil, httpx.BadRequest("org_required", "contractor clients must belong to an org")
	}
	login, passwordHash, err := newCredentials(c)
	if err != nil {
		return nil, err
	}
	secret := secrets.Random(32)
	hash, err := secrets.Hash(secret)
	if err != nil {
		return nil, err
	}
	deps := c.Departments
	if deps == nil {
		deps = []string{}
	}
	scopes := c.Scopes
	if scopes == nil {
		scopes = []string{}
	}
	row, err := scanClient(q.QueryRow(ctx,
		`INSERT INTO api_clients (id, name, secret_hash, role, scopes, org_id, departments, login_name, password_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING `+clientColumns,
		ids.New("cli"), c.Name, hash, c.Role, scopes, c.OrgID, deps, login, passwordHash))
	if err != nil {
		return nil, loginNameTaken(err)
	}
	return &CreatedClient{Client: row.view(), Secret: secret}, nil
}

// ClientPatch is a partial update. OrgIDSet distinguishes `"orgId": null` from a missing orgId.
type ClientPatch struct {
	Active      *bool
	Scopes      []string
	Role        *string
	Departments []string
	Name        *string
	OrgID       *string
	OrgIDSet    bool
	// LoginName is the new login name; with LoginNameSet and a nil LoginName it is cleared (and so is the password).
	LoginName    *string
	LoginNameSet bool
}

// UpdateClient applies a patch. Deactivating a client, or turning a person into a service, ends all of their
// sign-in sessions and voids unused sign-in codes. Returns nil when the client does not exist.
func UpdateClient(ctx context.Context, pool db.TxBeginner, id string, p ClientPatch, actor Actor, requestID string) (*ClientView, error) {
	if p.Scopes != nil {
		if err := checkScopes(p.Scopes); err != nil {
			return nil, err
		}
	}
	return db.InTx(ctx, pool, func(tx pgx.Tx) (*ClientView, error) {
		cur, err := scanClient(tx.QueryRow(ctx, "SELECT "+clientColumns+" FROM api_clients WHERE id = $1", id))
		if err != nil || cur == nil {
			return nil, err
		}
		role := cur.Role
		if p.Role != nil {
			role = *p.Role
		}
		orgID := cur.OrgID
		if p.OrgIDSet {
			orgID = p.OrgID
		}
		if role == "contractor" && (orgID == nil || *orgID == "") {
			return nil, httpx.BadRequest("org_required", "contractor clients must belong to an org")
		}
		login := cur.LoginName
		if p.LoginNameSet {
			login = nil
			if p.LoginName != nil {
				n, err := NormalizeLoginName(*p.LoginName)
				if err != nil {
					return nil, err
				}
				login = &n
			}
		}
		// A password without a login name can never be used: clearing the name clears it too.
		row, err := scanClient(tx.QueryRow(ctx,
			`UPDATE api_clients SET
       active = COALESCE($2, active), scopes = COALESCE($3, scopes), role = COALESCE($4, role),
       departments = COALESCE($5, departments), name = COALESCE($6, name), org_id = $7, login_name = $8,
       password_hash = CASE WHEN $8::text IS NULL THEN NULL ELSE password_hash END
     WHERE id = $1 RETURNING `+clientColumns,
			id, p.Active, nilIfNil(p.Scopes), p.Role, nilIfNil(p.Departments), p.Name, orgID, login))
		if err != nil {
			return nil, loginNameTaken(err)
		}
		if row == nil {
			return nil, nil
		}
		if !row.Active || !IsPerson(row.Role) {
			reason := "client_deactivated"
			if row.Active {
				reason = "no_longer_a_person"
			}
			if _, err := RevokeAllForClient(ctx, tx, id, reason, actor, requestID); err != nil {
				return nil, err
			}
		}
		v := row.view()
		return &v, nil
	})
}

// nilIfNil keeps a nil slice SQL NULL (COALESCE keeps the column) and an empty slice '{}'.
func nilIfNil(s []string) any {
	if s == nil {
		return nil
	}
	return s
}

// ResetSecret issues a new secret; the old one stops working and every sign-in session ends.
func ResetSecret(ctx context.Context, pool db.TxBeginner, id string, actor Actor, requestID string) (*CreatedClient, error) {
	secret := secrets.Random(32)
	hash, err := secrets.Hash(secret)
	if err != nil {
		return nil, err
	}
	return db.InTx(ctx, pool, func(tx pgx.Tx) (*CreatedClient, error) {
		row, err := scanClient(tx.QueryRow(ctx, "UPDATE api_clients SET secret_hash = $2 WHERE id = $1 RETURNING "+clientColumns, id, hash))
		if err != nil || row == nil {
			return nil, err
		}
		if _, err := RevokeAllForClient(ctx, tx, id, "secret_reset", actor, requestID); err != nil {
			return nil, err
		}
		return &CreatedClient{Client: row.view(), Secret: secret}, nil
	})
}

// ListClients lists every client, oldest first.
func ListClients(ctx context.Context, q db.Querier) ([]ClientView, error) {
	rows, err := q.Query(ctx, "SELECT "+clientColumns+" FROM api_clients ORDER BY created_at")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ClientView{}
	for rows.Next() {
		c, err := scanClient(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c.view())
	}
	return out, rows.Err()
}

// LoadActivePrincipal is the active client behind a token. With a session id the session must still be live too,
// so signing a device out cuts off its access tokens at once.
func LoadActivePrincipal(ctx context.Context, q db.Querier, id, sessionID string) (*Principal, error) {
	var sid *string
	if sessionID != "" {
		sid = &sessionID
	}
	row, err := scanClient(q.QueryRow(ctx,
		`SELECT `+clientColumns+` FROM api_clients c WHERE c.id = $1 AND c.active
        AND ($2::text IS NULL OR EXISTS (
          SELECT 1 FROM auth_sessions s WHERE s.family_id = $2 AND s.client_id = c.id
             AND s.revoked_at IS NULL AND s.replaced_by IS NULL AND s.expires_at > now()))`, id, sid))
	if err != nil || row == nil {
		return nil, err
	}
	return row.principal(), nil
}

// AuthenticateClient checks client credentials.
func AuthenticateClient(ctx context.Context, q db.Querier, id, secret string) (*Principal, error) {
	row, err := scanClient(q.QueryRow(ctx, "SELECT "+clientColumns+" FROM api_clients WHERE id = $1 AND active", id))
	if err != nil || row == nil {
		return nil, err
	}
	if !secrets.Verify(secret, row.SecretHash) {
		return nil, nil
	}
	return row.principal(), nil
}
