// Package seed embeds the starter configuration shared by the TypeScript seed (src/seed/fiber.ts) and `fieldline seed`.
package seed

import _ "embed"

// FiberJSON is seed/fiber.json.
//
//go:embed fiber.json
var FiberJSON []byte
