package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// This diagnostic only observes the route chosen by the existing rules. Neither
// the cloud nor a subscription may supply a download target or change a selector.
const downloadBytes = 2 << 20
const downloadHost = "speed.cloudflare.com"

type downloadSample struct {
	State      string `json:"state"`
	Node       int    `json:"node,omitempty"`
	Bytes      int64  `json:"bytes,omitempty"`
	FirstMS    int64  `json:"first_ms,omitempty"`
	TransferMS int64  `json:"transfer_ms,omitempty"`
}

func (m *monitor) downloadAllowed(p collection) bool {
	m.Lock()
	defer m.Unlock()
	return p.Mode == "standard" && p.DownloadProbe && !m.revoked && m.desired == p &&
		time.Since(m.confirmedAt) <= 3*time.Minute
}

func witnessedNode(rows connectionList, local, inbound int, indices map[string]int) int {
	if len(rows) > 512 {
		return 0
	}
	found := 0
	for _, r := range rows {
		meta := r.Metadata
		if meta.SourceIP != "127.0.0.1" || meta.InboundPort != strconv.Itoa(inbound) {
			continue
		}
		port := strconv.Itoa(local)
		if string(meta.SourcePort) != port && string(meta.SourcePort) != strconv.Quote(port) {
			continue
		}
		if found != 0 || meta.Network != "tcp" || meta.DestinationPort != "443" ||
			!strings.EqualFold(meta.Host, downloadHost) || len(r.Chains) == 0 || indices[r.Chains[0]] == 0 {
			return 0
		}
		for _, name := range r.Chains {
			if name == "DIRECT" || name == "REJECT" || (indices[name] != 0 && found != 0) {
				return 0
			}
			if indices[name] != 0 {
				found = indices[name]
			}
		}
	}
	return found
}

func readDownload(resp *http.Response, node int, start, first time.Time, active func() bool) downloadSample {
	defer resp.Body.Close()
	failed := downloadSample{State: "failed"}
	if node <= 0 || resp.StatusCode != 200 || resp.Header.Get("Content-Encoding") != "" ||
		(resp.ContentLength >= 0 && resp.ContentLength != downloadBytes) {
		return failed
	}
	buf := make([]byte, 32768)
	var n int64
	for n < downloadBytes {
		if !active() {
			return failed
		}
		read, err := resp.Body.Read(buf[:min(int64(len(buf)), downloadBytes-n)])
		n += int64(read)
		if err != nil && !(err == io.EOF && n == downloadBytes) {
			return failed
		}
	}
	return downloadSample{State: "ok", Node: node, Bytes: n, FirstMS: max(1, first.Sub(start).Milliseconds()), TransferMS: max(1, time.Since(first).Milliseconds())}
}

func (d device) download(config profile, indices map[string]int, active func() bool) downloadSample {
	var settings struct {
		Mode  string
		Port  int
		Mixed int `json:"mixed-port"`
	}
	unavailable := downloadSample{State: "unavailable"}
	if d.get(config, "configs", 65536, &settings) != nil || settings.Mode != "rule" {
		return unavailable
	}
	port := settings.Mixed
	if port == 0 {
		port = settings.Port
	}
	if port <= 0 || port > 65535 || !active() {
		return unavailable
	}
	proxy := &url.URL{Scheme: "http", Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(port))}
	transport := &http.Transport{Proxy: http.ProxyURL(proxy), DisableKeepAlives: true, DisableCompression: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	node := 0
	// GotConn runs after CONNECT and TLS, before the first HTTP request byte.
	trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) {
		var table struct{ Connections connectionList }
		local, ok := info.Conn.LocalAddr().(*net.TCPAddr)
		if ok && local.IP.IsLoopback() && d.get(config, "connections", 512<<10, &table) == nil {
			node = witnessedNode(table.Connections, local.Port, port, indices)
		}
		if node == 0 || !active() {
			cancel()
			info.Conn.Close()
		}
	}}
	req, err := http.NewRequestWithContext(httptrace.WithClientTrace(ctx, trace), "GET", "https://"+downloadHost+"/__down?bytes="+strconv.Itoa(downloadBytes), nil)
	if err != nil {
		return unavailable
	}
	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		if node == 0 {
			return downloadSample{State: "unverified"}
		}
		return downloadSample{State: "failed"}
	}
	return readDownload(resp, node, start, time.Now(), active)
}

func (d device) checkDownload(w *window, active func() bool) bool {
	if w.busy || w.Incomplete || w.Snapshots < 20 || w.Finished-w.Started < 300 || w.Network == "unknown" ||
		d.memory("proc/meminfo", "MemAvailable") < 49152 || !active() {
		return false
	}
	before, src, cfg, err := d.config(true)
	if err != nil || before.digest != w.Digest || before.runtime != w.Runtime || before.network != w.Network {
		return false
	}
	indices, err := align(src, cfg)
	if err != nil {
		return false
	}
	sample := d.download(cfg, indices, active)
	if after, _, _, err := d.config(false); err == nil && before == after && active() && time.Now().Unix()-w.Finished <= 45 {
		w.Download = &sample
	}
	return true
}
