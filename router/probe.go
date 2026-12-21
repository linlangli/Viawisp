package main

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"math"
	"net"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func readScratch(file string, v any) bool {
	st, e := os.Lstat(file)
	if e != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 || st.Size() > 65536 || st.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return false
	}
	data, e := os.ReadFile(file)
	return e == nil && json.Unmarshal(data, v) == nil
}
func address(kind string, index int) string { return "127.0.0.1:" + strconv.Itoa(port(kind, index)) }
func portsFree(o options) bool {
	for i := range o.nodes("youtube") {
		l, e := net.Listen("tcp4", address("youtube", i))
		if e != nil {
			return false
		}
		l.Close()
	}
	for i := range o.nodes("ps5") {
		l, e := net.ListenPacket("udp4", address("ps5", i))
		if e != nil {
			return false
		}
		l.Close()
	}
	return true
}

func videoPass(set sampleSet) bool {
	if len(set.Video) == 0 {
		return false
	}
	for _, v := range set.Video {
		if v.Duration < 45000 || v.Quality < 90 || v.Stalls > 0 || v.Waiting > 0 || v.Startup >= 3000 ||
			v.Dropped > 2 || v.Played*100 < v.Duration*95 {
			return false
		}
	}
	return true
}

func p95(numbers []int) int {
	if len(numbers) == 0 {
		return 0
	}
	sort.Ints(numbers)
	return numbers[int(math.Ceil(float64(len(numbers))*.95))-1]
}

func latency(rounds [][]*int) (int, int, int) {
	var got, diff []int
	for _, r := range rounds {
		for i, n := range r {
			if n == nil {
				continue
			}
			got = append(got, *n)
			if i > 0 && r[i-1] != nil {
				diff = append(diff, int(math.Abs(float64(*n-*r[i-1]))))
			}
		}
	}
	return p95(got), len(rounds)*100 - len(got), p95(diff)
}

func better(new, old [][]*int) bool {
	n, loss, jitter := latency(new)
	o, prior, _ := latency(old)
	return n > 0 && o > 0 && loss <= prior && loss <= len(new) && jitter <= 15 && (o-n >= 10 || n*100 <= o*85)
}

// The cloud can rank only the candidates the router actually measured. It cannot
// change the local threshold, choose another group, or provide a destination.
func (a report) permits(n int) bool {
	var candidate, prev sampleSet
	for _, s := range a.Samples {
		if s.Node == n {
			candidate = s
		}
		if s.Node == a.Current {
			prev = s
		}
		for _, v := range s.Video {
			if v.Dropped > 2 {
				return false
			}
		}
	}
	if n == a.Current || candidate.Node == 0 || prev.Node == 0 {
		return false
	}
	if a.Kind == "youtube" {
		return videoPass(candidate) && !videoPass(prev)
	}
	x, y := candidate.UDP, prev.UDP
	return len(x) == 3 && len(y) == 3 && better(x, y) && better(x[1:2], y[1:2]) && better(x[2:], y[2:])
}

// Probe only the opt-in loopback tunnel. Require a random echo handshake and a
// confirmed Mihomo chain before measuring. A timeout is recorded as null.
func echoRound(addr string, verify func() bool) ([]*int, error) {
	conn, e := net.DialTimeout("udp4", addr, time.Second)
	if e != nil {
		return nil, invalid
	}
	defer conn.Close()
	packet := make([]byte, 32)
	b := make([]byte, 33)
	send := func() (int, bool) {
		if _, e := rand.Read(packet); e != nil {
			return 0, false
		}
		copy(packet, "VW-ECHO1")
		start := time.Now()
		if conn.SetDeadline(start.Add(time.Second)) != nil {
			return 0, false
		}
		if _, e := conn.Write(packet); e != nil {
			return 0, false
		}
		for {
			n, e := conn.Read(b)
			if e != nil {
				return 0, false
			}
			if n == 32 && bytes.Equal(packet, b[:n]) {
				return max(1, int(time.Since(start).Round(time.Millisecond).Milliseconds())), true
			}
		}
	}
	if _, ok := send(); !ok || !verify() {
		return nil, invalid
	}
	samples := make([]*int, 100)
	for i := range samples {
		if i%20 == 0 && !verify() {
			return nil, invalid
		}
		start := time.Now()
		if ms, ok := send(); ok {
			samples[i] = &ms
		}
		time.Sleep(max(0, 60*time.Millisecond-time.Since(start)))
	}
	if !verify() {
		return nil, invalid
	}
	return samples, nil
}

func (m manager) witness(s snapshot, p policy, kind string, index int) bool {
	var table struct{ Connections connectionList }
	if m.get(s.active, "connections", 512<<10, &table) != nil || len(table.Connections) > 512 || !m.idle(s, p.Options) {
		return false
	}
	proxy := s.source.Proxies[p.Options.nodes(kind)[index]-1].Name
	found := false
	for _, r := range table.Connections {
		meta := r.Metadata
		if meta.InboundName != inbound(kind, index) {
			continue
		}
		if !slices.Equal(r.Chains, []string{proxy}) || meta.SourceIP != "127.0.0.1" ||
			meta.InboundPort != strconv.Itoa(port(kind, index)) {
			return false
		}
		if kind == "youtube" {
			if strings.HasSuffix(strings.ToLower(meta.Host), ".googlevideo.com") && r.Download != nil && *r.Download > 65536 {
				found = true
			}
		} else if meta.Network == "udp" && meta.DestinationIP == p.Options.PS5.Echo && meta.DestinationPort == strconv.Itoa(p.Options.PS5.EchoPort) {
			found = true
		}
	}
	return found
}

// One short-lived lease across both probe types. The live process also checks
// generation on every round so pause and rollback do not wait for the test.
func (m manager) testing(now int64) bool {
	return m.testRunning("youtube", now) || m.testRunning("ps5", now)
}

func (m manager) testRunning(kind string, now int64) bool {
	var t trialState
	if kind == "youtube" {
		return readScratch(m.scratch("trial"), &t) && now-t.Start < 420
	}
	var started int64
	return readScratch(m.scratch("udp"), &started) && now-started < 240
}

func (m manager) probeGame(r report) {
	lock := m.lock()
	if lock == nil {
		return
	}
	at := time.Now().Unix()
	if m.testing(at) || atomicWrite(m.scratch("udp"), []byte(encode(at))) != nil {
		lock.Close()
		return
	}
	lock.Close()
	defer os.Remove(m.scratch("udp"))
	p, e := m.load()
	if e != nil || p.route("ps5") == nil || p.route("ps5").Scope != r.Scope || p.route("ps5").Mode == "paused" {
		return
	}
	var last batch
	f := m.scratch(r.Scope)
	if readScratch(f, &last) && at-last.At < 900 {
		return
	}
	s, e := m.inspectPolicy()
	if e != nil || !s.safe(p) || s.selector(p, "ps5") != r.Current || !m.quiet(s, p.Options, at) {
		return
	}
	var b batch
	for _, n := range r.Nodes {
		b.Samples = append(b.Samples, sampleSet{Node: n})
	}
	for round := 0; round < 3; round++ {
		for i := range r.Nodes {
			j := (round + i) % len(r.Nodes)
			check := func() bool {
				live, e := m.load()
				return e == nil && live.Generation == p.Generation && live.ID == p.ID && time.Now().Unix()-at < 180 &&
					m.memory("proc/meminfo", "MemAvailable") >= 32768 && m.witness(s, p, "ps5", j)
			}
			if !m.quiet(s, p.Options, time.Now().Unix()) {
				return
			}
			trial, e := echoRound(address("ps5", j), check)
			if e != nil {
				atomicWrite(f, []byte(encode(batch{At: time.Now().Unix()})))
				return
			}
			b.Samples[j].UDP = append(b.Samples[j].UDP, trial)
		}
	}
	after, e := m.inspectPolicy()
	if e == nil && after.safe(p) && after.selector(p, "ps5") == r.Current {
		b.At = time.Now().Unix()
		atomicWrite(f, []byte(encode(b)))
	}
}

type videoEvidence struct {
	batch
	Suite string
	Prior batch
}

type trialState struct {
	Start     int64
	Witnessed []int
	Revision  string
}

// The media never goes to the cloud. The private MCP bridge asks for a witness
// during each playback, then submits numeric aggregates only.
func (m manager) videoControl(s snapshot, p policy, c command, now int64) result {
	y := p.Options.YouTube
	if y == nil || c.Kind != "youtube" || !m.quiet(s, p.Options, now) {
		return blocked("game_lock")
	}
	if len(c.Suite) != 24 {
		return blocked("input")
	}
	rev := alias(m.salt, "playback", encode(p)+c.Suite)[:24]
	path := m.scratch(p.route("youtube").Scope)
	var old videoEvidence
	recent := readScratch(path, &old) && now-old.At <= 3600
	if recent && old.Suite != c.Suite {
		return blocked("different_suite")
	}
	f := m.scratch("trial")
	var trial trialState
	if c.Action == "test" {
		preview := result{"status": "ready", "revision": rev, "nodes": y.Nodes, "streams": y.Streams, "height": y.Height, "digest": p.Digest}
		if c.Revision == "" {
			return preview
		}
		if rev != c.Revision {
			return blocked("plan_changed")
		}
		if m.testing(now) {
			return blocked("locked")
		}
		trial = trialState{Start: now, Revision: rev}
		if atomicWrite(f, []byte(encode(trial))) != nil {
			return blocked("storage")
		}
		preview["status"] = "testing"
		return preview
	}
	if !readScratch(f, &trial) || rev != c.Revision || trial.Revision != rev || now < trial.Start || now-trial.Start > 420 {
		return blocked("plan_changed")
	}
	if c.Action == "witness" {
		i := slices.Index(y.Nodes, c.Node)
		if i < 0 || !m.witness(s, p, "youtube", i) {
			return blocked("unverified_media")
		}
		if !slices.Contains(trial.Witnessed, c.Node) {
			trial.Witnessed = append(trial.Witnessed, c.Node)
			if atomicWrite(f, []byte(encode(trial))) != nil {
				return blocked("storage")
			}
		}
		return result{"status": "verified"}
	}
	if c.Action == "cancel" {
		os.Remove(f)
		return blocked("probe_failed")
	}
	if len(c.Samples) != len(y.Nodes) || len(trial.Witnessed) != len(y.Nodes) || now-trial.Start < int64(len(y.Nodes)*45) {
		return blocked("unverified_media")
	}
	for i, one := range c.Samples {
		if one.Node != y.Nodes[i] || len(one.Video) != y.Streams || len(one.UDP) > 0 {
			return blocked("input")
		}
		for _, v := range one.Video {
			if v.Duration < 45000 || v.Duration > 60000 || v.Played < 0 || v.Quality < 0 || v.Quality > 100 || v.Startup < 0 ||
				v.Buffer < 0 || v.Stalls < 0 || v.Waiting < 0 || v.Dropped < 0 || v.Dropped > 100 || v.MediaKbps < 0 || v.MediaKbps > 10_000_000 {
				return blocked("input")
			}
		}
	}
	evidence := videoEvidence{batch: batch{At: now, Samples: c.Samples}, Suite: c.Suite}
	if recent {
		evidence.Prior = old.batch
	}
	if atomicWrite(path, []byte(encode(evidence))) != nil {
		return blocked("storage")
	}
	os.Remove(f)
	return result{"status": "recorded"}
}
