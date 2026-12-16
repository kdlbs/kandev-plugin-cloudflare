package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

type worker struct {
	origin, secret string
	client         *http.Client
}

type command struct {
	Key        string `json:"key"`
	Deployment string `json:"deployment"`
	Generation string `json:"generation"`
	Handle     string `json:"handle,omitempty"`
	Digest     string `json:"digest,omitempty"`
	Runtime    string `json:"runtime,omitempty"`
	Minutes    int    `json:"minutes,omitempty"`
	Offset     int    `json:"offset"`
	Data       []byte `json:"data,omitempty"`
	Size       int    `json:"size,omitempty"`
	SHA256     string `json:"sha256,omitempty"`
	Port       uint32 `json:"port,omitempty"`
	Nonce      string `json:"nonce,omitempty"`
	API        string `json:"api,omitempty"`
}

type reply struct {
	Version                                   int
	Deployment, Phase, Runtime, Handle, Token string
	Expires                                   int64
	Size                                      int
}

var errWorker = errors.New("Cloudflare Worker unavailable")
var publicTransport = &http.Transport{DialContext: dialPublic, IdleConnTimeout: 60 * time.Second, TLSHandshakeTimeout: 10 * time.Second}

func publicAddress(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsGlobalUnicast() && !ip.IsPrivate() && !netip.MustParsePrefix("100.64.0.0/10").Contains(ip)
}

// Dial the validated address directly. The original host remains the TLS identity.
func dialPublic(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, errWorker
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, errWorker
	}
	for _, ip := range ips {
		if !publicAddress(ip) {
			return nil, errWorker
		}
	}
	d := net.Dialer{Timeout: 8 * time.Second}
	for _, ip := range ips {
		conn, err := d.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
	}
	return nil, errWorker
}

func (p *plugin) worker(ctx context.Context) (*worker, error) {
	host := p.Host()
	if host == nil {
		return nil, errWorker
	}
	cfg, err := host.GetConfig(ctx)
	if err != nil {
		return nil, errWorker
	}
	raw, _ := cfg["worker_url"].(string)
	raw = strings.TrimSuffix(strings.TrimSpace(raw), "/")
	credential, _ := cfg["worker_token"].(string)
	origin, token, ok := strings.Cut(credential, "#")
	u, err := url.Parse(raw)
	if !ok || origin != raw || len(token) < 32 || len(token) > 512 || err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || raw != "https://"+u.Host || strings.Contains(u.Host, "%") {
		return nil, errWorker
	}
	if ip, err := netip.ParseAddr(u.Hostname()); err == nil && !publicAddress(ip) {
		return nil, errWorker
	}
	transport := p.transport
	if transport == nil {
		transport = publicTransport
	}
	return &worker{origin: raw, secret: token, client: &http.Client{Transport: transport, Timeout: 45 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

func (w *worker) call(ctx context.Context, op string, c command) (reply, error) {
	if ctx.Err() != nil {
		return reply{}, errWorker
	}
	data, err := json.Marshal(c)
	if err != nil {
		return reply{}, errWorker
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, w.origin+"/__kandev/v1/"+op, bytes.NewReader(data))
	if err != nil {
		return reply{}, errWorker
	}
	req.Header.Set("Authorization", "Bearer "+w.secret)
	req.Header.Set("Content-Type", "application/json")
	resp, err := w.client.Do(req)
	if err != nil {
		return reply{}, errWorker
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return reply{}, errWorker
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 8193))
	var out reply
	if err != nil || len(b) > 8192 || json.Unmarshal(b, &out) != nil {
		return reply{}, errWorker
	}
	return out, nil
}

func (w *worker) check(ctx context.Context) (string, error) {
	r, err := w.call(ctx, "check", command{})
	if err != nil || r.Version != 1 || r.Deployment == "" || len(r.Deployment) > 128 {
		return "", errWorker
	}
	return r.Deployment, nil
}
