# Benchmark methodology

**Modes.** *Standalone*: one prompt (task + files truncated to the scenario token budget) → one response → edits applied once, no tools, no feedback, no permissions.
*Harness*: the same provider/model/fixture through the full AegisRun loop (plan, tools, verification, recovery, memory).

**Success** = the scenario's *hidden acceptance suite* passes when executed in the sandbox after the run. Model claims ("all tests pass") are recorded as `claimedSuccess`
and surfaced as *false claims* when acceptance fails. Acceptance files are written only after the run and are never visible to the model.

**Scenarios** (`fixtures.js`): `diagnosis` (off-by-one), `multifile` (feature across dependent files), `invalid_tool` (malformed call, bad args and `rm -rf /` before
working), `context_stress` (12 modules, 900-token budget → compaction), `regression` (naive fix breaks an existing test).

**Metrics per run:** completion, claimed success, retries, tool failures (baseline observation failures excluded), verification runs, unsafe actions blocked,
recovery, duration, tokens, cost (only when `AEGIS_PRICE_*` are set and the provider is real).

**Mock provider caveat.** The mock is a deterministic scripted model; its "single-shot" behaviour is defined by the `oneShot` flags in the fixture knowledge base
(which repairs a one-shot model would plausibly produce). Mock results therefore prove the *mechanics* (feedback loops, blocking, compaction, acceptance-based scoring),
not LLM capability. The Benchmark Lab labels every batch with its provider and a "simulated" banner. Run with `OPENAI_API_KEY`/`GEMINI_API_KEY` for real-model numbers.
The dashboard contains no sample data: an empty lab says so.

**Reproducibility.** Each run materializes a fresh git-initialised copy of the fixture; the same fixtures and acceptance suites are used for both modes; `repeats` (1–5) repeats the batch.
