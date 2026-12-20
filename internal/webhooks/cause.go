package webhooks

// Plain words for why a delivery failed, stored in the delivery log and shown in Operations: what went wrong on the
// network, or what the receiver answered.

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/willgoodson/fieldline/internal/netguard"
)

// describeError says in words why the receiver was not reached.
func describeError(err error, timeout time.Duration) string {
	host := ""
	var ue *url.Error
	if errors.As(err, &ue) {
		if u, perr := url.Parse(ue.URL); perr == nil {
			host = u.Host
		}
	}
	at := ""
	if host != "" {
		at = " " + host
	}
	var ne net.Error
	var dns *net.DNSError
	var unknownCA x509.UnknownAuthorityError
	var hostname x509.HostnameError
	var invalid x509.CertificateInvalidError
	var recordHeader tls.RecordHeaderError
	if b, ok := netguard.AsBlocked(err); ok {
		return b.Error()
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()):
		return fmt.Sprintf("Timed out: no answer from%s within %d s", orReceiver(at), int(math.Round(timeout.Seconds())))
	case errors.As(err, &dns):
		if dns.IsNotFound {
			return fmt.Sprintf("DNS lookup failed: the host name %s does not exist", dns.Name)
		}
		return fmt.Sprintf("DNS lookup failed for %s: %s", dns.Name, dns.Err)
	case errors.Is(err, syscall.ECONNREFUSED):
		return fmt.Sprintf("Connection refused by%s: nothing is listening on that port", orReceiver(at))
	case errors.Is(err, syscall.ECONNRESET):
		return fmt.Sprintf("Connection reset by%s before it answered", orReceiver(at))
	case errors.Is(err, syscall.EHOSTUNREACH), errors.Is(err, syscall.ENETUNREACH):
		return fmt.Sprintf("Network unreachable: no route to%s", orReceiver(at))
	case errors.As(err, &unknownCA):
		return fmt.Sprintf("TLS error:%s uses a certificate from an unknown authority (self-signed?)", orReceiver(at))
	case errors.As(err, &hostname):
		return fmt.Sprintf("TLS error: the certificate of%s is not valid for that host name", orReceiver(at))
	case errors.As(err, &invalid):
		return fmt.Sprintf("TLS error: the certificate of%s is invalid or expired", orReceiver(at))
	case errors.As(err, &recordHeader):
		return fmt.Sprintf("TLS error:%s did not answer in TLS (is it http://, not https://?)", orReceiver(at))
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return fmt.Sprintf("Connection closed by%s before it answered", orReceiver(at))
	}
	msg := err.Error()
	if ue != nil {
		msg = ue.Err.Error()
	}
	if strings.Contains(msg, "tls:") || strings.Contains(msg, "x509:") {
		return "TLS error: " + msg
	}
	return "Could not reach the receiver: " + msg
}

func orReceiver(at string) string {
	if at == "" {
		return " the receiver"
	}
	return at
}

var (
	htmlTags = regexp.MustCompile(`(?s)<(script|style)[^>]*>.*?</(script|style)>|<[^>]+>`)
	spaces   = regexp.MustCompile(`\s+`)
)

// describeStatus is a non-2xx answer: the status and a short excerpt of the receiver's body.
func describeStatus(status int, contentType string, body []byte) string {
	msg := fmt.Sprintf("HTTP %d", status)
	if t := http.StatusText(status); t != "" {
		msg += " " + t
	}
	text := string(body)
	if strings.Contains(strings.ToLower(contentType), "html") || strings.HasPrefix(strings.TrimSpace(text), "<") {
		text = htmlTags.ReplaceAllString(text, " ")
	}
	text = strings.TrimSpace(spaces.ReplaceAllString(text, " "))
	if text == "" {
		return msg
	}
	if r := []rune(text); len(r) > 200 {
		text = string(r[:200]) + "…"
	}
	return msg + ": " + text
}
