package transforms

import (
	"reflect"
	"strings"
	"testing"
)

func eval(t *testing.T, src string, env map[string]any) any {
	t.Helper()
	e, err := CompileExpr(src, []string{"data", "settings"})
	if err != nil {
		t.Fatalf("%s: %v", src, err)
	}
	v, err := e.Eval(env)
	if err != nil {
		t.Fatalf("%s: %v", src, err)
	}
	return v
}

func TestExprPathsDefaultsAndFunctions(t *testing.T) {
	env := map[string]any{
		"data":     map[string]any{"orderId": "SO-1", "orderType": "install", "serviceTier": "1g", "responses": []any{map[string]any{"utility": "Gas", "status": "marked"}, map[string]any{"utility": "Power", "status": "conflict"}}},
		"settings": map[string]any{"jobTypes": map[string]any{"install": "drop_install"}, "customFields": map[string]any{"serviceTier": "service_tier", "installMethod": "install_method"}},
	}
	cases := map[string]any{
		`data.orderId`:                                                   "SO-1",
		`settings.jobTypes[data.orderType]`:                              "drop_install",
		`settings.jobTypes["repair"]`:                                    nil,
		`data.address?.line1 ?? data.orderId`:                            "SO-1",
		`"Cancelled: " + (data.reason ?? "no reason given")`:             "Cancelled: no reason given",
		`map(filter(data.responses, #.status == "conflict"), #.utility)`: []any{"Power"},
		`remap(data, settings.customFields)`:                             map[string]any{"service_tier": "1g"},
		`remap(data, nil)`:                                               map[string]any{},
		`join(map(data.responses, #.utility + " " + #.status), ", ")`:    "Gas marked, Power conflict",
	}
	for src, want := range cases {
		if got := eval(t, src, env); !reflect.DeepEqual(got, want) {
			t.Errorf("%s = %#v, want %#v", src, got, want)
		}
	}
}

func TestExprErrorsAreOneLine(t *testing.T) {
	for src, want := range map[string]string{
		`dta.orderId`: "unknown name dta (at 1:1)",
		`data.x +`:    "unexpected token EOF",
		` `:           "is empty",
	} {
		_, err := CompileExpr(src, []string{"data"})
		if err == nil || !strings.Contains(err.Error(), want) || strings.Contains(err.Error(), "\n") {
			t.Errorf("%q: got %v, want %q", src, err, want)
		}
	}
	e, _ := CompileExpr(`data.address.line1`, []string{"data"})
	if _, err := e.Eval(map[string]any{"data": map[string]any{}}); err == nil || !strings.Contains(err.Error(), "cannot fetch line1") {
		t.Errorf("got %v", err)
	}
}
