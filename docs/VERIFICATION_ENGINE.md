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

### Other ecosystems (`ecosystems.js`)

Detected from the workspace and run in the sandbox (no network) against the acceptance snapshot:

| Ecosystem | Detected by | Validators | Tested here |
|---|---|---|---|
| Node.js | `package.json` | `npm test`, `npm run lint`, `npm run typecheck`, `npm run build` (each only if the script exists; npm's placeholder test script is ignored); otherwise `node --check` over all JS files | yes, real `npm test` in the sandbox |
| Go | `go.mod` | `go build ./...`, `go vet ./...`, `go test ./...` (`GOPROXY=off`) | yes |
| Rust | `Cargo.toml` | `cargo test --offline`, `cargo clippy --offline -D warnings` (skipped if clippy is absent) | toolchain not in image: verified to fail as "could not run" |
| Java | `pom.xml` / `build.gradle(.kts)` | `mvn -o test` / `gradle test --offline` (or `./gradlew`) | no |
| C/C++ | `CMakeLists.txt` | configure, build, `ctest` | no |

A toolchain missing from the sandbox image is an **infrastructure failure**: the check is reported as "could not run",
and the acceptance gate does not pass. The published image ships Python, Node 22 and Go; add others in a derived image.

**Dependencies.** Validators never download anything. With `verification.install: true` the harness runs
`npm ci --ignore-scripts` (or `npm install --ignore-scripts` without a lockfile) once before planning. It is the only
sandboxed command with network access, its argv comes from the harness, lifecycle scripts are disabled, and it is
recorded as `dependencies.install_started` / `installed` / `install_failed`. Installed `node_modules` are hard-linked into
each verification snapshot. Without it, a project that declares dependencies but has no `node_modules` fails
verification with an explanation.

HTTP/schema assertions and Playwright validators are **not implemented**.

## Protected acceptance files (anti-cheating)

1. At creation (`createExecution`), every protected file — `tests/**`, `test/**`, `test_*.py`, `*_test.py`, `*_test.go`,
   `conftest.py`, `*.test|spec.*`, `__tests__/**`, `jest|vitest|playwright|karma|ava.config.*`, `.mocharc.*`,
   `aegis.verify.json`, `pytest.ini`, `tox.ini`, plus `protectedPaths` from the request —
   is copied to `DATA_DIR/vault/<execution>/` with a sha256 manifest. The vault is outside `DATA_DIR/runs`, which is the only
   directory sandboxes can mount.
2. During execution those files are refused by file tools and mounted read-only inside containers.
3. Each verification round builds a fresh snapshot: workspace files, minus every protected-pattern file, plus the vault
   copies. Validators that execute code run there. Deleting a failing test, weakening an assertion or adding a
   `conftest.py` that skips tests changes nothing about what is executed, and `protected_integrity` reports it.
4. The vault manifest hash is re-checked on every read; a modified vault copy is an error, not a pass.
5. `package.json` as a whole stays editable (changing dependencies can be a legitimate fix), but its `scripts` are sealed:
   the snapshot restores the original scripts, so rewriting `"test"` to `exit 0` still runs the real tests, and the
   integrity check reports `package.json#scripts`.

Known gap: test-runner options inside general config files (`[tool.pytest.ini_options]` in `pyproject.toml`,
`setup.cfg`) are not sealed; Rust unit tests inside `src/` (`#[cfg(test)]`) cannot be separated from the code.

Not covered: hard-coded expected outputs in non-test source (that is a correctness question for the tests themselves).

## Acceptance gate

`acceptanceGate()` (pure; `tests/unit/acceptance.test.mjs`) runs when all steps are done, in state `VERIFYING`.
COMPLETED requires:

1. at least one non-baseline verification round with recorded exit codes;
2. every validator in the latest round passed;
3. `protected_integrity` passed in that round whenever a vault exists;
4. every validator in `requiredValidators` (request option) ran in that round;
5. no state-changing tool call succeeded after that round started;
6. at least one **functional** check ran: integrity, git-diff and JSON-config checks alone cannot complete an execution,
   so a repository with no tests, build or lint ends FAILED ("no functional check ran") instead of passing vacuously.

Otherwise the execution ends `FAILED` with the reasons in `acceptance.evaluated`. Plans always contain a verify step:
`validatePlan` appends one if the model omitted it, and `validateDag` rejects plans where a fix is not followed by verification.

## Evidence

Each verification row stores type, validator command, exit code, pass/fail, output (truncated to 6 KB, redacted),
duration and round. Evidence hashes per record and test-count parsing beyond pytest's summary line are **not yet**
stored separately; the hash chain covers the `verification.finished` events.
