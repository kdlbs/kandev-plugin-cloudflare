package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	sdk "github.com/kdlbs/kandev/pluginsdk"
	"github.com/stretchr/testify/require"
)

const origin = "https://sandbox.example.com"
const secret = "0123456789abcdef0123456789abcdef"

type fakeHost struct {
	sdk.Host
	config            map[string]any
	accepted, corrupt bool
	calls             []string
	failure           string
}

func (h *fakeHost) GetConfig(context.Context) (map[string]any, error) { return h.config, nil }
func (h *fakeHost) ExecutorProvider() sdk.ExecutorProviderHostAPI     { return h }
func (h *fakeHost) CheckpointExecutorResource(_ context.Context, r *sdk.CheckpointExecutorResourceRequest) (*sdk.CheckpointExecutorResourceResponse, error) {
	h.calls = append(h.calls, "checkpoint:"+r.Phase)
	return &sdk.CheckpointExecutorResourceResponse{Accepted: h.accepted}, nil
}

func (h *fakeHost) ReportExecutorProgress(_ context.Context, req *sdk.ReportExecutorProgressRequest) (*sdk.ReportExecutorProgressResponse, error) {
	if req.Total == 0 || req.Completed > req.Total {
		panic("invalid progress")
	}
	return &sdk.ReportExecutorProgressResponse{Accepted: true}, nil
}

func (h *fakeHost) ReadExecutorRuntimeArtifact(_ context.Context, r *sdk.ReadExecutorRuntimeArtifactRequest, consume func(*sdk.ExecutorRuntimeArtifactChunk) error) error {
	data := []byte("abc")
	if h.corrupt {
		data[0] = 'x'
	}
	return consume(&sdk.ExecutorRuntimeArtifactChunk{ArtifactId: r.ArtifactId, Data: data, TotalSizeBytes: 3, Final: true, Sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"})
}

func (h *fakeHost) RoundTrip(req *http.Request) (*http.Response, error) {
	op := strings.TrimPrefix(req.URL.Path, "/__kandev/v1/")
	h.calls = append(h.calls, op)
	if req.Header.Get("Authorization") != "Bearer "+secret || req.URL.Host != "sandbox.example.com" {
		return nil, fmt.Errorf("wrong auth")
	}
	var body map[string]any
	if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
		return nil, err
	}
	now := time.Now()
	reply := map[string]any{"phase": "ready", "expires": now.Add(time.Hour).UnixMilli(), "runtime": "exec", "handle": "abc"}
	status := 200
	switch op {
	case "check":
		reply = map[string]any{"version": 1, "deployment": "deployment"}
	case "admit":
		reply["phase"] = "upload"
	case "chunk":
		reply["phase"] = "upload"
		reply["size"] = 3
	case "lease":
		reply = map[string]any{"token": fmt.Sprint("temporary-", body["port"]), "expires": now.Add(time.Minute).UnixMilli()}
	case "destroy":
		reply["phase"] = "absent"
	case "attach":
		if body["runtime"] != "exec" {
			status = 409
		}
	}
	if h.failure == op {
		status = 503
	}
	if h.failure == "redirect" {
		status = 307
	}
	if h.failure == "version" {
		reply["version"] = 3
	}
	b, _ := json.Marshal(reply)
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(string(b))), Header: http.Header{"Location": []string{"https://other.example.com"}}}, nil
}

func fixture() (*plugin, *fakeHost, *sdk.ProvisionExecutorEnvironmentRequest) {
	h := &fakeHost{config: map[string]any{"worker_url": origin, "worker_token": origin + "#" + secret}, accepted: true}
	p := &plugin{transport: h}
	p.SetHost(h)
	return p, h, &sdk.ProvisionExecutorEnvironmentRequest{
		Context:       &sdk.ExecutorProviderRequestContext{PluginId: "kandev-plugin-cloudflare", ContractVersion: 1, InstallationId: "install", ProviderKey: "sandbox", OperationId: "exec", EnvironmentGeneration: 1, EnvironmentId: "environment", InputDigest: "input", ExecutionId: "exec"},
		Profile:       &sdk.ExecutorProfileSnapshot{Config: map[string]string{"lifetime_minutes": "60"}},
		BootstrapJson: `{"nonce":"nonce-marker","api_url":"https://k.example/api/v1","runtime_port":8765,"execution_id":"exec","artifact_id":"agentctl"}`}
}

func TestCloudflareProviderContract(t *testing.T) {
	p, _, r := fixture()
	require.Implements(t, (*sdk.ExecutorProviderPlugin)(nil), p)
	b, err := os.ReadFile("../manifest.yaml")
	require.NoError(t, err)
	require.Contains(t, string(b), r.Context.PluginId)
	require.NotContains(t, string(b), "template")
	require.NotContains(t, string(b), "webhooks:")
	require.NotContains(t, string(b), "ui:")
}

func TestValidateExecutorProfile(t *testing.T) {
	for _, value := range []string{"0", "1", "360", "361", "1.5", ""} {
		p, h, r := fixture()
		r.Profile.Config["lifetime_minutes"] = value
		v, err := p.ValidateExecutorProfile(t.Context(), &sdk.ValidateExecutorProfileRequest{Context: r.Context, Profile: r.Profile})
		require.NoError(t, err)
		if value == "1" || value == "360" {
			require.Nil(t, v.Error)
			require.Equal(t, []string{"check"}, h.calls)
			require.EqualValues(t, 21600, v.Capabilities.MaximumLifetimeSeconds)
		} else {
			require.NotEmpty(t, v.FieldErrors)
			require.Empty(t, h.calls)
		}
	}
	for _, reason := range []string{"redirect", "version", "missing", "changed", "local"} {
		p, h, r := fixture()
		h.failure = reason
		switch reason {
		case "missing":
			delete(h.config, "worker_token")
		case "changed":
			h.config["worker_url"] = "https://other.example.com"
		case "local":
			h.config["worker_url"] = "https://127.0.0.1"
			h.config["worker_token"] = "https://127.0.0.1#" + secret
		}
		v, err := p.ValidateExecutorProfile(t.Context(), &sdk.ValidateExecutorProfileRequest{Context: r.Context, Profile: r.Profile})
		require.NoError(t, err)
		require.NotNil(t, v.Error, reason)
		require.LessOrEqual(t, len(h.calls), 1)
		if reason == "changed" || reason == "local" || reason == "missing" {
			require.Empty(t, h.calls)
		}
	}
}
