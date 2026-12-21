# backend/jobs

Durable task facts, atomic submission claims, versions and bounded recovery.

ledger.py owns transitions, attempts, events and scoped discovery over contracts/database.py.

The ledger records truth; admission schedules capacity and the native host executes. UI undo cannot rewind facts.

A `partner_receipt` event binds the native prompt and remote receipt to one attempt without changing the submission version. A provider order belongs to one request and attempt. A conflicting owner blocks registration and lookup. Restart reconciliation skips requests held by an active recovery lease. Credentials and media URLs are excluded.

Focused checks, from the repository root:

```powershell
python -m unittest discover -s tests/backend -p "test_*.py" -v
python -m unittest discover -s tests/generation -p "test_*.py" -v
```
