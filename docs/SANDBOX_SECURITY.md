# Sandbox security

Implementation: `src/lib/harness/sandbox.js`, `src/lib/harness/protected.js`, `src/lib/harness/tools.js`.
Tests: `tests/unit/sandbox-hardening.test.mjs`, `tests/unit/security.test.mjs`, `tests/unit/protected-vault.test.mjs`.

## Principle: fail closed

`detectBackend()` decides, before every execution and (cached for 30 s) before every command, whether anything may run.

| Situation | Result |
|---|---|
| Docker reachable, sandbox image present, configured runtime (if any) registered | `ready, secure` → commands run in containers |
| Docker missing / daemon down / image missing / `AEGIS_SANDBOX_RUNTIME` not registered | **blocked**. Execution ends `FAILED` with `sandbox_unavailable`; the `sandbox.unavailable` event records the reasons and the setup instructions. No command runs. |
| `AEGIS_SANDBOX=unsafe-process` without `AEGIS_ALLOW_UNSAFE_SANDBOX=1` | blocked |
| `AEGIS_SANDBOX=unsafe-process` + `AEGIS_ALLOW_UNSAFE_SANDBOX=1`, `NODE_ENV≠production` | runs as host child processes (network namespace + rlimits when available). Reported as **UNSAFE** in `sandbox.selected`, the UI and `/api/settings`. Do not run untrusted code. |
| same, but `NODE_ENV=production` | blocked |

The tests check that a blocked sandbox really runs nothing (a marker file is not created).

## Container profile

One short-lived container per command (`buildDockerArgs`, unit-tested):

```
docker run --rm --name aegis-<random> --init [--runtime runsc]
  --network none --user <non-root uid:gid> --cap-drop ALL --security-opt no-new-privileges
  --read-only --ipc none --memory <m> --memory-swap <m> --cpus 1 --pids-limit 128
  --ulimit nofile=256:256 --ulimit fsize=<50 MiB>
  --tmpfs /tmp:rw,exec,nosuid,nodev,mode=1777,size=256m
  -v <run dir>:/workspace:rw
  -v <run dir>/.git:/workspace/.git:ro            # host-side git reads it
  -v <run dir>/tests:/workspace/tests:ro          # protected acceptance files
  -w /workspace -e HOME=/tmp  aegisrun-sandbox:latest  <argv>
```

* The host Docker socket is never mounted into sandboxes (asserted in tests).
* `/tmp` is executable: `go test` and similar toolchains build and run binaries there, and the workspace is writable and
  executable anyway, so `noexec` would not add a boundary. It is `nosuid,nodev` and size-limited.
* Network: always `none`, except the harness-owned dependency install (`verification.install`), whose command is fixed by
  the harness, runs with lifecycle scripts disabled and no secrets in its environment. Docker cannot restrict it to the
  package registry; restrict egress at the host or network level if that matters for your deployment.
* Agent commands may run `npm test`/`npm run`, `node <file>`, `go build|test|vet|run|fmt`, `cargo build|test|check|clippy|fmt`
  (always `--offline`); `npm install`, `npx`, `yarn`, `pnpm`, `go get/install`, `cargo install` are denied.
* If the server runs as root the container still runs as uid 10001 and the run directory is handed over to that uid.
* Timeouts and output overflow remove the container by name (`docker rm -f`), not only the client.
* Disk: per-file size limit (`fsize`) plus a workspace quota checked after each command (`AEGIS_SANDBOX_DISK_QUOTA_MB`).
* Concurrency: at most `AEGIS_SANDBOX_MAX_CONCURRENCY` sandboxed commands per process; the rest wait.
* gVisor: set `AEGIS_SANDBOX_RUNTIME=runsc`. If Docker does not list that runtime, execution is blocked (never silently runc).
* Rootless Docker is detected and reported (`rootless: true`).

Verified on this repository with real containers: no network, read-only root FS, uid ≠ 0, tests and `.git` read-only,
Docker socket unreachable, workspace writable, fork bomb stopped by the PID limit, memory hog killed, output flood
truncated, timed-out container removed, disk quota detected.

## Filesystem protection (all backends)

`resolveInWorkspace()` rejects: absolute paths, drive letters, `~`, UNC paths, `..` segments, NUL bytes, symlinks that
resolve outside the workspace, dangling symlinks, `.git/**`, `.env*`, SSH keys, `*.pem|key|p12|pfx`, `.npmrc`,
`.pypirc`, `.netrc`, `.git-credentials`. The shell tool runs without a shell, on an allowlist, rejects metacharacters,
and refuses arguments that point outside the workspace.

## Host-side git

`git_status`, `git_diff` and the git-diff validator run git on the host. Repository content must not be able to make the
host execute anything, so git runs with `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `HOME` outside the
workspace and `-c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.pager=cat -c core.editor=true
-c core.sshCommand=false -c protocol.allow=never`. `.git` is read-only inside containers, and file tools cannot address it.
(The original code was exploitable here; see ENGINEERING_AUDIT.md S1.)

## Acceptance oracle

See `VERIFICATION_ENGINE.md`: protected files are vaulted outside the runs root at creation, re-mounted read-only during
execution, and verification runs against a snapshot with the vault restored.

## Denials stay denied

A denied or rejected action is recorded by *effect* (`delete`, `write`, `network`) and *targets*. Any later action with an
equivalent effect on an overlapping target is blocked before execution, whichever tool expresses it (`delete_file` →
`shell rm` / `mv` / `write_file ""`). After every action the harness also checks the files a denial protects; if a script
changed them, they are restored and the action is reported as `security.bypass_blocked`.

## What this does not protect against

* Kernel or container-runtime escapes (runc shares the host kernel). Use gVisor or a VM-isolated runtime for hostile code.
* The worker process controls the Docker daemon. Treat worker hosts as privileged; prefer rootless Docker.
* The unsafe dev mode has no filesystem isolation.
* No API authentication yet (see ENGINEERING_AUDIT.md S9).
