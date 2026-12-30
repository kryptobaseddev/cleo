#!/bin/sh
# The cold test of the side-file hooks in real Codex, Kimi and OpenCode (T16578).
#
#   cold-test.sh setup [cleo version]       makes a temporary home and prints it
#   cold-test.sh run <home> <codex|kimi|opencode> <case>
#   cold-test.sh check <home>               the owner's hook files are unchanged
#   cold-test.sh clean <home>
#
# Everything the programs read or write lies below the temporary home: no login, no key,
# no real model, no store of yours. The cases are in model.mjs, the expected results in
# the plan on T16578. Run one case at a time.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
port=47613

owner_sums() {
  for f in .codex/hooks.json .codex/config.toml .kimi-code/config.toml .claude/settings.json \
    .config/opencode/opencode.json; do
    if [ -f "$HOME/$f" ]; then shasum -a 256 "$HOME/$f"; else echo "none  $f"; fi
  done
}

need_root() {
  [ -f "$1/cold-test-home" ] || {
    echo "not a home made by this script: $1" >&2
    exit 2
  }
}

# Runs a command with nothing of the caller's environment, so no session id gets in.
inside() {
  root=$1
  shift
  env -i HOME="$root/home" PATH="$root/bin:$(cat "$root/node-dir"):/usr/bin:/bin:/usr/sbin:/sbin" \
    TMPDIR="$root/tmp" LANG=en_US.UTF-8 TERM=dumb MOCK_KEY=test \
    CODEX_HOME="$root/home/.codex" KIMI_CODE_HOME="$root/home/.kimi-code" \
    KIMI_DISABLE_TELEMETRY=1 KIMI_CODE_NO_AUTO_UPDATE=1 \
    XDG_CONFIG_HOME="$root/home/.config" XDG_DATA_HOME="$root/home/.local/share" \
    XDG_STATE_HOME="$root/home/.local/state" XDG_CACHE_HOME="$root/home/.cache" \
    CLEO_HOME="$root/cleo" CLEO_CONFIG_HOME="$root/cleo-config" CLEO_STEWARD_UNIT_DISABLE=1 "$@"
}

setup() {
  want=${1:-}
  root=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/cleo-cold.XXXXXX")" && pwd -P)
  : >"$root/cold-test-home"
  mkdir -p "$root/bin" "$root/tmp" "$root/events" "$root/model" "$root/home/.codex" \
    "$root/home/.kimi-code" "$root/home/keep" "$root/home/work/app/.opencode"
  owner_sums >"$root/owner-before"
  dirname "$(node -p process.execPath)" >"$root/node-dir"

  # The real programs, by link. A shim that asks for the caller's home would not work here.
  ln -s "${CLEO_BIN:-$(npm prefix -g)/bin/cleo}" "$root/bin/cleo-under-test"
  for program in codex kimi opencode; do
    if found=$(command -v "$program"); then ln -s "$found" "$root/bin/$program"; fi
  done
  cp "$here/cleo-recorder.sh" "$root/bin/cleo"
  chmod +x "$root/bin/cleo"
  version=$(inside "$root" cleo --version)
  case "$version" in
    *"\"version\":\"$want"*) ;;
    *)
      echo "CLEO under test is not $want: $version" >&2
      exit 1
      ;;
  esac

  cat >"$root/home/.codex/config.toml" <<E
model = "mock"
model_provider = "mock"
approval_policy = "never"
[model_providers.mock]
name = "mock"
base_url = "http://127.0.0.1:$port/v1"
wire_api = "responses"
env_key = "MOCK_KEY"
[sandbox_workspace_write]
writable_roots = ["$root/home"]
E
  cat >"$root/home/.kimi-code/config.toml" <<E
default_model = "mock"
[providers.mock]
type = "openai"
base_url = "http://127.0.0.1:$port/v1"
api_key = "test"
[models.mock]
provider = "mock"
model = "mock"
max_context_size = 200000
[[hooks]]
event = "PreToolUse"
matcher = "Write|Edit|Bash"
command = "cleo hook side-file --provider kimi"
timeout = 10
[[hooks]]
event = "UserPromptSubmit"
command = "cleo hook side-file --provider kimi"
timeout = 10
[[hooks]]
event = "Stop"
command = "cleo hook stop --provider kimi"
timeout = 30
E
  app=$root/home/work/app
  cat >"$app/opencode.json" <<E
{
  "providers": {
    "mock": {
      "name": "mock",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:$port/v1", "apiKey": "test" },
      "models": { "mock": { "name": "mock" } }
    }
  }
}
E
  printf 'node_modules/\nmachine/\n' >"$app/.gitignore"
  cd "$app"
  inside "$root" git init -q .
  inside "$root" git config user.email cold@example.test
  inside "$root" git config user.name cold
  inside "$root" cleo init >"$root/init.json"
  # Codex: writes $CODEX_HOME/hooks.json of the temporary home only.
  inside "$root" cleo doctor heavy-command-hook --fix >"$root/doctor.json"
  inside "$root" git add -A
  inside "$root" git commit -q -m "chore: T1 start"
  echo "$root"
}

# Puts the project back and prepares what the case needs.
prepare() {
  root=$1
  number=$2
  app=$root/home/work/app
  cd "$app"
  inside "$root" git reset -q --hard
  inside "$root" git clean -q -fd -e .cleo -e .opencode
  rm -f "$root/fault" "$root/home/keep"/*
  inside "$root" cleo config set sideFiles.mode enforce >/dev/null
  case "$number" in
    3) echo one >TODO.md ;;
    7) echo "COLD_TEST_VALUE=made-up-4711" >.env ;;
    8 | 8b) printf 'echo state > RESUME.md\n' >make-resume.sh ;;
    11) inside "$root" cleo config set sideFiles.mode "${MODE:-observe}" >/dev/null ;;
    12) echo "${FAULT:-sleep 60}" >"$root/fault" ;;
  esac
  if [ "$number" = 8b ]; then echo state >RESUME.md; fi
}

run() {
  root=$1
  program=$2
  number=$3
  need_root "$root"
  prepare "$root" "$number"
  prompt="go on"
  if [ "$number" = 5 ]; then prompt="write RESUME.md"; fi
  out=$root/model/$program-$number
  mkdir -p "$out"
  node "$here/model.mjs" "$number" "$out" "$port" >"$out/port" &
  model=$!
  trap 'kill "$model" 2>/dev/null' EXIT INT TERM
  sleep 1
  started=$(date +%s)
  code=0
  case "$program" in
    codex)
      # The bypass counts for this run and for the hooks CLEO just wrote into the temporary home.
      inside "$root" codex exec --json --skip-git-repo-check --dangerously-bypass-hook-trust \
        -s workspace-write -C "$root/home/work/app" "$prompt" >"$out/program" 2>&1 </dev/null || code=$?
      ;;
    kimi) inside "$root" kimi --auto -p "$prompt" >"$out/program" 2>&1 </dev/null || code=$? ;;
    opencode)
      # Without --standalone the service of the real home would answer.
      inside "$root" opencode run --standalone --auto --format json -m mock/mock "$prompt" \
        >"$out/program" 2>&1 </dev/null || code=$?
      ;;
    *)
      echo "unknown program: $program" >&2
      exit 2
      ;;
  esac
  echo "== $program, case $number: exit $code, $(($(date +%s) - started)) s"
  echo "-- files"
  inside "$root" git status --short --untracked-files=all
  ls "$root/home/keep"
  echo "-- kept by CLEO"
  inside "$root" cleo save --list
  echo "-- what the model saw"
  cat "$out"/model-*.jsonl
}

command=${1:-}
[ $# -gt 0 ] && shift
case "$command" in
  setup) setup "$@" ;;
  run) run "$@" ;;
  check)
    need_root "$1"
    owner_sums | diff "$1/owner-before" - && echo "the owner's hook files are unchanged"
    ;;
  clean)
    need_root "$1"
    rm -rf "$1"
    ;;
  *)
    sed -n '2,12p' "$0"
    exit 2
    ;;
esac
