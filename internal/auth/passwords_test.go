package auth

import (
	"strings"
	"testing"
)

func TestNormalizeLoginName(t *testing.T) {
	for in, want := range map[string]string{"  Alex.Admin ": "alex.admin", "sam@example.com": "sam@example.com", "a-b_c+d": "a-b_c+d"} {
		got, err := NormalizeLoginName(in)
		if err != nil || got != want {
			t.Errorf("NormalizeLoginName(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, bad := range []string{"", "ab", "-lead", "has space", "tab\tname", strings.Repeat("x", 65), "ünï"} {
		if _, err := NormalizeLoginName(bad); err == nil {
			t.Errorf("NormalizeLoginName(%q) accepted", bad)
		}
	}
}

func TestCheckPassword(t *testing.T) {
	if err := CheckPassword(strings.Repeat("a", MinPasswordLength-1)); err == nil {
		t.Error("a short password was accepted")
	}
	if err := CheckPassword(strings.Repeat("a", MinPasswordLength)); err != nil {
		t.Errorf("a minimum-length password was refused: %v", err)
	}
	if err := CheckPassword(strings.Repeat("é", MaxPasswordLength+1)); err == nil {
		t.Error("a very long password was accepted")
	}
}
