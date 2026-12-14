// Package ids makes prefixed, time-sortable identifiers like src/lib/ids.ts: `job_01jf...` (lower-case ULID).
package ids

import (
	"crypto/rand"
	"strings"
	"sync"
	"time"

	"github.com/oklog/ulid/v2"
)

var (
	mu      sync.Mutex
	entropy = ulid.Monotonic(rand.Reader, 0)
)

// New returns `<prefix>_<ulid>`, monotonic within a millisecond like ulid's monotonicFactory.
func New(prefix string) string {
	mu.Lock()
	id := ulid.MustNew(ulid.Timestamp(time.Now()), entropy)
	mu.Unlock()
	return prefix + "_" + strings.ToLower(id.String())
}
