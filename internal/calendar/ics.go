// Package calendar serves read-only iCalendar (RFC 5545) feeds of bookings behind unguessable, revocable links,
// one per crew, person or department, so people see their work in the calendar app they already use.
package calendar

import (
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

// Writer builds an iCalendar file: CRLF line ends, lines folded at 75 octets, TEXT values escaped.
type Writer struct {
	b strings.Builder
}

// Line writes one content line, "NAME:value" or "NAME;PARAM=x:value", folded. The value must already be escaped
// (use Text for TEXT values).
func (w *Writer) Line(name, value string) {
	line := name + ":" + value
	// Fold: no line longer than 75 octets; continuation lines start with a space (which counts toward the 75).
	limit := 75
	for len(line) > limit {
		cut := limit
		for cut > 0 && !utf8.RuneStart(line[cut]) {
			cut-- // never split a UTF-8 sequence
		}
		w.b.WriteString(line[:cut])
		w.b.WriteString("\r\n ")
		line = line[cut:]
		limit = 74
	}
	w.b.WriteString(line)
	w.b.WriteString("\r\n")
}

// Text writes a TEXT property, escaped.
func (w *Writer) Text(name, value string) { w.Line(name, Escape(value)) }

// Time writes a DATE-TIME property in UTC ("20260315T140000Z").
func (w *Writer) Time(name string, t time.Time) { w.Line(name, FormatTime(t)) }

// String is the file so far.
func (w *Writer) String() string { return w.b.String() }

// Escape escapes a TEXT value (RFC 5545 3.3.11): backslash, semicolon, comma and line breaks. Other control
// characters are not allowed in TEXT and are dropped.
func Escape(s string) string {
	var b strings.Builder
	s = strings.ReplaceAll(s, "\r\n", "\n")
	for _, r := range s {
		switch r {
		case '\\':
			b.WriteString(`\\`)
		case ';':
			b.WriteString(`\;`)
		case ',':
			b.WriteString(`\,`)
		case '\n', '\r':
			b.WriteString(`\n`)
		default:
			if r < 0x20 && r != '\t' || r == 0x7f {
				continue
			}
			b.WriteRune(r)
		}
	}
	return b.String()
}

// FormatTime is a UTC DATE-TIME.
func FormatTime(t time.Time) string { return t.UTC().Format("20060102T150405Z") }

// Event is one VEVENT.
type Event struct {
	UID          string
	Start, End   time.Time
	Stamp        time.Time
	LastModified time.Time
	Sequence     int
	Summary      string
	Location     string
	Description  string
	URL          string
	Geo          *[2]float64 // lat, lon
	Status       string      // CONFIRMED, TENTATIVE or CANCELLED
	Categories   []string
}

// Calendar renders a whole VCALENDAR.
func Calendar(name, description string, events []Event) string {
	var w Writer
	w.Line("BEGIN", "VCALENDAR")
	w.Line("VERSION", "2.0")
	w.Line("PRODID", "-//Fieldline//Bookings//EN")
	w.Line("CALSCALE", "GREGORIAN")
	w.Line("METHOD", "PUBLISH")
	w.Text("X-WR-CALNAME", name)
	if description != "" {
		w.Text("X-WR-CALDESC", description)
	}
	w.Line("X-WR-TIMEZONE", "UTC")
	// Ask calendar apps to check back often; most choose their own interval anyway.
	w.Line("REFRESH-INTERVAL;VALUE=DURATION", "PT15M")
	w.Line("X-PUBLISHED-TTL", "PT15M")
	for _, e := range events {
		w.Line("BEGIN", "VEVENT")
		w.Text("UID", e.UID)
		w.Time("DTSTAMP", e.Stamp)
		w.Time("DTSTART", e.Start)
		w.Time("DTEND", e.End)
		if !e.LastModified.IsZero() {
			w.Time("LAST-MODIFIED", e.LastModified)
		}
		w.Line("SEQUENCE", fmt.Sprint(e.Sequence))
		w.Text("SUMMARY", e.Summary)
		if e.Location != "" {
			w.Text("LOCATION", e.Location)
		}
		if e.Geo != nil {
			w.Line("GEO", fmt.Sprintf("%.6f;%.6f", e.Geo[0], e.Geo[1]))
		}
		if e.Description != "" {
			w.Text("DESCRIPTION", e.Description)
		}
		if e.URL != "" {
			w.Line("URL;VALUE=URI", e.URL)
		}
		if len(e.Categories) > 0 {
			esc := make([]string, len(e.Categories))
			for i, c := range e.Categories {
				esc[i] = Escape(c)
			}
			w.Line("CATEGORIES", strings.Join(esc, ","))
		}
		status := e.Status
		if status == "" {
			status = "CONFIRMED"
		}
		w.Line("STATUS", status)
		w.Line("TRANSP", "OPAQUE")
		w.Line("END", "VEVENT")
	}
	w.Line("END", "VCALENDAR")
	return w.String()
}
