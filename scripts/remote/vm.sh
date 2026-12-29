#!/bin/bash
# Runs inside the job VM as root and follows the Linux jobs of .github/workflows/ci.yml: native
# addons, frozen install, build, then the requested steps as the unprivileged user "runner".
# Every step leaves <name>.log and <name>.exit in /root/results.
# "prepare" ends with the build, "steps" runs the tests and the command; the host stores the build
# output in between. /cache is a private layer over the host's read-only cache.
set -uo pipefail
PHASE=${1:?prepare|steps} SOURCE=${2:?repository} NATIVE=${3:?key of the native addons}
JOB=/root/job OUT=/root/results
W=/home/runner/work/cleo/cleo
spec() { sed -n "s/^$1=//p" "$JOB/spec.env" | head -1; }
SHA=$(spec SHA) TYPECHECK=$(spec TYPECHECK) BUILD=$(spec BUILD) STUDIO=$(spec STUDIO)

fatal() { echo "$1" | tee "$OUT/fatal.txt"; exit 6; }
as_runner() {
  runuser -u runner -- env -i HOME=/home/runner USER=runner LOGNAME=runner SHELL=/bin/bash LANG=C.UTF-8 CI=true \
    PATH="/cache/node-$NODE/bin:/cache/tools-$PNPM/bin:/home/runner/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    npm_config_update_notifier=false npm_config_store_dir=/cache/pnpm-store ${HEAP:+NODE_OPTIONS=$HEAP} \
    ${SESSION:+XDG_RUNTIME_DIR=$SESSION} bash -c "cd '$W' && $1"
}
step() { # step <name> <shell>
  local t rc; t=$(date +%s)
  as_runner "$2" > "$OUT/$1.log" 2>&1; rc=$?
  echo "$rc" > "$OUT/$1.exit"
  echo "PHASE $1=$(( $(date +%s) - t ))s exit=$rc" | tee -a "$OUT/phases.txt"
  return "$rc"
}
must() { step "$@" || { tail -40 "$OUT/$1.log"; fatal "$1 failed"; }; }
keep() { # keep <outbox file> <tar arguments...>
  local to=/home/runner/outbox/$1; shift
  as_runner "tar czf $to.part $* && mv $to.part $to" || echo "not kept for later jobs: $to"
}
NODE=none PNPM=none
versions() {
  NODE=$(jq -r '.engines.node' "$W/package.json" | tr -d '>=^~ ')
  PNPM=$(jq -r '.packageManager' "$W/package.json" | sed 's/^pnpm@//; s/+.*//')
  [[ "$NODE" =~ ^[0-9.]+$ && "$PNPM" =~ ^[0-9.]+$ ]] || fatal "no exact node or pnpm version"
}

# A systemd user manager for "runner", as on CI's runners: the packed smoke puts its commands into user scopes.
user_session() {
  local dir; dir=/run/user/$(id -u runner)
  loginctl enable-linger runner
  for _ in $(seq 1 30); do
    if [ -S "$dir/bus" ]; then SESSION=$dir; return; fi
    sleep 1
  done
  echo "NO_USER_SESSION: systemd-run --user does not work in this run"
}

prepare() {
# Node sizes its heap by the machine: give tsc and the builds what they get on CI's 16 GiB runner.
HEAP=--max-old-space-size=4096
id runner >/dev/null 2>&1 || useradd -m -s /bin/bash runner
# CI's runner has /tmp on disk. In memory, every file there counts against the memory limit of the scope that writes it.
if [ "$(stat -f -c %T /tmp)" = tmpfs ]; then
  umount -l /tmp && chmod 1777 /tmp && echo "/tmp was in memory, now on disk" | tee -a "$OUT/phases.txt"
fi
if [ -d /cache-ro ]; then
  mkdir -p /cache /var/cache-layer/new /var/cache-layer/work
  mount -t overlay overlay -o lowerdir=/cache-ro,upperdir=/var/cache-layer/new,workdir=/var/cache-layer/work /cache || fatal "no cache layer"
fi
chown runner: /cache
install -d -o runner -g runner /home/runner/work /home/runner/work/cleo /home/runner/outbox
git config --system --add safe.directory "$SOURCE"
git config --system --add safe.directory /srv/cleo/mirror.git
git config --system user.name "CLEO remote run"
git config --system user.email "remote-run@example.invalid"

# 1. The exact commit.
runuser -u runner -- git clone -q --shared --no-checkout "$SOURCE" "$W" \
  && runuser -u runner -- git -C "$W" checkout -q --detach "$SHA" || fatal "checkout failed"
runuser -u runner -- git -C "$W" rev-parse --verify HEAD > "$OUT/tree-sha.txt"
[ "$(cat "$OUT/tree-sha.txt")" = "$SHA" ] || fatal "wrong commit"

# 2. The tools CI uses, each fetched once and checked against its published checksum.
versions
RG=14.1.1
if [ ! -d "/cache/node-$NODE" ]; then
  t=$(mktemp -d /cache/tmp.XXXXXX); n=node-v$NODE-linux-x64.tar.xz
  (cd "$t" && curl -fsSLO "https://nodejs.org/dist/v$NODE/$n" && curl -fsSLO "https://nodejs.org/dist/v$NODE/SHASUMS256.txt" \
    && grep " $n\$" SHASUMS256.txt | sha256sum -c --quiet && mkdir node && tar xJf "$n" --strip-components=1 -C node) || fatal "node download failed"
  mv -T "$t/node" "/cache/node-$NODE" 2>/dev/null; rm -rf "$t"
fi
if [ ! -d "/cache/tools-$PNPM" ]; then
  t=$(mktemp -d /cache/tmp.XXXXXX); chmod 755 "$t"
  d=ripgrep-$RG-x86_64-unknown-linux-musl
  (cd "$t" && PATH="/cache/node-$NODE/bin:$PATH" npm install -g --silent --prefix "$t/tools" "pnpm@$PNPM" \
    && curl -fsSLO "https://github.com/BurntSushi/ripgrep/releases/download/$RG/$d.tar.gz" \
    && curl -fsSLO "https://github.com/BurntSushi/ripgrep/releases/download/$RG/$d.tar.gz.sha256" \
    && sha256sum -c --quiet "$d.tar.gz.sha256" && tar xzf "$d.tar.gz" && cp "$d/rg" tools/bin/) || fatal "pnpm or ripgrep download failed"
  mv -T "$t/tools" "/cache/tools-$PNPM" 2>/dev/null; rm -rf "$t"
fi

# 3. Native addons: rebuilt only when their Rust source changed.
need_build=0
if [ "$BUILD$STUDIO" != 00 ] || [ -s "$JOB/test.txt" ] || [ -s "$JOB/cmd.sh" ]; then need_build=1; fi
if [ "$need_build" = 1 ]; then
  native=/cache/native/$NATIVE.tgz
  if [ -f "$native" ]; then
    must native "tar xzf $native"
  else
    must rust "curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none && rustup toolchain install"
    must native "cargo build --release -p worktree-napi && cp target/release/libworktree_napi.so crates/worktree-napi/worktree-napi.linux-x64-gnu.node \
      && pnpm --filter @cleocode/cant run build:napi"
    keep native.tgz crates/worktree-napi/worktree-napi.linux-x64-gnu.node packages/cant/napi
  fi
fi
must install "pnpm install --frozen-lockfile --prefer-offline"
cmp -s "$W/node_modules/.pnpm/lock.yaml" "$W/pnpm-lock.yaml" && echo true > "$OUT/frozen-lock.txt"

# 4. The requested steps. The type check runs from source, before any build output exists.
if [ "$TYPECHECK" = 1 ]; then
  step typecheck "pnpm run typecheck"
  as_runner "rm -rf packages/*/dist packages/*/tsconfig.tsbuildinfo"
fi
if [ "$need_build" = 1 ]; then
  built=/cache/build/$SHA.tgz
  if [ "$BUILD" = 0 ] && [ -f "$built" ]; then
    must restore-build "tar xzf $built"
  else
    must build "pnpm run build"
    as_runner "{ git ls-files --others --ignored --exclude-standard --directory; git ls-files --others --exclude-standard; } \
      | grep -vE '(^|/)node_modules/?\$' | grep -vE '^target/?\$' | sort -u > /tmp/build-output.list"
    keep build.tgz -T /tmp/build-output.list
  fi
fi
# The steps after the build in "Build release JavaScript and Studio content" of ci.yml.
if [ "$STUDIO" = 1 ]; then
  must studio "pnpm --filter @cleocode/brain run build && pnpm --filter @cleocode/studio exec svelte-kit sync \
    && pnpm --filter @cleocode/studio run build && node packages/cleo/scripts/copy-studio-dist.mjs"
fi
}

steps() {
versions
user_session
if [ -s "$JOB/test.txt" ]; then
  must studio-types "pnpm --filter @cleocode/studio exec svelte-kit sync"
  files=$(tr '\n' ' ' < "$JOB/test.txt")
  step test "pnpm exec vitest run $files --reporter=default --reporter=json --outputFile.json=/tmp/vitest.json"
  # Repository-relative file names, so `cleo verify --evidence test-run:<this file>` works in any checkout.
  jq --arg w "$W/" '.testResults[].name |= ltrimstr($w)' /tmp/vitest.json > "$OUT/vitest.json"
  # vitest exits 0 when only some of the named files exist in a project: every one must have run.
  while read -r f; do
    jq -e --arg f "$f" 'any(.testResults[]; .name == $f and (.assertionResults | length) > 0)' "$OUT/vitest.json" >/dev/null 2>&1 \
      || { echo "NOT RUN: $f" | tee -a "$OUT/test.log"; echo 1 > "$OUT/test.exit"; }
  done < "$JOB/test.txt"
fi
if [ -s "$JOB/cmd.sh" ]; then
  install -m 644 "$JOB/cmd.sh" /tmp/cmd.sh
  step cmd "bash /tmp/cmd.sh"
fi

# 5. Tracked files a step changed, so a result never hides an edited tree.
runuser -u runner -- git -C "$W" status --porcelain --untracked-files=no > "$OUT/tracked-changes.txt"
for f in "$OUT"/*.exit; do [ "$(cat "$f")" = 0 ] || exit 1; done
}

case "$PHASE" in prepare) prepare ;; steps) steps ;; *) exit 2 ;; esac
