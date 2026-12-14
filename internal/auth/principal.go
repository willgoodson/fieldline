// Package auth is clients, access tokens, sign-in sessions and codes, and the OAuth2 token endpoint
// (src/auth and the /clients routes of src/admin).
package auth

import "slices"

// Scopes is every scope a client can be given (src/auth/principal.ts SCOPES), in order.
var Scopes = []string{
	"jobs:read",
	"jobs:write",
	"jobs:transition",
	"events:read",
	"webhooks:manage",
	"admin:config",
	"admin:clients",
	"reports:read",
	"integrations:manage",
}

// Roles is every client role (src/workflow/definition.ts ROLES).
var Roles = []string{"admin", "dispatcher", "department_lead", "technician", "contractor", "service", "read_only"}

// PersonRoles are the roles that are people. Service clients never get refresh tokens or sign-in codes.
var PersonRoles = []string{"admin", "dispatcher", "department_lead", "technician", "contractor", "read_only"}

// IsPerson reports whether role is a person's role.
func IsPerson(role string) bool { return slices.Contains(PersonRoles, role) }

// AccessControlActor is the system actor for revocations no signed-in person asked for directly.
var AccessControlActor = Actor{ClientID: "system", Name: "access-control", Role: "service"}
