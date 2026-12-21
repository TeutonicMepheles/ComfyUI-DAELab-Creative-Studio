# backend/generation

Shared generation/optimization dispatch, recovery, permissions and resource admission.

service.py owns task transitions; admission.py owns capacity/physical leases; optimization.py adapts review DTOs; assembly.py and http.py compose dependencies/routes.

Providers observe results, jobs stores facts, and ComfyUI executes. GPU capacity is shared and fixed at one; unrelated external applications are outside it.

Cloud capacity limits live dispatch workers. With the [shared native queue](../integrations/comfyui/README.md#shared-cloud-queue), a Studio media worker and its native prompt share a permit until both finish. Restart does not restore cloud permits from the ledger. The original request and its uncertain outcome remain available for recovery.

[Video recovery](../../docs/INSTALLATION.md#取消和取回原视频) uses the original execution under its worker lock. A rejected login leaves the lookup budget unchanged. A running response resumes observation without a new submission. A request-specific OS lock protects lookup, polling and retrieval across hosts sharing the ledger. The worker claims a completed lookup before downloading. The catalog checks the download hash before registration.

A successful commit notifies the host about a verified video. A verified status read can reconcile an existing failed entry when a different host completed the same order. This notification has no submission path. An unavailable host cannot roll back the ledger.

Resolve incoming native/view paths through AssetCatalog before matching stored references. Windows case and separator aliases must keep the same rooted identity; never replace this with string lowercasing or a bypass of receipt ownership.

A live dispatch owns its observer. Reopening reads its current ledger state. Recovery of a confirmed original execution can resume polling that provider task ID. It never submits a replacement.

Status views reuse a verified receipt for up to 60 seconds if its filesystem identity, size and timestamps remain unchanged. Explicit result reads still verify the full content hash. H3 video preparation shares the transcode limit with previews and exports.

Focused checks, from the repository root:

```powershell
python -m unittest discover -s tests/generation -p "test_*.py" -v
```
