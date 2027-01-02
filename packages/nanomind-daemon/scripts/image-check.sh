#!/usr/bin/env bash
# Builds the daemon's container image for the machine it runs on and checks it.
# It pushes nothing. Needs docker; no other tool on the host.
#
#   packages/nanomind-daemon/scripts/image-check.sh
#
# The build needs the network (base image, npm packages, model files). Every
# container it then starts has no network, except two on a network of their own
# without a way out, which show that another container reaches the daemon.
#
# Exits 0 when every check holds, 1 at the first that does not. The containers
# and the network are removed at the end; the image stays as IMAGE below.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
IMAGE=nanomind-daemon:image-check
NAME=nanomind-image-check-$$
MODELS=/opt/nanomind/models
MODEL_FILES=(nanomind-tme.onnx nanomind-tme.onnx.data tokenizer.json)
INPUT='Check the weather forecast for tomorrow'
WORK=$(mktemp -d)

cleanup() {
  local file
  for file in main disk "${MODEL_FILES[@]}"; do
    docker rm -f "$NAME-$file" >/dev/null 2>&1 || true
  done
  docker network rm "$NAME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

pass() { echo "ok: $*"; }
fail() {
  echo "FAILED: $*" >&2
  exit 1
}

# Node in container $1 runs the script $2 with the arguments after it.
in_node() {
  local container=$1 script=$2
  shift 2
  docker exec "$container" node -e "$script" "$@"
}

# Waits until /health/ready answers 200 in container $1, and prints the
# milliseconds from the start of the container to the open port.
wait_ready() {
  local container=$1 started
  for _ in $(seq 1 60); do
    started=$(docker inspect -f '{{if .State.Running}}{{.State.StartedAt}}{{end}}' "$container")
    if [ -z "$started" ]; then
      docker logs "$container" >&2
      fail "$container ended before it was ready"
    fi
    if in_node "$container" '
      const base = "http://127.0.0.1:47200";
      (async () => {
        if ((await fetch(`${base}/health/ready`)).status !== 200) process.exit(1);
        const { startedAt } = await (await fetch(`${base}/health`)).json();
        console.log(new Date(startedAt) - new Date(process.argv[1]));
      })().catch(() => process.exit(1));
    ' "$started" 2>/dev/null; then
      return 0
    fi
    sleep 0.5
  done
  docker logs "$container" >&2
  fail "$container was not ready in time"
}

# Asks the daemon at host $2 from container $1 to classify INPUT.
infer() {
  in_node "$1" '
    const [host, input] = process.argv.slice(1);
    fetch(`http://${host}:47200/v1/infer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ intent: "INTENT_CHECK", input }),
    }).then(async (response) => {
      const body = await response.json();
      const good = response.status === 200 && body.classification === "classified" && body.result === "benign";
      if (!good) throw new Error(`${response.status} ${JSON.stringify(body)}`);
    }).catch((err) => { console.error(err); process.exit(1); });
  ' "$2" "$INPUT"
}

docker info >/dev/null 2>&1 || fail 'docker is not installed or its engine is not running'

docker build -f "$ROOT/packages/nanomind-daemon/Dockerfile" -t "$IMAGE" "$ROOT"
SIZE=$(docker image inspect -f '{{.Size}}' "$IMAGE")

# As the README starts it, with no network at all.
docker run -d --name "$NAME-main" --network none --read-only \
  --tmpfs /home/node/.nanomind:uid=1000,gid=1000,mode=0700 \
  --tmpfs /run/nanomind:uid=1000,gid=1000,mode=0700 \
  --cap-drop ALL --security-opt no-new-privileges "$IMAGE" >/dev/null
READY=$(wait_ready "$NAME-main")
pass '/health/ready answers 200'
infer "$NAME-main" 127.0.0.1 || fail '/v1/infer did not classify the input'
pass '/v1/infer classifies an input'

# Process 1 is the daemon.
in_node "$NAME-main" '
  const ids = require("node:fs").readFileSync("/proc/1/status", "utf8").match(/^[UG]id:.*$/gm);
  if (ids.length !== 2 || !ids.every((line) => /^.id:(\s+1000){4}$/.test(line))) {
    console.error(ids);
    process.exit(1);
  }
' || fail 'the daemon does not run as user and group 1000'
pass 'the daemon is not root'

# The home folder belongs to the daemon's user, so only a read-only file
# system stops a write there.
in_node "$NAME-main" '
  const { writeFileSync } = require("node:fs");
  const refused = (path, codes) => {
    try {
      writeFileSync(path, "");
    } catch (err) {
      if (codes.includes(err.code)) return;
      throw err;
    }
    throw new Error(`${path} was written`);
  };
  refused("/home/node/probe", ["EROFS"]);
  refused(`${process.argv[1]}/probe`, ["EROFS", "EACCES"]);
' "$MODELS" || fail 'the root file system is not read-only'
pass 'the root file system is read-only'

in_node "$NAME-main" '
  const names = Object.keys(require("node:os").networkInterfaces());
  if (names.join() !== "lo") {
    console.error(names);
    process.exit(1);
  }
' || fail 'the container has a network'
pass 'it ran without a network'

docker kill "$NAME-main" >/dev/null
docker start "$NAME-main" >/dev/null
wait_ready "$NAME-main" >/dev/null
infer "$NAME-main" 127.0.0.1 || fail '/v1/infer did not answer after a hard stop'
pass 'the same container starts again after a hard stop'

# The same without the folders in memory: the PID file and the socket of the
# daemon that was stopped are still there at the next start.
docker network create --internal "$NAME" >/dev/null
docker run -d --name "$NAME-disk" --network "$NAME" --network-alias daemon "$IMAGE" >/dev/null
wait_ready "$NAME-disk" >/dev/null
docker kill "$NAME-disk" >/dev/null
docker cp "$NAME-disk:/home/node/.nanomind/daemon.pid" "$WORK/daemon.pid" >/dev/null
[ "$(cat "$WORK/daemon.pid")" = 1 ] || fail 'the hard stop left no PID file that names process 1'
docker start "$NAME-disk" >/dev/null
wait_ready "$NAME-disk" >/dev/null
pass 'it starts again over the PID file of a hard stop'

docker run --rm --network "$NAME" --entrypoint node "$IMAGE" -e '
  fetch("http://daemon:47200/health/ready").then((r) => process.exit(r.status === 200 ? 0 : 1), (err) => {
    console.error(err);
    process.exit(1);
  });
' || fail 'another container on the same network does not reach the daemon'
pass 'another container on its network reaches it'

# One byte more in one model file, for each of the three, and the daemon ends
# before it opens a port.
for file in "${MODEL_FILES[@]}"; do
  docker create --name "$NAME-$file" --network none "$IMAGE" >/dev/null
  docker cp "$NAME-$file:$MODELS/$file" "$WORK/original" >/dev/null
  { cat "$WORK/original"; echo; } >"$WORK/$file"
  chmod 0644 "$WORK/$file"
  rm -f "$WORK/original"
  docker cp "$WORK/$file" "$NAME-$file:$MODELS/$file" >/dev/null
  docker start "$NAME-$file" >/dev/null
done
for file in "${MODEL_FILES[@]}"; do
  code=$(docker wait "$NAME-$file")
  docker logs "$NAME-$file" >"$WORK/log" 2>&1
  if [ "$code" != 1 ] || ! grep -qF "integrity check failed for $file:" "$WORK/log"; then
    cat "$WORK/log" >&2
    fail "a changed $file did not stop the start (exit $code)"
  fi
done
pass 'a change in any of the three model files stops the start'

docker logs "$NAME-main" >"$WORK/log" 2>&1
grep -q '^Warning: listening on 0\.0\.0\.0' "$WORK/log" || fail 'the log does not warn about the open address'
if grep -qF "$INPUT" "$WORK/log"; then fail 'the log holds the input of a request'; fi
pass 'the log has the warning and no request input'

for _ in $(seq 1 40); do
  HEALTH=$(docker inspect -f '{{.State.Health.Status}}' "$NAME-main")
  [ "$HEALTH" = healthy ] && break
  sleep 1
done
[ "$HEALTH" = healthy ] || fail "the health check reports $HEALTH"
pass 'the health check reports healthy'

echo "image size: $((SIZE / 1000000)) MB ($SIZE bytes)"
echo "time to ready: $READY ms from container start to open port"
