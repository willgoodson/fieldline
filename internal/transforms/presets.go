package transforms

import (
	_ "embed"
	"encoding/json"
)

// Preset is a ready-made starting point for a webhook or action target: a URL hint and a template.v1 config. They
// are data (presets.json), so adding a receiver needs no code. Presets are copied into the subscription when picked
// (nothing stores a preset key), so a preset can be renamed, merged or removed without touching saved webhooks.
type Preset struct {
	Key         string `json:"key"`
	Name        string `json:"name"`
	Category    string `json:"category"` // chat, alerting, messaging, automation or developer
	Description string `json:"description"`
	// URL is the receiver's fixed address, filled in for the user when it is the same for everyone ("" when not).
	URL             string            `json:"url"`
	URLHint         string            `json:"urlHint"`
	URLPrefix       string            `json:"urlPrefix"` // what the receiver's URLs start with, when it is fixed
	EventTypes      []string          `json:"eventTypes"`
	Credentials     *PresetCredential `json:"credentials"`
	Transform       string            `json:"transform"`
	TransformConfig json.RawMessage   `json:"transformConfig"`
}

// PresetCredential says which secret credential (the subscription's `auth`) a preset needs, and what to call it.
type PresetCredential struct {
	Type          string `json:"type"`          // bearer, basic, header or secret (see webhooks.Auth)
	Required      bool   `json:"required"`      // false: optional, offered behind "Add credentials…"
	Name          string `json:"name"`          // the header, for type header
	Prefix        string `json:"prefix"`        // the word before the value, for type header (GenieKey)
	Label         string `json:"label"`         // what the secret value is called (API key, Auth token)
	UsernameLabel string `json:"usernameLabel"` // for type basic (Account SID)
	Help          string `json:"help"`          // where to find it
}

//go:embed presets.json
var presetsJSON []byte

var presets = func() []Preset {
	var out []Preset
	if err := json.Unmarshal(presetsJSON, &out); err != nil {
		panic("transforms: presets.json: " + err.Error())
	}
	for i := range out {
		out[i].Transform = TemplateKey
		if out[i].EventTypes == nil {
			out[i].EventTypes = []string{}
		}
	}
	return out
}()

// Presets lists the presets in file order.
func Presets() []Preset { return presets }
