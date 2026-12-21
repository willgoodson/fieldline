package version

import (
	"encoding/json"
	"os"
	"testing"
)

func TestVersionMatchesPackageJSON(t *testing.T) {
	for _, p := range []string{"../../package.json", "../../frontend/package.json"} {
		raw, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		var pkg struct {
			Version string `json:"version"`
		}
		if err := json.Unmarshal(raw, &pkg); err != nil {
			t.Fatal(err)
		}
		if pkg.Version != Version {
			t.Errorf("%s has version %q, internal/version has %q", p, pkg.Version, Version)
		}
	}
}
