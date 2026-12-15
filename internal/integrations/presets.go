package integrations

// Templates ("presets") are ready-made configs for common systems, shipped as data in presets/*.json. Starting from
// one copies its config into the integration, where the admin can change anything. bss, onecall and gis are also
// accepted as `adapter` values, for integrations and senders set up before the adapter became configurable.

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"sort"
)

// GenericAdapter is the one adapter: the configurable mapping.
const GenericAdapter = "generic"

//go:embed presets/*.json
var presetFS embed.FS

// Preset is a template.
type Preset struct {
	Key         string          `json:"key"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Config      json.RawMessage `json:"config"`
}

// presetOrder lists the templates in the order the picker shows them; others follow by key.
var presetOrder = []string{"bss", "onecall", "gis"}

var presets = loadPresets()

func loadPresets() []*Preset {
	files, err := fs.Glob(presetFS, "presets/*.json")
	if err != nil {
		panic(err)
	}
	out := []*Preset{}
	for _, f := range files {
		b, _ := presetFS.ReadFile(f)
		var p Preset
		if err := json.Unmarshal(b, &p); err != nil {
			panic(fmt.Sprintf("%s: %v", f, err))
		}
		cfg, err := withPreset(p.Config, p.Key)
		if err != nil {
			panic(err)
		}
		p.Config = cfg
		if problems := ValidateConfig(p.Config); problems != nil {
			panic(fmt.Sprintf("%s: %v", f, problems))
		}
		out = append(out, &p)
	}
	rank := func(k string) int {
		for i, o := range presetOrder {
			if o == k {
				return i
			}
		}
		return len(presetOrder)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if ri, rj := rank(out[i].Key), rank(out[j].Key); ri != rj {
			return ri < rj
		}
		return out[i].Key < out[j].Key
	})
	return out
}

// Presets lists the templates.
func Presets() []*Preset { return presets }

func findPreset(key string) *Preset {
	for _, p := range presets {
		if p.Key == key {
			return p
		}
	}
	return nil
}

func withPreset(cfg json.RawMessage, key string) (json.RawMessage, error) {
	var m map[string]any
	if err := json.Unmarshal(cfg, &m); err != nil {
		return nil, err
	}
	m["preset"] = key
	return json.Marshal(m)
}

// fromPreset builds an integration's config from a template, with the given settings laid over the template's own
// (the way bss/onecall/gis config used to be laid over the adapter defaults).
func fromPreset(p *Preset, settings map[string]any) (json.RawMessage, error) {
	var m map[string]any
	if err := json.Unmarshal(p.Config, &m); err != nil {
		return nil, err
	}
	merged, _ := m["settings"].(map[string]any)
	if merged == nil {
		merged = map[string]any{}
	}
	for k, v := range settings {
		merged[k] = v
	}
	m["settings"] = merged
	return json.Marshal(m)
}

// presetSettings is a template's settings, the defaults its mappings use.
func presetSettings(p *Preset) json.RawMessage {
	var m struct {
		Settings json.RawMessage `json:"settings"`
	}
	_ = json.Unmarshal(p.Config, &m)
	if m.Settings == nil {
		return json.RawMessage("{}")
	}
	return m.Settings
}
