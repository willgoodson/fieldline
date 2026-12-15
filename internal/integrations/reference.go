package integrations

// What a message is about, for the message log: the job it touched, or else the external id (or job number) its
// mapping reads from it. Worked out from the stored payload with the integration's current mapping, without side
// effects; anything that does not evaluate is simply left out.

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/willgoodson/fieldline/internal/db"
)

// reference evaluates the first external id (or job number) a message type's steps read. "" when there is none.
func (c *compiled) reference(payload map[string]any) string {
	if c == nil || payload == nil {
		return ""
	}
	env := map[string]any{"message": payload, "data": payload["data"], "settings": c.settings, "job": nil}
	typ, _ := payload["type"].(string)
	if c.envType != nil {
		if v, err := c.envType.Eval(env); err == nil {
			typ, _ = v.(string)
		}
	}
	if c.envData != nil {
		if v, err := c.envData.Eval(env); err == nil {
			env["data"] = v
		}
	}
	m := c.message(typ)
	if m == nil {
		return ""
	}
	for _, l := range m.lets {
		if v, err := l.expr.Eval(env); err == nil {
			env[l.name] = v
		}
	}
	for _, s := range m.steps {
		for _, name := range []string{"externalId", "number"} {
			x := s.exprs[name]
			if x == nil {
				continue
			}
			v, err := x.Eval(env)
			if err != nil || v == nil {
				continue
			}
			switch t := v.(type) {
			case string:
				if t != "" {
					return t
				}
			case float64, int, int64, json.Number:
				return fmt.Sprint(t)
			}
		}
	}
	return ""
}

// jobNumbers maps job ids to their numbers.
func jobNumbers(ctx context.Context, q db.Querier, ids []string) (map[string]string, error) {
	out := map[string]string{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := q.Query(ctx, `SELECT id, number FROM jobs WHERE id = ANY($1)`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, n string
		if err := rows.Scan(&id, &n); err != nil {
			return nil, err
		}
		out[id] = n
	}
	return out, rows.Err()
}
