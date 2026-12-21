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
	client *http.Client
	queue  []pending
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
	u.queue = append(u.queue, pending{w.Finished, data})
	for len(u.queue) > 12 || len(u.queue) > 0 && u.queue[0].at < w.Finished-3600 {
		u.queue[0] = pending{}
		u.queue = u.queue[1:]
	}
	for i := 0; i < 3 && len(u.queue) > 0; i++ {
		n := len(u.queue) - 1
		item := u.queue[n]
		code, proposals := u.post(item)
		if code == 200 && item.at == w.Finished && i == 0 {
			fresh = proposals
		}
		if code == 401 || code == 403 {
			u.queue = nil
			return false, nil
		}
		if code != 200 && code != 409 && code != 422 {
			break
		}
		u.queue[n] = pending{}
		u.queue = u.queue[:n]
	}
	return true, fresh
}

func (u *uploader) post(item pending) (int, []advice) {
	req, err := http.NewRequest("POST", u.Origin+"/api/v2/router-windows", bytes.NewReader(item.data))
	if err != nil {
		return 0, nil
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+u.Token)
	resp, err := u.client.Do(req)
	if err != nil {
		return 0, nil
	}
	defer resp.Body.Close()
	if resp.StatusCode == 200 {
		var ack struct {
			Accepted int64
			Advice   []advice
		}
		if json.NewDecoder(io.LimitReader(resp.Body, 1024)).Decode(&ack) != nil || ack.Accepted != item.at {
			return 0, nil
		}
		return resp.StatusCode, ack.Advice
	}
	return resp.StatusCode, nil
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
	cloud := uploader{cfg, client(8 * time.Second), nil}
	duration := time.Second
	for {
		// Invalidate an earlier quiet window as soon as a match appears.
		armed, _ := manager.load()
		w, err := router.observe(duration, func(w *window) {
			g := armed.Options.PS5
			if w.Incomplete || w.busy || g != nil && w.clients[g.Device] {
				manager.remember(nil)
			}
		})
		if err != nil {
			manager.remember(nil)
			time.Sleep(time.Minute)
			continue
		}
		manager.attach(w)
		ok, choices := cloud.deliver(w)
		if !ok {
			// Keep procd from restarting a revoked installation. Stop polling both endpoints.
			for {
				time.Sleep(time.Hour)
			}
		}
		if choices != nil {
			manager.accepted(w, choices)
		}
		duration = 5 * time.Minute
	}
}
