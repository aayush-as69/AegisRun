# AegisRun execution sandbox image (execution plane).
# Build: docker build -t aegisrun-sandbox:latest -f infrastructure/docker/sandbox.Dockerfile .
#
# Toolchains: Python 3.12 (pytest, pyflakes), Node.js 22 (npm), Go 1.24. Rust, Java and C/CMake validators are
# supported by the harness but their toolchains are not in this image (it would triple its size); without them those
# checks report "toolchain not available" and the acceptance gate does not pass. Add them in a derived image if needed.
#
# The harness starts one short-lived container per command from this image with:
#   --network none --read-only --cap-drop ALL --security-opt no-new-privileges --ipc none --init
#   --user <non-root> --memory/--memory-swap --cpus --pids-limit --ulimit nofile/fsize --tmpfs /tmp
#   -v <run dir>:/workspace:rw  plus .git and protected acceptance files re-mounted read-only.
# Optional: AEGIS_SANDBOX_RUNTIME=runsc runs the same container under gVisor.
# The host Docker socket is never mounted into these containers.
FROM node:22.11.0-bookworm-slim AS node
FROM golang:1.24.7-bookworm AS go

FROM python:3.12.8-slim-bookworm
RUN pip install --no-cache-dir "pytest==8.3.5" "pyflakes==3.2.0" \
 && groupadd -g 10001 runner && useradd -m -u 10001 -g 10001 -s /usr/sbin/nologin runner \
 && rm -rf /root/.cache
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && node --version && npm --version
COPY --from=go /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    GOTOOLCHAIN=local GOPROXY=off GOCACHE=/tmp/gocache GOPATH=/tmp/go npm_config_cache=/tmp/.npm
RUN go version
USER 10001:10001
WORKDIR /workspace
