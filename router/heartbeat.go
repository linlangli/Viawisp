package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
	"sync"
	"time"
)

// Read the running executable once, even when its path was replaced during an
// upgrade. Unsupported builds omit this optional, backwards-compatible header.
var packageVersion string
var runningBuild = sync.OnceValue(func() string {
	if packageVersion == "" {
		return ""
	}
	file, err := os.Open("/proc/self/exe")
	if err != nil {
		return ""
	}
	defer file.Close()
	h := sha256.New()
	if _, err := io.Copy(h, file); err != nil {
		return ""
	}
	return fmt.Sprintf("%s/%s/%x", runtime.GOARCH, packageVersion, h.Sum(nil))
})

// Heartbeats never carry endpoint names, raw errors, user traffic or commands.
type heartbeat struct {
	Protocol  int    `json:"protocol"`
	Applied   *int64 `json:"applied"`
	Queued    int    `json:"queued"`
	Dropped   int64  `json:"dropped"`
	Recovered int64  `json:"recovered"`
	Failures  int64  `json:"failures"`
	Error     string `json:"error"`
	LastError int64  `json:"last_error"`
	LastAck   int64  `json:"last_ack"`
}
type collection struct {
	DownloadProbe bool   `json:"download_probe"`
	VideoProbe    bool   `json:"video_probe"`
	Protocol      int    `json:"protocol"`
	Generation    int64  `json:"generation"`
	Mode          string `json:"mode"`
	Seconds       int    `json:"seconds"`
	ReportChoices bool   `json:"report_choices"`
}
type monitor struct {
	sync.Mutex
	status      heartbeat
	desired     collection
	confirmedAt time.Time
	video       probePlan // accessed only by the collection loop
	revoked     bool
}

func (m *monitor) report(update func(*heartbeat)) {
	if m == nil {
		return
	}
	m.Lock()
	defer m.Unlock()
	update(&m.status)
}
func (m *monitor) failure(reason string) {
	m.report(func(h *heartbeat) { h.Failures++; h.Error = reason; h.LastError = time.Now().Unix() })
}
func (m *monitor) policy() (collection, bool) {
	m.Lock()
	defer m.Unlock()
	return m.desired, m.revoked
}
func (m *monitor) poll(cfg settings, cl *http.Client) {
	m.Lock()
	data, _ := json.Marshal(m.status)
	m.Unlock()
	req, err := http.NewRequest("POST", cfg.Origin+"/api/v2/router-heartbeat", bytes.NewReader(data))
	if err != nil {
		return
	}
	req.Header.Set("Authorization", "Bearer "+cfg.Token)
	req.Header.Set("X-Viawisp-Download", "1")
	if build := runningBuild(); build != "" {
		req.Header.Set("X-Viawisp-Build", build)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := cl.Do(req)
	if err != nil {
		m.failure("transport")
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode == 401 || resp.StatusCode == 403 {
		m.Lock()
		m.revoked = true
		m.Unlock()
		return
	}
	var p collection
	if resp.StatusCode == 404 {
		// Legacy cloud, only before ever receiving a versioned policy.
		m.Lock()
		if m.desired.Mode == "" {
			m.desired = collection{Mode: "standard", Seconds: 300}
		}
		m.Unlock()
		return
	}
	if resp.StatusCode != 200 {
		m.failure("server")
		return
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1025))
	if err != nil || len(body) > 1024 || json.Unmarshal(body, &p) != nil || p.Protocol != 1 ||
		p.Generation < 0 || p.Generation > 1<<53-1 || (p.Seconds != 300 && p.Seconds != 360) ||
		(p.Mode != "paused" && p.Mode != "standard" && p.Mode != "latency") {
		m.failure("ack")
		return
	}
	m.Lock()
	m.desired = p
	m.confirmedAt = time.Now()
	m.Unlock()
}

// Poll separately so a broken controller or a five-minute sample cannot hide a live device.
func (m *monitor) run(cfg settings, cl *http.Client, stop <-chan struct{}) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			if _, revoked := m.policy(); revoked {
				return
			}
			m.poll(cfg, cl)
		}
	}
}
