package geocode

import (
	"container/list"
	"context"
	"errors"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

// Upstream base URLs. They are variables so tests can point them at local servers.
var (
	censusURL    = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress"
	photonURL    = "https://photon.komoot.io/api/"
	nominatimURL = "https://nominatim.openstreetmap.org/reverse"
)

// maxWait is the longest a request queues for an upstream's rate limit before that source is skipped.
var maxWait = 2 * time.Second

// Process-wide limits, one per upstream. Nominatim's usage policy allows at most one request per second.
var (
	nominatimLimit = newLimiter(time.Second)
	photonLimit    = newLimiter(200 * time.Millisecond)
	censusLimit    = newLimiter(200 * time.Millisecond)
)

var errBusy = errors.New("geocoder rate limit: too busy")

// limiter spaces requests at least interval apart. Callers reserve the next free slot and sleep until it comes.
type limiter struct {
	mu       sync.Mutex
	interval time.Duration
	next     time.Time
}

func newLimiter(interval time.Duration) *limiter { return &limiter{interval: interval} }

// wait blocks until the caller may send a request. It fails at once with errBusy when the next free slot is more
// than maxWait away, and with the context's error if the context ends while waiting.
func (l *limiter) wait(ctx context.Context) error {
	l.mu.Lock()
	now := time.Now()
	at := l.next
	if at.Before(now) {
		at = now
	}
	if at.Sub(now) > maxWait {
		l.mu.Unlock()
		return errBusy
	}
	l.next = at.Add(l.interval)
	l.mu.Unlock()
	d := at.Sub(now)
	if d <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

const (
	cacheSize = 1000
	cacheTTL  = 24 * time.Hour
)

// cache is a small LRU whose entries also expire after ttl.
type cache struct {
	mu    sync.Mutex
	max   int
	ttl   time.Duration
	now   func() time.Time
	order *list.List // front is most recently used
	items map[string]*list.Element
}

type cacheEntry struct {
	key     string
	val     any
	expires time.Time
}

func newCache(max int, ttl time.Duration) *cache {
	return &cache{max: max, ttl: ttl, now: time.Now, order: list.New(), items: map[string]*list.Element{}}
}

func (c *cache) get(key string) (any, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	el, ok := c.items[key]
	if !ok {
		return nil, false
	}
	e := el.Value.(*cacheEntry)
	if !c.now().Before(e.expires) {
		c.order.Remove(el)
		delete(c.items, key)
		return nil, false
	}
	c.order.MoveToFront(el)
	return e.val, true
}

func (c *cache) put(key string, val any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	exp := c.now().Add(c.ttl)
	if el, ok := c.items[key]; ok {
		e := el.Value.(*cacheEntry)
		e.val, e.expires = val, exp
		c.order.MoveToFront(el)
		return
	}
	c.items[key] = c.order.PushFront(&cacheEntry{key: key, val: val, expires: exp})
	for c.order.Len() > c.max {
		last := c.order.Back()
		c.order.Remove(last)
		delete(c.items, last.Value.(*cacheEntry).key)
	}
}

var (
	lookups = newCache(cacheSize, cacheTTL)
	flights singleflight.Group
	// running counts lookups in progress, so tests can wait for ones whose callers gave up.
	running sync.WaitGroup
)

// memo returns the cached value for key, or runs fn once (even for concurrent callers with the same key) and caches
// it when fn succeeds. Errors are never cached. fn runs detached from any one caller's cancellation so a caller that
// gives up does not fail the others; each caller still stops waiting when its own ctx ends.
func memo[T any](ctx context.Context, key string, fn func(context.Context) (T, error)) (T, error) {
	var zero T
	if v, ok := lookups.get(key); ok {
		return v.(T), nil
	}
	ch := flights.DoChan(key, func() (any, error) {
		running.Add(1)
		defer running.Done()
		if v, ok := lookups.get(key); ok {
			return v, nil
		}
		v, err := fn(context.WithoutCancel(ctx))
		if err != nil {
			return nil, err
		}
		lookups.put(key, v)
		return v, nil
	})
	select {
	case r := <-ch:
		if r.Err != nil {
			return zero, r.Err
		}
		return r.Val.(T), nil
	case <-ctx.Done():
		return zero, ctx.Err()
	}
}
