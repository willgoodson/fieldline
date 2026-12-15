package transforms

import (
	_ "embed"
	"encoding/json"
)

// Preset is a ready-made starting point for a webhook or action target: a URL hint and a template.v1 config. They
// are data (presets.json), so adding a receiver needs no code.
type Preset struct {
	Key             string          `json:"key"`
	Name            string          `json:"name"`
	Category        string          `json:"category"` // chat, automation or email
	Description     string          `json:"description"`
	URLHint         string          `json:"urlHint"`
	URLPrefix       string          `json:"urlPrefix"` // what the receiver's URLs start with, when it is fixed
	EventTypes      []string        `json:"eventTypes"`
	Transform       string          `json:"transform"`
	TransformConfig json.RawMessage `json:"transformConfig"`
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
	}
	return out
}()

// Presets lists the presets in file order.
func Presets() []Preset { return presets }
