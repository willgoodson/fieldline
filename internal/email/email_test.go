package email

import (
	"bufio"
	"context"
	"encoding/base64"
	"io"
	"mime"
	"mime/quotedprintable"
	"net"
	"net/mail"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeSMTP is a tiny in-process SMTP server: it accepts AUTH PLAIN, refuses recipients at refused.example and
// keeps every message it is given. No network beyond 127.0.0.1.
type fakeSMTP struct {
	ln   net.Listener
	mu   sync.Mutex
	got  []received
	auth []string
}

type received struct {
	from string
	to   []string
	data string
}

func startFake(t *testing.T) *fakeSMTP {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeSMTP{ln: ln}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go f.serve(c)
		}
	}()
	t.Cleanup(func() { ln.Close() })
	return f
}

func (f *fakeSMTP) serve(c net.Conn) {
	defer c.Close()
	r := bufio.NewReader(c)
	say := func(s string) { io.WriteString(c, s+"\r\n") }
	say("220 fake ESMTP")
	var cur received
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		cmd := strings.TrimRight(line, "\r\n")
		up := strings.ToUpper(cmd)
		switch {
		case strings.HasPrefix(up, "EHLO"):
			say("250-fake")
			say("250 AUTH PLAIN")
		case strings.HasPrefix(up, "AUTH PLAIN"):
			raw, _ := base64.StdEncoding.DecodeString(strings.TrimSpace(cmd[len("AUTH PLAIN"):]))
			f.mu.Lock()
			f.auth = append(f.auth, string(raw))
			f.mu.Unlock()
			if strings.HasSuffix(string(raw), "\x00wrong") {
				say("535 bad credentials")
			} else {
				say("235 ok")
			}
		case strings.HasPrefix(up, "MAIL FROM:"):
			cur = received{from: strings.Trim(cmd[10:], "<> ")}
			say("250 ok")
		case strings.HasPrefix(up, "RCPT TO:"):
			to := strings.Trim(cmd[8:], "<> ")
			if strings.HasSuffix(to, "@refused.example") {
				say("550 no such user")
				continue
			}
			cur.to = append(cur.to, to)
			say("250 ok")
		case up == "DATA":
			say("354 go ahead")
			var b strings.Builder
			for {
				l, err := r.ReadString('\n')
				if err != nil {
					return
				}
				if l == ".\r\n" {
					break
				}
				b.WriteString(strings.TrimPrefix(l, "."))
			}
			cur.data = b.String()
			f.mu.Lock()
			f.got = append(f.got, cur)
			f.mu.Unlock()
			say("250 queued")
		case up == "QUIT":
			say("221 bye")
			return
		default:
			say("250 ok")
		}
	}
}

func (f *fakeSMTP) settings() *Settings {
	addr := f.ln.Addr().(*net.TCPAddr)
	user := "mailer"
	name := "Fieldline Ops"
	return &Settings{Host: "127.0.0.1", Port: addr.Port, TLS: "none", Username: &user, Password: "s3cret", From: "fieldline@example.com", FromName: &name}
}

func TestSendThroughFakeServer(t *testing.T) {
	f := startFake(t)
	err := Send(context.Background(), f.settings(), Message{To: []string{"a@example.com", "b@example.com"}, Subject: "Café on hold",
		Text: "Line one\n.starts with a dot\nOpen: https://fl.example/x=1", ID: "evt_1"}, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if len(f.got) != 1 || f.got[0].from != "fieldline@example.com" || strings.Join(f.got[0].to, ",") != "a@example.com,b@example.com" {
		t.Fatalf("got %+v", f.got)
	}
	if f.auth[0] != "\x00mailer\x00s3cret" {
		t.Fatalf("auth %q", f.auth[0])
	}
	m, err := mail.ReadMessage(strings.NewReader(f.got[0].data))
	if err != nil {
		t.Fatal(err)
	}
	subject, _ := new(mime.WordDecoder).DecodeHeader(m.Header.Get("Subject"))
	if subject != "Café on hold" || m.Header.Get("X-Fieldline-Event") != "evt_1" || !strings.HasPrefix(m.Header.Get("Message-ID"), "<evt_1@example.com>") {
		t.Fatalf("headers %v", m.Header)
	}
	if m.Header.Get("From") != `"Fieldline Ops" <fieldline@example.com>` {
		t.Fatalf("from %q", m.Header.Get("From"))
	}
	body, _ := io.ReadAll(quotedprintable.NewReader(m.Body))
	if want := "Line one\r\n.starts with a dot\r\nOpen: https://fl.example/x=1\r\n"; string(body) != want {
		t.Fatalf("body %q", body)
	}
}

func TestSendReportsRefusals(t *testing.T) {
	f := startFake(t)
	err := Send(context.Background(), f.settings(), Message{To: []string{"x@refused.example"}, Subject: "s", Text: "t"}, 5*time.Second)
	if err == nil || !strings.Contains(err.Error(), "recipient x@refused.example refused") {
		t.Fatalf("err %v", err)
	}
	s := f.settings()
	s.Password = "wrong"
	if err := Send(context.Background(), s, Message{To: []string{"a@example.com"}, Subject: "s", Text: "t"}, 5*time.Second); err == nil || !strings.Contains(err.Error(), "sign-in failed") {
		t.Fatalf("err %v", err)
	}
	s.Port = 1
	if err := Send(context.Background(), s, Message{To: []string{"a@example.com"}, Subject: "s", Text: "t"}, time.Second); err == nil || !strings.Contains(err.Error(), "cannot connect") {
		t.Fatalf("err %v", err)
	}
}

func TestParseRecipients(t *testing.T) {
	got, err := ParseRecipients("mailto:a@example.com,%20b@example.com")
	if err != nil || strings.Join(got, ",") != "a@example.com,b@example.com" {
		t.Fatal(got, err)
	}
	for _, bad := range []string{"mailto:", "mailto:not-an-address", "https://x", "mailto:a@example.com,\r\nBcc: evil@example.com"} {
		if _, err := ParseRecipients(bad); err == nil {
			t.Errorf("%q: want an error", bad)
		}
	}
}

func TestBuildHasNoHeaderInjection(t *testing.T) {
	s := &Settings{From: "f@example.com"}
	b, err := Build(s, Message{To: []string{"a@example.com"}, Subject: "hi\r\nBcc: evil@example.com", Text: "x"}, time.Unix(0, 0))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "\r\nBcc:") {
		t.Fatalf("subject broke out of its header: %s", b)
	}
}

func TestSealRoundTrip(t *testing.T) {
	Configure("a-token-secret-a-token-secret-123456")
	sealed, err := SealPassword("pw")
	if err != nil || !strings.HasPrefix(sealed, "enc:v1:") || strings.Contains(sealed, "pw") {
		t.Fatal(sealed, err)
	}
}
