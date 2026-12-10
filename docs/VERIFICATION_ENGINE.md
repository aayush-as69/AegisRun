# Verification engine

Implementation: `verify.js`, `protected.js`, `acceptance.js`. The model's claims are never an input to any of these.

## Validators (current)

| Type | What runs | Where |
|---|---|---|
| `protected_integrity` | sha256 of every protected file in the workspace vs the vault copy; reports modified / deleted / added | host, read-only |
| `pytest` | `python -m pytest -q` | sandbox, in the acceptance snapshot |
| `syntax` | `ast.parse` over all `.py` files | sandbox, snapshot |
| `imports` | `importlib.import_module` for every non-test module | sandbox, snapshot |
| `lint` | `python -m pyflakes .` | sandbox, snapshot |
| `config` | JSON parse of every `.json`, JSON-schema checks from `aegis.verify.json` | host, snapshot |
| `git_diff` | protected files must not appear in `git diff`/untracked | host (hardened git), workspace |
| `custom` | user `verifyCommands`, parsed by the same shell policy as agent commands | sandbox, snapshot |
| `evidence` | research tasks: every external record has source/endpoint/retrieval metadata | host |

Only Python ecosystems are supported today. JavaScript, Java, C/C++, Go, Rust, Playwright and HTTP/schema validators
from the specification are **not implemented** (see ROADMAP.md).

## Protected acceptance files (anti-cheating)

1. At creation (`createExecution`), every protected file — `tests/**`, `test_*.py`, `*_test.py`, `conftest.py`,
   `*.test|spec.*`, `__tests__/**`, `aegis.verify.json`, `pytest.ini`, `tox.ini`, plus `protectedPaths` from the request —
   is copied to `DATA_DIR/vault/<execution>/` with a sha256 manifest. The vault is outside `DATA_DIR/runs`, which is the only
   directory sandboxes can mount.
2. During execution those files are refused by file tools and mounted read-only inside containers.
3. Each verification round builds a fresh snapshot: workspace files, minus every protected-pattern file, plus the vault
   copies. Validators that execute code run there. Deleting a failing test, weakening an assertion or adding a
   `conftest.py` that skips tests changes nothing about what is executed, and `protected_integrity` reports it.
4. The vault manifest hash is re-checked on every read; a modified vault copy is an error, not a pass.

Not covered: hard-coded expected outputs in non-test source (that is a correctness question for the tests themselves).

## Acceptance gate

`acceptanceGate()` (pure; `tests/unit/acceptance.test.mjs`) runs when all steps are done, in state `VERIFYING`.
COMPLETED requires:

1. at least one non-baseline verification round with recorded exit codes;
2. every validator in the latest round passed;
3. `protected_integrity` passed in that round whenever a vault exists;
4. every validator in `requiredValidators` (request option) ran in that round;
5. no state-changing tool call succeeded after that round started.

Otherwise the execution ends `FAILED` with the reasons in `acceptance.evaluated`. Plans always contain a verify step:
`validatePlan` appends one if the model omitted it, and `validateDag` rejects plans where a fix is not followed by verification.

## Evidence

Each verification row stores type, validator command, exit code, pass/fail, output (truncated to 6 KB, redacted),
duration and round. Evidence hashes per record and test-count parsing beyond pytest's summary line are **not yet**
stored separately; the hash chain covers the `verification.finished` events.
