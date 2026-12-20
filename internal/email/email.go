// Package email sends plain-text email through the SMTP server set up in /ops/. Webhook subscriptions and action
// targets whose URL is a mailto: address are delivered this way (see internal/webhooks), with the subject and body
// from their template.
package email

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"fmt"
	"mime"
	"mime/quotedprintable"
	"net"
	"net/mail"
	"net/smtp"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/willgoodson/fieldline/internal/db"
	"github.com/willgoodson/fieldline/internal/netguard"
	"github.com/willgoodson/fieldline/internal/secrets"
)

// Settings is the SMTP server and sender.
type Settings struct {
	Host        string
	Port        int
	TLS         string // none, starttls or tls
	Username    *string
	Password    string // plain, once loaded
	HasPassword bool
	From        string
	FromName    *string
	UpdatedAt   time.Time
	UpdatedBy   *string
}

// ErrNotConfigured is returned when no SMTP server is set up.
var ErrNotConfigured = errors.New("email is not set up: add an SMTP server in Operations > Email")

var (
	keyMu sync.RWMutex
	key   []byte
)

// Configure sets the key the SMTP password is sealed with (from the server's token secret).
func Configure(tokenSecret string) {
	keyMu.Lock()
	key = secrets.DeriveKey(tokenSecret, "fieldline/email-settings/v1")
	keyMu.Unlock()
}

func sealKey() []byte {
	keyMu.RLock()
	defer keyMu.RUnlock()
	return key
}

// Load reads the settings; ErrNotConfigured when there are none.
func Load(ctx context.Context, q db.Querier) (*Settings, error) {
	var s Settings
	var sealed *string
	err := q.QueryRow(ctx, `SELECT host, port, tls, username, password, from_address, from_name, updated_at, updated_by FROM email_settings`).
		Scan(&s.Host, &s.Port, &s.TLS, &s.Username, &sealed, &s.From, &s.FromName, &s.UpdatedAt, &s.UpdatedBy)
	if db.IsNoRows(err) {
		return nil, ErrNotConfigured
	}
	if err != nil {
		return nil, err
	}
	if sealed != nil && *sealed != "" {
		s.HasPassword = true
		if s.Password, err = secrets.Unseal(sealKey(), *sealed); err != nil {
			return nil, err
		}
	}
	return &s, nil
}

// SealPassword encrypts a password for storage.
func SealPassword(p string) (string, error) { return secrets.Seal(sealKey(), p) }

// ParseRecipients reads the addresses of a mailto: URL ("mailto:a@example.com,b@example.com"). Query parameters
// are not used: the subject and body come from the template.
func ParseRecipients(raw string) ([]string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "mailto" {
		return nil, errors.New("not a mailto: URL")
	}
	addrs := u.Opaque
	if addrs == "" {
		addrs = u.Path
	}
	if addrs, err = url.PathUnescape(addrs); err != nil {
		return nil, err
	}
	var out []string
	for _, a := range strings.Split(addrs, ",") {
		a = strings.TrimSpace(a)
		if a == "" {
			continue
		}
		p, err := mail.ParseAddress(a)
		if err != nil {
			return nil, fmt.Errorf("%q is not an email address", a)
		}
		out = append(out, p.Address)
	}
	if len(out) == 0 {
		return nil, errors.New("mailto: needs at least one address, like mailto:dispatch@example.com")
	}
	if len(out) > 50 {
		return nil, errors.New("mailto: takes at most 50 addresses")
	}
	return out, nil
}

// IsMailto reports whether a subscription URL is an email address.
func IsMailto(raw string) bool { return strings.HasPrefix(strings.ToLower(raw), "mailto:") }

// Message is one email.
type Message struct {
	To      []string
	Subject string
	Text    string
	// ID ties the email to the event (Message-ID and X-Fieldline-Event), so a receiving system can de-duplicate.
	ID string
}

func encodeHeader(s string) string {
	for _, r := range s {
		if r > 126 || r < 32 {
			return mime.QEncoding.Encode("utf-8", s)
		}
	}
	return s
}

// Build renders the RFC 5322 message: plain text, UTF-8, quoted-printable.
func Build(s *Settings, m Message, now time.Time) ([]byte, error) {
	var b bytes.Buffer
	from := mail.Address{Address: s.From}
	if s.FromName != nil {
		from.Name = *s.FromName
	}
	domain := "fieldline.local"
	if i := strings.LastIndexByte(s.From, '@'); i >= 0 {
		domain = s.From[i+1:]
	}
	id := m.ID
	if id == "" {
		r := make([]byte, 12)
		_, _ = rand.Read(r)
		id = hex.EncodeToString(r)
	}
	subject := strings.Join(strings.Fields(m.Subject), " ")
	fmt.Fprintf(&b, "From: %s\r\n", from.String())
	fmt.Fprintf(&b, "To: %s\r\n", strings.Join(m.To, ", "))
	fmt.Fprintf(&b, "Subject: %s\r\n", encodeHeader(subject))
	fmt.Fprintf(&b, "Date: %s\r\n", now.Format(time.RFC1123Z))
	fmt.Fprintf(&b, "Message-ID: <%s@%s>\r\n", id, domain)
	if m.ID != "" {
		fmt.Fprintf(&b, "X-Fieldline-Event: %s\r\n", m.ID)
	}
	b.WriteString("Auto-Submitted: auto-generated\r\n")
	b.WriteString("MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n")
	qp := quotedprintable.NewWriter(&b)
	text := strings.ReplaceAll(strings.ReplaceAll(m.Text, "\r\n", "\n"), "\n", "\r\n")
	if _, err := qp.Write([]byte(text)); err != nil {
		return nil, err
	}
	if err := qp.Close(); err != nil {
		return nil, err
	}
	b.WriteString("\r\n")
	return b.Bytes(), nil
}

// Send delivers one message. The error says what the server answered, for the delivery log.
func Send(ctx context.Context, s *Settings, m Message, timeout time.Duration) error {
	body, err := Build(s, m, time.Now())
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	addr := net.JoinHostPort(s.Host, strconv.Itoa(s.Port))
	// The mail server is admin-supplied: dial through netguard (no link-local or cloud metadata addresses, and no
	// private networks with FIELDLINE_OUTBOUND_PRIVATE=block).
	var conn net.Conn
	conn, err = netguard.DialContext(ctx, "tcp", addr)
	if err == nil && s.TLS == "tls" {
		tc := tls.Client(conn, &tls.Config{ServerName: s.Host})
		if err = tc.HandshakeContext(ctx); err != nil {
			conn.Close()
		} else {
			conn = tc
		}
	}
	if err != nil {
		return fmt.Errorf("smtp: cannot connect to %s: %s", addr, dialCause(err))
	}
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	c, err := smtp.NewClient(conn, s.Host)
	if err != nil {
		conn.Close()
		return fmt.Errorf("smtp: %w", err)
	}
	defer c.Close()
	if err := c.Hello("fieldline"); err != nil {
		return fmt.Errorf("smtp: %w", err)
	}
	if s.TLS == "starttls" {
		if ok, _ := c.Extension("STARTTLS"); !ok {
			return errors.New("smtp: the server does not offer STARTTLS")
		}
		if err := c.StartTLS(&tls.Config{ServerName: s.Host}); err != nil {
			return fmt.Errorf("smtp: STARTTLS failed: %w", err)
		}
	}
	if s.Username != nil && *s.Username != "" {
		if err := c.Auth(smtp.PlainAuth("", *s.Username, s.Password, s.Host)); err != nil {
			return fmt.Errorf("smtp: sign-in failed: %w", err)
		}
	}
	if err := c.Mail(s.From); err != nil {
		return fmt.Errorf("smtp: sender refused: %w", err)
	}
	for _, to := range m.To {
		if err := c.Rcpt(to); err != nil {
			return fmt.Errorf("smtp: recipient %s refused: %w", to, err)
		}
	}
	w, err := c.Data()
	if err != nil {
		return fmt.Errorf("smtp: %w", err)
	}
	if _, err := w.Write(body); err != nil {
		return fmt.Errorf("smtp: %w", err)
	}
	if err := w.Close(); err != nil {
		return fmt.Errorf("smtp: message refused: %w", err)
	}
	return c.Quit()
}

// dialCause says in words why the mail server could not be reached.
func dialCause(err error) string {
	var dns *net.DNSError
	var ne net.Error
	if b, ok := netguard.AsBlocked(err); ok {
		return b.Error()
	}
	switch {
	case errors.As(err, &dns):
		return "DNS lookup failed for " + dns.Name
	case errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()):
		return "timed out"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "connection refused (nothing is listening on that port)"
	case errors.Is(err, syscall.EHOSTUNREACH), errors.Is(err, syscall.ENETUNREACH):
		return "network unreachable"
	case strings.Contains(err.Error(), "tls:") || strings.Contains(err.Error(), "x509:"):
		return "TLS error: " + err.Error()
	}
	return err.Error()
}
