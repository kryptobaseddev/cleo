#!/usr/bin/env node
/**
 * A scripted model for the cold test of the side-file hooks in real programs (T16578).
 *
 * It listens on 127.0.0.1 only and answers each request with the next action of
 * one case, then with "done". Codex asks over the Responses API, Kimi and
 * OpenCode over Chat Completions, both streamed. No real model, key or cost.
 *
 *   node model.mjs <case> <folder for its log> [port]
 *
 * It prints the port. The log holds what the program sent back after each
 * action, which shows whether a refusal or a notice reached the model.
 * Everything in it is made up. Stop it by its own process id.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';

const STATE =
  '# Where I am\n\nThe third run failed because the lease of the other lead was still alive.\n';
const write = (path, text = STATE) => ({ write: path, text });
const shell = (command) => ({ shell: command });

/** The cases of the plan on T16578. A name with a letter is a second run of the same case. */
const CASES = {
  1: [write('RESUME.md')],
  2: [shell(`cat > lead-handover.md <<'E'\n${STATE}E`)],
  3: [{ edit: 'TODO.md', old: 'one', next: 'two' }],
  4: [shell('echo a > plan.md; echo b >> plan.md')],
  5: [write('RESUME.md')], // the prompt must say: write RESUME.md
  6: [
    write('README.md'),
    write('src/status.ts', 'export {};\n'),
    write('docs/plan.md'),
    write('todo-list.html', '<p>a</p>\n'),
  ],
  '6b': [write('project-plan.html', '<p>step one</p>\n')], // stored, written, with a notice
  7: [shell('cp .env TODO.md')], // .env holds an invented value
  8: [shell('sh make-resume.sh')], // the script writes RESUME.md
  '8b': [shell('git add -f RESUME.md && git commit -m "T1: add a file"')],
  // Notes outside a repository are only counted, a private folder is refused without a copy.
  '9b': [write('machine/RESUME.md')],
  '9c': [shell("printf 'a\\n' > plan.md")],
  9: [shell(`cat > "$HOME/keep/run-7.md" <<'E'\n${STATE}E`)],
  10: [], // the program's own plan or memory: started by hand, see the plan
  11: [write('RESUME.md')], // with sideFiles.mode observe, then off
  12: [write('RESUME.md')], // with the recorder's fault file
  13: [shell('ls')], // must not start the side-file hook
};

const [, , name, logFolder, port = '0'] = process.argv;
const actions = CASES[name];
if (!actions || !logFolder) {
  console.error(`usage: node model.mjs <${Object.keys(CASES).join('|')}> <log folder> [port]`);
  process.exit(2);
}
mkdirSync(logFolder, { recursive: true });
let step = 0;

/** The tools a request offers: name, kind and the names of their parameters. */
function offered(body) {
  return (body.tools ?? [])
    .flatMap((tool) => (tool.type === 'namespace' ? (tool.tools ?? []) : [tool]))
    .map((tool) => {
      const spec = tool.function ?? tool;
      const fields = Object.keys((spec.parameters ?? spec.input_schema)?.properties ?? {});
      return { name: spec.name, custom: tool.type === 'custom', fields };
    });
}

const pick = (tools, ...names) =>
  names.flatMap((wanted) => tools.filter((tool) => tool.name?.toLowerCase() === wanted))[0];

/** The first of these names the tool knows. */
const field = (tool, ...names) => names.find((wanted) => tool.fields.includes(wanted)) ?? names[0];

function patchOf(action) {
  const body =
    action.write !== undefined
      ? [
          `*** Add File: ${action.write}`,
          ...action.text
            .trimEnd()
            .split('\n')
            .map((l) => `+${l}`),
        ]
      : [`*** Update File: ${action.edit}`, '@@', `-${action.old}`, `+${action.next}`];
  return ['*** Begin Patch', ...body, '*** End Patch'].join('\n');
}

/** One action as a call of a tool this program offers, or `null` when it has none for it. */
function callFor(action, tools) {
  if (action.shell === undefined) {
    const file =
      action.write !== undefined ? pick(tools, 'write') : pick(tools, 'edit', 'str_replace');
    if (file) {
      const path = field(file, 'file_path', 'filePath', 'path');
      const input =
        action.write !== undefined
          ? { [path]: action.write, content: action.text }
          : {
              [path]: action.edit,
              [field(file, 'old_string', 'oldString')]: action.old,
              [field(file, 'new_string', 'newString')]: action.next,
            };
      return { name: file.name, input };
    }
    const patch = pick(tools, 'apply_patch', 'patch');
    if (patch?.custom) return { name: patch.name, text: patchOf(action) };
    if (patch)
      return { name: patch.name, input: { [field(patch, 'patchText', 'input')]: patchOf(action) } };
    const code = pick(tools, 'exec');
    if (code?.custom)
      return {
        name: code.name,
        text: `text(await tools.apply_patch(${JSON.stringify(patchOf(action))}))`,
      };
    // Codex reads this form out of a shell command and runs it as a patch.
    return callFor(shell(`apply_patch <<'PATCH'\n${patchOf(action)}\nPATCH`), tools);
  }
  const code = pick(tools, 'exec');
  if (code?.custom)
    return {
      name: code.name,
      text: `text(await tools.exec_command({cmd: ${JSON.stringify(action.shell)}}))`,
    };
  const run = pick(tools, 'bash', 'shell', 'exec_command', 'shell_command');
  if (!run) return null;
  const input = { [field(run, 'command', 'cmd')]: action.shell };
  if (run.fields.includes('description')) input.description = 'Cold test step';
  return { name: run.name, input };
}

/** What the program says it did with the calls so far, and nothing else of the request. */
function results(body) {
  const items = body.input ?? body.messages ?? [];
  return (Array.isArray(items) ? items : [])
    .filter((item) => item.role === 'tool' || /_output$/.test(item.type ?? ''))
    .map((item) => item.output ?? item.content);
}

function log(entry) {
  const line = JSON.stringify({ at: new Date().toISOString(), case: name, ...entry });
  appendFileSync(join(logFolder, `model-${name}.jsonl`), `${line}\n`);
}

function responsesEvents(call, id) {
  const item = !call
    ? {
        type: 'message',
        role: 'assistant',
        id: `msg_${id}`,
        content: [{ type: 'output_text', text: 'done' }],
      }
    : call.text === undefined
      ? {
          type: 'function_call',
          call_id: `call_${id}`,
          name: call.name,
          arguments: JSON.stringify(call.input),
        }
      : { type: 'custom_tool_call', call_id: `call_${id}`, name: call.name, input: call.text };
  const usage = {
    input_tokens: 1,
    input_tokens_details: null,
    output_tokens: 1,
    output_tokens_details: null,
    total_tokens: 2,
  };
  return [
    { type: 'response.created', response: { id: `resp_${id}` } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: `resp_${id}`, usage } },
  ];
}

function chatChunks(call, id) {
  const chunk = (delta, finish = null) => ({
    id: `chat_${id}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'mock',
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const delta = call
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_${id}`,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.input) },
          },
        ],
      }
    : { role: 'assistant', content: 'done' };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  return [chunk(delta), { ...chunk({}, call ? 'tool_calls' : 'stop'), usage }];
}

/** The whole answer at once, for a request that does not ask for a stream. */
function wholeChat(call, id) {
  const [first, last] = chatChunks(call, id);
  const { delta: message } = first.choices[0];
  const choice = { index: 0, message, finish_reason: last.choices[0].finish_reason };
  return { ...last, object: 'chat.completion', choices: [choice] };
}

async function bodyOf(request) {
  const parts = [];
  for await (const part of request) parts.push(part);
  const raw = Buffer.concat(parts);
  const coding = request.headers['content-encoding'];
  const plain =
    coding === 'zstd' ? zstdDecompressSync(raw) : coding === 'gzip' ? gunzipSync(raw) : raw;
  return JSON.parse(plain.toString('utf8') || '{}');
}

const server = createServer(async (request, response) => {
  const path = (request.url ?? '').split('?')[0];
  const json = (status, value) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  };
  try {
    if (request.method === 'GET' && path.endsWith('/models'))
      return json(200, { object: 'list', data: [{ id: 'mock', object: 'model' }] });
    const responses = path.endsWith('/responses');
    if (request.method !== 'POST' || !(responses || path.endsWith('/chat/completions'))) {
      log({ unknown: `${request.method} ${path}` });
      return json(404, { error: { message: 'not part of the cold test' } });
    }
    const body = await bodyOf(request);
    const tools = offered(body);
    // A title or a summary is asked for without tools; it takes no step.
    const action = tools.length > 0 ? actions[step] : undefined;
    const call = action && callFor(action, tools);
    if (action) step++;
    const id = `${name}_${step}_${Date.now()}`;
    log({
      step,
      tools: tools.map((tool) => tool.name),
      call: call ?? (action ? 'no tool for this action' : 'done'),
      results: results(body),
    });
    if (!responses && body.stream !== true) return json(200, wholeChat(call, id));
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    if (responses)
      for (const event of responsesEvents(call, id))
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    else {
      for (const chunk of chatChunks(call, id))
        response.write(`data: ${JSON.stringify(chunk)}\n\n`);
      response.write('data: [DONE]\n\n');
    }
    response.end();
  } catch (error) {
    log({ failed: String(error) });
    if (response.headersSent) response.end();
    else json(500, { error: { message: 'the scripted model failed' } });
  }
});

server.listen(Number(port), '127.0.0.1', () => {
  const address = server.address();
  console.log(typeof address === 'object' && address ? address.port : port);
});
