package calendar

import (
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestEscape(t *testing.T) {
	got := Escape("a,b;c\\d\nline\r\ntwo\x01")
	if want := `a\,b\;c\\d\nline\ntwo`; got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}

func TestFoldingKeepsLinesShortAndUTF8Whole(t *testing.T) {
	var w Writer
	long := strings.Repeat("Splice tray é ", 20)
	w.Text("DESCRIPTION", long)
	out := w.String()
	if !strings.HasSuffix(out, "\r\n") {
		t.Fatal("lines end in CRLF")
	}
	var joined strings.Builder
	for i, line := range strings.Split(strings.TrimSuffix(out, "\r\n"), "\r\n") {
		if len(line) > 75 {
			t.Fatalf("line %d is %d octets", i, len(line))
		}
		if i > 0 {
			if line[0] != ' ' {
				t.Fatalf("continuation line %d must start with a space", i)
			}
			line = line[1:]
		}
		if !utf8.ValidString(line) {
			t.Fatalf("line %d splits a character", i)
		}
		joined.WriteString(line)
	}
	if joined.String() != "DESCRIPTION:"+Escape(long) {
		t.Fatal("unfolding must give back the original line")
	}
}

func TestCalendar(t *testing.T) {
	start := time.Date(2026, 3, 15, 9, 0, 0, 0, time.FixedZone("CST", -6*3600))
	ics := Calendar("Fieldline: Crew 1", "", []Event{{
		UID: "asg_1@fieldline", Start: start, End: start.Add(2 * time.Hour), Stamp: start, Sequence: 3,
		Summary: "JOB-1 Drop, at Elm", Location: "12 Elm St, Austin", Geo: &[2]float64{30.27, -97.74}, URL: "https://fl.example/x",
	}})
	for _, want := range []string{
		"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Fieldline//Bookings//EN\r\n",
		"X-WR-CALNAME:Fieldline: Crew 1\r\n",
		"BEGIN:VEVENT\r\nUID:asg_1@fieldline\r\nDTSTAMP:20260315T150000Z\r\nDTSTART:20260315T150000Z\r\nDTEND:20260315T170000Z\r\n",
		"SEQUENCE:3\r\nSUMMARY:JOB-1 Drop\\, at Elm\r\nLOCATION:12 Elm St\\, Austin\r\nGEO:30.270000;-97.740000\r\n",
		"URL;VALUE=URI:https://fl.example/x\r\nSTATUS:CONFIRMED\r\nTRANSP:OPAQUE\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
	} {
		if !strings.Contains(ics, want) {
			t.Errorf("missing %q in\n%s", want, ics)
		}
	}
}
