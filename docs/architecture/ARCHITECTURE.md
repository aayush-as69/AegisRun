# AegisRun architecture

> **Stack note.** The brief asks for FastAPI + SQLAlchemy + Vite. This build runs inside a platform that mandates
> Next.js (App Router) + PostgreSQL/Drizzle, so the harness is implemented in **JavaScript (no TypeScript sources)** as server modules under
> `src/lib/harness/`, exposed through Next route handlers, with a React/JSX dashboard. The architecture (adapters, tool registry,
> sandbox, state machine, verification, memory, audit chain) is language-independent. The *target* repositories the agent works on are
> Python projects verified with **pytest**.

## System architecture

```mermaid
flowchart LR
  UI[React dashboard<br/>8 pages + SSE] -->|REST / SSE| API[Next route handlers]
  API --> ORCH[Orchestrator<br/>state machine · planning · recovery]
  ORCH -->|proposals only| ADP[Model adapters<br/>mock · OpenAI-compatible · Gemini · registry]
  ORCH --> POL[Policy engine<br/>schema · risk · mode · profile]
  POL -->|approve?| APR[Approval center<br/>hash-bound decisions]
  POL --> TOOLS[Tool registry]
  TOOLS --> SBX[Sandbox<br/>Docker | netns+rlimits]
  TOOLS --> INT[Integrations<br/>Crustdata · Olostep]
  ORCH --> VER[Verification engine<br/>pytest · syntax · imports · lint · config · git diff · custom]
  ORCH --> MEM[Context & memory engine<br/>budget · compaction · retrieval · checkpoints]
  ORCH --> AUD[(PostgreSQL<br/>executions · steps · tool_calls · verifications · approvals · events chain · memories · checkpoints)]
```

## Execution control loop

```mermaid
flowchart TD
  A[Task] --> B[Harness classifies task: type, risk, complexity]
  B --> C[Inspect workspace + retrieve memories]
  C --> D[Model proposes plan] --> E{Plan valid?}
  E -- no, 2 tries --> F[Harness template plan]
  E -- yes --> G
  F --> G[Persist plan · state RUNNING]
  G --> H[Next step]
  H --> I[Model selects tool + arguments]
  I --> J{Schema valid?<br/>integration gate?}
  J -- no --> K[Blocked: planning_failure feedback] --> I
  J -- yes --> L{Policy decision}
  L -- deny --> M[Blocked: permission_denied · never retried] --> I
  L -- approve --> N[WAITING_FOR_APPROVAL<br/>human decision bound to action hash]
  N -- rejected/modify --> M
  N -- approved --> O
  L -- allow --> O[Execute in sandbox · record evidence]
  O --> I
  O -->|step objective met| P{Verify step?}
  P -- yes --> Q[VERIFYING: run validators]
  Q -- all pass --> R[Checkpoint · next step]
  Q -- fail --> S[Diagnose · classify · identical-failure check · backoff]
  S -- retry budget left --> T[RETRYING → back to fix step with structured failure feedback] --> H
  S -- exhausted / repeated / unsafe --> U[FAILED with report]
  R --> H
  R -->|no more steps| V[COMPLETED + evidence report + audit export]
```

## Sandbox security boundary

```mermaid
flowchart LR
  subgraph Untrusted
    M[LLM output] ; W[Scraped web content]
  end
  subgraph Harness[Trusted harness process]
    V[Schema validation] --> P[Policy + approval] --> X[Executor]
  end
  M --> V
  W -.->|sanitized, wrapped as data, never parsed into tool calls| M
  X -->|argv, no shell, scrubbed env| S
  subgraph S[Isolation boundary]
    D[Docker per command: --network none, read-only rootfs, non-root, cap-drop ALL, mem/cpu/pids/fsize limits, .git + tests read-only]
    N[No secure backend: BLOCKED. Dev-only opt-in: unsafe host process]
  end
  S --> WS[(Per-run workspace copy)]
```

The active backend is shown in the UI sidebar and **Integrations & settings**. Without a secure backend nothing runs:
executions fail with `sandbox_unavailable` and setup instructions (see `docs/SANDBOX_SECURITY.md`). Executions are driven
by workers that lease jobs from PostgreSQL, not by the web server (see `docs/EXECUTION_LIFECYCLE.md`).

## Context & memory lifecycle

```mermaid
flowchart LR
  T[Tool output] --> L[Ledger entry<br/>output capped by budget] --> V[Context view]
  V --> B{tokens > 80% budget?}
  B -- yes --> C[Compaction: summarize old outputs<br/>keep file paths · evidence ids · failed attempts · objective · plan]
  C --> V
  V --> CP[Checkpoint after each step]
  CP --> R[Resume after restart from latest checkpoint]
  END[Execution finished] --> D[Distill: task summary · repo structure · issues · validations · decisions] --> LT[(Long-term memory)]
  LT -->|relevance score = token overlap × kind weight + recency| RET[Retrieve top-k within token budget per step]
  RET --> V
```

## Module map

| Module | Files |
|---|---|
| A Orchestrator | `orchestrator.js`, `plan.js` |
| B Tools & sandbox | `tools.js`, `sandbox.js` |
| C Context & memory | `memory.js` |
| D Verification | `verify.js` |
| E Approvals | `orchestrator.js` (`requestApproval`, `decideApproval`), `components/exec.jsx` |
| F Observability | `events.js`, `chain.js`, `report.js`, `metrics.js`, `util.js` (redaction, structured logs) |
| G Adapters | `adapters/index.js`, `adapters/mock.js` |
| Integrations | `integrations/crustdata.js`, `integrations/olostep.js`, `integrations/untrusted.js` |
| Benchmarks / fixtures | `benchmark.js`, `fixtures.js` |
