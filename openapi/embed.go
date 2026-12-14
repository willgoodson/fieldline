// Package openapi embeds the API contract exported from the TypeScript server (npm run openapi:export).
package openapi

import _ "embed"

// JSON is openapi/openapi.json, served at GET /openapi.json and used for request validation.
//
//go:embed openapi.json
var JSON []byte
