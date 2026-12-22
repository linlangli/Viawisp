package main

import (
	_ "embed"
	"encoding/json"
)

// The manifest comes from the release, never from a controller or subscription.
// A scene can only use a compiled and explicitly bound implementation.
//
//go:embed catalog.json
var manifest []byte

type sceneBinding struct {
	ID        string
	Execution string
	Adapter   string
	Group     string `json:"router_group"`
	Public    string `json:"group"`
	nodes     func(options) []int
}

// Each implementation binds the wire ID to its typed options. Adding a
// catalog row alone cannot turn an arbitrary field into a routing command.
var sceneAdapters = map[string]struct {
	id    string
	nodes func(options) []int
}{
	"video": {"youtube", func(o options) []int {
		if o.YouTube == nil {
			return nil
		}
		return o.YouTube.Nodes
	}},
	"udp": {"ps5", func(o options) []int {
		if o.PS5 == nil {
			return nil
		}
		return o.PS5.Nodes
	}},
}

func loadScenes(raw []byte) ([]string, map[string]sceneBinding) {
	var catalog struct {
		Version int
		Scenes  []sceneBinding
	}
	if json.Unmarshal(raw, &catalog) != nil || catalog.Version != 1 {
		panic("invalid extension catalog")
	}
	var ids []string
	bindings := map[string]sceneBinding{}
	groups := map[string]bool{}
	for _, s := range catalog.Scenes {
		if s.Execution != "router" {
			continue
		}
		if s.Group == "" || groups[s.Group] || bindings[s.ID].ID != "" {
			panic("invalid scene group")
		}
		adapter, ok := sceneAdapters[s.Adapter]
		if !ok || adapter.id != s.ID {
			panic("unbound scene")
		}
		s.nodes = adapter.nodes
		ids = append(ids, s.ID)
		bindings[s.ID] = s
		groups[s.Group] = true
	}
	if len(ids) != len(sceneAdapters) {
		panic("missing scene binding")
	}
	return ids, bindings
}

var sceneKinds, sceneBindings = loadScenes(manifest)
var videoGroup = groupName("youtube")
var gameGroup = groupName("ps5")

func groupName(kind string) string { return sceneBindings[kind].Group }

func (o options) nodes(kind string) []int {
	if b, ok := sceneBindings[kind]; ok {
		return b.nodes(o)
	}
	return nil
}
