package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	sdk "github.com/kdlbs/kandev/pluginsdk"
)

type plugin struct {
	sdk.UnimplementedPlugin
	transport http.RoundTripper
}

var _ sdk.ExecutorProviderPlugin = (*plugin)(nil)

func failure(code string) *sdk.ExecutorProviderError {
	return &sdk.ExecutorProviderError{Code: code, MessageId: code}
}

func capabilities() *sdk.ExecutorProviderCapabilities {
	return &sdk.ExecutorProviderCapabilities{Terminal: true, Files: true, Git: true, Reattach: true, Retention: "bounded", MaximumLifetimeSeconds: 21600}
}

func lifetime(profile *sdk.ExecutorProfileSnapshot) int {
	n, err := strconv.Atoi(profile.GetConfig()["lifetime_minutes"])
	if err != nil || n < 1 || n > 360 {
		return 0
	}
	return n
}

func validProvider(c *sdk.ExecutorProviderRequestContext) bool {
	return c.GetProviderKey() == "sandbox" && c.GetPluginId() == "kandev-plugin-cloudflare" && c.GetInstallationId() != "" && c.GetContractVersion() == 1
}

func (p *plugin) ValidateExecutorProfile(ctx context.Context, r *sdk.ValidateExecutorProfileRequest) (*sdk.ValidateExecutorProfileResponse, error) {
	v := &sdk.ValidateExecutorProfileResponse{}
	if !validProvider(r.GetContext()) {
		v.Error = failure("invalid_provider")
		return v, nil
	}
	if lifetime(r.Profile) == 0 {
		v.FieldErrors = []*sdk.ExecutorProviderFieldError{{Field: "lifetime_minutes", Code: "range", MessageId: "invalid_lifetime"}}
		return v, nil
	}
	w, err := p.worker(ctx)
	if err == nil {
		_, err = w.check(ctx)
	}
	if err != nil {
		v.Error = failure("worker_unavailable")
		return v, nil
	}
	v.Capabilities = capabilities()
	return v, nil
}

type resourceState struct {
	Key        string `json:"operation_key"`
	Deployment string `json:"deployment_id"`
}

func operation(c *sdk.ExecutorProviderRequestContext) (command, error) {
	if !validProvider(c) || c.EnvironmentId == "" || c.OperationId == "" {
		return command{}, errWorker
	}
	b, _ := json.Marshal([]string{c.InstallationId, c.ProviderKey, c.EnvironmentId, c.OperationId})
	key := sha256.Sum256(b)
	return command{Key: hex.EncodeToString(key[:]), Generation: strconv.FormatUint(c.EnvironmentGeneration, 10)}, nil
}

func descriptor(c command, r reply) *sdk.ExecutorResourceDescriptor {
	if r.Handle == "" || r.Expires <= 0 || len(r.Handle) > 128 {
		return nil
	}
	state, _ := json.Marshal(resourceState{Key: c.Key, Deployment: c.Deployment})
	return &sdk.ExecutorResourceDescriptor{ResourceHandle: r.Handle, Platform: "linux-amd64", StateVersion: 1, StateJson: string(state), Capabilities: capabilities(), Retention: "bounded", ExpiresAt: timestamp(r.Expires)}
}

func timestamp(ms int64) string { return time.UnixMilli(ms).UTC().Format(time.RFC3339Nano) }

func (p *plugin) begin(ctx context.Context, rc *sdk.ExecutorProviderRequestContext) (*worker, command, error) {
	c, err := operation(rc)
	if err != nil {
		return nil, c, err
	}
	w, err := p.worker(ctx)
	if err != nil {
		return nil, c, err
	}
	c.Deployment, err = w.check(ctx)
	return w, c, err
}

func (p *plugin) RecoverExecutorOperation(ctx context.Context, r *sdk.RecoverExecutorOperationRequest) (*sdk.RecoverExecutorOperationResponse, error) {
	v := &sdk.RecoverExecutorOperationResponse{Outcome: "unknown"}
	w, c, err := p.begin(ctx, r.GetContext())
	if err != nil {
		return v, nil
	}
	result, err := w.call(ctx, "recover", c)
	if err != nil {
		return v, nil
	}
	switch result.Phase {
	case "absent", "expired":
		v.Outcome = "absent"
	case "allocating", "upload", "starting", "ready", "deleting":
		if resource := descriptor(c, result); resource != nil {
			v.Outcome = "found"
			v.Resource = resource
		}
	}
	return v, nil
}

func (p *plugin) resource(ctx context.Context, rc *sdk.ExecutorProviderRequestContext, res *sdk.ExecutorResourceDescriptor) (*worker, command, error) {
	var s resourceState
	c, err := operation(rc)
	if err != nil || res.GetStateVersion() != 1 || res.ResourceHandle == "" || json.Unmarshal([]byte(res.StateJson), &s) != nil || c.Key != s.Key || s.Deployment == "" {
		return nil, c, errWorker
	}
	c.Handle = res.ResourceHandle
	c.Deployment = s.Deployment
	w, err := p.worker(ctx)
	return w, c, err
}

func (p *plugin) InspectExecutorEnvironment(ctx context.Context, r *sdk.InspectExecutorEnvironmentRequest) (*sdk.InspectExecutorEnvironmentResponse, error) {
	v := &sdk.InspectExecutorEnvironmentResponse{State: "unknown"}
	w, c, err := p.resource(ctx, r.GetContext(), r.GetResource())
	if err != nil {
		return v, nil
	}
	result, err := w.call(ctx, "inspect", c)
	if err != nil || result.Handle != c.Handle {
		return v, nil
	}
	v.ExpiresAt = r.Resource.ExpiresAt
	switch result.Phase {
	case "ready":
		v.State = "running"
	case "expired":
		v.State = "absent"
		v.Reason = "expired"
	case "absent":
		v.State = "absent"
	}
	return v, nil
}

func (p *plugin) AttachExecutorEnvironment(ctx context.Context, r *sdk.AttachExecutorEnvironmentRequest) (*sdk.AttachExecutorEnvironmentResponse, error) {
	v := &sdk.AttachExecutorEnvironmentResponse{Error: failure("sandbox_unavailable")}
	w, c, err := p.resource(ctx, r.GetContext(), r.GetResource())
	if err != nil || r.ExpectedRuntimeIdentity == "" {
		return v, nil
	}
	c.Runtime = r.ExpectedRuntimeIdentity
	result, err := w.call(ctx, "attach", c)
	if err == nil && result.Phase == "ready" && result.Handle == c.Handle && result.Runtime == c.Runtime {
		v.Resource = r.Resource
		v.Error = nil
	}
	return v, nil
}

func (p *plugin) DestroyExecutorEnvironment(ctx context.Context, r *sdk.DestroyExecutorEnvironmentRequest) (*sdk.DestroyExecutorEnvironmentResponse, error) {
	v := &sdk.DestroyExecutorEnvironmentResponse{}
	if r.GetCleanupClaim() == "" {
		return v, nil
	}
	w, c, err := p.resource(ctx, r.GetContext(), r.GetResource())
	if err != nil {
		return v, nil
	}
	result, err := w.call(ctx, "destroy", c)
	v.ConfirmedAbsent = err == nil && result.Handle == c.Handle && (result.Phase == "absent" || result.Phase == "expired")
	return v, nil
}

func (p *plugin) ResolveExecutorConnection(ctx context.Context, r *sdk.ResolveExecutorConnectionRequest) (*sdk.ResolveExecutorConnectionResponse, error) {
	v := &sdk.ResolveExecutorConnectionResponse{Error: failure("lease_unavailable")}
	port := r.GetRuntimePort()
	if r.GetPurpose() != "agentctl" || (port != 8765 && (port < 41001 || port > 41100)) {
		return v, nil
	}
	w, c, err := p.resource(ctx, r.GetContext(), r.GetResource())
	if err != nil {
		return v, nil
	}
	c.Port = port
	result, err := w.call(ctx, "lease", c)
	if err != nil || result.Token == "" || result.Expires <= time.Now().UnixMilli() || result.Expires > time.Now().Add(2*time.Minute).UnixMilli() {
		return v, nil
	}
	headers := map[string]string{"X-Kandev-Sandbox-Lease": result.Token}
	v.Lease = &sdk.ExecutorConnectionLease{BaseUrl: w.origin, HttpHeaders: headers, WebsocketHeaders: headers, ExpiresAt: timestamp(result.Expires), Generation: strconv.FormatInt(result.Expires, 10)}
	v.Error = nil
	return v, nil
}
