import { readFileSync, writeFileSync } from 'node:fs';
import { computeArtifactSha256 } from './agentmbx-transport.mjs';

const root = process.env.BENCH_ROOT ?? 'temp/T15057/agentmbx-0.5.124-clean-ab';
const baselineVersion = '0.5.104';
const candidateVersion = process.env.CANDIDATE_VERSION ?? '0.5.124';
const candidateTag = candidateVersion.split('.').at(-1);
const reports = new Map();
const rows = readFileSync(`${root}/results.jsonl`, 'utf8')
  .trim()
  .split('\n')
  .filter(Boolean)
  .map(JSON.parse)
  .map((row) => {
    const report = JSON.parse(readFileSync(`${root}/${row.label}.json`, 'utf8'));
    reports.set(row.label, report);
    if (report.provenance?.artifactSha256 !== computeArtifactSha256(report)) {
      throw new Error(`report digest does not match its contents in ${row.label}`);
    }
    const replay = report.scenarios['replay-10k-history-cli'];
    const { counters, resources } = replay;
    if (
      report.valid !== true ||
      !Number.isSafeInteger(resources.inputTokens) ||
      resources.inputTokens <= 0 ||
      resources.tokenizer !== 'cl100k_base' ||
      !Number.isSafeInteger(counters.replayMessages) ||
      counters.replayMessages <= 0 ||
      counters.requiredFactsVerified !== report.configuration.history ||
      counters.stableIdRetrieved !== true ||
      counters.requiredFactRetained !== true ||
      counters.stableIdsVerified !== counters.replayMessages ||
      counters.exactBodiesVerified !== counters.replayMessages
    ) {
      throw new Error(`invalid replay token evidence in ${row.label}`);
    }
    for (const scenarioName of ['local-direct-cli', 'local-group-cli']) {
      const stageSamples = report.scenarios[scenarioName].stageSamples;
      if (report.transport === 'mbxrpc1-pooled') {
        if (!Array.isArray(stageSamples) || stageSamples.length !== report.configuration.runs) {
          throw new Error(`missing ${scenarioName} stage samples in ${row.label}`);
        }
        for (const sample of stageSamples) {
          if (
            !sample.stages ||
            typeof sample.stages !== 'object' ||
            Array.isArray(sample.stages) ||
            Object.keys(sample.stages).length === 0
          ) {
            throw new Error(`missing daemon stages in ${row.label}`);
          }
        }
      }
    }
    if (
      row.version !== report.environment.agentmbxVersion ||
      row.runs !== report.configuration.runs ||
      (row.replayInputTokens !== undefined && row.replayInputTokens !== resources.inputTokens) ||
      (row.replayMessages !== undefined && row.replayMessages !== counters.replayMessages) ||
      (row.stableFacts !== undefined && row.stableFacts !== counters.requiredFactsVerified) ||
      (row.stableIds !== undefined && row.stableIds !== counters.stableIdsVerified) ||
      (row.exactBodies !== undefined && row.exactBodies !== counters.exactBodiesVerified)
    ) {
      throw new Error(`summary and raw replay evidence disagree in ${row.label}`);
    }
    return {
      ...row,
      replayInputTokens: resources.inputTokens,
      replayMessages: counters.replayMessages,
      tokenizer: resources.tokenizer,
      stableFacts: counters.requiredFactsVerified,
      stableIds: counters.stableIdsVerified,
      exactBodies: counters.exactBodiesVerified,
    };
  });
const fingerprint = (report) =>
  JSON.stringify({
    environment: ['node', 'platform', 'arch', 'cpu', 'totalMemoryBytes', 'cleoSha'].map((key) => [
      key,
      report.environment[key],
    ]),
    configuration: [
      'payloadBytes',
      'backlog',
      'history',
      'concurrency',
      'warmupRuns',
      'durability',
    ].map((key) => [key, report.configuration[key]]),
  });
const firstReport = reports.values().next().value;
if (!firstReport) throw new Error('no benchmark reports');
const expectedFingerprint = fingerprint(firstReport);
for (const [label, report] of reports) {
  if (fingerprint(report) !== expectedFingerprint)
    throw new Error(`hardware, runtime or workload differs in ${label}`);
}
const byLabel = new Map(rows.map((row) => [row.label, row]));
const n10Only = process.env.BENCH_N10_ONLY === '1';
const expected = [
  'cli-104-n10-a',
  'rpc-104-n10-a',
  `rpc-${candidateTag}-n10-b`,
  'rpc-104-n10-c',
  `rpc-${candidateTag}-n10-d`,
];
if (!n10Only) {
  expected.push(
    'cli-104-n50-e',
    'rpc-104-n50-f',
    `rpc-${candidateTag}-n50-g`,
    'rpc-104-n50-h',
    `rpc-${candidateTag}-n50-i`,
  );
}
if (rows.length !== expected.length || expected.some((label) => !byLabel.has(label))) {
  throw new Error(`expected ${expected.length} complete reports, found ${rows.length}`);
}
const round = (value) => Math.round(value * 1000) / 1000;
const median = (values) => {
  if (values.length === 0 || values.some((value) => !Number.isFinite(value))) {
    throw new Error('cannot take a median of missing or non-numeric values');
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const reductionFromMedian = (group, baseline, baselineTokens) => {
  const comparable = group.map(
    (row) => row.replayMessages === baseline.replayMessages && row.tokenizer === baseline.tokenizer,
  );
  if (comparable.every((value) => !value)) return null;
  if (comparable.some((value) => !value)) {
    throw new Error('cannot mix comparable and incomparable token pairs in one median');
  }
  return percentReduction(baselineTokens, round(median(group.map((row) => row.replayInputTokens))));
};
const sameReplayWorkload = (group) =>
  group.length > 0 &&
  group.every(
    (row) => row.replayMessages === group[0].replayMessages && row.tokenizer === group[0].tokenizer,
  );
const ratio = (baseline, candidate) => round(baseline / candidate);
const percentReduction = (baseline, candidate) => round(((baseline - candidate) / baseline) * 100);
const storedBaselineReport = JSON.parse(
  readFileSync('scripts/bench/agentmbx-baseline.json', 'utf8'),
);
const storedReplay = storedBaselineReport.scenarios['replay-10k-history-cli'];
const stored = {
  directP95: 344.038,
  groupP95: 363.809,
  directP50: 291.519,
  groupP50: 304.082,
  replayInputTokens: storedReplay.resources.inputTokens,
  replayMessages: storedReplay.counters.replayMessages,
  tokenizer: storedReplay.resources.tokenizer,
};

function scenarioMetrics(label, scenarioName) {
  const report = JSON.parse(readFileSync(`${root}/${label}.json`, 'utf8'));
  const scenario = report.scenarios[scenarioName];
  return {
    p99Ms: scenario.latency.p99Ms,
    throughputMessagesPerSecond: scenario.latency.messagesPerSecond,
    harnessCpuMs: scenario.resources.harnessCpuMs,
    harnessMaxRssBytes: scenario.resources.harnessMaxRssBytes,
    storeBytes: scenario.resources.storeBytes,
    walBytes: scenario.resources.walBytes,
  };
}

function medianMetrics(rows, scenarioName) {
  const metrics = rows.map((row) => scenarioMetrics(row.label, scenarioName));
  return Object.fromEntries(
    Object.keys(metrics[0]).map((key) => [key, round(median(metrics.map((row) => row[key])))]),
  );
}

function stageSummaries(rows, scenarioName) {
  const samples = new Map();
  for (const row of rows) {
    const report = JSON.parse(readFileSync(`${root}/${row.label}.json`, 'utf8'));
    for (const sample of report.scenarios[scenarioName].stageSamples ?? []) {
      for (const [stage, ms] of Object.entries(sample.stages ?? {})) {
        if (!Number.isFinite(ms)) throw new Error(`invalid stage ${stage} in ${row.label}`);
        (samples.get(stage) ?? samples.set(stage, []).get(stage)).push(ms);
      }
    }
  }
  const percentile = (values, p) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
  };
  return Object.fromEntries(
    [...samples].map(([stage, values]) => [
      stage,
      {
        count: values.length,
        p50Ms: round(percentile(values, 0.5)),
        p95Ms: round(percentile(values, 0.95)),
        p99Ms: round(percentile(values, 0.99)),
      },
    ]),
  );
}

function analyze(runs, cliLabel) {
  const selected = rows.filter((row) => row.runs === runs && row.label.startsWith('rpc-'));
  const cli = byLabel.get(cliLabel);
  const enriched = selected.map((row) => ({
    ...row,
    ratios: {
      storedDirectP95: ratio(stored.directP95, row.directP95),
      storedGroupP95: ratio(stored.groupP95, row.groupP95),
      freshCliDirectP95: ratio(cli.directP95, row.directP95),
      freshCliGroupP95: ratio(cli.groupP95, row.groupP95),
      freshCliDirectP50: ratio(cli.directP50, row.directP50),
      freshCliGroupP50: ratio(cli.groupP50, row.groupP50),
      freshCliReplayP95: ratio(cli.replayP95, row.replayP95),
      freshCliReplayP50: ratio(cli.replayP50, row.replayP50),
      storedReplayTokenReductionPct:
        row.replayMessages === stored.replayMessages && row.tokenizer === stored.tokenizer
          ? percentReduction(stored.replayInputTokens, row.replayInputTokens)
          : null,
      freshCliReplayTokenReductionPct:
        row.replayMessages === cli.replayMessages && row.tokenizer === cli.tokenizer
          ? percentReduction(cli.replayInputTokens, row.replayInputTokens)
          : null,
    },
    directMessageLoss: row.runs - row.directDelivered,
    groupMessageLoss: row.runs * 2 - row.groupDelivered,
  }));
  const versions = {};
  for (const version of [baselineVersion, candidateVersion]) {
    const group = enriched.filter((row) => row.version === version);
    versions[version] = {
      directP50: round(median(group.map((row) => row.directP50))),
      directP95: round(median(group.map((row) => row.directP95))),
      groupP50: round(median(group.map((row) => row.groupP50))),
      groupP95: round(median(group.map((row) => row.groupP95))),
      replayP50: round(median(group.map((row) => row.replayP50))),
      replayP95: round(median(group.map((row) => row.replayP95))),
      replayInputTokens: sameReplayWorkload(group)
        ? round(median(group.map((row) => row.replayInputTokens)))
        : null,
      storedReplayTokenReductionPct: reductionFromMedian(group, stored, stored.replayInputTokens),
      freshCliReplayTokenReductionPct: reductionFromMedian(group, cli, cli.replayInputTokens),
      freshCliDirectP95: round(median(group.map((row) => row.ratios.freshCliDirectP95))),
      freshCliGroupP95: round(median(group.map((row) => row.ratios.freshCliGroupP95))),
      storedDirectP95: round(median(group.map((row) => row.ratios.storedDirectP95))),
      storedGroupP95: round(median(group.map((row) => row.ratios.storedGroupP95))),
      freshCliReplayP95: round(median(group.map((row) => row.ratios.freshCliReplayP95))),
    };
  }
  versions[`${candidateVersion}Vs${baselineVersion}`] = {
    directP50: ratio(versions[baselineVersion].directP50, versions[candidateVersion].directP50),
    directP95: ratio(versions[baselineVersion].directP95, versions[candidateVersion].directP95),
    groupP50: ratio(versions[baselineVersion].groupP50, versions[candidateVersion].groupP50),
    groupP95: ratio(versions[baselineVersion].groupP95, versions[candidateVersion].groupP95),
    replayP50: ratio(versions[baselineVersion].replayP50, versions[candidateVersion].replayP50),
    replayP95: ratio(versions[baselineVersion].replayP95, versions[candidateVersion].replayP95),
    replayInputTokenReductionPct: sameReplayWorkload(enriched)
      ? percentReduction(
          versions[baselineVersion].replayInputTokens,
          versions[candidateVersion].replayInputTokens,
        )
      : null,
  };
  const overhead = {
    cliBaseline: {
      direct: medianMetrics([cli], 'local-direct-cli'),
      group: medianMetrics([cli], 'local-group-cli'),
    },
  };
  for (const version of [baselineVersion, candidateVersion]) {
    const group = enriched.filter((row) => row.version === version);
    overhead[version] = {
      direct: {
        ...medianMetrics(group, 'local-direct-cli'),
        stages: stageSummaries(group, 'local-direct-cli'),
      },
      group: {
        ...medianMetrics(group, 'local-group-cli'),
        stages: stageSummaries(group, 'local-group-cli'),
      },
    };
  }
  return { cliBaseline: cli, runs: enriched, medians: versions, overhead };
}

const analysis = {
  generatedAt: new Date().toISOString(),
  storedBaseline: stored,
  workload: {
    payloadBytes: 1024,
    backlog: 1000,
    history: 10000,
    concurrency: 1,
    warmupRuns: 1,
    durability: 'agentmbx-default-transaction',
  },
  n10: analyze(10, 'cli-104-n10-a'),
  ...(n10Only ? {} : { n50: analyze(50, 'cli-104-n50-e') }),
};
writeFileSync(`${root}/analysis.json`, `${JSON.stringify(analysis, null, 2)}\n`);

const lines = [
  `# AgentMBX ${baselineVersion} vs ${candidateVersion} interleaved benchmark`,
  '',
  `Generated: ${analysis.generatedAt}`,
  '',
  'Workload: 1 KiB payload, 1k backlog, 10k history, concurrency 1, one warmup, default transaction durability.',
  candidateVersion === '0.5.116'
    ? 'Both versions use verified npm registry tarballs. The supplied pre-publication 0.5.116 tarball was content-identical to the registry release.'
    : 'Both versions use verified npm registry tarballs; per-report provenance records each artifact digest.',
  '',
];
if (n10Only) {
  lines.push(
    '**Provisional loaded run:** interleaved versions and a same-session CLI baseline control for shared contention, but these ratios do not settle the quiet-host 100x criterion.',
    '',
  );
}
const sections = [[n10Only ? 'N=10 provisional loaded' : 'N=10 locked', analysis.n10]];
if (!n10Only) sections.push(['N=50 separate', analysis.n50]);
for (const [name, section] of sections) {
  lines.push(`## ${name}`, '');
  lines.push(
    `Fresh 0.5.104 CLI baseline: direct p50/p95 ${section.cliBaseline.directP50}/${section.cliBaseline.directP95} ms; group ${section.cliBaseline.groupP50}/${section.cliBaseline.groupP95} ms; replay ${section.cliBaseline.replayP50}/${section.cliBaseline.replayP95} ms.`,
    '',
  );
  lines.push(
    '| Run | Version | N | Direct p50 | Direct p95 | Group p50 | Group p95 | Replay p50 | Replay p95 | Direct x stored | Group x stored | Direct x fresh CLI | Group x fresh CLI | Replay x fresh CLI | Loss direct/group | Stable IDs / exact bodies |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  );
  for (const row of section.runs) {
    lines.push(
      `| ${row.label} | ${row.version} | ${row.runs} | ${row.directP50} | ${row.directP95} | ${row.groupP50} | ${row.groupP95} | ${row.replayP50} | ${row.replayP95} | ${row.ratios.storedDirectP95}x | ${row.ratios.storedGroupP95}x | ${row.ratios.freshCliDirectP95}x | ${row.ratios.freshCliGroupP95}x | ${row.ratios.freshCliReplayP95}x | ${row.directMessageLoss}/${row.groupMessageLoss} | ${row.stableIds} / ${row.exactBodies} |`,
    );
  }
  lines.push(
    '',
    'Median ratios:',
    '',
    '```json',
    JSON.stringify(section.medians, null, 2),
    '```',
    '',
  );
  lines.push(
    'Median p99 and resource overhead per scenario:',
    '',
    '| Version | Scenario | p99 ms | Throughput msg/s | Harness CPU ms | Peak RSS bytes | Store bytes | WAL bytes |',
    '|---|---|---:|---:|---:|---:|---:|---:|',
  );
  for (const [version, scenarios] of Object.entries(section.overhead)) {
    for (const [scenarioName, metrics] of Object.entries(scenarios)) {
      lines.push(
        `| ${version} | ${scenarioName} | ${metrics.p99Ms} | ${metrics.throughputMessagesPerSecond} | ${metrics.harnessCpuMs} | ${metrics.harnessMaxRssBytes} | ${metrics.storeBytes} | ${metrics.walBytes} |`,
      );
    }
  }
  lines.push(
    '',
    'Top five daemon stages by p50:',
    '',
    '| Version | Scenario | Stage | p50 ms | p95 ms | p99 ms |',
    '|---|---|---|---:|---:|---:|',
  );
  for (const [version, scenarios] of Object.entries(section.overhead)) {
    for (const [scenarioName, metrics] of Object.entries(scenarios)) {
      const stages = Object.entries(metrics.stages ?? {})
        .sort(([, a], [, b]) => b.p50Ms - a.p50Ms)
        .slice(0, 5);
      for (const [stage, values] of stages) {
        lines.push(
          `| ${version} | ${scenarioName} | ${stage} | ${values.p50Ms} | ${values.p95Ms} | ${values.p99Ms} |`,
        );
      }
    }
  }
  const tokenRows = [
    {
      version: 'cliBaseline',
      tokens: section.cliBaseline.replayInputTokens,
      storedReduction:
        section.cliBaseline.replayMessages === stored.replayMessages &&
        section.cliBaseline.tokenizer === stored.tokenizer
          ? percentReduction(stored.replayInputTokens, section.cliBaseline.replayInputTokens)
          : null,
      freshReduction: 0,
    },
    ...Object.entries(section.medians)
      .filter(([, metrics]) => Object.hasOwn(metrics, 'replayInputTokens'))
      .map(([version, metrics]) => ({
        version,
        tokens: metrics.replayInputTokens,
        storedReduction: metrics.storedReplayTokenReductionPct ?? null,
        freshReduction: metrics.freshCliReplayTokenReductionPct,
      })),
  ];
  lines.push(
    '',
    'Replay input tokens (cl100k_base):',
    '',
    '| Version | Tokens | Reduction vs stored | Reduction vs fresh CLI |',
    '|---|---:|---:|---:|',
  );
  for (const row of tokenRows) {
    const storedReduction = row.storedReduction === null ? 'n/a' : `${row.storedReduction}%`;
    const freshReduction = row.freshReduction === null ? 'n/a' : `${row.freshReduction}%`;
    lines.push(
      `| ${row.version} | ${row.tokens ?? 'n/a'} | ${storedReduction} | ${freshReduction} |`,
    );
  }
  lines.push(
    '',
    'Stored token comparison requires the same 10,012 replay messages; n/a marks a different replay length.',
    '',
  );
}
lines.push(
  '## Load average at each completed run',
  '',
  '```text',
  readFileSync(`${root}/load.log`, 'utf8').trim(),
  '```',
  '',
);
writeFileSync(`${root}/analysis.md`, lines.join('\n'));
console.log(JSON.stringify(analysis, null, 2));
