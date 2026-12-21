# tests/generation

`test_media_paths.py` covers canonical input/result paths, Windows aliases, root containment and immutable receipt ownership. Preserve the first failing run when extending these regressions.

Deterministic generation, optimization, admission and original-task recovery regressions.

test_service.py covers durable dispatch/results; cancellation/fence tests cover races; test_parameters.py compares frozen requests; qwen_test_binding.py is test-owned.

Temporary SQLite and real synthetic media validation exercise product boundaries without live models.

`test_cloud_queue.py` covers weighted admission, native ownership, per-prompt interruption and delayed sibling completion. `test_resource_admission.py` covers shared permits, batch dispatch, cancellation and idempotency.

`test_partner_receipts.py` exercises interruption during dispatch and provider cancellation outcomes. `test_original_video.py` covers competing owners and hosts, cancellation during lookup, expired login, legacy receipts, missing files and video integrity. Both use offline fixtures.

`test_recovered_history.py` checks H3 history reconciliation, receipt verification, concurrent status reads, ownership changes, cleared history and notification failure. `test_original_video.py` also verifies completion after resumed Seedance polling.

Focused checks, from the repository root:

```powershell
python -m unittest discover -s tests/generation -p "test_*.py" -v
```
