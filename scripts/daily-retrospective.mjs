#!/usr/bin/env node
/**
 * Daily retrospective from recorded facts (T16066, first part).
 *
 * Prints one day's report as Markdown under three questions: what can be
 * faster, what more durable, where agents hit impediments. Read-only: it writes
 * no task, no doc and nothing on GitHub, and calls no model. Every finding has a
 * fixed key without numbers or dates, so the same problem has the same key every
 * day. A source that cannot be read is named "not read", never shown as zero.
 *
 * Usage:
 *   node scripts/daily-retrospective.mjs [--date YYYY-MM-DD]
 *
 * The day is a UTC day; the default is the last complete one. Pending tasks,
 * field reports and doctor warnings describe the time of the run, because CLEO
 * has no per-day read for them. The report holds ids, counts and job names only:
 * no task titles, paths or project names.
 *
 * GitHub cost: two GraphQL calls and six REST calls, plus one REST call per
 * failed CI run, at most {@link MAX_FAILED_RUNS}, and per further page of
 * releases; one call per second. Below {@link MIN_QUOTA}
 * remaining calls GitHub is not read at all: agents share the login.
 *
 * @task T16066
 * @epic T16058
 */

import { execFileSync } from 'node:child_process';
import { isMain } from './lib/is-main.mjs';

const REPO = 'kryptobaseddev/cleo';
const MAX_FAILED_RUNS = 60;
const MIN_QUOTA = 1000;
/** A CI step becomes a finding when it failed in this many runs of the day. */
const MIN_FAILED_RUNS = 3;
const DAY_MS = 86_400_000;
/** Finished tasks of this many days are the base of the "waits for a release" share. */
const FINISHED_DAYS = 14;
const MAX_RELEASE_PAGES = 10;

const QUESTIONS = {
  faster: 'What can be faster',
  durable: 'What can be more durable',
  impediment: 'Where agents hit impediments',
};
/** The facts each question is answered from. */
const SOURCES = {
  faster: { github: 'GitHub', ci: 'CI' },
  durable: { ci: 'CI', doctor: 'cleo doctor' },
  impediment: { github: 'GitHub', tasks: 'tasks', reports: 'field reports' },
};

/** Lowercase kebab key part without shard numbers, task ids or parentheses. */
export function slug(text) {
  return text
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\bT\d+\b|\b\d+(\/\d+)?\b/g, ' ')
    .toLowerCase()
    .replace(/[^a-z]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Count the runs each failed step appears in.
 *
 * @param {{event: string, jobs: {name: string, step: string | null}[]}[]} runs - Failed CI runs.
 * @returns {{key: string, job: string, runs: number, main: number}[]} Most frequent first.
 */
export function countFailedSteps(runs) {
  const steps = new Map();
  for (const run of runs) {
    const seen = new Set();
    for (const { name, step } of run.jobs) {
      if (slug(name) === 'ci') continue; // the aggregate of the others, also on drafts
      const key = `ci:${slug(name)}:${slug(step ?? 'no-step')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = steps.get(key) ?? { key, job: slug(name), runs: 0, main: 0 };
      entry.runs += 1;
      if (run.event === 'push') entry.main += 1;
      steps.set(key, entry);
    }
  }
  return [...steps.values()].sort((a, b) => b.runs - a.runs || a.key.localeCompare(b.key));
}

/**
 * Turn the facts into findings. A source that is null gives none.
 *
 * @param {object} facts - What {@link readFacts} returns.
 * @returns {{key: string, question: keyof typeof QUESTIONS, text: string}[]} The findings.
 */
export function findings({ github, ci, tasks, reports, doctor }) {
  const out = [];
  const add = (question, key, text) => out.push({ key, question, text });
  if (github?.latestRelease && github.mergedSinceRelease > 0) {
    const { latestRelease: r, mergedSinceRelease: n } = github;
    add('faster', 'release:unreleased', `${n} PRs merged since ${r.tag} (${r.publishedAt})`);
  }
  if (ci && ci.cancelled > ci.total / 4) {
    add('faster', 'ci:cancelled', `${ci.cancelled} of ${ci.total} CI runs were cancelled`);
  }
  for (const s of ci?.steps ?? []) {
    if (s.runs < MIN_FAILED_RUNS) continue;
    const durable = s.job.includes('test') || s.job.includes('quarantine') || s.main > 0;
    const text = `failed in ${s.runs} CI runs, ${s.main} of them on main`;
    add(durable ? 'durable' : 'faster', s.key, text);
  }
  for (const check of doctor?.warnings ?? []) {
    add('durable', `doctor:${check}`, 'cleo doctor warns');
  }
  for (const r of reports ?? []) {
    if (r.open > 0) add('impediment', `report:${r.id}`, `${r.open} of ${r.total} tasks open`);
  }
  if (tasks && tasks.created > tasks.completed) {
    const { created, completed } = tasks;
    add('impediment', 'board:growth', `${created} tasks created, ${completed} completed`);
  }
  for (const n of github?.newIssues ?? []) {
    add('impediment', `issue:${n}`, 'opened by a person on this day');
  }
  return out;
}

/**
 * Render one day's report.
 *
 * @param {string} date - The UTC day, YYYY-MM-DD.
 * @param {object} facts - What {@link readFacts} returns.
 * @returns {string} Markdown.
 */
export function render(date, facts) {
  const { github, ci, tasks, reports, doctor } = facts;
  const flow = tasks
    ? `${tasks.created} tasks created, ${tasks.completed} completed`
    : 'Tasks created and completed: not read';
  const waiting = tasks?.waiting
    ? `${tasks.waiting.count} of the ${tasks.waiting.of} tasks finished in ${FINISHED_DAYS} days ` +
      'are newer than the last stable release'
    : 'Finished work waiting for a release: not read';
  const lines = [`## ${date} (UTC)`, '', `**${flow}. ${waiting}.**`, '', '### Facts', ''];
  const fact = (name, value, text) => lines.push(`- ${name}: ${value ? text(value) : 'not read'}`);
  fact('Merged PRs', github, (g) => {
    const median = g.medianHours === null ? '' : `, median ${g.medianHours} h from open to merge`;
    return `${g.merged}${median}`;
  });
  fact('Stable releases', github, (g) => g.releases.join(', ') || 'none');
  fact('Open GitHub issues', github, (g) => `${g.openIssues} now`);
  fact(
    'CI runs',
    ci,
    (c) => `${c.total}: ${c.success} passed, ${c.failure} failed, ${c.cancelled} cancelled`,
  );
  if (ci && ci.readRuns < ci.failure) {
    lines.push(`- Failed CI runs: jobs read for ${ci.readRuns} of ${ci.failure}`);
  }
  fact('Pending tasks', tasks, (t) => `${t.pending} now`);
  fact('Field reports', reports, (r) => `${r.length} open now`);
  fact('cleo doctor', doctor, (d) => `${d.warnings.length} warnings now`);

  const all = findings(facts);
  for (const [question, title] of Object.entries(QUESTIONS)) {
    lines.push('', `### ${title}`, '');
    const own = all.filter((f) => f.question === question);
    lines.push(...own.map((f) => `- \`${f.key}\`: ${f.text}`));
    const unread = Object.entries(SOURCES[question]).filter(([source]) => !facts[source]);
    if (unread.length > 0) lines.push(`- not read: ${unread.map(([, name]) => name).join(', ')}`);
    else if (own.length === 0) lines.push('- no finding');
  }
  const rare = (ci?.steps ?? []).filter((s) => s.runs < MIN_FAILED_RUNS).length;
  if (rare > 0) {
    lines.push('', `${rare} more CI steps failed in fewer than ${MIN_FAILED_RUNS} runs.`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Calls left for the shared login, from the headers of a real call.
 * `gh api rate_limit` is not used: on 2026-12-28 it reported 98 used calls
 * while the headers said 3225.
 *
 * @param {string} response - Output of `gh api -i`.
 * @returns {number} The remaining calls.
 */
export function remainingCalls(response) {
  const left = /^x-ratelimit-remaining: *(\d+)/im.exec(response)?.[1];
  if (left === undefined) throw new Error('the response names no quota');
  return Number(left);
}

/**
 * Run a command and return its output. A failed `cleo doctor` still prints
 * its checks; a failed `gh` prints GitHub's error, which is no answer.
 */
function run(command, args, timeout = 60_000) {
  if (command === 'gh') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  let stdout;
  try {
    stdout = execFileSync(command, args, {
      encoding: 'utf8',
      timeout,
      maxBuffer: 512 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (err) {
    stdout = err.stdout;
    if (command === 'gh' || !stdout) throw err;
  }
  return stdout;
}

/** Run a command and parse its JSON output. */
function json(command, args, timeout) {
  return JSON.parse(run(command, args, timeout));
}

/** A cleo read; throws on a failure envelope. */
function cleo(args, timeout) {
  const envelope = json('cleo', [...args, '--quiet'], timeout);
  if (!envelope.data) throw new Error(envelope.error?.message ?? 'no data');
  return envelope.data;
}

/** One GraphQL call that runs every named search; each result has `issueCount` and `nodes`. */
function search(queries) {
  const names = Object.keys(queries);
  const query = `query(${names.map((n) => `$${n}:String!`)}){${names
    .map(
      (n) =>
        `${n}:search(query:$${n},type:ISSUE,first:100){issueCount nodes{` +
        '...on PullRequest{createdAt mergedAt} ...on Issue{number author{__typename}}}}',
    )
    .join(' ')}}`;
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const n of names) args.push('-f', `${n}=repo:${REPO} ${queries[n]}`);
  const { data, errors } = json('gh', args);
  if (errors?.length) throw new Error(errors[0].message);
  return data;
}

/**
 * Stable releases, newest first, back to the last one before the day. Canaries
 * can fill whole pages.
 *
 * @param {string} date - The UTC day, YYYY-MM-DD.
 * @param {(page: number) => object[]} readPage - Reads one page of releases.
 * @returns {object[]} The stable releases.
 */
export function stableReleases(date, readPage) {
  const stable = [];
  for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
    const releases = readPage(page);
    stable.push(...releases.filter((r) => !r.prerelease && !r.draft));
    if (releases.length === 0 || stable.some((r) => r.published_at.slice(0, 10) < date)) {
      return stable;
    }
  }
  throw new Error(`no stable release before ${date} in ${MAX_RELEASE_PAGES} pages`);
}

function readGithub(date) {
  const stable = stableReleases(date, (page) =>
    json('gh', ['api', `repos/${REPO}/releases?per_page=50&page=${page}`]),
  );
  // The newest release as of the end of the day, so a past day reads the same later.
  const latest = stable.find((r) => r.published_at.slice(0, 10) <= date);
  const data = search({
    merged: `is:pr is:merged merged:${date}`,
    created: `is:issue created:${date}`,
    open: 'is:issue is:open',
    ...(latest && {
      unreleased: `is:pr is:merged merged:${latest.published_at}..${date}T23:59:59Z`,
    }),
  });
  // shortcut: the median covers the first 100 PRs, page when a day merges more.
  const hours = data.merged.nodes
    .map((p) => (Date.parse(p.mergedAt) - Date.parse(p.createdAt)) / 3_600_000)
    .sort((a, b) => a - b);
  return {
    merged: data.merged.issueCount,
    medianHours: hours.length ? Number(hours[Math.floor((hours.length - 1) / 2)].toFixed(1)) : null,
    releases: stable.filter((r) => r.published_at.startsWith(date)).map((r) => r.tag_name),
    latestRelease: latest ? { tag: latest.tag_name, publishedAt: latest.published_at } : null,
    mergedSinceRelease: data.unreleased?.issueCount ?? 0,
    openIssues: data.open.issueCount,
    newIssues: data.created.nodes
      .filter((i) => i.author?.__typename === 'User')
      .map((i) => i.number),
  };
}

function readCi(date) {
  const runs = (query) =>
    json('gh', ['api', `repos/${REPO}/actions/workflows/ci.yml/runs?created=${date}&${query}`]);
  const count = (status) => runs(`status=${status}&per_page=1`).total_count;
  const failed = runs(`status=failure&per_page=${MAX_FAILED_RUNS}`);
  const success = count('success');
  const cancelled = count('cancelled');
  const read = failed.workflow_runs.map((run) => ({
    event: run.event,
    jobs: json('gh', ['api', `repos/${REPO}/actions/runs/${run.id}/jobs?per_page=100`])
      .jobs.filter((j) => j.conclusion === 'failure')
      .map((j) => ({
        name: j.name,
        step: j.steps?.find((s) => s.conclusion === 'failure')?.name ?? null,
      })),
  }));
  return {
    total: success + failed.total_count + cancelled,
    success,
    failure: failed.total_count,
    cancelled,
    readRuns: read.length,
    steps: countFailedSteps(read),
  };
}

/**
 * Count one day's tasks from the task records. `cleo stats` counts log rows and
 * reported 311 created tasks where the store held 134.
 *
 * @param {{status: string, createdAt: string, completedAt?: string | null}[]} tasks - Every task.
 * @param {string} date - The UTC day, YYYY-MM-DD.
 * @param {string | undefined} releasedAt - When the last stable release was published.
 * @returns {object} The day's counts; `waiting` is null when the release is unknown.
 */
export function countTasks(tasks, date, releasedAt) {
  const end = Date.parse(`${date}T00:00:00Z`) + DAY_MS;
  const finished = tasks
    .filter((t) => t.status === 'done' && t.completedAt)
    .map((t) => Date.parse(t.completedAt))
    .filter((at) => at < end && at >= end - FINISHED_DAYS * DAY_MS);
  return {
    created: tasks.filter((t) => t.createdAt.startsWith(date)).length,
    completed: finished.filter((at) => at >= end - DAY_MS).length,
    pending: tasks.filter((t) => t.status === 'pending').length,
    waiting: releasedAt
      ? { count: finished.filter((at) => at > Date.parse(releasedAt)).length, of: finished.length }
      : null,
  };
}

function readTasks(date, releasedAt) {
  const { tasks } = cleo(['list', '--all', '--full', '--include-archive']);
  return countTasks(tasks, date, releasedAt);
}

function readReports() {
  const epics = new Set();
  for (const words of ['field report', 'field lessons']) {
    const { results } = cleo(['find', words, '--in', 'title', '--limit', '0']);
    for (const t of results) if (t.type === 'epic') epics.add(t.id);
  }
  return [...epics].sort().map((id) => {
    const { tasks } = cleo(['list', '--parent', id, '--limit', '0']);
    const open = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled').length;
    return { id, open, total: tasks.length };
  });
}

function readDoctor() {
  const { checks } = cleo(['doctor'], 300_000);
  const bad = checks.filter((c) => ['warn', 'error', 'fail'].includes(c.status));
  return { warnings: [...new Set(bad.map((c) => c.check ?? c.name ?? c.id))].sort() };
}

/** Read every source; one that fails is null and its reason goes to stderr. */
function readFacts(date) {
  const read = (name, fn) => {
    try {
      return fn();
    } catch (err) {
      process.stderr.write(`${name} not read: ${String(err.message).split('\n')[0]}\n`);
      return null;
    }
  };
  const enough = read('GitHub quota', () => {
    const left = Math.min(
      remainingCalls(run('gh', ['api', '-i', `repos/${REPO}`])),
      remainingCalls(run('gh', ['api', '-i', 'graphql', '-f', 'query={viewer{login}}'])),
    );
    if (left < MIN_QUOTA) throw new Error(`${left} calls left, ${MIN_QUOTA} required`);
    return true;
  });
  const github = enough && read('GitHub', () => readGithub(date));
  return {
    github,
    ci: enough && read('CI', () => readCi(date)),
    tasks: read('tasks', () => readTasks(date, github?.latestRelease?.publishedAt)),
    reports: read('field reports', readReports),
    doctor: read('doctor', readDoctor),
  };
}

/**
 * The day to report: `--date`, or the last complete UTC day.
 *
 * @param {string[]} argv - Arguments after the script name.
 * @param {number} now - Current time in ms.
 * @returns {string} YYYY-MM-DD.
 */
export function parseDate(argv, now) {
  if (argv.length === 0) return new Date(now - DAY_MS).toISOString().slice(0, 10);
  const [flag, date] = argv;
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(date ?? '') &&
    new Date(`${date}T00:00:00Z`).toJSON()?.startsWith(date);
  if (flag !== '--date' || !valid || argv.length > 2) {
    throw new Error('usage: node scripts/daily-retrospective.mjs [--date YYYY-MM-DD]');
  }
  return date;
}

if (isMain(import.meta.url)) {
  try {
    const date = parseDate(process.argv.slice(2), Date.now());
    process.stdout.write(render(date, readFacts(date)));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 2;
  }
}
