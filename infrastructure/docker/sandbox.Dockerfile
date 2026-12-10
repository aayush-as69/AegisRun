# AegisRun execution sandbox image. Build: docker build -t aegisrun-sandbox:latest -f infrastructure/docker/sandbox.Dockerfile .
# The harness runs every command with: --network none --read-only --cap-drop ALL --security-opt no-new-privileges
#   --memory 1024m --cpus 1 --pids-limit 128 --tmpfs /tmp, mounting only the per-run workspace copy at /workspace.
FROM python:3.12-slim
RUN pip install --no-cache-dir pytest pyflakes && useradd -m -u 10001 runner
USER 10001
WORKDIR /workspace
