# AegisRun execution sandbox image (execution plane).
# Build: docker build -t aegisrun-sandbox:latest -f infrastructure/docker/sandbox.Dockerfile .
#
# The harness starts one short-lived container per command from this image with:
#   --network none --read-only --cap-drop ALL --security-opt no-new-privileges --ipc none --init
#   --user <non-root> --memory/--memory-swap --cpus --pids-limit --ulimit nofile/fsize --tmpfs /tmp(noexec)
#   -v <run dir>:/workspace:rw  plus .git and protected acceptance files re-mounted read-only.
# Optional: AEGIS_SANDBOX_RUNTIME=runsc runs the same container under gVisor.
# The host Docker socket is never mounted into these containers.
FROM python:3.12-slim-bookworm
RUN pip install --no-cache-dir "pytest==8.3.5" "pyflakes==3.2.0" \
 && groupadd -g 10001 runner && useradd -m -u 10001 -g 10001 -s /usr/sbin/nologin runner \
 && rm -rf /root/.cache
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
USER 10001:10001
WORKDIR /workspace
