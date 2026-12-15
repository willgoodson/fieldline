package transforms

// The mapping language. Inbound integrations map a message onto job operations with it, and a payload builder can
// use it too, so there is one way to write "take this value from there" in the product. An expression is a small,
// side-effect free formula over named JSON values, for example:
//
//	data.orderId
//	settings.jobTypes[data.orderType]
//	data.address?.line1 ?? data.orderId
//	"Cancelled: " + (data.reason ?? "no reason given")
//	map(filter(data.responses, #?.status == "conflict"), #.utility)
//
// It is the expr language (github.com/expr-lang/expr): paths, literals, + - * / % == != < > and or not, `??`,
// `?.`, `cond ? a : b`, `in`, array and object literals, and functions such as len, join, upper, lower, trim,
// string, int, float, map, filter, any, all, concat, keys and now. Fieldline adds remap(obj, {from: to}).

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/expr-lang/expr"
	"github.com/expr-lang/expr/types"
	"github.com/expr-lang/expr/vm"
)

// Expr is a compiled expression.
type Expr struct {
	Source string
	prog   *vm.Program
}

// maxExprLength keeps one expression readable (and cheap); a mapping that needs more should be split up.
const maxExprLength = 2000

// CompileExpr checks an expression against the names it may use. Errors are one plain sentence with the
// position, e.g. `unknown name dta (at 1:1)`.
func CompileExpr(src string, names []string) (*Expr, error) {
	if strings.TrimSpace(src) == "" {
		return nil, fmt.Errorf("is empty")
	}
	if len(src) > maxExprLength {
		return nil, fmt.Errorf("is longer than %d characters", maxExprLength)
	}
	// Every name has type "any": values are JSON, known only when the message arrives.
	env := types.Map{}
	for _, n := range names {
		env[n] = types.Any
	}
	prog, err := expr.Compile(src, expr.Env(env), expr.MaxNodes(500), remapFunc)
	if err != nil {
		return nil, fmt.Errorf("%s", ExprErrorText(err))
	}
	return &Expr{Source: src, prog: prog}, nil
}

// Eval runs the expression. JSON values go in and come out: objects as map[string]any, arrays as []any,
// numbers as float64 (or int from integer literals).
func (e *Expr) Eval(env map[string]any) (any, error) {
	out, err := expr.Run(e.prog, env)
	if err != nil {
		return nil, fmt.Errorf("%s", ExprErrorText(err))
	}
	return jsonValue(out), nil
}

// jsonValue turns what an expression gave into plain JSON values: objects keyed by text (fromPairs gives
// map[any]any), lists as []any.
func jsonValue(v any) any {
	switch x := v.(type) {
	case nil, string, bool, float64, int:
		return x
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[k] = jsonValue(e)
		}
		return out
	case map[any]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[fmt.Sprint(k)] = jsonValue(e)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = jsonValue(e)
		}
		return out
	}
	// Anything else (typed slices, other numbers) goes through JSON.
	b, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprint(v)
	}
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

// ExprErrorText turns expr's multi-line error (message, source line, caret) into one line.
func ExprErrorText(err error) string {
	msg := strings.SplitN(err.Error(), "\n", 2)[0]
	// "unknown name dta (1:1)" -> "unknown name dta (at 1:1)"
	if i := strings.LastIndex(msg, " ("); i > 0 && strings.HasSuffix(msg, ")") {
		msg = msg[:i] + " (at " + msg[i+2:]
	}
	return msg
}

// remap(obj, {from: to}) copies the members of obj named in the map under their new names, leaving out absent
// ones: remap(data, {"serviceTier": "service_tier"}). A missing obj or map gives {}.
var remapFunc = expr.Function("remap", func(params ...any) (any, error) {
	out := map[string]any{}
	if len(params) != 2 {
		return nil, fmt.Errorf("remap needs an object and a {from: to} map")
	}
	src, _ := params[0].(map[string]any)
	names, _ := params[1].(map[string]any)
	for from, to := range names {
		t, ok := to.(string)
		if !ok {
			continue
		}
		if v, present := src[from]; present {
			out[t] = v
		}
	}
	return out, nil
})
