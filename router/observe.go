// The controller's responses and config are private. Only window is serialized.
package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"strings"
	"time"
)

type point struct {
	Group    int   `json:"group"`
	Node     int   `json:"node"`
	At       int64 `json:"at"`
	MS       int   `json:"ms"`
	Selected bool  `json:"selected"`
}

type route struct {
	Device   string `json:"device"`
	Topic    string `json:"topic"`
	Protocol string `json:"protocol"`
	Exit     int    `json:"exit"`
}

type traffic struct {
	route
	Observations int   `json:"observations"`
	Download     int64 `json:"download"`
	Upload       int64 `json:"upload"`
}

type window struct {
	Download       *downloadSample `json:"download,omitempty"`
	VideoChecks    []videoCheck    `json:"video_checks,omitempty"`
	Choices        map[string]int  `json:"choices,omitempty"`
	Generation     int64           `json:"generation,omitempty"`
	ObservingSince int64           `json:"observing_since,omitempty"`
	Scenes         []report        `json:"scenes,omitempty"`
	busy           bool
	clients        map[string]bool
	Digest         string    `json:"digest"`
	Runtime        string    `json:"runtime"`
	Network        string    `json:"network"`
	Started        int64     `json:"started"`
	Finished       int64     `json:"finished"`
	Snapshots      int       `json:"snapshots"`
	Available      int       `json:"available_kib"`
	RSS            int       `json:"rss_kib"`
	Incomplete     bool      `json:"incomplete"`
	Points         []point   `json:"points"`
	Traffic        []traffic `json:"traffic"`
}

func alias(salt, kind, value string) string {
	h := hmac.New(sha256.New, []byte(salt))
	h.Write([]byte(kind + "\x00" + value))
	return hex.EncodeToString(h.Sum(nil))
}

type node struct {
	Name, Type, Server, Port string
	Dialer                   string `yaml:"dialer-proxy"`
}
type group struct {
	Name, Type, URL string
	Proxies         []string
}
type profile struct {
	Proxies    []node
	Groups     []group        `yaml:"proxy-groups"`
	Providers  map[string]any `yaml:"proxy-providers"`
	Controller string         `yaml:"external-controller"`
	Secret     string
}

func align(source, runtime profile) (map[string]int, error) {
	indices := make(map[string]int)
	if len(source.Proxies) == 0 || len(source.Proxies) > 2000 || len(source.Groups) > 256 ||
		len(runtime.Proxies) != len(source.Proxies) || len(runtime.Providers)+len(source.Providers) > 0 {
		return nil, invalid
	}
	for i, n := range source.Proxies {
		if n.Name == "" || n.Type == "" || n.Server == "" || n.Port == "" || n.Dialer != "" || indices[n.Name] != 0 {
			return nil, invalid
		}
		indices[n.Name] = i + 1
	}
	seen := make(map[string]bool)
	for _, n := range runtime.Proxies {
		i := indices[n.Name]
		if i == 0 || seen[n.Name] || source.Proxies[i-1] != n {
			return nil, invalid
		}
		seen[n.Name] = true
	}
	return indices, nil
}

type sample struct {
	Time  time.Time
	Delay *int
}
type proxy struct {
	Type    string
	UDP     bool
	Alive   *bool
	TestURL string
	All     []string
	Now     string
	Extra   map[string]struct{ History []sample }
}

func (w *window) delays(source, runtime []group, indices map[string]int, live map[string]proxy) error {
	for name := range indices {
		if _, ok := live[name]; !ok {
			return invalid
		}
	}
	active := make(map[string]group)
	for _, g := range runtime {
		active[g.Name] = g
	}
	for i, g := range source {
		if g.Type != "url-test" {
			continue
		}
		actual, p := active[g.Name], live[g.Name]
		if actual.Type != "url-test" || g.URL == "" || actual.URL != g.URL || p.TestURL != g.URL {
			w.Incomplete = true
			continue
		}
		members := make(map[string]bool)
		for _, name := range p.All {
			members[name] = true
		}
		for _, name := range g.Proxies {
			index := indices[name]
			if index == 0 || !members[name] {
				continue
			}
			delete(members, name)
			var latest point
			for _, s := range live[name].Extra[g.URL].History {
				at := s.Time.Unix()
				if at > latest.At && at <= w.Finished && w.Finished-at <= 600 && s.Delay != nil && *s.Delay >= 0 && *s.Delay <= 120000 {
					latest = point{i + 1, index, at, *s.Delay, p.Now == name}
				}
			}
			if latest.At > 0 {
				if len(w.Points) >= 2048 {
					w.Incomplete = true
					return nil
				}
				w.Points = append(w.Points, latest)
			}
		}
	}
	return nil
}

type connection struct {
	ID, RulePayload string
	Metadata        struct {
		SourceIP, Host, Network, InboundName, InboundPort, DestinationIP, DestinationPort string
		SourcePort                                                                        json.RawMessage
	}
	Chains           []string
	Download, Upload *int64
}
type counter struct {
	route
	down, up int64
}
type observer struct {
	salt     string
	indices  map[string]int
	devices  map[string]string
	bins     map[route]int
	previous map[string]counter
}

func topic(host, rule string) string {
	host = "." + strings.TrimSuffix(strings.ToLower(host), ".")
	for _, domain := range []string{".youtube.com", ".googlevideo.com", ".youtu.be", ".youtube-nocookie.com"} {
		if strings.HasSuffix(host, domain) {
			return "youtube"
		}
	}
	if rule == "youtube_domain" {
		return "youtube"
	}
	for _, domain := range []string{".playstation.com", ".playstation.net", ".sonyentertainmentnetwork.com"} {
		if strings.HasSuffix(host, domain) {
			return "psn"
		}
	}
	switch rule {
	case "game_cn", "game", "games":
		return "game"
	}
	return "other"
}

var invalid = errors.New("unverified observation")

func (o *observer) snapshot(w *window, rows []connection) (bool, error) {
	if rows == nil || len(rows) > 512 {
		return false, invalid
	}
	current := make(map[string]counter)
	busy := false
	for _, row := range rows {
		_, duplicate := current[row.ID]
		if row.ID == "" || duplicate || row.Chains == nil || row.Download == nil || row.Upload == nil || *row.Download < 0 || *row.Upload < 0 {
			return false, invalid
		}
		m := row.Metadata
		if isProbe(m.InboundName) {
			continue
		}
		if w.clients == nil {
			w.clients = make(map[string]bool)
		}
		if m.Network == "udp" {
			w.clients[m.SourceIP] = true
		}
		key := route{"unknown", topic(m.Host, row.RulePayload), "unknown", -1}
		if ip := net.ParseIP(m.SourceIP); ip != nil && !ip.IsUnspecified() {
			addr := ip.String()
			if o.devices[addr] == "" {
				if len(o.devices) >= 64 {
					return false, invalid
				}
				o.devices[addr] = alias(o.salt, "device", addr)[:16]
			}
			key.Device = o.devices[addr]
		} else {
			w.Incomplete = true
		}
		if m.Network == "udp" || m.Network == "tcp" {
			key.Protocol = m.Network
		}
		for _, name := range row.Chains {
			if n := o.indices[name]; n > 0 {
				key.Exit = n
				break
			}
			if name == "DIRECT" {
				key.Exit = 0
			}
		}
		if contains(row.Chains, gameGroup) {
			key.Topic = "game"
		}
		if key.Topic == "game" || key.Topic == "psn" {
			w.busy = true
			busy = true
		}
		index, ok := o.bins[key]
		if !ok {
			index = len(w.Traffic)
			if index >= 128 {
				return false, invalid
			}
			w.Traffic = append(w.Traffic, traffic{route: key})
			o.bins[key] = index
		}
		bin := &w.Traffic[index]
		bin.Observations++
		down, up := *row.Download, *row.Upload
		if old, ok := o.previous[row.ID]; ok && old.route == key && down >= old.down && up >= old.up {
			bin.Download += down - old.down
			bin.Upload += up - old.up
		}
		current[row.ID] = counter{key, down, up}
	}
	o.previous = current
	w.Snapshots++
	return busy, nil
}

// Resolve only public service groups and verified members in this snapshot.
// Do not confuse a fallback list's first member with the live choice.
func serviceChoices(active []group, live map[string]proxy, indices map[string]int) map[string]int {
	groups := map[string]group{}
	for _, g := range active {
		groups[g.Name] = g
	}
	result := map[string]int{}
	for kind, b := range sceneBindings {
		name := b.Public
		for depth := 0; depth < 8; depth++ {
			g, ok := groups[name]
			if !ok {
				break
			}
			current := live[name]
			next := current.Now
			if next == "" || !contains(g.Proxies, next) || !contains(current.All, next) {
				break
			}
			if _, present := live[next]; present && indices[next] > 0 {
				result[kind] = indices[next]
				break
			}
			name = next
		}
	}
	return result
}
