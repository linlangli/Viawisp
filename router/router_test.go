package main

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"
)

const fixture = `proxies:
- {name: private-node, type: ss, server: private.test, port: 443, password: private-key}
- {name: private-second, type: ss, server: private.test, port: 8443, password: private-key}
proxy-groups:
- {name: auto, type: url-test, url: "https://probe.test", proxies: [private-node]}
`

func TestController(t *testing.T) {
	var count atomic.Int64
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.Header.Get("Authorization") != "Bearer private-controller" {
			t.Error("bad authorization")
		}
		switch r.URL.Path {
		case "/proxies/private-node/delay":
			if r.URL.Query().Get("url") != "https://www.youtube.com/generate_204" {
				t.Error("unexpected target")
			}
			fmt.Fprint(w, `{"delay":76}`)
		case "/configs":
			fmt.Fprint(w, `{"mode":"rule"}`)
		case "/connections":
			fmt.Fprintf(w, `{"connections":[{"id":"private-id","metadata":{"network":"udp","sourceIP":"192.0.2.12","host":"media.googlevideo.com"},"chains":["private-node","auto"],"download":%d,"upload":12}]}`, count.Add(25))
		case "/proxies":
			fmt.Fprintf(w, `{"proxies":{"private-second":{},"auto":{"testUrl":"https://probe.test","now":"private-node","all":["private-node"]},"private-node":{"history":[{"delay":1}],"extra":{"https://probe.test":{"history":[{"time":"%s","delay":34}]}}}}}`, time.Now().UTC().Format(time.RFC3339))
		default:
			t.Error("unexpected request")
			http.NotFound(w, r)
		}
	})
	api := httptest.NewServer(handler)
	defer api.Close()
	files := fstest.MapFS{}
	for name, contents := range map[string]string{
		"proc/meminfo":                   "MemAvailable: 65536 kB",
		"proc/self/status":               "VmRSS: 11000 kB",
		"proc/net/route":                 "eth0 00000000 010200C0 0003 0 0 0 00000000",
		"proc/net/arp":                   "192.0.2.1 0x1 0x2 00:00:5e:00:53:01 * eth0",
		"proc/111/cmdline":               "mihomo\x00-f\x00/etc/openclash/test.yaml\x00",
		"etc/openclash/config/test.yaml": fixture,
		"etc/openclash/test.yaml":        fixture + "external-controller: " + api.Listener.Addr().String() + "\nsecret: private-controller\n",
	} {
		files[name] = &fstest.MapFile{Data: []byte(contents)}
	}
	cfg := func(key string) string {
		if key == "enable" {
			return "1"
		}
		return "/etc/openclash/config/test.yaml"
	}
	d := device{files, cfg, "private-salt", client(time.Second), fmt.Sprintf("%x", sha256.Sum256([]byte("/etc/openclash/test.yaml")))}
	other := d
	other.pathDigest = strings.Repeat("a", 64)
	if _, err := other.collect(0); err == nil || count.Load() != 0 {
		t.Fatal("read connections of an unrelated profile")
	}
	w, err := d.collect(50 * time.Millisecond)
	if err != nil || w.Snapshots != 2 || w.Network == "unknown" || w.RSS != 11000 || len(w.Traffic) != 1 ||
		w.Traffic[0].Topic != "youtube" || w.Traffic[0].Exit != 1 || w.Traffic[0].Download != 25 ||
		len(w.Points) != 1 || w.Points[0].MS != 34 || !w.Points[0].Selected || w.Incomplete {
		t.Fatalf("unexpected window %+v %v", w, err)
	}
	before := count.Load()
	lat, problem := d.observe(time.Millisecond, collection{Mode: "latency"}, nil)
	if problem != nil || lat.Incomplete || len(lat.Traffic) > 0 || len(lat.Points) != 1 || count.Load() != before {
		t.Fatal("latency-only collection touched connection data", problem)
	}
	data, _ := json.Marshal(w)
	for _, secret := range []string{"private", "192.0.2", "googlevideo", "probe.test", "00:00:5e"} {
		if strings.Contains(string(data), secret) {
			t.Error("raw field exported")
		}
	}
	if target := os.Getenv("VIAWISP_TEST_WINDOW"); target != "" {
		sample, _ := json.Marshal(map[string]any{"source": fixture, "window": w})
		if os.WriteFile(target, sample, 0600) != nil {
			t.Fatal("test artifact")
		}
	}
	// This controller rejects every PUT. Observing must not create listeners,
	// change selectors, ask for UDP targets, or start probing.
	m := manager{d, filepath.Join(t.TempDir(), "routing.json")}
	var since int64
	sample := *w
	m.attach(&sample, &since)
	if since != 0 || sample.ObservingSince != 0 {
		t.Fatal("startup counted")
	}
	sample.Started = sample.Finished - 300
	sample.Snapshots = 21
	m.attach(&sample, &since)
	if since != sample.Started || sample.ObservingSince != since || len(sample.Scenes) != 0 {
		t.Fatal("standard observation missing")
	}
	sample.Started += 300
	sample.Finished += 300
	sample.ObservingSince = 0
	m.attach(&sample, &since)
	if sample.ObservingSince != since || since == sample.Started {
		t.Fatal("lost observation start")
	}
	if m.control(command{Action: "observe"}, w.Started)["reason"] != "standard_collection" ||
		m.control(command{Action: "status"}, w.Started)["status"] != "absent" {
		t.Fatal("created a temporary policy")
	}
	// An old on-disk observation remains readable during a reversible upgrade.
	if err := m.save(policy{ID: randomID(), ObservingSince: w.Started}); err != nil {
		t.Fatal(err)
	}
	old, err := os.ReadFile(m.file)
	if err != nil || m.control(command{Action: "status"}, w.Started)["marker_sha256"] != fmt.Sprintf("%x", sha256.Sum256(old)) {
		t.Fatal("legacy marker")
	}
	m.attach(w, &since)
	if len(w.Scenes) != 0 || w.ObservingSince != w.Started || since != 0 {
		t.Fatal("unexpected routing")
	}
	for _, op := range []string{"prepare", "enable", "test", "rollback"} {
		if m.control(command{Action: op}, w.Finished)["reason"] != "passive_only" {
			t.Fatal("allowed", op)
		}
	}
	stop := command{Action: "remove"}
	stop.Revision = m.control(stop, w.Finished)["revision"].(string)
	if m.control(stop, w.Finished)["status"] != "removed" {
		t.Fatal("failed to end observation")
	}
	files["etc/openclash/config/test.yaml"].Data = []byte(strings.Replace(fixture, "443", "444", 1))
	if _, err = d.collect(0); err == nil {
		t.Error("accepted different runtime")
	}
	files["proc/meminfo"].Data = []byte("MemAvailable: 15000 kB")
	if _, err = d.collect(0); err == nil {
		t.Error("ignored memory guard")
	}
	files["etc/openclash/config/test.yaml"].Data = []byte(fixture)
	files["etc/openclash/test.yaml"].Data = []byte(strings.Replace(string(files["etc/openclash/test.yaml"].Data),
		"proxy-groups:", "proxy-groups:\n- {name: YouTube, type: fallback, proxies: [private-node]}", 1))
	state, _, _, err := d.config(true)
	if err != nil {
		t.Fatal(err)
	}
	w.Snapshots = 20
	w.Runtime = state.runtime
	plan := probePlan{w.Digest, w.Runtime, w.Network, w.Finished, w.Generation, []int{1, 2}}
	active := func() bool { return true }
	d.checkVideo(w, plan, active)
	if len(w.VideoChecks) != 0 {
		t.Fatal("low memory probe")
	}
	files["proc/meminfo"].Data = []byte("MemAvailable: 65536 kB")
	w.busy = true
	d.checkVideo(w, plan, active)
	if len(w.VideoChecks) != 0 {
		t.Fatal("busy probe")
	}
	w.busy = false
	d.checkVideo(w, plan, active)
	if len(w.VideoChecks) != 1 || w.VideoChecks[0].MS != 76 {
		t.Fatal("probe membership", w.VideoChecks)
	}

}

func TestRoutes(t *testing.T) {
	if topic("notyoutube.com", "") != "other" || topic("PSN.playstation.net.", "") != "psn" || topic("", "game") != "game" {
		t.Error("topic")
	}
	p := node{Name: "A", Type: "ss", Server: "example.test", Port: "80"}
	a, b := profile{Proxies: []node{p}}, profile{Proxies: []node{p, p}}
	if _, err := align(b, b); err == nil {
		t.Fatal("duplicate names")
	}
	b.Proxies = []node{p}
	b.Proxies[0].Dialer = "A"
	if _, err := align(a, b); err == nil {
		t.Fatal("chained proxy")
	}
	obs := observer{"salt", map[string]int{"A": 1}, map[string]string{}, map[route]int{}, nil}
	w := &window{}
	var row connection
	json.Unmarshal([]byte(`{"id":"x","metadata":{"sourceIP":"192.0.2.5","host":"playstation.net","network":"udp"},"chains":["A"],"download":100,"upload":10}`), &row)
	if busy, err := obs.snapshot(w, []connection{row}); !busy || err != nil {
		t.Fatal("missing PSN activity")
	}
	*row.Download = 120
	row.Chains = []string{"DIRECT"}
	obs.snapshot(w, []connection{row})
	*row.Download = 1
	obs.snapshot(w, []connection{row})
	if len(w.Traffic) != 2 || w.Traffic[1].Download != 0 || w.Traffic[1].Exit != 0 {
		t.Fatal("crossed route or reset")
	}
	if _, err := obs.snapshot(w, []connection{row, row}); err == nil {
		t.Fatal("duplicate id")
	}
}

func TestDelivery(t *testing.T) {
	var status atomic.Int64
	status.Store(503)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/api/v2/router-windows" || r.Header.Get("Authorization") != "Bearer test" {
			t.Error("request mismatch")
		}
		var win window
		json.NewDecoder(r.Body).Decode(&win)
		code := int(status.Load())
		if code == 307 {
			w.Header().Set("Location", "/trap")
		}
		w.WriteHeader(code)
		json.NewEncoder(w).Encode(map[string]any{"accepted": win.Finished})
	}))
	defer server.Close()
	httpClient := client(time.Second)
	httpClient.Transport = server.Client().Transport
	m := &monitor{}
	cloud := uploader{settings{Origin: server.URL, Token: "test"}, httpClient, nil, m}
	for i := int64(1); i <= 14; i++ {
		cloud.submit(&window{Finished: i * 300})
	}
	if len(cloud.queue) != 12 {
		t.Fatal("unbounded spool")
	}
	status.Store(307)
	cloud.submit(&window{Finished: 4500})
	if len(cloud.queue) != 12 {
		t.Fatal("followed redirect")
	}
	status.Store(200)
	cloud.submit(&window{Finished: 4800})
	if len(cloud.queue) != 9 || m.status.Recovered != 2 || m.status.Queued != 9 || m.status.Dropped != 4 || m.status.LastAck != 4800 {
		t.Fatal("did not catch up")
	}
	status.Store(401)
	if cloud.submit(&window{Finished: 5100}) || len(cloud.queue) > 0 {
		t.Fatal("revocation ignored")
	}
}

// Called by test/basic_mode.py on two isolated Mihomo instances with inverted proxy latencies.
func TestMihomo(t *testing.T) {
	addr := os.Getenv("VIAWISP_TEST_ADDR")
	if addr == "" {
		t.Skip("needs the local basic mode test fixture")
	}
	if !strings.HasPrefix(addr, "127.0.0.1:") {
		t.Fatal("expected loopback")
	}
	raw := os.Getenv("VIAWISP_TEST_CONFIG")
	var active map[string]any
	if json.Unmarshal([]byte(raw), &active) != nil {
		t.Fatal("invalid fixture")
	}
	active["external-controller"] = addr
	runtime, _ := json.Marshal(active)
	files := fstest.MapFS{
		"proc/meminfo":                   {Data: []byte("MemAvailable: 98304 kB")},
		"proc/222/cmdline":               {Data: []byte("mihomo\x00-f\x00/etc/openclash/test.yaml\x00")},
		"etc/openclash/config/test.yaml": {Data: []byte(raw)},
		"etc/openclash/test.yaml":        {Data: runtime},
	}
	d := device{files, func(key string) string {
		if key == "enable" {
			return "1"
		}
		return "/etc/openclash/config/test.yaml"
	}, "salt", client(time.Second), fmt.Sprintf("%x", sha256.Sum256([]byte("/etc/openclash/test.yaml")))}
	w, err := d.collect(50 * time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	if w.Incomplete || len(w.Points) != 2 || w.Snapshots != 2 {
		t.Fatalf("missing metrics %+v", w)
	}
	expected := os.Getenv("VIAWISP_TEST_EXPECTED")
	for _, p := range w.Points {
		if p.MS < 1 || p.Selected != (string("AB"[p.Node-1]) == expected) {
			t.Fatalf("wrong reading %+v", p)
		}
	}
}

// The package test delegates only the Linux process launch to a native test binary.
// It exercises the production uploader and verifies the isolated service's TLS certificate.
func TestCloud(t *testing.T) {
	folder := os.Getenv("VIAWISP_TEST_CLOUD")
	if folder == "" {
		t.Skip("needs the temporary HTTPS service")
	}
	read := func(name string) []byte {
		b, err := os.ReadFile(filepath.Join(folder, name))
		if err != nil {
			t.Fatal("missing fixture")
		}
		return b
	}
	var cfg settings
	var captured struct{ Window window }
	if json.Unmarshal(read("config.json"), &cfg) != nil || json.Unmarshal(read("window.json"), &captured) != nil ||
		!regexp.MustCompile("^https://127[.]0[.]0[.]1:[0-9]+$").MatchString(cfg.Origin) {
		t.Fatal("invalid local fixture")
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(read("test.pem")) {
		t.Fatal("fixture certificate")
	}
	cl := client(time.Second * 3)
	cl.Transport.(*http.Transport).TLSClientConfig = &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}
	m := &monitor{status: heartbeat{Protocol: 1, Error: "none"}}
	m.poll(cfg, cl)
	if os.Getenv("VIAWISP_ACK") == "1" {
		if m.desired.Mode != "latency" || m.desired.Seconds != 360 || m.desired.Generation != 1 {
			t.Fatal("cloud policy mismatch")
		}
		m.status.Applied = &m.desired.Generation
		m.poll(cfg, cl)
		return
	}
	if m.desired.Mode != "standard" || m.desired.Protocol != 1 {
		t.Fatal("cloud heartbeat failed")
	}
	m.status.Applied = &m.desired.Generation
	m.poll(cfg, cl)
	up := uploader{cfg, cl, nil, m}
	if os.Getenv("VIAWISP_ACK") == "standard" {
		if m.desired.Generation != 2 {
			t.Fatal("expected resumed generation")
		}
		w := captured.Window
		w.Finished = time.Now().Unix()
		w.Started = w.Finished - 300
		w.Snapshots = 21
		w.Generation = m.desired.Generation
		w.Points[0].At = w.Finished - 1
		manager := manager{device{salt: "test"}, filepath.Join(t.TempDir(), "routing.json")}
		manager.attach(&w, new(int64))
		if !up.submit(&w) || len(up.queue) != 0 || w.ObservingSince != w.Started {
			t.Fatal("no passive report")
		}
		return
	}
	now := time.Now().Unix()
	for _, age := range []int64{600, 300, 0} {
		w := captured.Window
		w.Started = now - age - 1
		w.Finished = now - age
		w.Points[0].At = w.Finished
		if age < 600 {
			trial := report{Kind: "ps5", Nodes: []int{1, 2}, Scope: strings.Repeat("b", 64), Current: 1, Mode: "auto", Guard: "idle",
				batch: batch{At: w.Finished - 10, Samples: []sampleSet{{Node: 1, UDP: udpSamples(90)}, {Node: 2, UDP: udpSamples(70)}}}}
			w.Scenes = []report{trial}
		}
		ok, choices := up.deliver(&w)
		if age == 0 && (len(choices) != 1 || choices[0].Node != 2 || !w.Scenes[0].permits(choices[0].Node)) {
			t.Fatal("invalid scene receipt")
		}
		if !ok || len(up.queue) != 0 {
			t.Fatal("no upload acknowledgement")
		}
	}
}

func TestPulseAndChoices(t *testing.T) {
	oldBuild := runningBuild
	t.Cleanup(func() { runningBuild = oldBuild })
	build := "arm64/0.1.0-beta.7/" + strings.Repeat("a", 64)
	runningBuild = func() string { return build }
	body := `{"protocol":1,"generation":2,"seconds":360,"mode":"latency","report_choices":true}`
	code := 200
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Viawisp-Build") != build || r.Header.Get("X-Viawisp-Download") != "1" {
			t.Error("missing collector metadata")
		}
		if r.URL.Path != "/api/v2/router-heartbeat" || r.Header.Get("Authorization") != "Bearer test" {
			t.Error("identity")
		}
		w.WriteHeader(code)
		fmt.Fprint(w, body)
	}))
	defer server.Close()
	m := &monitor{status: heartbeat{Protocol: 1, Error: "none"}}
	cfg := settings{Origin: server.URL, Token: "test"}
	cl := server.Client()
	m.poll(cfg, cl)
	want := m.desired
	if want.Mode != "latency" || want.Generation != 2 || !want.ReportChoices {
		t.Fatal("invalid policy")
	}
	body = `{"protocol":1,"generation":3,"seconds":1,"mode":"command"}`
	m.poll(cfg, cl)
	if m.desired != want || m.status.Error != "ack" {
		t.Fatal("unknown policy accepted")
	}
	code = 503
	m.poll(cfg, cl)
	if m.desired != want || m.status.Failures != 2 {
		t.Fatal("offline settings lost")
	}
	code = 401
	m.poll(cfg, cl)
	if !m.revoked {
		t.Fatal("revocation ignored")
	}
	groups := []group{{Name: "YouTube", Proxies: []string{"A", "B"}}, {Name: "PS5", Proxies: []string{"PS5"}}}
	live := map[string]proxy{"A": {}, "B": {}, "YouTube": {Now: "B", All: []string{"A", "B"}}, "PS5": {Now: "PS5", All: []string{"PS5"}}}
	choices := serviceChoices(groups, live, map[string]int{"A": 1, "B": 2})
	if len(choices) != 1 || choices["youtube"] != 2 {
		t.Fatal("wrong live choice")
	}
}
