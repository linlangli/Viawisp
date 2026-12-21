package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"go.yaml.in/yaml/v3"
)

const (
	videoGroup = "Viawisp-YouTube"
	gameGroup  = "Viawisp-PS5"
	policyPath = "/etc/viawisp-collector/routing.json"
	cooldown   = 1800
)

type videoPlan struct {
	Nodes   []int `json:"nodes"`
	Height  int   `json:"height"`
	Streams int   `json:"streams"`
}

type gamePlan struct {
	Nodes       []int  `json:"nodes"`
	Device      string `json:"device"`
	Game        string `json:"game"`
	Region      string `json:"region"`
	Destination string `json:"destination"`
	Port        int    `json:"port"`
	Echo        string `json:"echo"`
	EchoPort    int    `json:"echo_port"`
}

type options struct {
	YouTube *videoPlan `json:"youtube,omitempty"`
	PS5     *gamePlan  `json:"ps5,omitempty"`
}

type playback struct {
	Startup   int     `json:"startup_ms"`
	Duration  int     `json:"duration_ms"`
	Played    int     `json:"played_ms"`
	Quality   int     `json:"quality_pct"`
	Stalls    int     `json:"stalls"`
	Waiting   int     `json:"waiting_ms"`
	Buffer    int     `json:"buffer_ms"`
	Dropped   float64 `json:"dropped_pct"`
	MediaKbps int     `json:"media_kbps,omitempty"`
}

type sampleSet struct {
	Node  int        `json:"node"`
	Video []playback `json:"video,omitempty"`
	UDP   [][]*int   `json:"udp,omitempty"`
}
type batch struct {
	At      int64       `json:"measured_at"`
	Samples []sampleSet `json:"samples"`
}
type report struct {
	Kind    string `json:"kind"`
	Scope   string `json:"scope"`
	Mode    string `json:"mode"`
	Current int    `json:"current"`
	Nodes   []int  `json:"nodes"`
	Height  int    `json:"height,omitempty"`
	Streams int    `json:"streams,omitempty"`
	Guard   string `json:"guard"`
	Changed int64  `json:"changed_at"`
	batch
}
type advice struct {
	Scope    string `json:"scope"`
	Node     int    `json:"node"`
	Current  int    `json:"current"`
	Measured int64  `json:"measured_at"`
}
type routeState struct {
	Kind, Scope, Mode string
	Current, Previous int
	Changed           int64
	Event             string
}

type policy struct {
	ObservingSince                                         int64
	Options                                                options
	ID, Digest, Runtime, Network, Process, Rules, Original string
	Saved                                                  map[string]string
	Routes                                                 []routeState
	Generation                                             int
}

type command struct {
	Action   string      `json:"action"`
	Suite    string      `json:"suite,omitempty"`
	Kind     string      `json:"kind,omitempty"`
	Options  options     `json:"options,omitempty"`
	Revision string      `json:"revision,omitempty"`
	Node     int         `json:"node,omitempty"`
	Samples  []sampleSet `json:"samples,omitempty"`
	Verified bool        `json:"verified,omitempty"`
}

type result map[string]any

func blocked(reason string) result { return result{"status": "blocked", "reason": reason} }

func encode(v any) string {
	data, _ := json.Marshal(v)
	return string(data)
}

func randomID() string {
	var nonce [12]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return ""
	}
	return hex.EncodeToString(nonce[:])
}

func contains(names []string, name string) bool { return slices.Contains(names, name) }
func isProbe(name string) bool                  { return strings.HasPrefix(name, "viawisp-probe-") }

func groupName(kind string) string {
	if kind == "youtube" {
		return videoGroup
	}
	return gameGroup
}

func (o options) nodes(kind string) []int {
	if kind == "ps5" && o.PS5 != nil {
		return o.PS5.Nodes
	}
	if kind == "youtube" && o.YouTube != nil {
		return o.YouTube.Nodes
	}
	return nil
}

func publicIP(ip string) bool {
	a, e := netip.ParseAddr(ip)
	if e != nil || !a.Is4() || a.IsPrivate() || !a.IsGlobalUnicast() {
		return false
	}
	for _, block := range []string{"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "198.18.0.0/15", "192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4"} {
		if netip.MustParsePrefix(block).Contains(a) {
			return false
		}
	}
	return true
}

func (o options) check(s snapshot) bool {
	if o.PS5 == nil && o.YouTube == nil {
		return false
	}
	if y := o.YouTube; y != nil && (y.Height != 1080 && y.Height != 2160 || y.Streams < 1 || y.Streams > 2) {
		return false
	}
	if g := o.PS5; g != nil {
		label := regexp.MustCompile("^[a-zA-Z0-9_-]{1,32}$")
		ip, e := netip.ParseAddr(g.Device)
		if e != nil || !ip.IsPrivate() || !ip.Is4() || !publicIP(g.Destination) || !publicIP(g.Echo) || g.Echo == g.Destination ||
			!label.MatchString(g.Game) || !label.MatchString(g.Region) || g.Port < 1 || g.Port > 65535 || g.EchoPort < 1024 || g.EchoPort > 65535 {
			return false
		}
	}
	for _, kind := range []string{"youtube", "ps5"} {
		set := o.nodes(kind)
		if kind == "youtube" && o.YouTube == nil || kind == "ps5" && o.PS5 == nil {
			continue
		}
		if len(set) < 2 || len(set) > 4 {
			return false
		}
		for j, i := range set {
			if i < 1 || i > len(s.source.Proxies) || slices.Contains(set[:j], i) {
				return false
			}
			p, ok := s.live[s.source.Proxies[i-1].Name]
			if !ok || p.All != nil || kind == "ps5" && !p.UDP {
				return false
			}
		}
	}
	return true
}

type liveRule struct {
	Type, Payload, Proxy string
	Extra                struct{ Disabled bool }
}

type snapshot struct {
	state
	source, active profile
	live           map[string]proxy
	rules          []liveRule
	indices        map[string]int
}

func (d device) inspectPolicy() (snapshot, error) {
	var s snapshot
	var err error
	if d.memory("proc/meminfo", "MemAvailable") < 32768 {
		return s, invalid
	}
	s.state, s.source, s.active, err = d.config(true)
	if err != nil || !d.ruleMode(s.active) || s.network == "unknown" {
		return s, invalid
	}
	s.indices, err = align(s.source, s.active)
	var live struct{ Proxies map[string]proxy }
	var rules struct{ Rules []liveRule }
	if err != nil || d.get(s.active, "proxies", 2<<20, &live) != nil || d.get(s.active, "rules", 2<<20, &rules) != nil || len(rules.Rules) == 0 {
		return s, invalid
	}
	s.live = live.Proxies
	s.rules = rules.Rules
	return s, nil
}

func (s snapshot) selected() map[string]string {
	saved := map[string]string{}
	for _, g := range s.active.Groups {
		if p := s.live[g.Name]; g.Type == "select" && p.Type == "Selector" && p.Now != "" {
			saved[g.Name] = p.Now
		}
	}
	return saved
}

func (s snapshot) safe(p policy) bool {
	return p.Digest == s.digest && p.Network == s.network && p.Runtime == s.runtime && p.Process == s.pid &&
		p.Options.check(s) && p.Rules == s.ruleID()
}
func (s snapshot) ruleID() string { return alias(s.runtime, "rules", encode(s.rules)) }

func (s snapshot) selector(p policy, kind string) int {
	g := s.live[groupName(kind)]
	nodes := p.Options.nodes(kind)
	if g.Type != "Selector" || len(g.All) != len(nodes) {
		return 0
	}
	for i, n := range nodes {
		if s.indices[g.All[i]] != n {
			return 0
		}
	}
	return s.indices[g.Now]
}

func (d device) idle(s snapshot, o options) bool {
	var table struct{ Connections connectionList }
	if d.get(s.active, "connections", 512<<10, &table) != nil || table.Connections == nil || len(table.Connections) > 512 {
		return false
	}
	for _, c := range table.Connections {
		m := c.Metadata
		if isProbe(m.InboundName) {
			continue
		}
		category := topic(m.Host, c.RulePayload)
		if c.ID == "" || c.Chains == nil || net.ParseIP(m.SourceIP) == nil || category == "psn" || category == "game" || contains(c.Chains, gameGroup) ||
			o.PS5 != nil && m.SourceIP == o.PS5.Device && m.Network == "udp" {
			return false
		}
	}
	return true
}

// OpenWrt re-renders its own file on reload. Apply this session's overlay in memory
// only. Reject name collisions, ambiguous targets and unexpected changes to rules.
func (d device) overlay(s snapshot, o options) ([]byte, error) {
	raw, e := d.read("/etc/openclash/" + path.Base(s.file))
	if e != nil || alias(d.salt, "runtime", string(raw)) != s.runtime || !o.check(s) {
		return nil, invalid
	}
	var cfg map[string]any
	if yaml.Unmarshal(raw, &cfg) != nil {
		return nil, invalid
	}
	groups, ok := cfg["proxy-groups"].([]any)
	rules, rok := cfg["rules"].([]any)
	listeners, lok := cfg["listeners"].([]any)
	if !ok || !rok || len(rules) != len(s.rules) || (!lok && cfg["listeners"] != nil) || cfg["sub-rules"] != nil {
		return nil, invalid
	}
	for _, v := range listeners {
		l, ok := v.(map[string]any)
		if !ok || isProbe(fmt.Sprint(l["name"])) {
			return nil, invalid
		}
		if n, ok := l["port"].(int); ok && n >= 39820 && n <= 39827 {
			return nil, invalid
		}
	}
	youtube, match := -1, -1
	for i, line := range rules {
		rule, ok := line.(string)
		if !ok || s.rules[i].Extra.Disabled {
			return nil, invalid
		}
		fields := strings.Split(rule, ",")
		if len(fields) == 3 && strings.TrimSpace(fields[0]) == "RULE-SET" && strings.TrimSpace(fields[1]) == "youtube_domain" {
			if youtube != -1 || s.rules[i].Type != "RuleSet" || s.rules[i].Payload != "youtube_domain" || s.rules[i].Proxy != strings.TrimSpace(fields[2]) {
				return nil, invalid
			}
			youtube = i
		}
		if len(fields) == 2 && strings.TrimSpace(fields[0]) == "MATCH" && s.rules[i].Type == "Match" {
			match = i
		}
	}
	for _, kind := range []string{"youtube", "ps5"} {
		nodes := o.nodes(kind)
		if len(nodes) == 0 {
			continue
		}
		name := groupName(kind)
		if _, exists := s.live[name]; exists || bytes.Contains(raw, []byte(name)) {
			return nil, invalid
		}
		names := []string{}
		for i, n := range nodes {
			proxy := s.source.Proxies[n-1].Name
			names = append(names, proxy)
			listener := map[string]any{"listen": "127.0.0.1", "name": inbound(kind, i), "port": port(kind, i), "proxy": proxy, "type": "http"}
			if kind == "ps5" {
				listener["type"] = "tunnel"
				listener["network"] = []string{"udp"}
				listener["target"] = net.JoinHostPort(o.PS5.Echo, strconv.Itoa(o.PS5.EchoPort))
			}
			listeners = append(listeners, listener)
		}
		groups = append(groups, map[string]any{"name": name, "type": "select", "proxies": names})
	}
	if o.YouTube != nil {
		if youtube < 0 {
			return nil, invalid
		}
		rules[youtube] = "RULE-SET,youtube_domain," + videoGroup
	}
	if g := o.PS5; g != nil {
		if match != len(rules)-1 {
			return nil, invalid
		}
		rule := fmt.Sprintf("AND,((SRC-IP-CIDR,%s/32),(NETWORK,UDP),(IP-CIDR,%s/32,no-resolve),(DST-PORT,%d)),%s", g.Device, g.Destination, g.Port, gameGroup)
		// Do not override existing exceptions, LAN traffic or regional rules.
		rules = slices.Insert(rules, match, any(rule))
	}
	cfg["proxy-groups"], cfg["listeners"], cfg["rules"] = groups, listeners, rules
	return yaml.Marshal(cfg)
}
func inbound(kind string, i int) string { return "viawisp-probe-" + kind + "-" + strconv.Itoa(i) }
func port(kind string, i int) int {
	if kind == "ps5" {
		return 39824 + i
	}
	return 39820 + i
}

func validateOverlay(before, after snapshot, o options) bool {
	if before.state != after.state || !o.check(after) {
		return false
	}
	next := slices.Clone(after.rules)
	if g := o.PS5; g != nil {
		if len(next) != len(before.rules)+1 {
			return false
		}
		r := next[len(next)-2]
		if r.Type != "AND" || r.Proxy != gameGroup || r.Extra.Disabled ||
			!strings.Contains(r.Payload, g.Device+"/32") || !strings.Contains(r.Payload, g.Destination+"/32") ||
			!strings.Contains(r.Payload, "DstPort,"+strconv.Itoa(g.Port)+")") || !strings.Contains(r.Payload, "Network,udp") {
			return false
		}
		next = slices.Delete(next, len(next)-2, len(next)-1)
	}
	if o.YouTube != nil {
		found := false
		for i, r := range next {
			if r.Type == "RuleSet" && r.Payload == "youtube_domain" && r.Proxy == videoGroup && i < len(before.rules) {
				next[i].Proxy = before.rules[i].Proxy
				found = true
			}
		}
		if !found {
			return false
		}
	}
	if !slices.Equal(next, before.rules) {
		return false
	}
	for _, kind := range []string{"youtube", "ps5"} {
		if ns := o.nodes(kind); len(ns) > 0 && after.selector(policy{Options: o}, kind) != ns[0] {
			return false
		}
	}
	return true
}

type manager struct {
	device
	file string
}

func (m manager) lock() *os.File {
	f, e := os.OpenFile(path.Dir(m.file), os.O_RDONLY, 0)
	if e != nil {
		return nil
	}
	if syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		f.Close()
		return nil
	}
	return f
}
func (m manager) load() (policy, error) {
	var p policy
	st, e := os.Lstat(m.file)
	if e != nil {
		return p, e
	}
	if !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 || st.Size() > 1<<20 || st.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return p, invalid
	}
	data, e := os.ReadFile(m.file)
	if e != nil {
		return p, e
	}
	// A recovery tool may be from a different build. Never drop fields from a
	// newer policy, reinterpret an unknown mode or follow a replacement link.
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if len(data) > 1<<20 || decoder.Decode(&p) != nil || decoder.Decode(&struct{}{}) != io.EOF || len(p.ID) != 24 || !p.compatible() {
		return p, invalid
	}
	return p, nil
}

func (p policy) compatible() bool {
	if _, err := hex.DecodeString(p.ID); err != nil {
		return false
	}
	if p.ObservingSince != 0 {
		return p.ObservingSince > 0 && len(p.Routes) == 0 && p.Options == (options{}) && p.Digest == ""
	}
	if len(p.Routes) == 0 || len(p.Routes) > 2 || p.Digest == "" || p.Runtime == "" {
		return false
	}
	seen := map[string]bool{}
	for _, r := range p.Routes {
		nodes := p.Options.nodes(r.Kind)
		switch r.Event {
		case "prepared", "test", "enable", "pause", "manual", "changed", "unverified", "switched", "rolled_back":
		default:
			return false
		}
		for i, n := range nodes {
			if n < 1 || n > 2000 || slices.Contains(nodes[:i], n) {
				return false
			}
		}
		if seen[r.Kind] || len(nodes) < 2 || len(nodes) > 4 || !slices.Contains(nodes, r.Current) ||
			(r.Previous != 0 && !slices.Contains(nodes, r.Previous)) || len(r.Scope) != 64 ||
			(r.Mode != "observe" && r.Mode != "auto" && r.Mode != "paused") {
			return false
		}
		seen[r.Kind] = true
	}
	return seen["youtube"] == (p.Options.YouTube != nil) && seen["ps5"] == (p.Options.PS5 != nil)
}
func atomicWrite(file string, data []byte) error {
	f, e := os.CreateTemp(path.Dir(file), ".routing-")
	if e != nil {
		return invalid
	}
	defer os.Remove(f.Name())
	_, e = f.Write(data)
	if f.Close() != nil || e != nil {
		return invalid
	}
	return os.Rename(f.Name(), file)
}
func (m manager) save(p policy) error { return atomicWrite(m.file, []byte(encode(p))) }

func (m manager) reload(s snapshot, payload []byte, saved map[string]string) (snapshot, error) {
	if m.put(s.active, "configs?force=true", map[string]string{"payload": string(payload)}) != nil {
		return snapshot{}, invalid
	}
	after, e := m.inspectPolicy()
	if e != nil || after.state != s.state {
		return snapshot{}, invalid
	}
	for name, old := range saved {
		g := after.live[name]
		if g.Now == old {
			continue
		}
		if g.Type != "Selector" || !contains(g.All, old) || !m.choose(after, name, old) {
			return snapshot{}, invalid
		}
	}
	return m.inspectPolicy()
}

func (m manager) restore(s snapshot, p policy) bool {
	// Only restore the exact original file; never overwrite a different profile.
	raw, e := m.read("/etc/openclash/" + path.Base(s.file))
	if e != nil || alias(m.salt, "runtime", string(raw)) != p.Runtime || p.Digest != s.digest || p.Process != s.pid {
		return false
	}
	after, e := m.reload(s, raw, p.Saved)
	return e == nil && after.ruleID() == p.Original && encode(after.selected()) == encode(p.Saved)
}

func (m manager) choose(s snapshot, name, node string) bool {
	// No user-supplied path fragments.
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\\r\n") {
		return false
	}
	return m.put(s.active, "proxies/"+url.PathEscape(name), map[string]string{"name": node}) == nil
}

func recoveryAllowed(c command) bool {
	if c.Node != 0 || c.Options != (options{}) || c.Verified || c.Suite != "" || c.Samples != nil {
		return false
	}
	switch c.Action {
	case "status":
		return c.Kind == "" && c.Revision == ""
	case "remove":
		return c.Kind == ""
	case "pause", "rollback":
		return c.Kind == "youtube" || c.Kind == "ps5"
	}
	return false
}

func (m manager) cli(recovery bool) {
	var c command
	decoder := json.NewDecoder(io.LimitReader(os.Stdin, 16384))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&c) != nil || decoder.Decode(&struct{}{}) != io.EOF || recovery && !recoveryAllowed(c) {
		fmt.Println(encode(blocked("input")))
		return
	}
	fmt.Println(encode(m.control(c, time.Now().Unix())))
}
