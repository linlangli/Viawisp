package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func udpSamples(ms int) [][]*int {
	a := make([][]*int, 3)
	for i := range a {
		for j := 0; j < 100; j++ {
			v := ms + j%2
			a[i] = append(a[i], &v)
		}
	}
	return a
}

func TestLocalThresholds(t *testing.T) {
	for _, tt := range []struct {
		old, new int
		ok       bool
	}{{100, 91, false}, {100, 90, true}, {50, 42, true}, {10, 20, false}} {
		if better(udpSamples(tt.new), udpSamples(tt.old)) != tt.ok {
			t.Fatal(tt)
		}
	}
	bad := udpSamples(30)
	bad[1][10] = nil
	if better(bad, udpSamples(100)) {
		t.Error("loss regression")
	}
	high := 500
	for i := 0; i < 100; i += 3 {
		bad[0][i] = &high
	}
	if better(bad, udpSamples(800)) {
		t.Error("unstable")
	}
	for _, ip := range []string{"127.0.0.1", "192.168.1.1", "169.254.1.2", "100.64.0.2", "::1", "224.0.0.1", "198.18.1.1"} {
		if publicIP(ip) {
			t.Error("private endpoint", ip)
		}
	}
}

func TestLocalEcho(t *testing.T) {
	conn, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	go func() {
		b := make([]byte, 64)
		for {
			n, to, e := conn.ReadFrom(b)
			if e != nil {
				return
			}
			conn.WriteTo(b[:n], to)
		}
	}()
	if _, e := echoRound(conn.LocalAddr().String(), func() bool { return false }); e == nil {
		t.Fatal("missing witness accepted")
	}
	a, e := echoRound(conn.LocalAddr().String(), func() bool { return true })
	if e != nil || len(a) != 100 {
		t.Fatal("invalid echo")
	}
	for _, ms := range a {
		if ms == nil || *ms < 1 {
			t.Fatal("lost loopback packet")
		}
	}
}

func TestRestrictedRecovery(t *testing.T) {
	for _, c := range []command{{Action: "prepare"}, {Action: "test", Kind: "ps5"}, {Action: "observe"},
		{Action: "enable", Kind: "youtube"}, {Action: "pause"}, {Action: "remove", Kind: "ps5"},
		{Action: "status", Revision: "x"}, {Action: "rollback", Kind: "ps5", Verified: true}} {
		if recoveryAllowed(c) {
			t.Fatal("unrestricted recovery", c.Action)
		}
	}
	for _, c := range []command{{Action: "status"}, {Action: "pause", Kind: "youtube"}, {Action: "rollback", Kind: "ps5"}, {Action: "remove"}} {
		if !recoveryAllowed(c) {
			t.Fatal("recovery denied", c.Action)
		}
	}
	// Neither a reachable controller nor an upload endpoint is required to pause.
	m := manager{device{fs: fstest.MapFS{}, salt: "salt"}, filepath.Join(t.TempDir(), "routing.json")}
	p := policy{ID: randomID(), Digest: "digest", Runtime: "runtime", Options: options{YouTube: &videoPlan{[]int{1, 2}, 2160, 1}},
		Routes: []routeState{{Kind: "youtube", Mode: "auto", Scope: strings.Repeat("c", 64), Current: 2, Previous: 1, Event: "enable"}}}
	if err := m.save(p); err != nil {
		t.Fatal(err)
	}
	// Policies that predate the passive marker have no ObservingSince field.
	if err := atomicWrite(m.file, []byte(strings.Replace(encode(p), `"ObservingSince":0,`, "", 1))); err != nil {
		t.Fatal(err)
	}
	c := command{Action: "pause", Kind: "youtube"}
	c.Revision = m.control(c, 40)["revision"].(string)
	if got := m.control(c, 41); got["status"] != "paused" {
		t.Fatal(got)
	}
	if got := m.control(c, 42); got["reason"] != "plan_changed" {
		t.Fatal("old confirmation accepted")
	}
	after, e := m.load()
	if e != nil || after.Generation != 1 || after.Routes[0].Mode != "paused" || after.Routes[0].Current != 2 {
		t.Fatal("unsafe disarm")
	}
	if m.control(command{Action: "remove"}, 43)["reason"] != "runtime" {
		t.Fatal("missing runtime accepted")
	}
	for _, raw := range []string{strings.Replace(encode(p), "{", "{\"Future\":true,", 1), strings.Replace(encode(p), "\"auto\"", "\"future\"", 1)} {
		if atomicWrite(m.file, []byte(raw)) != nil || m.control(c, 44)["reason"] != "storage" {
			t.Fatal("unknown schema accepted")
		}
	}
	legacy := policy{ID: randomID(), ObservingSince: 10}
	if m.save(legacy) != nil {
		t.Fatal("passive marker")
	}
	c = command{Action: "remove"}
	c.Revision = m.control(c, 45)["revision"].(string)
	if m.control(c, 46)["status"] != "removed" || m.control(command{Action: "status"}, 47)["status"] != "absent" {
		t.Fatal("passive recovery")
	}
}

func TestPolicyMihomo(t *testing.T) {
	core := os.Getenv("MIHOMO_CORE")
	if core == "" {
		t.Skip("set MIHOMO_CORE to an isolated test kernel")
	}
	dir := t.TempDir()
	socket, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := socket.Addr().String()
	socket.Close()
	// No external connections. Real policy selectors operate on two direct adapters.
	raw := `mode: rule
external-controller: "` + addr + `"
secret: private-controller
profile:
  store-selected: false
proxies:
- {name: A, type: direct, server: private.test, port: 1234}
- {name: B, type: direct, server: private.test, port: 4567}
proxy-groups:
- {name: Proxies, type: select, proxies: [A, B]}
rule-providers:
  youtube_domain:
    type: inline
    behavior: domain
    payload: ["+.youtube.com", "+.googlevideo.com"]
rules:
- RULE-SET,youtube_domain,Proxies
- MATCH,Proxies
`
	if os.WriteFile(filepath.Join(dir, "config.yaml"), []byte(raw), 0600) != nil {
		t.Fatal("config")
	}
	proc := exec.Command(core, "-d", dir)
	proc.Stderr = os.Stderr
	if err := proc.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { proc.Process.Kill(); proc.Wait() }()
	files := fstest.MapFS{
		"proc/meminfo":                   {Data: []byte("MemAvailable: 98304 kB")},
		"proc/net/route":                 {Data: []byte("eth0 00000000 010200C0 0003 0 0 0 00000000")},
		"proc/net/arp":                   {Data: []byte("192.0.2.1 0x1 0x2 00:00:5e:00:53:01 * eth0")},
		"proc/222/cmdline":               {Data: []byte("mihomo\x00-f\x00/etc/openclash/test.yaml\x00")},
		"etc/openclash/config/test.yaml": {Data: []byte(raw)},
		"etc/openclash/test.yaml":        {Data: []byte(raw)},
	}
	d := device{files, func(key string) string {
		if key == "enable" {
			return "1"
		}
		return "/etc/openclash/config/test.yaml"
	}, "salt", client(time.Second * 4), fmt.Sprintf("%x", sha256.Sum256([]byte("/etc/openclash/test.yaml")))}
	m := manager{d, filepath.Join(dir, "routing.json")}
	var s snapshot
	for i := 0; i < 50; i++ {
		time.Sleep(100 * time.Millisecond)
		s, err = m.inspectPolicy()
		if err == nil {
			break
		}
	}
	if err != nil {
		t.Fatal("unavailable test kernel")
	}
	first := s
	now := time.Now().Unix()
	w := window{Started: now - 300, Finished: now, Runtime: s.runtime, Network: s.network, Digest: s.digest, Snapshots: 21}
	options := options{YouTube: &videoPlan{[]int{1, 2}, 2160, 2}, PS5: &gamePlan{[]int{1, 2}, "192.168.88.90", "example", "na", "8.8.8.8", 32111, "9.9.9.9", 33221}}
	run := func(c command, expected string) result {
		t.Helper()
		x := m.control(c, now)
		if x["status"] == "ready" {
			c.Revision = x["revision"].(string)
			x = m.control(c, now)
		}
		if x["status"] != expected {
			t.Fatalf("action %s: %v", c.Action, x)
		}
		return x
	}
	prep := command{Action: "prepare", Options: options}
	if m.control(prep, now)["reason"] != "game_lock" {
		t.Fatal("missing idle window accepted")
	}
	m.remember(&w)
	old := m.control(prep, now)
	if old["status"] != "ready" {
		t.Fatalf("%v", old)
	}
	if !m.choose(s, "Proxies", "B") {
		t.Fatal("preexisting selection")
	}
	stale := prep
	stale.Revision = old["revision"].(string)
	if m.control(stale, now)["reason"] != "plan_changed" {
		t.Fatal("stale preview")
	}
	run(prep, "prepared")
	fixed, e := m.load()
	if e != nil || fixed.route("ps5").Mode != "paused" || fixed.route("youtube").Mode != "paused" {
		t.Fatal("prepare must not schedule probes")
	}
	m.remember(&w)
	s, err = m.inspectPolicy()
	if err != nil || s.live["Proxies"].Now != "B" || s.live[videoGroup].Now != "A" || s.live[gameGroup].Now != "A" {
		t.Fatal("selection not preserved")
	}
	run(command{Action: "test", Kind: "ps5"}, "probing")
	testingPolicy, e := m.load()
	if e != nil || testingPolicy.route("ps5").Mode != "observe" || testingPolicy.route("youtube").Mode != "paused" {
		t.Fatal("measurement must not enable switching")
	}
	run(command{Action: "pause", Kind: "ps5"}, "paused")
	run(command{Action: "enable", Kind: "youtube"}, "auto")
	run(command{Action: "enable", Kind: "ps5"}, "blocked")
	run(command{Action: "enable", Kind: "ps5", Verified: true}, "auto")
	p, _ := m.load()
	lock := m.lock()
	if lock == nil || m.control(command{Action: "pause", Kind: "youtube"}, now)["reason"] != "locked" {
		t.Fatal("lock not exclusive")
	}
	lock.Close()
	video := p.route("youtube")
	good := playback{Startup: 1700, Quality: 95, Played: 45000, Duration: 45000, Buffer: 20300, MediaKbps: 32000}
	bad := good
	bad.Waiting = 1450
	bad.Stalls = 2
	trial := command{Action: "test", Kind: "youtube", Suite: strings.Repeat("c", 24)}
	run(trial, "testing")
	if !m.testRunning("youtube", now) || m.testRunning("ps5", now) {
		t.Fatal("wrong measurement state")
	}
	if !m.testing(now) {
		t.Fatal("missing media lease")
	}
	run(command{Action: "remove"}, "blocked")
	trial.Action = "cancel"
	trial.Revision = alias(m.salt, "playback", encode(p)+trial.Suite)[:24]
	run(trial, "blocked")
	if m.testing(now) {
		t.Fatal("lease was not released")
	}
	measurements := batch{At: now - 10, Samples: []sampleSet{{Node: 1, Video: []playback{good, bad}}, {Node: 2, Video: []playback{good, good}}}}
	prior := measurements
	prior.At = now - 700
	if atomicWrite(m.scratch(video.Scope), []byte(encode(videoEvidence{batch: measurements, Prior: prior}))) != nil {
		t.Fatal("scratch")
	}
	m.attach(&w, new(int64))
	body, _ := json.Marshal(w)
	if !strings.Contains(string(body), `"media_kbps":32000`) || len(w.Scenes) != 2 || w.Scenes[0].Guard != "idle" || strings.Contains(string(body), "192.168") || strings.Contains(string(body), "private") || strings.Contains(string(body), "8.8.8.8") {
		t.Fatal("bad window", string(body))
	}
	choice := advice{video.Scope, 2, 1, now - 10}
	m.decide(&w, []advice{{video.Scope, 3, 1, now - 10}}, now)
	m.decide(&w, []advice{choice}, now+60)
	s, _ = m.inspectPolicy()
	if s.live[videoGroup].Now != "A" {
		t.Fatal("accepted stale or invalid advice")
	}
	m.decide(&w, []advice{choice}, now)
	s, _ = m.inspectPolicy()
	if s.live[videoGroup].Now != "B" || s.live[gameGroup].Now != "A" || s.live["Proxies"].Now != "B" {
		t.Fatal("video switch failed")
	}
	p, _ = m.load()
	if m.switchTo(s, &p, p.route("youtube"), 1, now+10, false)["status"] != "blocked" {
		t.Fatal("ignored cooldown")
	}
	w.clients = map[string]bool{options.PS5.Device: true}
	m.remember(&w)
	run(command{Action: "rollback", Kind: "youtube"}, "blocked")
	w.clients = nil
	m.remember(&w)
	run(command{Action: "rollback", Kind: "youtube"}, "rolled_back")
	ps := p.route("ps5")
	g := batch{At: now - 20, Samples: []sampleSet{{Node: 1, UDP: udpSamples(90)}, {Node: 2, UDP: udpSamples(65)}}}
	atomicWrite(m.scratch(ps.Scope), []byte(encode(g)))
	w.Scenes = nil
	m.attach(&w, new(int64))
	m.decide(&w, []advice{{ps.Scope, 2, 1, now - 20}}, now)
	s, _ = m.inspectPolicy()
	if s.live[videoGroup].Now != "A" || s.live[gameGroup].Now != "B" {
		t.Fatal("game switch failed")
	}
	if !m.choose(s, gameGroup, "A") {
		t.Fatal("manual override")
	}
	w.Scenes = nil
	m.attach(&w, new(int64))
	if w.Scenes[1].Mode != "paused" || w.Scenes[1].Guard != "manual" {
		t.Fatal("manual override lost")
	}
	run(command{Action: "remove"}, "removed")
	s, _ = m.inspectPolicy()
	if s.live["Proxies"].Now != "B" || s.ruleID() != first.ruleID() || s.live[videoGroup].Now != "" || s.live[gameGroup].Now != "" {
		t.Fatal("rollback not verified")
	}
	run(prep, "prepared")
	m.remember(&w)
	run(command{Action: "enable", Kind: "youtube"}, "auto")
	s, _ = m.inspectPolicy()
	if _, e := m.reload(s, []byte(raw), s.selected()); e != nil {
		t.Fatal("external reload")
	}
	w.Scenes = nil
	m.attach(&w, new(int64))
	if w.Scenes[0].Guard != "changed" || w.Scenes[0].Mode != "paused" {
		t.Fatal("not disarmed after external reload")
	}
	if !run(command{Action: "remove"}, "removed")["already_detached"].(bool) {
		t.Fatal("overwrote an external reload")
	}
}
