package main

import (
	"context"
	"testing"

	sdk "github.com/kdlbs/kandev/pluginsdk"
	"github.com/stretchr/testify/require"
)

func TestBootstrapFailure(t *testing.T) {
	for _, scenario := range []string{"checkpoint", "bad-digest", "start", "chunk", "cancel", "admit"} {
		p, h, r := fixture()
		h.failure = scenario
		h.accepted = scenario != "checkpoint"
		h.corrupt = scenario == "bad-digest"
		ctx, cancel := context.WithCancel(t.Context())
		if scenario == "cancel" {
			cancel()
		}
		v, err := p.ProvisionExecutorEnvironment(ctx, r)
		cancel()
		require.NoError(t, err)
		require.NotNil(t, v.Error, scenario)
		if scenario != "start" {
			require.NotContains(t, h.calls, "start")
		}
		if scenario != "cancel" && scenario != "admit" {
			require.NotNil(t, v.Resource)
		}
		if scenario == "checkpoint" {
			require.NotContains(t, h.calls, "chunk")
		}
		if scenario == "admit" {
			h.failure = ""
			recovered, err := p.RecoverExecutorOperation(t.Context(), &sdk.RecoverExecutorOperationRequest{Context: r.Context, Profile: r.Profile})
			require.NoError(t, err)
			require.Equal(t, "found", recovered.Outcome)
		}
	}
}

func TestSandboxLifecycle(t *testing.T) {
	p, h, r := fixture()
	ctx := t.Context()
	v, err := p.ProvisionExecutorEnvironment(ctx, r)
	require.NoError(t, err)
	require.Nil(t, v.Error)
	require.NotContains(t, v.Resource.StateJson, secret)
	require.NotContains(t, v.Resource.StateJson, "nonce-marker")
	require.Equal(t, []string{"check", "admit", "checkpoint:artifact_staging", "chunk", "checkpoint:bootstrapping", "start"}, h.calls)
	p, h, _ = fixture()
	recovery := &sdk.RecoverExecutorOperationRequest{Context: r.Context, Profile: r.Profile}
	h.failure = "recover"
	rec, err := p.RecoverExecutorOperation(ctx, recovery)
	require.NoError(t, err)
	require.Equal(t, "unknown", rec.Outcome)
	h.failure = ""
	rec, err = p.RecoverExecutorOperation(ctx, recovery)
	require.NoError(t, err)
	require.Equal(t, v.Resource.StateJson, rec.Resource.StateJson)
	attach := &sdk.AttachExecutorEnvironmentRequest{Context: r.Context, Resource: v.Resource, ExpectedRuntimeIdentity: "wrong"}
	a, err := p.AttachExecutorEnvironment(ctx, attach)
	require.NoError(t, err)
	require.NotNil(t, a.Error)
	attach.ExpectedRuntimeIdentity = "exec"
	a, err = p.AttachExecutorEnvironment(ctx, attach)
	require.NoError(t, err)
	require.Nil(t, a.Error)
	ins, err := p.InspectExecutorEnvironment(ctx, &sdk.InspectExecutorEnvironmentRequest{Context: r.Context, Resource: a.Resource})
	require.NoError(t, err)
	require.Equal(t, "running", ins.State)
	del := &sdk.DestroyExecutorEnvironmentRequest{Context: r.Context, Resource: v.Resource}
	d, err := p.DestroyExecutorEnvironment(ctx, del)
	require.NoError(t, err)
	require.False(t, d.ConfirmedAbsent)
	del.CleanupClaim = "claim"
	for _, failure := range []string{"destroy", "", ""} {
		h.failure = failure
		d, err = p.DestroyExecutorEnvironment(ctx, del)
		require.NoError(t, err)
		require.Equal(t, failure == "", d.ConfirmedAbsent)
	}
	require.NotContains(t, h.calls, "admit")
}

func TestConnectionLease(t *testing.T) {
	p, _, r := fixture()
	v, _ := p.ProvisionExecutorEnvironment(t.Context(), r)
	for _, port := range []uint32{8765, 41001, 41001, 0, 80} {
		resp, err := p.ResolveExecutorConnection(t.Context(), &sdk.ResolveExecutorConnectionRequest{Context: r.Context, Resource: v.Resource, Purpose: "agentctl", RuntimePort: port})
		require.NoError(t, err)
		if port < 8765 {
			require.Nil(t, resp.Lease)
			continue
		}
		require.NotNil(t, resp.Lease)
		require.Equal(t, origin, resp.Lease.BaseUrl)
		require.Equal(t, resp.Lease.HttpHeaders, resp.Lease.WebsocketHeaders)
		require.Contains(t, resp.Lease.HttpHeaders["X-Kandev-Sandbox-Lease"], "temporary-")
	}
}
