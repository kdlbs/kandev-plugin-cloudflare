package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"time"

	sdk "github.com/kdlbs/kandev/pluginsdk"
)

type bootstrap struct {
	Nonce     string `json:"nonce"`
	Port      uint32 `json:"runtime_port"`
	API       string `json:"api_url"`
	Execution string `json:"execution_id"`
	Artifact  string `json:"artifact_id"`
}

func (b bootstrap) valid(rc *sdk.ExecutorProviderRequestContext) bool {
	u, err := url.Parse(b.API)
	return err == nil && u.Scheme == "https" && u.Hostname() != "" && u.User == nil && u.RawQuery == "" && u.Fragment == "" && b.Nonce != "" && b.Port == 8765 && b.Execution != "" && b.Execution == rc.GetExecutionId() && b.Artifact == "agentctl"
}

func (p *plugin) ProvisionExecutorEnvironment(ctx context.Context, r *sdk.ProvisionExecutorEnvironmentRequest) (*sdk.ProvisionExecutorEnvironmentResponse, error) {
	v := &sdk.ProvisionExecutorEnvironmentResponse{Error: failure("invalid_bootstrap")}
	var b bootstrap
	rc := r.GetContext()
	minutes := lifetime(r.GetProfile())
	host, ok := p.Host().(sdk.ExecutorProviderHost)
	if !ok || minutes == 0 || json.Unmarshal([]byte(r.GetBootstrapJson()), &b) != nil || !b.valid(rc) {
		return v, nil
	}
	v.Error = failure("worker_unavailable")
	w, c, err := p.begin(ctx, rc)
	if err != nil {
		return v, nil
	}
	api := host.ExecutorProvider()
	if api == nil {
		return v, nil
	}
	report(ctx, api, rc, "provision")
	c.Minutes = minutes
	c.Runtime = b.Execution
	c.Digest = rc.InputDigest
	result, err := w.call(ctx, "admit", c)
	if err != nil || result.Runtime != b.Execution {
		return v, nil
	}
	v.Resource = descriptor(c, result)
	if v.Resource == nil || result.Expires <= time.Now().UnixMilli() {
		return v, nil
	}
	if result.Phase == "ready" {
		v.Error = nil
		return v, nil
	}
	v.Error = failure("bootstrap_failed")
	if result.Phase != "upload" || result.Size != 0 {
		return v, nil
	}
	if !checkpoint(ctx, api, rc, v.Resource, "artifact_staging") {
		return v, nil
	}
	report(ctx, api, rc, "artifact")
	c.Handle = result.Handle
	digest, size, err := w.transfer(ctx, api, rc, c)
	if err != nil || !checkpoint(ctx, api, rc, v.Resource, "bootstrapping") {
		return v, nil
	}
	report(ctx, api, rc, "bootstrap")
	c.Size, c.SHA256, c.Port, c.Nonce, c.API = size, digest, b.Port, b.Nonce, b.API
	ready, err := w.call(ctx, "start", c)
	if err != nil || ready.Phase != "ready" || ready.Handle != c.Handle {
		return v, nil
	}
	report(ctx, api, rc, "readiness")
	v.Error = nil
	return v, nil
}

func report(ctx context.Context, api sdk.ExecutorProviderHostAPI, rc *sdk.ExecutorProviderRequestContext, stage string) {
	_, _ = api.ReportExecutorProgress(ctx, &sdk.ReportExecutorProgressRequest{Context: rc, Stage: stage, Total: 1, Completed: 1})
}

func checkpoint(ctx context.Context, api sdk.ExecutorProviderHostAPI, rc *sdk.ExecutorProviderRequestContext, res *sdk.ExecutorResourceDescriptor, phase string) bool {
	response, err := api.CheckpointExecutorResource(ctx, &sdk.CheckpointExecutorResourceRequest{Context: rc, Resource: res, Phase: phase})
	return err == nil && response.GetAccepted()
}

func (w *worker) transfer(ctx context.Context, api sdk.ExecutorProviderHostAPI, rc *sdk.ExecutorProviderRequestContext, c command) (string, int, error) {
	const batch = 4 << 20
	req := &sdk.ReadExecutorRuntimeArtifactRequest{Context: rc, ArtifactId: "agentctl", Platform: "linux-amd64"}
	hash := sha256.New()
	var total uint64
	var index uint32
	var digest string
	var final bool
	err := api.ReadExecutorRuntimeArtifact(ctx, req, func(part *sdk.ExecutorRuntimeArtifactChunk) error {
		if part == nil || final || part.ChunkIndex != index || part.ArtifactId != req.ArtifactId || len(part.Data) == 0 || len(part.Data) > sdk.MaxExecutorRuntimeArtifactChunkBytes {
			return errWorker
		}
		if index == 0 {
			total, digest = part.TotalSizeBytes, part.Sha256
		}
		index++
		if part.TotalSizeBytes != total || part.Sha256 != digest || total > 128<<20 || uint64(c.Offset+len(c.Data)+len(part.Data)) > total {
			return errWorker
		}
		hash.Write(part.Data)
		final = part.Final
		if final && hex.EncodeToString(hash.Sum(nil)) != digest {
			return errWorker
		}
		if len(c.Data)+len(part.Data) > batch {
			if err := w.flush(ctx, &c); err != nil {
				return err
			}
		}
		c.Data = append(c.Data, part.Data...)
		if final {
			return w.flush(ctx, &c)
		}
		return nil
	})
	if err != nil || !final || uint64(c.Offset) != total {
		return "", 0, errWorker
	}
	return digest, c.Offset, nil
}

func (w *worker) flush(ctx context.Context, c *command) error {
	result, err := w.call(ctx, "chunk", *c)
	if err != nil || result.Handle != c.Handle || result.Phase != "upload" || result.Size != c.Offset+len(c.Data) {
		return errWorker
	}
	c.Offset = result.Size
	c.Data = c.Data[:0]
	return nil
}
