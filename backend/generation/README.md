# backend/generation

Shared generation/optimization dispatch, recovery, permissions and resource admission.

service.py owns task transitions; admission.py owns capacity/physical leases; optimization.py adapts review DTOs; assembly.py and http.py compose dependencies/routes.

Providers observe results, jobs stores facts, and ComfyUI executes. GPU capacity is shared and fixed at one; unrelated external applications are outside it.

Cloud capacity limits active dispatch workers. A worker releases its permit when it stops tracking a request, and restart does not restore cloud permits from the ledger. The original request and its uncertain outcome remain available for recovery.

Resolve incoming native/view paths through AssetCatalog before matching stored references. Windows case and separator aliases must keep the same rooted identity; never replace this with string lowercasing or a bypass of receipt ownership.

A live dispatch owns its observer. Reopening reads its current ledger state. Recovery of a confirmed original execution can resume polling that provider task ID. It never submits a replacement.

Status views reuse a verified receipt for up to 60 seconds if its filesystem identity, size and timestamps remain unchanged. Explicit result reads still verify the full content hash. H3 video preparation shares the transcode limit with previews and exports.

Focused checks, from the repository root:

```powershell
python -m unittest discover -s tests/generation -p "test_*.py" -v
```
