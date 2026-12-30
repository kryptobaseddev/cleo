#!/usr/bin/env bash
# T16649 AC1 on a clean Linux computer. $1: what npm installs. $2: `full` (a user service manager
# and an agent) or `bare` (neither). Ends before a sign-in to a real account.
set -uo pipefail
spec=$1 kind=$2 here=$(cd "$(dirname "$0")" && pwd)
launcher="$HOME/.local/share/agentmbx/bin/agentmbx"
fails=0
check() { # name, command...
  local name=$1; shift
  if "$@" > /tmp/check.log 2>&1; then echo "PASS  $name"; else echo "FAIL  $name"; tail -c 600 /tmp/check.log; echo; fails=$((fails + 1)); fi
}
data() { node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").at(-1));process.exit(eval(process.argv[2])?0:1)' "$1" "$2"; }
login() { env -u CI "${@:2}" cleo login nexus --api-url http://127.0.0.1:4499 --no-browser < /dev/null > "$1.json" 2> "$1.err"; }

echo "== clean"
check 'no agentmbx before' bash -c '! command -v agentmbx && [ ! -e "$HOME/.local/share/agentmbx" ]'
if [ "$kind" = full ]; then npm install -g @openai/codex > /dev/null 2>&1; mkdir -p "$HOME/.codex"; fi

echo "== npm install -g $spec"
npm install -g "$spec" > install.log 2>&1 || { tail -40 install.log; exit 1; }
cleo --version
check 'npm put no agentmbx on PATH' bash -c '! command -v agentmbx'
root="$(npm root -g)/@cleocode/cleo"
echo "bundled agentmbx: $(node -p 'require(process.argv[1]).version' "$root/node_modules/agentmbx/package.json")"

node "$here/nexus-stub.mjs" 4499 > stub.log 2>&1 &
stub=$!
sleep 1
work=$(mktemp -d) && cd "$work" || exit 1

echo "== a CI run installs nothing"
login ci CI=true
check 'sign-in succeeds' data ci.json 'd.success'
check 'declined' data ci.json 'd.data.agentmbx.setup.state==="declined"'
check 'nothing installed' test ! -e "$launcher"

echo "== the sign-in of an agent"
start=$(date +%s)
login first
echo "took $(($(date +%s) - start)) s"
cat first.err
node -e 'const d=JSON.parse(require("fs").readFileSync("first.json","utf8").trim().split("\n").at(-1));console.log(JSON.stringify(d.data?.agentmbx??d.error,null,1))'
check 'sign-in succeeds' data first.json 'd.success'
check 'the command is there' "$launcher" --version
check 'says how to undo it' grep -q 'To undo it' first.err
check 'no owner key was made' bash -c 'cd "$HOME/.local/share/agentmbx" && [ -f config.json ] && [ ! -e owner.key ] && [ ! -e owner.json ]'
if [ "$kind" = full ]; then
  check 'set up' data first.json 'd.data.agentmbx.setup.state==="done"'
  check 'names Codex to restart' data first.json 'd.data.agentmbx.setup.restart.includes("Codex")'
  check 'says that Codex asks for trust' grep -q 'Codex asks once' first.err
  check 'Codex has the mail tools' grep -q 'mcp_servers.mbx' "$HOME/.codex/config.toml"
  check 'the service answers' bash -c '"$0" version --json | grep -q "\"reachable\": *true"' "$launcher"
else
  check 'names what failed' data first.json 'd.data.agentmbx.setup.state==="failed"&&d.data.agentmbx.setup.reason&&d.data.agentmbx.setup.fix'
fi

echo "== a second sign-in"
login second
check 'sign-in succeeds' data second.json 'd.success'
check 'sets nothing up again' data second.json '!d.data.agentmbx.setup'

echo "== undo"
if [ "$kind" = full ]; then
  undo=$(node -p 'JSON.parse(require("fs").readFileSync("first.json","utf8").trim().split("\n").at(-1)).data.agentmbx.setup.undo')
  check 'the undo command works' bash -c "$undo"
  check 'Codex has no mail tools' bash -c '! grep -q "mcp_servers.mbx" "$HOME/.codex/config.toml"'
  check 'the service is stopped' bash -c '! systemctl --user is-active --quiet agentmbx.service'
fi
kill "$stub"
echo "== calls of the stub"; sort "$OLDPWD/stub.log" | uniq -c
echo "NOT TRIED: the link to a real account. It starts with: cleo login nexus --api-url https://api.staging.cleocode.dev"
echo "$fails failed"
[ "$fails" -eq 0 ]
