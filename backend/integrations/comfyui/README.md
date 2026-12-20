# backend/integrations/comfyui

ComfyUI assembly, duplicate-install protection, diagnostics and local-model configuration.

bootstrap.py checks ownership; services.py composes catalog/ledger; local_generation.py reads explicit configuration; asset_api.py exposes catalog operations.

The host retains its native queue and lifecycle. To load Creative Canvas alongside Studio, authorize `ComfyUI-DAELab-Creative-Canvas` in `user/daelab/coexistence.json` and set `layerOwners.canvas` to `studio`. The updated Canvas package yields its canvas registrations to Studio. Studio checks the four canvas node owners and the single material-output handler after all packages load.

### Shared cloud queue

On a cooperative ComfyUI host with per-prompt interruption and the default worker setting, create `user/daelab/cloud-concurrency.json` containing `{"version":1,"enabled":true}` and restart. Remove it or set `enabled` to `false` and restart to restore the original scheduling. No host files change.

`cloud_concurrency.py` enables ten cloud slots per server and retains one ordinary workflow at a time. Studio media and text dispatch share capacity with supported CNL badge, exhibition and edit graphs. CNL supplies the graph classification when installed. Mixed graphs still require local admission. Independent remote rows can overlap. Explicit review, permit and prior-result dependencies remain ordered.

`GET /daelab/studio/capabilities` returns `cloudConcurrency`. A null value means the policy is inactive. `active` counts occupied slots, `queued` counts waiting Studio dispatches and `nativePending` counts queued cloud prompts. One native prompt may reserve multiple slots. Interrupting local polling leaves remote billing and completion uncertain.

Focused checks, from the repository root:

```powershell
python -m unittest discover -s tests/unit -p "test_*.py" -v
python -m unittest discover -s tests/host -p "test_*.py" -v
```
