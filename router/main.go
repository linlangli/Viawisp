// Viawisp OpenWrt collector. No inbound listener, cloud commands or persistent sample spool.
package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"runtime"
	"runtime/debug"
	"time"
)

const configPath = "/etc/viawisp-collector/config.json"

type settings struct {
	Origin     string `json:"origin"`
	Token      string `json:"token"`
	Salt       string `json:"salt"`
	PathDigest string `json:"path_digest"`
}

func load() (settings, error) {
	var cfg settings
	info, err := os.Lstat(configPath)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 4096 {
		return cfg, invalid
	}
	data, err := os.ReadFile(configPath)
	if err != nil || json.Unmarshal(data, &cfg) != nil {
		return cfg, invalid
	}
	u, err := url.Parse(cfg.Origin)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || cfg.Origin != "https://"+u.Host ||
		!regexp.MustCompile("^[A-Za-z0-9_-]{43}$").MatchString(cfg.Token) ||
		!regexp.MustCompile("^[a-f0-9]{64}$").MatchString(cfg.Salt) ||
		!regexp.MustCompile("^[a-f0-9]{64}$").MatchString(cfg.PathDigest) {
		return cfg, invalid
	}
	return cfg, nil
}

func client(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout, Transport: &http.Transport{Proxy: nil, MaxIdleConns: 2,
		IdleConnTimeout: 20 * time.Second, DisableCompression: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

type pending struct {
	at   int64
	data []byte
}

type uploader struct {
	settings
	client  *http.Client
	queue   []pending
	monitor *monitor
}

// Send the latest first. Cap recovery traffic so a slow server cannot stall the next window indefinitely.
func (u *uploader) submit(w *window) bool {
	ok, _ := u.deliver(w)
	return ok
}
func (u *uploader) deliver(w *window) (bool, []advice) {
	var fresh []advice
	data, err := json.Marshal(w)
	if err != nil {
		return true, fresh
	}
	// A missing or empty receipt must not reuse earlier probe candidates.
	if u.monitor != nil {
		u.monitor.video = probePlan{}
	}
	u.queue = append(u.queue, pending{w.Finished, data})
	return u.flush(w.Finished)
}
func (u *uploader) flush(latest int64) (bool, []advice) {
	var fresh []advice
	defer func() { u.monitor.report(func(h *heartbeat) { h.Queued = len(u.queue) }) }()
	now := latest
	if now == 0 {
		now = time.Now().Unix()
	}
	for len(u.queue) > 12 || len(u.queue) > 0 && u.queue[0].at < now-3600 {
		u.monitor.report(func(h *heartbeat) { h.Dropped++ })
		u.queue[0] = pending{}
		u.queue = u.queue[1:]
	}
	for i := 0; i < 3 && len(u.queue) > 0; i++ {
		n := len(u.queue) - 1
		item := u.queue[n]
		code, proposals, nodes := u.post(item)
		if code == 200 && item.at == latest && i == 0 {
			fresh = proposals
			if u.monitor != nil && len(nodes) > 0 && len(nodes) <= 3 {
				var source window
				if json.Unmarshal(item.data, &source) == nil {
					u.monitor.video = probePlan{source.Digest, source.Runtime, source.Network, source.Finished, source.Generation, nodes}
				}
			}
		}
		if code == 401 || code == 403 {
			u.queue = nil
			return false, nil
		}
		if code != 200 && code != 409 && code != 422 {
			break
		}
		u.monitor.report(func(h *heartbeat) {
			if code != 200 {
				h.Dropped++
				return
			}
			if item.at != latest {
				h.Recovered++
			}
			h.LastAck = max(h.LastAck, item.at)
		})
		u.queue[n] = pending{}
		u.queue = u.queue[:n]
	}
	return true, fresh
}

func (u *uploader) post(item pending) (int, []advice, []int) {
	req, err := http.NewRequest("POST", u.Origin+"/api/v2/router-windows", bytes.NewReader(item.data))
	if err != nil {
		return 0, nil, nil
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+u.Token)
	resp, err := u.client.Do(req)
	if err != nil {
		if os.IsTimeout(err) {
			u.monitor.failure("timeout")
		} else {
			u.monitor.failure("transport")
		}
		return 0, nil, nil
	}
	defer resp.Body.Close()
	if resp.StatusCode == 200 {
		var ack struct {
			Accepted   int64
			Advice     []advice
			VideoNodes []int `json:"video_nodes"`
		}
		if json.NewDecoder(io.LimitReader(resp.Body, 1024)).Decode(&ack) != nil || ack.Accepted != item.at {
			u.monitor.failure("ack")
			return 0, nil, nil
		}
		return resp.StatusCode, ack.Advice, ack.VideoNodes
	}
	reason := "server"
	if resp.StatusCode == 409 || resp.StatusCode == 422 {
		reason = "invalid"
		if resp.StatusCode == 409 {
			reason = "conflict"
		}
		var detail struct{ Detail string }
		if json.NewDecoder(io.LimitReader(resp.Body, 1024)).Decode(&detail) == nil {
			switch detail.Detail {
			case "collection_changed", "subscription_changed", "invalid_time", "paused", "invalid_group", "invalid_point", "older_context", "window_conflict":
				reason = detail.Detail
			}
		}
	}
	u.monitor.failure(reason)
	return resp.StatusCode, nil, nil
}

func main() {
	runtime.GOMAXPROCS(1)
	debug.SetMemoryLimit(16 << 20)
	cfg, err := load()
	if err != nil {
		os.Exit(1)
	}
	router := device{os.DirFS("/"), uci, cfg.Salt, client(4 * time.Second), cfg.PathDigest}
	manager := manager{router, policyPath}
	if len(os.Args) > 1 {
		if len(os.Args) == 2 && (os.Args[1] == "policy" || os.Args[1] == "recover") {
			manager.cli(os.Args[1] == "recover")
			return
		}
		os.Exit(1)
	}
	m := &monitor{status: heartbeat{Protocol: 1, Error: "none"}}
	cl := client(8 * time.Second)
	cloud := uploader{settings: cfg, client: cl, monitor: m}
	m.poll(cfg, cl)
	stop := make(chan struct{})
	go m.run(cfg, cl, stop)
	runCollector(router, manager, &cloud, m)
	close(stop)
	// A revoked credential must not cause a procd restart loop.
	for {
		time.Sleep(time.Hour)
	}
}

func runCollector(router device, manager manager, cloud *uploader, m *monitor) {
	first := true
	var previous collection
	var since int64
	var nextProbe time.Time
	// A restart must not reset the hourly traffic budget or require a file on flash.
	nextDownload := time.Now().Add(time.Hour)
	for {
		p, revoked := m.policy()
		if revoked {
			return
		}
		if p.Mode == "" {
			time.Sleep(time.Second)
			continue
		}
		if p != previous {
			manager.remember(nil)
			m.report(func(h *heartbeat) {
				h.Dropped += int64(len(cloud.queue))
				h.Queued = 0
				h.Applied = &p.Generation
			})
			cloud.queue = nil
			m.video = probePlan{}
			previous = p
			since = 0
		}
		if p.Mode == "paused" {
			time.Sleep(time.Second)
			continue
		}
		duration := time.Duration(p.Seconds) * time.Second
		if first {
			duration = time.Second
		}
		active := func() bool { current, stop := m.policy(); return !stop && current == p }
		armed, _ := manager.load()
		w, err := router.observe(duration, p, func(w *window) bool {
			g := armed.Options.PS5
			if w.Incomplete || w.busy || g != nil && w.clients[g.Device] {
				manager.remember(nil)
			}
			return active()
		})
		if !active() {
			continue
		}
		if err != nil {
			manager.remember(nil)
			m.failure(err.Error())
			if ok, _ := cloud.flush(0); !ok {
				return
			}
			for i := 0; i < 60 && active(); i++ {
				time.Sleep(time.Second)
			}
			continue
		}
		first = false
		if w.Incomplete {
			m.failure("controller")
		}
		w.Generation = p.Generation
		if p.Mode == "standard" && p.VideoProbe && time.Now().After(nextProbe) && active() {
			router.checkVideo(w, m.video, active)
			if len(w.VideoChecks) > 0 {
				nextProbe = time.Now().Add(15 * time.Minute)
			}
		}
		if p.DownloadProbe && time.Now().After(nextDownload) && !manager.testing(time.Now().Unix()) &&
			router.checkDownload(w, func() bool { return m.downloadAllowed(p) }) {
			nextDownload = time.Now().Add(time.Hour)
		}
		if p.Mode == "standard" {
			manager.attach(w, &since)
		}
		if !active() {
			continue
		}
		ok, choices := cloud.deliver(w)
		if !ok {
			return
		}
		if choices != nil && active() && p.Mode == "standard" {
			manager.accepted(w, choices)
		}
	}
}
