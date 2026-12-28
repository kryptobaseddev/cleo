#!/bin/bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$repo_root"
fixture_root=scripts/bench
out_dir=${OUT_DIR:-temp/T15057/agentmbx-0.5.124-clean-ab}
candidate_version=${CANDIDATE_VERSION:-0.5.124}
candidate_tag=${candidate_version##*.}
lock_path=${LOCK_PATH:-$fixture_root/agentmbx-0.5.124-lock.json}
if [[ ! -f "$lock_path" ]]; then
  echo "benchmark lock is required: $lock_path" >&2
  exit 2
fi
export OUT_DIR="$out_dir" CANDIDATE_VERSION="$candidate_version"
LOCK_PATH="$lock_path" RUN_AB_PATH="$fixture_root/agentmbx-run-ab.sh" ANALYZER_PATH="$fixture_root/agentmbx-analyze-ab.mjs" \
BENCHMARK_PATH="$fixture_root/agentmbx-transport.mjs" BASELINE_PATH="$fixture_root/agentmbx-baseline.json" \
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { createHash } from "node:crypto";
  const lock = JSON.parse(readFileSync(process.env.LOCK_PATH, "utf8"));
  if (lock.schema !== "cleo.agentmbx-benchmark-lock/v1" || lock.status !== "ready" || lock.execution.authorized !== true || lock.benchmarkExecuted !== false) {
    throw new Error("benchmark lock is pending or unauthorized");
  }
  if (lock.execution.outputDirectory !== process.env.OUT_DIR || lock.agentmbx.candidate.version !== process.env.CANDIDATE_VERSION) {
    throw new Error("benchmark lock does not match this output directory or candidate");
  }
  const sides = [lock.agentmbx.baseline, lock.agentmbx.candidate];
  if (sides[0].version === sides[1].version) throw new Error("benchmark lock versions must be distinct");
  for (const side of sides) {
    for (const field of ["integrity", "shasum"]) {
      if (typeof side[field] !== "string" || !side[field]) throw new Error(`benchmark lock is missing ${side.version} ${field}`);
    }
  }
  if (typeof sides[1].gitCommit !== "string" || !sides[1].gitCommit) throw new Error("benchmark lock is missing the candidate gitCommit");
  for (const field of ["sourceHead", "mainCiRun", "macSmokeEvidence", "restartTrialEvidence", "releasedVersion", "releasedCommit", "packageTarball", "packageIntegrity"]) {
    if (typeof lock.cleo[field] !== "string" || !lock.cleo[field]) throw new Error(`benchmark lock is missing cleo.${field}`);
  }
  if (lock.cleo.releasedVersion.replace(/^v/, "") !== lock.cleo.plannedVersion || lock.cleo.releasedCommit !== lock.cleo.sourceHead) {
    throw new Error("benchmark lock release does not match the planned main-cut candidate");
  }
  if (lock.cleo.continuityAncestryVerified !== true) throw new Error("benchmark lock is missing release continuity evidence");
  if (lock.supersededCleoCandidates?.some((candidate) => candidate.bumpHead === lock.cleo.sourceHead)) {
    throw new Error("benchmark lock names a superseded candidate");
  }
  const files = {
    runAbSha256: process.env.RUN_AB_PATH,
    analyzerSha256: process.env.ANALYZER_PATH,
    benchmarkSha256: process.env.BENCHMARK_PATH,
    storedBaselineSha256: process.env.BASELINE_PATH,
  };
  for (const [field, path] of Object.entries(files)) {
    const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (lock.sources[field] !== actual) throw new Error(`benchmark lock hash mismatch: ${field}`);
  }
'
if [[ "${AGENTMBX_AB_GUARD_ONLY:-0}" == "1" ]]; then
  exit 0
fi
mkdir -p "$out_dir"
: > "$out_dir/load.log"
: > "$out_dir/results.jsonl"

quiet=0
while true; do
  load=$(sysctl -n vm.loadavg | awk '{print $2}')
  if ! pgrep -f '[p]npm run build|[c]leo run.*full-build|[c]leo run.*class build' >/dev/null && awk -v value="$load" 'BEGIN { exit !(value <= 4.0) }'; then
    quiet=$((quiet + 1))
  else
    quiet=0
  fi
  if [[ $quiet -ge 3 ]]; then
    break
  fi
  sleep 20
done

run_one() {
  local label=$1
  local version=$2
  local transport=$3
  local runs=$4
  local compare=$5
  local report="$out_dir/${label}.json"
  {
    printf '\n=== %s before ===\n' "$label"
    date -u +%Y-%m-%dT%H:%M:%SZ
    uptime
  } >> "$out_dir/load.log"
  echo "running $label"
  if [[ $compare == yes ]]; then
    env -u CLAUDE_CONFIG_DIR -u AGENTMBX_CHECKOUT AGENTMBX_FIXTURE_VERSION="$version" \
      cleo run --wait --class test -- node scripts/bench/agentmbx-transport.mjs \
        --transport "$transport" --runs "$runs" --out "$report" \
        --compare scripts/bench/agentmbx-baseline.json > "$out_dir/${label}.log" 2>&1
  else
    env -u CLAUDE_CONFIG_DIR -u AGENTMBX_CHECKOUT AGENTMBX_FIXTURE_VERSION="$version" \
      cleo run --wait --class test -- node scripts/bench/agentmbx-transport.mjs \
        --transport "$transport" --runs "$runs" --out "$report" > "$out_dir/${label}.log" 2>&1
  fi
  REPORT_PATH="$report" LOCK_PATH="$lock_path" EXPECTED_VERSION="$version" EXPECTED_RUNS="$runs" EXPECTED_TRANSPORT="$transport" node --input-type=module -e '
    import { readFileSync, appendFileSync } from "node:fs";
    import { computeArtifactSha256 } from "./scripts/bench/agentmbx-transport.mjs";
    const lock = JSON.parse(readFileSync(process.env.LOCK_PATH, "utf8"));
    const side = [lock.agentmbx.baseline, lock.agentmbx.candidate]
      .find((artifact) => artifact.version === process.env.EXPECTED_VERSION);
    if (!side) throw new Error(`version is absent from the benchmark lock: ${process.env.EXPECTED_VERSION}`);
    const report = JSON.parse(readFileSync(process.env.REPORT_PATH, "utf8"));
    if (!report.valid || report.environment.agentmbxVersion !== process.env.EXPECTED_VERSION || report.configuration.runs !== Number(process.env.EXPECTED_RUNS)) {
      throw new Error(`invalid report ${process.env.REPORT_PATH}`);
    }
    if (report.provenance?.artifactSha256 !== computeArtifactSha256(report)) {
      throw new Error(`report digest does not match its contents: ${process.env.REPORT_PATH}`);
    }
    if (report.transport !== process.env.EXPECTED_TRANSPORT) throw new Error(`transport does not match the run: ${process.env.REPORT_PATH}`);
    for (const field of ["payloadBytes", "backlog", "history", "concurrency", "warmupRuns", "durability"]) {
      if (report.configuration[field] !== lock.workload[field]) throw new Error(`workload ${field} does not match the lock: ${process.env.REPORT_PATH}`);
    }
    if (report.environment.cpu !== lock.hardware.cpu || report.environment.totalMemoryBytes !== lock.hardware.memoryBytes || report.environment.arch !== lock.hardware.architecture) {
      throw new Error(`hardware does not match the lock: ${process.env.REPORT_PATH}`);
    }
    if (report.environment.agentmbxSource !== "npm-package") {
      throw new Error(`report is not an npm-package fixture: ${process.env.REPORT_PATH}`);
    }
    if (report.environment.agentmbxRegistryIntegrity !== side.integrity || report.environment.agentmbxRegistryShasum !== side.shasum) {
      throw new Error(`npm artifact does not match the benchmark lock: ${process.env.REPORT_PATH}`);
    }
    if (side.gitCommit && report.environment.agentmbxSha !== side.gitCommit) {
      throw new Error(`git commit does not match the benchmark lock: ${process.env.REPORT_PATH}`);
    }
    const direct = report.scenarios["local-direct-cli"];
    const group = report.scenarios["local-group-cli"];
    const replay = report.scenarios["replay-10k-history-cli"];
    if (report.transport === "mbxrpc1-pooled") {
      for (const scenario of [direct, group]) {
        if (!Array.isArray(scenario.stageSamples) || scenario.stageSamples.length !== Number(process.env.EXPECTED_RUNS)) {
          throw new Error(`missing stage samples ${process.env.REPORT_PATH}`);
        }
        for (const sample of scenario.stageSamples) {
          if (!sample.stages || typeof sample.stages !== "object" || Array.isArray(sample.stages) || Object.keys(sample.stages).length === 0) {
            throw new Error(`missing daemon stages ${process.env.REPORT_PATH}`);
          }
        }
      }
    }
    if (direct.counters.delivered !== direct.counters.expectedDeliveries || group.counters.delivered !== group.counters.expectedDeliveries || direct.counters.messageLoss !== 0 || group.counters.messageLoss !== 0) {
      throw new Error(`delivery mismatch ${process.env.REPORT_PATH}`);
    }
    const expectedReplayRows = 10000 + Number(process.env.EXPECTED_RUNS) + 2;
    if (replay.counters.requiredFactsVerified !== 10000 || replay.counters.stableIdsVerified !== expectedReplayRows || replay.counters.exactBodiesVerified !== expectedReplayRows || replay.counters.stableIdRetrieved !== true || replay.counters.requiredFactRetained !== true) {
      throw new Error(`replay mismatch ${process.env.REPORT_PATH}`);
    }
    const row = {
      label: process.env.REPORT_PATH.split("/").at(-1).replace(/\.json$/, ""),
      version: report.environment.agentmbxVersion,
      runs: report.configuration.runs,
      directP50: direct.latency.p50Ms,
      directP95: direct.latency.p95Ms,
      groupP50: group.latency.p50Ms,
      groupP95: group.latency.p95Ms,
      replayP50: replay.latency.p50Ms,
      replayP95: replay.latency.p95Ms,
      replayInputTokens: replay.resources.inputTokens,
      directDelivered: direct.counters.delivered,
      groupDelivered: group.counters.delivered,
      stableFacts: replay.counters.requiredFactsVerified,
      stableIds: replay.counters.stableIdsVerified,
      exactBodies: replay.counters.exactBodiesVerified,
      artifactSha256: report.provenance.artifactSha256,
    };
    appendFileSync(`${process.env.OUT_DIR}/results.jsonl`, JSON.stringify(row) + "\n");
  '
  {
    printf '=== %s after ===\n' "$label"
    date -u +%Y-%m-%dT%H:%M:%SZ
    uptime
  } >> "$out_dir/load.log"
}

run_one cli-104-n10-a 0.5.104 cli 10 no
run_one rpc-104-n10-a 0.5.104 mbxrpc1-pooled 10 yes
run_one "rpc-${candidate_tag}-n10-b" "$candidate_version" mbxrpc1-pooled 10 yes
run_one rpc-104-n10-c 0.5.104 mbxrpc1-pooled 10 yes
run_one "rpc-${candidate_tag}-n10-d" "$candidate_version" mbxrpc1-pooled 10 yes
run_one cli-104-n50-e 0.5.104 cli 50 no
run_one rpc-104-n50-f 0.5.104 mbxrpc1-pooled 50 no
run_one "rpc-${candidate_tag}-n50-g" "$candidate_version" mbxrpc1-pooled 50 no
run_one rpc-104-n50-h 0.5.104 mbxrpc1-pooled 50 no
run_one "rpc-${candidate_tag}-n50-i" "$candidate_version" mbxrpc1-pooled 50 no

echo "benchmark runbook complete"
