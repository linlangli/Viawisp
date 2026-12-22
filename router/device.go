package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os/exec"
	"path"
	"strconv"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

type device struct {
	fs         fs.FS
	uci        func(string) string
	salt       string
	client     *http.Client
	pathDigest string
}

func uci(key string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "uci", "-q", "get", "openclash.config."+key).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func (d device) memory(file, field string) int {
	text, _ := fs.ReadFile(d.fs, file)
	for _, line := range strings.Split(string(text), "\n") {
		if strings.HasPrefix(line, field+":") {
			var n int
			fmt.Sscanf(line, field+": %d kB", &n)
			return n
		}
	}
	return 0
}

func (d device) network() string {
	routes, _ := fs.ReadFile(d.fs, "proc/net/route")
	arp, _ := fs.ReadFile(d.fs, "proc/net/arp")
	for _, line := range strings.Split(string(routes), "\n") {
		f := strings.Fields(line)
		if len(f) < 8 || f[1] != "00000000" || f[7] != "00000000" {
			continue
		}
		gw, err := strconv.ParseUint(f[2], 16, 32)
		if err != nil || gw == 0 {
			continue
		}
		ip := make(net.IP, 4)
		binary.LittleEndian.PutUint32(ip, uint32(gw))
		for _, entry := range strings.Split(string(arp), "\n") {
			a := strings.Fields(entry)
			if len(a) >= 6 && a[0] == ip.String() && a[5] == f[0] && a[3] != "00:00:00:00:00:00" {
				return alias(d.salt, "gateway", f[0]+"|"+a[0]+"|"+a[3])[:16]
			}
		}
	}
	return "unknown"
}

func (d device) core(file string) string {
	names, _ := fs.Glob(d.fs, "proc/[0-9]*/cmdline")
	for _, name := range names {
		data, _ := fs.ReadFile(d.fs, name)
		args := strings.Split(string(data), "\x00")
		switch path.Base(args[0]) {
		case "mihomo", "clash", "clash_meta":
			for i := 1; i+1 < len(args); i++ {
				if args[i] == "-f" && args[i+1] == file {
					return name
				}
			}
		}
	}
	return ""
}

func bounded(r io.Reader, max int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, max+1))
	if err != nil || int64(len(data)) > max || len(data) == 0 {
		return nil, invalid
	}
	return data, nil
}

func (d device) read(file string) ([]byte, error) {
	f, err := d.fs.Open(strings.TrimPrefix(file, "/"))
	if err != nil {
		return nil, invalid
	}
	defer f.Close()
	return bounded(f, 4<<20)
}

type state struct {
	file, pid, digest, runtime, network string
}

func (d device) config(parse bool) (state, profile, profile, error) {
	var s state
	var source, active profile
	s.file = d.uci("config_path")
	ext := strings.ToLower(path.Ext(s.file))
	if path.Dir(s.file) != "/etc/openclash/config" || path.Clean(s.file) != s.file ||
		(ext != ".yaml" && ext != ".yml") || d.uci("enable") != "1" {
		return s, source, active, invalid
	}
	file := "/etc/openclash/" + path.Base(s.file)
	// A switch to another OpenClash profile must not silently expand collection scope.
	if fmt.Sprintf("%x", sha256.Sum256([]byte(file))) != d.pathDigest {
		return s, source, active, invalid
	}
	s.pid = d.core(file)
	if s.pid == "" {
		return s, source, active, invalid
	}
	raw, err := d.read(s.file)
	if err != nil || parse && yaml.Unmarshal(raw, &source) != nil {
		return s, source, active, invalid
	}
	sum := sha256.Sum256(raw)
	s.digest = hex.EncodeToString(sum[:])
	raw, err = d.read(file)
	if err != nil || parse && yaml.Unmarshal(raw, &active) != nil {
		return s, source, active, invalid
	}
	s.runtime = alias(d.salt, "runtime", string(raw))
	s.network = d.network()
	return s, source, active, nil
}

// Only contact the loopback controller. No configured host, redirects, proxy or command line credentials.
func (d device) get(active profile, endpoint string, max int64, result any) error {
	return d.controller(active, endpoint, max, result, nil)
}

func (d device) put(active profile, endpoint string, body any) error {
	data, err := json.Marshal(body)
	if err != nil {
		return invalid
	}
	return d.controller(active, endpoint, 0, nil, data)
}

func (d device) controller(active profile, endpoint string, max int64, result any, data []byte) error {
	_, port, err := net.SplitHostPort(active.Controller)
	number, e := strconv.Atoi(port)
	if err != nil || e != nil || number < 1 || number > 65535 {
		return invalid
	}
	method := "GET"
	if data != nil {
		method = "PUT"
	}
	req, err := http.NewRequest(method, "http://127.0.0.1:"+strconv.Itoa(number)+"/"+endpoint, bytes.NewReader(data))
	if err != nil {
		return invalid
	}
	if method == "PUT" {
		req.Header.Set("Content-Type", "application/json")
	}
	if active.Secret != "" {
		req.Header.Set("Authorization", "Bearer "+active.Secret)
	}
	resp, err := d.client.Do(req)
	if err != nil {
		return invalid
	}
	defer resp.Body.Close()
	if method == "PUT" && resp.StatusCode == 204 {
		return nil
	}
	if resp.StatusCode != 200 || method == "PUT" {
		return invalid
	}
	data, err = bounded(resp.Body, max)
	if err != nil || json.Unmarshal(data, result) != nil {
		return invalid
	}
	return nil
}

func (d device) ruleMode(active profile) bool {
	var conf struct{ Mode string }
	return d.get(active, "configs", 65536, &conf) == nil && conf.Mode == "rule"
}

// An idle Mihomo can send an explicit null. An absent field is still an error.
type connectionList []connection

func (list *connectionList) UnmarshalJSON(raw []byte) error {
	if string(raw) == "null" {
		*list = connectionList{}
		return nil
	}
	return json.Unmarshal(raw, (*[]connection)(list))
}

func (d device) collect(duration time.Duration) (*window, error) {
	return d.observe(duration, collection{}, nil)
}

func (d device) observe(duration time.Duration, policy collection, onSnapshot func(*window) bool) (*window, error) {
	if d.memory("proc/meminfo", "MemAvailable") < 32768 {
		return nil, fmt.Errorf("memory")
	}
	base, source, active, err := d.config(true)
	if err != nil {
		return nil, fmt.Errorf("configuration")
	}
	indices, err := align(source, active)
	if err != nil || !d.ruleMode(active) {
		return nil, fmt.Errorf("configuration")
	}
	w := &window{Digest: base.digest, Runtime: base.runtime, Network: base.network, Started: time.Now().Unix(),
		Points: []point{}, Traffic: []traffic{}}
	obs := observer{salt: d.salt, indices: indices, devices: make(map[string]string), bins: make(map[route]int)}
	deadline := time.Now().Add(duration)
	for {
		if d.memory("proc/meminfo", "MemAvailable") < 32768 {
			return nil, fmt.Errorf("memory")
		}
		var snapshot struct{ Connections connectionList }
		if policy.Mode == "latency" {
			snapshot.Connections = connectionList{}
		}
		if policy.Mode != "latency" && !w.Incomplete {
			err = d.get(active, "connections", 512<<10, &snapshot)
		}
		busy, problem := false, error(nil)
		if !w.Incomplete {
			busy, problem = obs.snapshot(w, snapshot.Connections)
		}
		if err != nil || problem != nil {
			w.Incomplete = true
			w.Traffic = []traffic{}
		}
		if onSnapshot != nil && !onSnapshot(w) {
			return nil, invalid
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			break
		}
		pause := 15 * time.Second
		if busy {
			pause = 5 * time.Second
		}
		time.Sleep(min(pause, remaining))
	}
	w.Available = d.memory("proc/meminfo", "MemAvailable")
	if w.Available < 32768 || !d.ruleMode(active) {
		return nil, fmt.Errorf("controller")
	}
	var live struct{ Proxies map[string]proxy }
	if d.get(active, "proxies", 2<<20, &live) != nil {
		return nil, fmt.Errorf("controller")
	}
	after, _, _, err := d.config(false)
	if err != nil || after != base {
		return nil, fmt.Errorf("changed")
	}
	if policy.ReportChoices {
		w.Choices = serviceChoices(active.Groups, live.Proxies, indices)
	}
	w.Finished = time.Now().Unix()
	if w.Finished < w.Started || w.Finished-w.Started > 420 || w.delays(source.Groups, active.Groups, indices, live.Proxies) != nil {
		return nil, fmt.Errorf("sampling")
	}
	w.RSS = d.memory("proc/self/status", "VmRSS")
	return w, nil
}
