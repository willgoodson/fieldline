// Package mergepatch is RFC 7396 JSON Merge Patch (src/lib/merge-patch.ts).
package mergepatch

// Apply merges patch into target and returns a new object; target is not modified. A nil value removes a key,
// objects merge recursively and everything else (arrays, scalars) replaces.
func Apply(target, patch map[string]any) map[string]any {
	result := make(map[string]any, len(target)+len(patch))
	for k, v := range target {
		result[k] = v
	}
	for k, v := range patch {
		switch pv := v.(type) {
		case nil:
			delete(result, k)
		case map[string]any:
			cur, _ := result[k].(map[string]any)
			result[k] = Apply(cur, pv)
		default:
			result[k] = v
		}
	}
	return result
}
