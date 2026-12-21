# backend/integrations/comfyui/generation_nodes

Native result-reading node and ComfyUI queue adapter.

node.py reads verified output; native_host.py validates/enqueues owned prompts and queries/cancels matching work.

`cloud_queue.py` classifies authenticated Studio media submissions. The [shared cloud queue](../README.md#shared-cloud-queue) selects native jobs and releases reservations at completion.

native_text.py is the internal reference-text output node. It delegates generation
to the installed TextGenerate implementation and records raw/final text plus actual
output-token count. The queue rejects incomplete or limit-reaching text results.

DAELAB.LibTV.VideoGenerate retains its named legacy inputs and five outputs, with optional Autogrow text/image/video/group inputs for the generation panel. The historical name does not enable old LibTV execution.

Focused checks, from the repository root:

```powershell
python -m unittest discover -s tests/generation -p "test_*.py" -v
```

Cancellation checks both task and request under the queue mutex. When the host provides a per-prompt interrupt hook, it can stop one owned run while other prompts are waiting. Legacy global interruption requires exactly one owned runner. Native history confirms the final state.

For [recovered Partner videos](../../../../docs/INSTALLATION.md#取消和取回原视频), `native_host.py` replaces a matching failed entry under the queue mutex after the ledger commits success. File checks and the native queue notification run outside the mutex. The adapter never inserts missing history or starts another execution.
