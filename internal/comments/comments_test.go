package comments

import (
	"strings"
	"testing"
)

func TestExcerptCollapsesWhitespaceAndTruncates(t *testing.T) {
	if got := excerpt("a  b\n\tc", 120); got != "a b c" {
		t.Fatalf("got %q", got)
	}
	long := strings.Repeat("x", 200)
	got := excerpt(long, 120)
	if len([]rune(got)) != 120 || !strings.HasSuffix(got, "…") {
		t.Fatalf("got %d runes %q", len([]rune(got)), got[len(got)-4:])
	}
}

func TestCleanBody(t *testing.T) {
	if _, err := cleanBody("   "); err == nil {
		t.Fatal("blank accepted")
	}
	if got, _ := cleanBody("  hi  "); got != "hi" {
		t.Fatalf("got %q", got)
	}
	if _, err := cleanBody(strings.Repeat("a", MaxBody+1)); err == nil {
		t.Fatal("too long accepted")
	}
}
