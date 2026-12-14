package httpx

import (
	"net/http"
	"net/url"
	"strings"
)

// tree is a per-method route tree with Fastify's (find-my-way) matching rules: at each segment a static child
// beats a parameter, which beats a catch-all, with backtracking. net/http's ServeMux refuses some of the
// contract's path pairs (e.g. /jobs/{id}/dependencies/{x} and /jobs/by-external-ref/{system}/{y}).
type tree struct {
	roots map[string]*node
}

type node struct {
	static   map[string]*node
	param    *node
	name     string // parameter name when this node is a parameter
	handler  http.Handler
	catchAll http.Handler // serves this prefix and everything below it ("GET /board/")
}

func newNode() *node { return &node{static: map[string]*node{}} }

// add registers "METHOD /path/{param}" (exact) or "METHOD /prefix/" with subtree=true.
func (t *tree) add(method, path string, h http.Handler, subtree bool) {
	if t.roots == nil {
		t.roots = map[string]*node{}
	}
	root := t.roots[method]
	if root == nil {
		root = newNode()
		t.roots[method] = root
	}
	n := root
	segs := splitPath(path)
	if subtree && len(segs) > 0 && segs[len(segs)-1] == "" {
		segs = segs[:len(segs)-1]
	}
	for _, s := range segs {
		if strings.HasPrefix(s, "{") && strings.HasSuffix(s, "}") {
			name := s[1 : len(s)-1]
			if n.param == nil {
				n.param = newNode()
				n.param.name = name
			} else if n.param.name != name {
				panic("httpx: parameter {" + name + "} conflicts with {" + n.param.name + "} in " + path)
			}
			n = n.param
			continue
		}
		c := n.static[s]
		if c == nil {
			c = newNode()
			n.static[s] = c
		}
		n = c
	}
	if subtree {
		n.catchAll = h
	} else {
		n.handler = h
	}
}

func splitPath(p string) []string {
	return strings.Split(strings.TrimPrefix(p, "/"), "/")
}

type param struct{ name, value string }

// lookup finds the handler for a request path (escaped form), with its decoded parameters.
func (t *tree) lookup(method, path string) (http.Handler, []param) {
	root := t.roots[method]
	if root == nil && method == http.MethodHead {
		root = t.roots[http.MethodGet]
	}
	if root == nil {
		return nil, nil
	}
	var params []param
	h := root.match(splitPath(path), &params)
	return h, params
}

func (n *node) match(segs []string, params *[]param) http.Handler {
	if len(segs) == 0 {
		return n.handler
	}
	seg := segs[0]
	if c := n.static[seg]; c != nil {
		if h := c.match(segs[1:], params); h != nil {
			return h
		}
	}
	if n.param != nil && seg != "" {
		v, err := url.PathUnescape(seg)
		if err == nil {
			*params = append(*params, param{n.param.name, v})
			if h := n.param.match(segs[1:], params); h != nil {
				return h
			}
			*params = (*params)[:len(*params)-1]
		}
	}
	if n.catchAll != nil {
		return n.catchAll
	}
	return nil
}
