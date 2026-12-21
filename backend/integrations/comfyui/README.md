# backend/integrations/comfyui

ComfyUI assembly, duplicate-install protection, diagnostics and local-model configuration.

bootstrap.py checks ownership; services.py composes catalog/ledger; local_generation.py reads explicit configuration; asset_api.py exposes catalog operations.

The host retains its native queue and lifecycle. To load Creative Canvas alongside Studio, authorize `ComfyUI-DAELab-Creative-Canvas` in `user/daelab/coexistence.json` and set `layerOwners.canvas` to `studio`. The updated Canvas package yields its canvas registrations to Studio. Studio checks the four canvas node owners and the single material-output handler after all packages load.

### Shared cloud queue

See [installation and diagnostics](../../../docs/INSTALLATION.md#云端任务并发) for supported layouts, defaults and the opt-out. Each package ships the same `cloud_concurrency.py`, `partner_receipts.py` and `paired_install.py`. Registration joins the host instance in either load order. `bootstrap.py` validates ownership before registering contested nodes.

`CloudQueue` selects runnable prompts under the native queue mutex. Authenticated Studio dispatch and native execution share the same reservation. CNL supplies its application classifier and uses the same budget for direct text work. Failure on one branch holds that prompt's reservations until sibling calls finish. Local and unrecognized graphs retain one ordinary lane.

`partner_receipts.py` observes owned media prompts at the native Partner request boundary. `original_video.py` queries a verified receipt only during [explicit recovery](../../../docs/INSTALLATION.md#取消和取回原视频). `legacy_video_receipt.py` matches a single pre-upgrade request/response pair under the configured temporary root.

`GET /daelab/studio/capabilities` returns `cloudConcurrency` or null if disabled. The shared diagnostic reports occupied slots in `active`, waiting direct dispatches in `queued` and pending native cloud prompts in `nativePending`. One prompt can use multiple slots.

Focused checks, from the repository root:

```powershell
python -m unittest discover -s tests/unit -p "test_*.py" -v
python -m unittest discover -s tests/host -p "test_*.py" -v
```
