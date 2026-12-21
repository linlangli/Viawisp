package main

import (
	"errors"
	"os"
	"path"
	"slices"
	"strconv"
	"time"
)

// Keep activity and measurements in RAM on OpenWrt. Persistent writes are limited to
// user operations, a switch, or a detected conflict. Each installation has its own salt.
func (m manager) scratch(key string) string {
	dir := "/tmp"
	if m.file != policyPath {
		dir = path.Dir(m.file)
	}
	return path.Join(dir, "viawisp-"+alias(m.salt, "scratch", key)[:24])
}

type quietWindow struct {
	Runtime, Network, Digest string
	Finished                 int64
	Busy                     []string
}

func (m manager) remember(w *window) {
	f := m.scratch("idle")
	if w == nil || w.Incomplete || w.Finished-w.Started < 300 || w.Snapshots < 20 || w.busy || w.Network == "unknown" {
		os.Remove(f)
		return
	}
	q := quietWindow{w.Runtime, w.Network, w.Digest, w.Finished, nil}
	for addr := range w.clients {
		q.Busy = append(q.Busy, alias(m.salt, "device", addr)[:16])
	}
	if atomicWrite(f, []byte(encode(q))) != nil {
		os.Remove(f)
	}
}

func (m manager) quiet(s snapshot, o options, now int64) bool {
	var q quietWindow
	if !readScratch(m.scratch("idle"), &q) || q.Runtime != s.runtime || q.Digest != s.digest ||
		q.Network != s.network || now < q.Finished || now-q.Finished > 420 {
		return false
	}
	if g := o.PS5; g != nil && slices.Contains(q.Busy, alias(m.salt, "device", g.Device)[:16]) {
		return false
	}
	return m.idle(s, o)
}

func (p *policy) route(kind string) *routeState {
	for i := range p.Routes {
		if p.Routes[i].Kind == kind {
			return &p.Routes[i]
		}
	}
	return nil
}

func (m manager) summary(p policy, s snapshot, now int64) result {
	state := "ready"
	if !s.safe(p) {
		state = "changed"
	}
	rows := []result{}
	for _, r := range p.Routes {
		current := 0
		if state == "ready" {
			current = s.selector(p, r.Kind)
		}
		rows = append(rows, result{"kind": r.Kind, "mode": r.Mode, "event": r.Event, "nodes": p.Options.nodes(r.Kind),
			"testing": m.testRunning(r.Kind, now),
			"current": current, "expected": r.Current, "previous": r.Previous, "changed_at": r.Changed,
			"cooldown_seconds": max(0, r.Changed+cooldown-now)})
	}
	return result{"status": "configured", "state": state, "backup": p.ID, "routes": rows}
}

func (m manager) control(c command, now int64) result {
	lock := m.lock()
	if lock == nil {
		return blocked("locked")
	}
	defer lock.Close()
	p, e := m.load()
	absent := errors.Is(e, os.ErrNotExist)
	if !absent && e != nil {
		return blocked("storage")
	}
	// A passive session has no selectors, listeners, measurement targets or probes.
	if p.ObservingSince > 0 {
		if c.Action == "status" || c.Action == "observe" {
			return result{"status": "observing", "mode": "observe", "passive": true, "since": p.ObservingSince}
		}
		if c.Action != "remove" {
			return blocked("passive_only")
		}
		rev := alias(m.salt, "end-observation", p.ID)[:24]
		if c.Revision == "" {
			return result{"status": "ready", "revision": rev, "passive": true}
		}
		if c.Revision != rev {
			return blocked("plan_changed")
		}
		if os.Remove(m.file) != nil {
			return blocked("storage")
		}
		return result{"status": "removed", "passive": true}
	}
	if c.Action == "observe" {
		if !absent {
			return blocked("exists")
		}
		state, source, active, e := m.config(true)
		if e != nil || state.network == "unknown" || !m.ruleMode(active) {
			return blocked("runtime")
		}
		if _, e := align(source, active); e != nil {
			return blocked("changed")
		}
		rev := alias(m.salt, "observe", state.digest+state.runtime+state.network+state.pid)[:24]
		if c.Revision == "" {
			return result{"status": "ready", "revision": rev, "digest": state.digest, "passive": true}
		}
		if c.Revision != rev {
			return blocked("plan_changed")
		}
		marker := policy{ID: randomID(), ObservingSince: now}
		if marker.ID == "" || m.save(marker) != nil {
			return blocked("storage")
		}
		return result{"status": "observing", "mode": "observe", "passive": true, "since": now}
	}
	if absent && c.Action == "status" {
		return result{"status": "absent"}
	}
	if !absent && c.Action == "prepare" {
		return blocked("exists")
	}
	if absent && c.Action != "prepare" {
		return blocked("absent")
	}
	// Disarming a route is a local file operation. It must also work when
	// Mihomo is unreachable, the source changed or the cloud is offline.
	var s snapshot
	var err error
	if c.Action != "pause" {
		s, err = m.inspectPolicy()
	}
	if err != nil && c.Action != "status" {
		return blocked("runtime")
	}
	if c.Action == "status" {
		return m.summary(p, s, now)
	}
	if c.Action == "prepare" {
		overlay, err := m.overlay(s, c.Options)
		if err != nil {
			return blocked("unsupported")
		}
		if !m.quiet(s, c.Options, now) {
			return blocked("game_lock")
		}
		if !portsFree(c.Options) {
			return blocked("ports")
		}
		revision := alias(m.salt, "prepare", encode(c.Options)+encode(s.selected())+s.digest+s.runtime+s.pid+s.network+s.ruleID())[:24]
		if c.Revision == "" {
			return result{"status": "ready", "revision": revision, "digest": s.digest}
		}
		if c.Revision != revision {
			return blocked("plan_changed")
		}
		p = policy{Options: c.Options, ID: randomID(), Digest: s.digest, Runtime: s.runtime, Process: s.pid, Network: s.network, Original: s.ruleID(), Saved: s.selected()}
		if p.ID == "" {
			return blocked("storage")
		}
		for _, k := range []string{"youtube", "ps5"} {
			if nodes := p.Options.nodes(k); len(nodes) > 0 {
				// "paused" also prevents older agents from starting UDP probes.
				p.Routes = append(p.Routes, routeState{Kind: k, Scope: alias(m.salt, k, encode(p.Options)+p.ID), Current: nodes[0], Mode: "paused", Event: "prepared"})
			}
		}
		if m.save(p) != nil {
			return blocked("storage")
		}
		after, err := m.reload(s, overlay, p.Saved)
		if err == nil && validateOverlay(s, after, p.Options) && encode(after.selected()) == encode(p.Saved) {
			p.Rules = after.ruleID()
			if m.save(p) == nil {
				os.Remove(m.scratch("idle"))
				return result{"status": "prepared", "backup": p.ID}
			}
		}
		if m.restore(s, p) && os.Remove(m.file) == nil {
			return blocked("restored")
		}
		return result{"status": "blocked", "reason": "restore_unverified", "backup": p.ID}
	}
	r := p.route(c.Kind)
	if c.Action != "remove" && r == nil {
		return blocked("scene_missing")
	}
	if c.Action != "pause" && !s.safe(p) {
		// If OpenClash already restored its source on restart, retire only our own metadata.
		if c.Action != "remove" || !detached(s) {
			return blocked("changed")
		}
	}
	current := 0
	if r != nil && c.Action != "pause" {
		current = s.selector(p, r.Kind)
		if current == 0 {
			return blocked("changed")
		}
		if current != r.Current && c.Action != "enable" {
			return blocked("manual")
		}
	}
	if c.Action == "test" && c.Kind == "ps5" {
		if r.Mode != "paused" || c.Suite != "" {
			return blocked("exists")
		}
	} else if c.Action == "test" || c.Action == "witness" || c.Action == "record" || c.Action == "cancel" {
		return m.videoControl(s, p, c, now)
	}
	switch c.Action {
	case "pause", "enable", "rollback", "remove", "test":
	default:
		return blocked("input")
	}
	if c.Action == "enable" && c.Kind == "ps5" && !c.Verified {
		return blocked("calibration")
	}
	if c.Action == "rollback" && (r.Previous == 0 || r.Previous == current) {
		return blocked("no_backup")
	}
	if c.Action != "pause" && m.testing(now) {
		return blocked("locked")
	}
	if c.Action != "pause" && !detached(s) && !m.quiet(s, p.Options, now) {
		return blocked("game_lock")
	}
	revision := alias(m.salt, "change", encode(p)+c.Action+c.Kind+strconv.Itoa(current)+s.ruleID()+encode(s.selected()))[:24]
	if c.Revision == "" {
		preview := result{"status": "ready", "revision": revision, "backup": p.ID, "current": current, "digest": p.Digest}
		if r != nil {
			preview["previous"] = r.Previous
		}
		return preview
	}
	if c.Revision != revision {
		return blocked("plan_changed")
	}
	if c.Action == "remove" {
		// Preserve unrelated selections made since installation.
		p.Saved = s.selected()
		if !detached(s) && !m.restore(s, p) {
			return blocked("restore_unverified")
		}
		if os.Remove(m.file) != nil {
			return blocked("storage")
		}
		for _, route := range p.Routes {
			os.Remove(m.scratch(route.Scope))
		}
		return result{"status": "removed", "backup": p.ID, "already_detached": detached(s)}
	}
	if c.Action == "rollback" {
		r.Mode = "paused"
		return m.switchTo(s, &p, r, r.Previous, now, true)
	}
	r.Mode = "paused"
	if c.Action == "test" {
		r.Mode = "observe" // PS5 measurement only, no selector writes.
	}
	if c.Action == "enable" {
		r.Mode = "auto"
		if current != r.Current {
			r.Previous = 0
			r.Current = current
			r.Changed = now
		}
	}
	p.Generation++
	r.Event = c.Action
	if m.save(p) != nil {
		return blocked("storage")
	}
	if c.Action == "test" {
		return result{"status": "probing", "backup": p.ID}
	}
	return result{"status": r.Mode, "backup": p.ID}
}

func detached(s snapshot) bool {
	_, a := s.live[videoGroup]
	_, b := s.live[gameGroup]
	if a || b || len(s.rules) == 0 {
		return false
	}
	for _, r := range s.rules {
		if r.Proxy == videoGroup || r.Proxy == gameGroup {
			return false
		}
	}
	return true
}

func (m manager) switchTo(s snapshot, p *policy, r *routeState, target int, now int64, rollback bool) result {
	nodes := p.Options.nodes(r.Kind)
	if !s.safe(*p) || !slices.Contains(nodes, target) || s.selector(*p, r.Kind) != r.Current || target == r.Current ||
		!rollback && (r.Mode != "auto" || now < r.Changed+cooldown || m.testing(now)) || !m.quiet(s, p.Options, now) {
		return blocked("guard")
	}
	name := groupName(r.Kind)
	node := s.source.Proxies[target-1].Name
	if alive := s.live[node].Alive; !rollback && (alive == nil || !*alive) {
		return blocked("offline")
	}
	before := r.Current
	// Persist intent before changing the live selector. A crash always disarms writes.
	mode := r.Mode
	r.Event = "unverified"
	r.Mode = "paused"
	r.Previous = before
	p.Generation++
	if m.save(*p) != nil {
		return blocked("storage")
	}
	ok := m.choose(s, name, node)
	after, e := m.inspectPolicy()
	if e != nil {
		after, e = m.inspectPolicy()
	}
	if e == nil && after.safe(*p) && after.selector(*p, r.Kind) == before {
		return blocked("restored")
	}
	if e == nil && after.safe(*p) && after.selector(*p, r.Kind) == target {
		if ok {
			r.Current = target
			r.Changed = now
			r.Mode = mode
			r.Event = "switched"
			if rollback {
				r.Event = "rolled_back"
			}
			if m.save(*p) == nil {
				return result{"status": r.Event, "current": target, "previous": before, "backup": p.ID}
			}
		}
		// A lost acknowledgement must not leave an unverified change running.
		if m.idle(after, p.Options) && m.choose(after, name, s.source.Proxies[before-1].Name) {
			check, e := m.inspectPolicy()
			if e == nil && check.safe(*p) && check.selector(*p, r.Kind) == before {
				return blocked("restored")
			}
		}
	}
	return blocked("switch_unverified")
}

func (m manager) attach(w *window) {
	m.remember(w)
	if w.Incomplete {
		return
	}
	lock := m.lock()
	if lock == nil {
		return
	}
	defer lock.Close()
	p, err := m.load()
	if err != nil {
		return
	}
	if p.ObservingSince > 0 {
		if p.ObservingSince <= w.Finished {
			w.ObservingSince = p.ObservingSince
		}
		return
	}
	if p.Digest != w.Digest || p.Runtime != w.Runtime || p.Network != w.Network {
		for i := range p.Routes {
			if p.Routes[i].Mode != "paused" {
				p.Routes[i].Mode = "paused"
				p.Routes[i].Event = "changed"
				p.Generation++
				m.save(p)
			}
		}
		return
	}
	s, e := m.inspectPolicy()
	if e != nil {
		return
	}
	safe := s.safe(p)
	idle := safe && m.quiet(s, p.Options, w.Finished)
	for i := range p.Routes {
		r := &p.Routes[i]
		a := report{Kind: r.Kind, Scope: r.Scope, Mode: r.Mode, Nodes: p.Options.nodes(r.Kind), Current: r.Current, Changed: r.Changed, Guard: "idle", batch: batch{Samples: []sampleSet{}}}
		if r.Kind == "youtube" {
			a.Height = p.Options.YouTube.Height
			a.Streams = p.Options.YouTube.Streams
		}
		switch {
		case !safe || s.selector(p, r.Kind) == 0:
			a.Guard = "changed"
			if r.Mode != "paused" {
				r.Mode = "paused"
				a.Mode = "paused"
				r.Event = "changed"
				p.Generation++
				m.save(p)
			}
		case s.selector(p, r.Kind) != r.Current:
			a.Guard = "manual"
			a.Current = s.selector(p, r.Kind)
			if r.Mode != "paused" {
				r.Mode = "paused"
				a.Mode = "paused"
				r.Event = "manual"
				p.Generation++
				m.save(p)
			}
		case r.Event == "unverified":
			a.Guard = "unverified"
		case w.Finished-w.Started < 300:
			a.Guard = "warming"
		case !idle:
			a.Guard = "busy"
		case w.Finished-r.Changed < cooldown:
			a.Guard = "cooldown"
		}
		var b batch
		if readScratch(m.scratch(r.Scope), &b) && b.At > r.Changed && w.Finished >= b.At && w.Finished-b.At <= 3600 {
			if len(b.Samples) == len(a.Nodes) {
				a.batch = b
			} else if a.Guard == "idle" {
				a.Guard = "probe_failed"
			}
		}
		w.Scenes = append(w.Scenes, a)
	}
}

func (m manager) decide(w *window, choices []advice, now int64) {
	if w == nil || w.Incomplete || now < w.Finished || now-w.Finished > 30 || len(choices) > 2 {
		return
	}
	lock := m.lock()
	if lock == nil {
		return
	}
	defer lock.Close()
	p, e := m.load()
	if e != nil || p.Digest != w.Digest || p.Runtime != w.Runtime || p.Network != w.Network {
		return
	}
	for _, a := range w.Scenes {
		if a.Mode != "auto" || a.Guard != "idle" || a.At == 0 || now-a.At > 3600 || a.At > now {
			continue
		}
		for _, c := range choices {
			if c.Scope != a.Scope || a.Current != c.Current || c.Measured != a.At || !a.permits(c.Node) {
				continue
			}
			r := p.route(a.Kind)
			if a.Kind == "youtube" {
				var pair videoEvidence
				if !readScratch(m.scratch(a.Scope), &pair) || pair.At != a.At || pair.Prior.At <= a.Changed ||
					pair.At-pair.Prior.At < 60 || now-pair.Prior.At > 3600 {
					continue
				}
				prior := a
				prior.batch = pair.Prior
				if !prior.permits(c.Node) {
					continue
				}
			}
			if r == nil || r.Scope != a.Scope || r.Current != a.Current || r.Changed != a.Changed || r.Mode != "auto" {
				continue
			}
			s, e := m.inspectPolicy()
			if e == nil {
				m.switchTo(s, &p, r, c.Node, now, false)
			}
		}
	}
}

func (m manager) accepted(w *window, choices []advice) {
	if len(w.Scenes) == 0 {
		return
	}
	m.decide(w, choices, time.Now().Unix())
	for _, r := range w.Scenes {
		if r.Kind == "ps5" && r.Mode != "paused" && (r.Guard == "idle" || r.Guard == "probe_failed") {
			go m.probeGame(r)
		}
	}
}
