package main

import (
	"net/url"
	"slices"
	"time"
)

type videoCheck struct {
	Node int `json:"node"`
	MS   int `json:"ms"`
}

type probePlan struct {
	digest, runtime, network string
	at, generation           int64
	nodes                    []int
}

// Measurements use one fixed HTTPS target via the existing loopback controller.
// Never open a listener, change a selector or follow a cloud-supplied URL.
func (d device) checkVideo(w *window, plan probePlan, active func() bool) {
	if len(plan.nodes) == 0 || len(plan.nodes) > 3 || w.busy || w.Incomplete || w.Snapshots < 20 ||
		w.Finished < plan.at || w.Finished-plan.at > 600 || plan.digest != w.Digest || plan.runtime != w.Runtime ||
		plan.network != w.Network || plan.generation != w.Generation || w.Network == "unknown" {
		return
	}
	s, src, cfg, err := d.config(true)
	if err != nil || s.digest != w.Digest || s.runtime != w.Runtime || s.network != w.Network {
		return
	}
	var members []string
	for _, g := range cfg.Groups {
		if g.Name == sceneBindings["youtube"].Public {
			members = g.Proxies
		}
	}
	for j, n := range plan.nodes {
		if !active() || n <= 0 || n > len(src.Proxies) || slices.Contains(plan.nodes[:j], n) || d.memory("proc/meminfo", "MemAvailable") < 49152 {
			return
		}
		node := src.Proxies[n-1]
		if node.Name == "." || node.Name == ".." || node.Type == "direct" || node.Type == "reject" || !slices.Contains(members, node.Name) {
			continue
		}
		path := "proxies/" + url.PathEscape(node.Name) + "/delay?timeout=3000&url=" + url.QueryEscape("https://www.youtube.com/generate_204")
		var result struct{ Delay int }
		ms := 0
		if d.get(cfg, path, 2048, &result) == nil && result.Delay > 0 && result.Delay <= 4000 {
			ms = result.Delay
		}
		w.VideoChecks = append(w.VideoChecks, videoCheck{n, ms})
	}
	if after, _, _, err := d.config(false); err != nil || after != s || time.Now().Unix()-w.Finished > 30 {
		w.VideoChecks = nil
	}
}
