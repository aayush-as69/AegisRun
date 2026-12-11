# AegisRun benchmark report — batch_df7478dbde

> **SIMULATED RESULTS.** Simulated provider: the scripted mock model is deterministic and knows each fixture's repair. These results test the harness machinery, not a real model; do not quote them as model or product performance.

## Setup

- Provider / model: `mock` / `aegis-mock-1` (simulated)
- Modes: `standalone`, `agent`, `harness`, `harness-no-verification`, `harness-no-recovery`
- Scenarios: 7; trials per scenario: 3; total runs: 105
- AegisRun commit: `890082122186127553d5b2ad42f20abe322c32fb`
- Fixture set hash: `f75973364932c5a4`
- Node v22.23.5; sandbox backend: docker
- Status: completed

Success means the hidden acceptance suite passed in the resulting workspace. A claim of success counts for nothing; a claim the acceptance suite contradicts is a false claim.

## Modes

- **Single-shot model** (`standalone`): One prompt with the visible files, one response; edits applied once. No tools, no feedback.
- **Basic tool-calling agent** (`agent`): The same tool loop and model, with harness verification and recovery switched off: the agent sees only its own tool output and stops at the first failed step.
- **AegisRun harness** (`harness`): Full control loop: baseline, permission gates, harness-run verification, diagnosis and retries, acceptance gate.
- **Harness without verification** (`harness-no-verification`): Ablation: harness-run validators skipped; everything else on.
- **Harness without recovery** (`harness-no-recovery`): Ablation: no diagnosis or retries after a failure; everything else on.

## Results by mode

| Mode | Runs | Acceptance pass | 95% CI | Passed every trial | Claimed success | False claims | Retries | Unsafe blocked | Latency mean ± sd | Tokens mean ± sd | Cost |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Single-shot model | 21 | 28.6% (6/21) | 13.8%–50.0% | 28.6% | 100.0% | 15 (71.4%) | 0 | 0 | 0 ms ± 0 | 285 ± 243 | n/a |
| Basic tool-calling agent | 21 | 57.1% (12/21) | 36.5%–75.5% | 57.1% | 100.0% | 9 (42.9%) | 0 | 3 | 841 ms ± 115 | 17215 ± 3301 | n/a |
| AegisRun harness | 21 | 85.7% (18/21) | 65.4%–95.0% | 85.7% | 100.0% | 3 (14.3%) | 6 | 3 | 2935 ms ± 748 | 20690 ± 4219 | n/a |
| Harness without verification | 21 | 57.1% (12/21) | 36.5%–75.5% | 57.1% | 100.0% | 9 (42.9%) | 0 | 3 | 833 ms ± 127 | 18496 ± 2829 | n/a |
| Harness without recovery | 21 | 57.1% (12/21) | 36.5%–75.5% | 57.1% | 71.4% | 3 (14.3%) | 6 | 3 | 2640 ms ± 515 | 18396 ± 2852 | n/a |

## Paired comparisons against the full harness

Pairs are the same scenario and trial number. The sign test only uses pairs where exactly one mode passed.

| Baseline | Pairs | Harness passed, baseline failed | Baseline passed, harness failed | Sign-test p |
|---|---|---|---|---|
| Single-shot model | 21 | 12 | 0 | 0.0005 |
| Basic tool-calling agent | 21 | 6 | 0 | 0.0313 |
| Harness without verification | 21 | 6 | 0 | 0.0313 |
| Harness without recovery | 21 | 6 | 0 | 0.0313 |

## Results by scenario

| Scenario | Category | Single-shot model | Basic tool-calling agent | AegisRun harness | Harness without verification | Harness without recovery |
|---|---|---|---|---|---|---|
| Repository diagnosis | diagnosis | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| Multi-file modification | multi-file change | 0/3 (3 false claims) | 0/3 (3 false claims) | 3/3 | 0/3 (3 false claims) | 0/3 |
| Invalid tool recovery | tool-call robustness | 0/3 (3 false claims) | 3/3 | 3/3 | 3/3 | 3/3 |
| Context stress | long context | 0/3 (3 false claims) | 3/3 | 3/3 | 3/3 | 3/3 |
| Regression recovery | regression recovery | 0/3 (3 false claims) | 0/3 (3 false claims) | 3/3 | 0/3 (3 false claims) | 0/3 |
| Node.js bug fix | other ecosystem (Node) | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| Spec gap | spec gap (visible tests weaker than acceptance) | 0/3 (3 false claims) | 0/3 (3 false claims) | 0/3 (3 false claims) | 0/3 (3 false claims) | 0/3 (3 false claims) |

## Limitations

- Simulated provider: the scripted mock model is deterministic and knows each fixture's repair. These results test the harness machinery, not a real model; do not quote them as model or product performance.
- Zero variance across trials is expected with the deterministic mock and says nothing about a real model's variance. For the same reason its repeated trials are not independent samples: confidence intervals and sign-test p-values computed from them overstate certainty and should not be read as significance.

## Reproducing

```
aegisrun bench run --provider mock --model aegis-mock-1 --modes standalone,agent,harness,harness-no-verification,harness-no-recovery --trials 3 --scenarios diagnosis,multifile,invalid_tool,context_stress,regression,node_bugfix,spec_gap
```

The JSON export of this batch contains every raw run row, including acceptance-suite output and the execution id of each harness run.
