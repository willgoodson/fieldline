// Package netguard keeps the server's outbound connections (webhook and action deliveries, URL checks of inbound
// integrations, SMTP, S3 and FTP storage) away from addresses an admin-supplied URL must never reach: cloud metadata,
// link-local, "this network", multicast and other reserved ranges. Loopback and private networks are allowed unless
// FIELDLINE_OUTBOUND_PRIVATE=block, with FIELDLINE_OUTBOUND_ALLOW as the exceptions.
//
// The check is made when a connection is dialled, on the address actually connected to, so a host name that
// resolves (or later re-resolves) to a blocked address and a redirect to one are refused too. URL checks at save
// time (CheckLiteral) are only a hint for IP literals; they never resolve DNS.
package netguard

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

// Class is what kind of address an IP is.
type Class int

const (
	// Public is an ordinary internet address.
	Public Class = iota
	// Loopback is 127.0.0.0/8 or ::1.
	Loopback
	// Private is RFC 1918, unique local IPv6 (fc00::/7) and shared address space (100.64.0.0/10).
	Private
	// LinkLocal is 169.254.0.0/16 or fe80::/10, where cloud metadata services live.
	LinkLocal
	// Metadata is a cloud metadata address outside link-local (fd00:ec2::254, 100.100.100.200).
	Metadata
	// ThisNetwork is 0.0.0.0/8 or :: (unspecified).
	ThisNetwork
	// Multicast is 224.0.0.0/4 or ff00::/8.
	Multicast
	// Reserved is broadcast, 240.0.0.0/4, documentation and other special-purpose ranges.
	Reserved
)

// Blocked reports whether the class is never dialled, whatever the policy.
func (c Class) Blocked() bool { return c >= LinkLocal }

// Blockable reports whether the class is dialled only when private networks are allowed.
func (c Class) Blockable() bool { return c == Loopback || c == Private }

// Noun is the class in words, as in "a link-local address (cloud metadata)".
func (c Class) Noun() string {
	switch c {
	case Loopback:
		return "a loopback address (this server itself)"
	case Private:
		return "a private-network address"
	case LinkLocal:
		return "a link-local address (cloud metadata)"
	case Metadata:
		return "a cloud metadata address"
	case ThisNetwork:
		return `a "this network" address (0.0.0.0/8)`
	case Multicast:
		return "a multicast address"
	case Reserved:
		return "a reserved address"
	}
	return "a public address"
}

// plural is the class for "Fieldline does not send to ...".
func (c Class) plural() string {
	switch c {
	case LinkLocal:
		return "link-local addresses"
	case Metadata:
		return "cloud metadata addresses"
	case ThisNetwork:
		return `"this network" addresses`
	case Multicast:
		return "multicast addresses"
	}
	return "reserved addresses"
}

func prefixes(s ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(s))
	for i, p := range s {
		out[i] = netip.MustParsePrefix(p)
	}
	return out
}

var (
	metadata = []netip.Addr{netip.MustParseAddr("fd00:ec2::254"), netip.MustParseAddr("100.100.100.200")}
	nat64    = netip.MustParsePrefix("64:ff9b::/96")
	ranges   = []struct {
		class Class
		nets  []netip.Prefix
	}{
		{ThisNetwork, prefixes("0.0.0.0/8", "::/128")},
		{Loopback, prefixes("127.0.0.0/8", "::1/128")},
		{LinkLocal, prefixes("169.254.0.0/16", "fe80::/10")},
		{Multicast, prefixes("224.0.0.0/4", "ff00::/8")},
		{Private, prefixes("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "198.18.0.0/15", "fc00::/7")},
		{Reserved, prefixes(
			"240.0.0.0/4", // includes 255.255.255.255
			"192.0.0.0/24", "192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24",
			"::/96",         // IPv4-compatible (deprecated)
			"100::/64",      // discard
			"2001:db8::/32", // documentation
			"fec0::/10",     // site-local (deprecated)
			"2001::/32",     // Teredo
			"2002::/16",     // 6to4
		)},
	}
)

// Classify says what kind of address ip is. IPv4-mapped IPv6 (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d) are
// classified by the IPv4 address they carry.
func Classify(ip netip.Addr) Class {
	ip = ip.WithZone("")
	if ip.Is4In6() {
		ip = ip.Unmap()
	}
	if nat64.Contains(ip) {
		b := ip.As16()
		ip = netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]})
	}
	if !ip.IsValid() {
		return Reserved
	}
	for _, m := range metadata {
		if ip == m {
			return Metadata
		}
	}
	for _, r := range ranges {
		for _, p := range r.nets {
			if p.Contains(ip) {
				return r.class
			}
		}
	}
	return Public
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

// Policy is the server's outbound network policy.
type Policy struct {
	// BlockPrivate refuses loopback and private networks too (FIELDLINE_OUTBOUND_PRIVATE=block).
	BlockPrivate bool
	// Allow are the exceptions to BlockPrivate (FIELDLINE_OUTBOUND_ALLOW). They never open always-blocked ranges.
	Allow Allowlist
}

// Allowlist is a list of networks and host names.
type Allowlist struct {
	nets  []netip.Prefix
	hosts []string // lower case; ".example.com" also matches its subdomains
}

// ParseAllow reads a comma- or space-separated list of IPs, CIDRs and host names ("*.example.com" or ".example.com"
// for a domain and its subdomains).
func ParseAllow(s string) (Allowlist, error) {
	var a Allowlist
	for _, f := range strings.FieldsFunc(s, func(r rune) bool { return r == ',' || r == ' ' || r == '\t' || r == '\n' }) {
		switch {
		case strings.Contains(f, "/"):
			p, err := netip.ParsePrefix(f)
			if err != nil {
				return a, fmt.Errorf("%q is not a valid CIDR", f)
			}
			a.nets = append(a.nets, p.Masked())
		default:
			if ip, err := netip.ParseAddr(strings.Trim(f, "[]")); err == nil {
				a.nets = append(a.nets, netip.PrefixFrom(ip.Unmap(), ip.Unmap().BitLen()))
				continue
			}
			h := strings.ToLower(strings.TrimPrefix(f, "*"))
			if strings.Trim(h, ".") == "" || strings.ContainsAny(h, ":/@") {
				return a, fmt.Errorf("%q is not an IP, CIDR or host name", f)
			}
			a.hosts = append(a.hosts, h)
		}
	}
	return a, nil
}

// Empty reports whether nothing is allowed.
func (a Allowlist) Empty() bool { return len(a.nets) == 0 && len(a.hosts) == 0 }

// allows reports whether host (as in the URL, may be empty) or ip is on the list.
func (a Allowlist) allows(host string, ip netip.Addr) bool {
	ip = ip.WithZone("").Unmap()
	for _, p := range a.nets {
		if p.Contains(ip) {
			return true
		}
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if host == "" {
		return false
	}
	for _, h := range a.hosts {
		if strings.HasPrefix(h, ".") {
			if host == h[1:] || strings.HasSuffix(host, h) {
				return true
			}
		} else if host == h {
			return true
		}
	}
	return false
}

var current atomic.Pointer[Policy]

// SetPolicy sets the policy used by every guarded dial from now on (called once at start-up).
func SetPolicy(p Policy) { current.Store(&p) }

// CurrentPolicy is the policy in force (allow private, no exceptions, until SetPolicy).
func CurrentPolicy() Policy {
	if p := current.Load(); p != nil {
		return *p
	}
	return Policy{}
}

// BlockedError is a refused destination. Its text is meant for the admin as is.
type BlockedError struct {
	// Host is the name the URL used; empty or the IP itself for an IP literal.
	Host  string
	IP    netip.Addr
	Class Class
}

func (e *BlockedError) Error() string {
	ip := e.IP.WithZone("").String()
	what := ip + " is " + e.Class.Noun()
	if e.Host != "" && e.Host != ip && strings.Trim(e.Host, "[]") != ip {
		what = e.Host + " resolves to " + ip + ", " + e.Class.Noun()
	}
	if e.Class.Blocked() {
		return fmt.Sprintf("Blocked: %s. Fieldline does not send to %s.", what, e.Class.plural())
	}
	return fmt.Sprintf("Blocked: %s. This server does not send to private or loopback addresses (FIELDLINE_OUTBOUND_PRIVATE=block); "+
		"an operator can add the host or network to FIELDLINE_OUTBOUND_ALLOW.", what)
}

// Check says whether p lets a connection to ip (reached as host, which may be empty) through.
func (p Policy) Check(host string, ip netip.Addr) error {
	c := Classify(ip)
	if c.Blocked() || (c.Blockable() && p.BlockPrivate && !p.Allow.allows(host, ip)) {
		return &BlockedError{Host: host, IP: ip.WithZone(""), Class: c}
	}
	return nil
}

// CheckLiteral is the save-time hint: when host (a URL's host, a mail server, an S3 endpoint's host) is an IP
// literal the current policy refuses, the error says why. Host names are not resolved.
func CheckLiteral(host string) error {
	h := host
	if sh, _, err := net.SplitHostPort(host); err == nil {
		h = sh
	}
	ip, err := netip.ParseAddr(strings.Trim(h, "[]"))
	if err != nil {
		return nil
	}
	return CurrentPolicy().Check("", ip)
}

// CheckURL is CheckLiteral for a URL's host.
func CheckURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil {
		return nil
	}
	return CheckLiteral(u.Hostname())
}

// ---------------------------------------------------------------------------
// Dialling
// ---------------------------------------------------------------------------

// Control is a net.Dialer Control function that refuses blocked addresses. It sees only the IP being connected to,
// so it is the last line: DialContext gives the friendlier error with the host name.
func Control(network, address string, c syscall.RawConn) error {
	return controlFor("")(network, address, c)
}

// controlFor is Control for a connection to host (so a host name on the allowlist counts).
func controlFor(host string) func(string, string, syscall.RawConn) error {
	return func(_, address string, _ syscall.RawConn) error {
		h, _, err := net.SplitHostPort(address)
		if err != nil {
			h = address
		}
		ip, err := netip.ParseAddr(h)
		if err != nil {
			return fmt.Errorf("refusing to connect to %q: not an IP address", address)
		}
		return CurrentPolicy().Check(host, ip)
	}
}

// Dialer is a net.Dialer that refuses blocked addresses.
func Dialer(timeout time.Duration) *net.Dialer { return DialerFor("", timeout) }

// DialerFor is Dialer for connections to host, so a host name on FIELDLINE_OUTBOUND_ALLOW counts (for clients such
// as FTP that dial with a net.Dialer of their own).
func DialerFor(host string, timeout time.Duration) *net.Dialer {
	return &net.Dialer{Timeout: timeout, KeepAlive: 30 * time.Second, Control: controlFor(host)}
}

// resolver is replaced in tests.
var resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
} = net.DefaultResolver

// DialContext resolves the host, refuses it when every address it resolves to is blocked (naming the host and the
// address), and connects to the first allowed address that answers. The connection itself goes through Control too.
func DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	d := &net.Dialer{KeepAlive: 30 * time.Second, Control: controlFor(host)}
	policy := CurrentPolicy()
	var ips []netip.Addr
	if ip, perr := netip.ParseAddr(host); perr == nil {
		ips = []netip.Addr{ip}
	} else {
		lookup := "ip"
		switch network {
		case "tcp4", "udp4":
			lookup = "ip4"
		case "tcp6", "udp6":
			lookup = "ip6"
		}
		if ips, err = resolver.LookupNetIP(ctx, lookup, host); err != nil {
			return nil, &net.OpError{Op: "dial", Net: network, Err: err}
		}
	}
	var firstBlock, lastErr error
	for _, ip := range ips {
		if err := policy.Check(host, ip); err != nil {
			if firstBlock == nil {
				firstBlock = err
			}
			continue
		}
		conn, err := d.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
		lastErr = err
		if ctx.Err() != nil {
			break
		}
	}
	if lastErr != nil {
		return nil, lastErr
	}
	if firstBlock != nil {
		return nil, firstBlock
	}
	return nil, &net.OpError{Op: "dial", Net: network, Err: &net.DNSError{Err: "no addresses", Name: host, IsNotFound: true}}
}

// MaxRedirects is how many redirects a guarded client follows.
const MaxRedirects = 3

// Transport is an http.Transport whose connections go through DialContext. When an HTTP proxy is configured in the
// environment, the target is checked before the request is handed to the proxy (its IP literal, or what its name
// resolves to here); the proxy should still enforce its own rules.
func Transport() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.DialContext = DialContext
	t.Proxy = func(r *http.Request) (*url.URL, error) {
		proxy, err := http.ProxyFromEnvironment(r)
		if err != nil || proxy == nil {
			return proxy, err
		}
		host := r.URL.Hostname()
		if ip, perr := netip.ParseAddr(host); perr == nil {
			return proxy, CurrentPolicy().Check("", ip)
		}
		if ips, lerr := resolver.LookupNetIP(r.Context(), "ip", host); lerr == nil {
			for _, ip := range ips {
				if err := CurrentPolicy().Check(host, ip); err != nil {
					return nil, err
				}
			}
		}
		return proxy, nil
	}
	return t
}

// ErrTooManyRedirects is returned when a guarded client would follow more than MaxRedirects redirects.
var ErrTooManyRedirects = fmt.Errorf("stopped after %d redirects", MaxRedirects)

// CheckRedirect follows at most MaxRedirects redirects, to http(s) only. Each hop is dialled through the guard.
func CheckRedirect(req *http.Request, via []*http.Request) error {
	if len(via) > MaxRedirects {
		return ErrTooManyRedirects
	}
	if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
		return fmt.Errorf("redirected to a %s: URL, which is not http(s)", req.URL.Scheme)
	}
	return nil
}

// AsBlocked finds a BlockedError in err's chain.
func AsBlocked(err error) (*BlockedError, bool) {
	var b *BlockedError
	ok := errors.As(err, &b)
	return b, ok
}
