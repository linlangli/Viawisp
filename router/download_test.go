package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"testing"
	"time"
)

func TestDownloadWitness(t *testing.T) {
	var rows connectionList
	err := json.Unmarshal([]byte(`[{"metadata":{"network":"tcp","sourceIP":"127.0.0.1","sourcePort":4111,"inboundPort":"7890","destinationPort":"443","host":"speed.cloudflare.com"},"chains":["node","auto"]}]`), &rows)
	if err != nil {
		t.Fatal(err)
	}
	witness := func() int { return witnessedNode(rows, 4111, 7890, map[string]int{"node": 2, "other": 3}) }
	if witness() != 2 {
		t.Fatal("no observed leaf")
	}
	rows[0].Metadata.SourcePort = json.RawMessage(`"4111"`)
	if witness() != 2 {
		t.Fatal("no string port")
	}
	for _, chain := range [][]string{{"DIRECT"}, {"other", "node"}, {"auto", "node"}, {"node", "DIRECT"}} {
		rows[0].Chains = chain
		if witness() != 0 {
			t.Fatal("ambiguous or direct", chain)
		}
	}
	rows[0].Chains = []string{"node"}
	rows = append(rows, rows[0])
	if witness() != 0 {
		t.Fatal("duplicate")
	}
	rows = rows[:1]
	rows[0].Metadata.Host = "other.invalid"
	if witness() != 0 {
		t.Fatal("wrong host")
	}
	rows[0].Metadata.Host = downloadHost
	rows[0].Metadata.SourcePort = json.RawMessage("4222")
	if witness() != 0 {
		t.Fatal("unrelated connection")
	}
}

func TestDownloadBounded(t *testing.T) {
	for _, c := range []struct {
		code, n int
		active  bool
		state   string
	}{
		{200, downloadBytes, true, "ok"}, {200, 100, true, "failed"}, {302, downloadBytes, true, "failed"}, {200, downloadBytes, false, "failed"},
	} {
		r := &http.Response{StatusCode: c.code, ContentLength: -1, Body: io.NopCloser(bytes.NewReader(make([]byte, c.n)))}
		now := time.Now()
		result := readDownload(r, 1, now, now, func() bool { return c.active })
		if result.State != c.state || result.State == "ok" && (result.Bytes != downloadBytes || result.TransferMS < 1) {
			t.Fatal(result)
		}
	}
	w := &window{busy: true}
	if (device{}).checkDownload(w, func() bool { return true }) || w.Download != nil {
		t.Fatal("busy router")
	}
}

func TestDownloadNeedsRecentAuthorization(t *testing.T) {
	p := collection{Mode: "standard", DownloadProbe: true}
	m := &monitor{desired: p}
	if m.downloadAllowed(p) {
		t.Fatal("no confirmation")
	}
	m.confirmedAt = time.Now()
	if !m.downloadAllowed(p) {
		t.Fatal("fresh authorization")
	}
	m.desired.Generation++
	if m.downloadAllowed(p) {
		t.Fatal("superseded")
	}
	m.desired = p
	m.confirmedAt = time.Now().Add(-4 * time.Minute)
	if m.downloadAllowed(p) {
		t.Fatal("offline")
	}
	m.confirmedAt = time.Now()
	m.revoked = true
	if m.downloadAllowed(p) {
		t.Fatal("revoked")
	}
}
