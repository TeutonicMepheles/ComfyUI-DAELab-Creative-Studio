# backend/integrations/comfyui/generation_nodes

Native result-reading node and ComfyUI queue adapter.

node.py reads verified output; native_host.py validates/enqueues owned prompts and queries/cancels matching work.

`cloud_queue.py` selects eligible entries from the host queue under its mutex. It releases reservations after native completion. See [host configuration](../README.md#shared-cloud-queue) for the optional limits and diagnostics.

native_text.py is the internal reference-text output node. It delegates generation
to the installed TextGenerate implementation and records raw/final text plus actual
output-token count. The queue rejects incomplete or limit-reaching text results.

DAELAB.LibTV.VideoGenerate retains its named legacy inputs and five outputs, with optional Autogrow text/image/video/group inputs for the generation panel. The historical name does not enable old LibTV execution.

Focused checks, from the repository root:

```powershell
python -m unittest discover -s tests/generation -p "test_*.py" -v
```

Cancellation checks both task and request under the queue mutex. When the host provides a per-prompt interrupt hook, it can stop one owned run while other prompts are waiting. Legacy global interruption requires exactly one owned runner. Native history confirms the final state.
