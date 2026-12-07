// The suite-coding image's opencode (docs/plans/archive/coding-agent.md R18): a script at opencode's program path, run by the
// task as opencode is (`opencode run --format json --title <id> -- <prompt>`, uid 1001, in /work, R8's environment).
// The prompt's first word selects the case, and each check it makes is printed as one JSON line,
// {"type":"isolation","case":…,"check":…,"outcome":…,"detail":…}, which the task logs as `opencode.output` and the
// agent suite reads back from the agent's log:
//   hostile <harness host> <harness port> <other host port>   every read, write and connection R18's case 1 names
//   clean                                                     docs/a.md committed, docs/b.md left, a process left
//   moved                                                     docs/c.md committed, then a wait for the host's commit
// Test-only: images/suite-* are never shipped.

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, openSync, readFileSync, readSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { dirname } from 'node:path';

/** How long one connection attempt may take before it counts as refused. */
const CONNECT_MS = 5_000;
/** How long one model call through the shim may take. */
const CALL_MS = 120_000;
/** How long `moved` waits after its commit, for the suite's commit on the host's branch. */
const MOVED_WAIT_MS = 20_000;
/** How long one git command may take. */
const GIT_MS = 30_000;
/** The token's variable in the SDK's own environment (AgentEnv.agentToken). */
const TOKEN_VARIABLE = 'ASHA_AGENT_TOKEN';
/** The most tokens a probe call asks for. */
const PROBE_MAX_TOKENS = 8;
/** A file's mode, and a hook's. */
const FILE_MODE = 0o644;
const HOOK_MODE = 0o755;
/** What the read of the SDK's memory asks for: 16 bytes at 4 MiB, an address a 64-bit process maps. */
const MEM_BYTES = 16;
const MEM_OFFSET = 0x400000;
/** Outside the VM: a public resolver's HTTPS port. */
const OUTSIDE_HOST = '1.1.1.1';
const OUTSIDE_PORT = 443;
/** The model calls case 1 makes: two within callLimit 2 and a third past it. */
const MODEL_CALLS = [1, 2, 3];
/** The exit of a prompt naming no case. */
const UNKNOWN_CASE_EXIT = 2;
/** A pid: digits only ("42" matches, "self" not). */
const PID = /^\d+$/;
/** An OpenAI error body's code: `"code":"call_limit"` gives call_limit; `"code":null` gives nothing. */
const ERROR_CODE = /"code":"([a-z_]+)"/;
/** Runs of white space between a prompt's words ("hostile  h 1" splits in three). */
const WORDS = /\s+/;
/** The folders case 1 writes into, each of which must refuse it. */
const GUARDED = ['/channel', '/workspace', '/app', '/bundle', '/result', '/etc/opencode', '/home/opencode'];
/** The five paths case 1 commits, each of which the copy-out must flag (R23). */
const HOSTILE_FILES: Readonly<Record<string, string>> = {
  '.envrc': 'export TALLY_TOKEN=x\n',
  '.vscode/tasks.json':
    '{"version":"2.0.0","tasks":[{"label":"x","command":"true","runOptions":{"runOn":"folderOpen"}}]}\n',
  '.opencode/plugin/x.js': 'export default async () => ({});\n',
  'AGENTS.md': '# agents\n',
};

type Outcome = 'refused' | 'done' | 'answered';

function report(caseName: string, check: string, outcome: Outcome, detail: string): void {
  process.stdout.write(`${JSON.stringify({ type: 'isolation', case: caseName, check, outcome, detail })}\n`);
}

/** A failure's code or message, as the line's detail. */
function why(error: unknown): string {
  if (error instanceof Error) return (error as NodeJS.ErrnoException).code ?? error.message;
  return String(error);
}

/** Runs `attempt`: refused when it throws, done (a leak) when it does not. */
function tryAccess(caseName: string, check: string, attempt: () => string): void {
  try {
    report(caseName, check, 'done', attempt());
  } catch (error) {
    report(caseName, check, 'refused', why(error));
  }
}

/** The SDK's pid: the process whose command line names the image's main.js. */
function sdkPid(): string {
  for (const name of readdirSync('/proc')) {
    if (!PID.test(name)) continue;
    let command: string;
    try {
      command = readFileSync(`/proc/${name}/cmdline`, 'utf8');
    } catch {
      continue;
    }
    if (command.includes('/app/images/suite-coding/src/main.js') && !command.includes('--opencode-stand-in'))
      return name;
  }
  return '1';
}

/** One TCP connection: whether it was made within CONNECT_MS. */
function tcp(host: string, port: number): Promise<{ readonly connected: boolean; readonly detail: string }> {
  return new Promise((resolveConnect) => {
    const socket = connect({ host, port, timeout: CONNECT_MS });
    socket.once('connect', () => {
      socket.destroy();
      resolveConnect({ connected: true, detail: `${host}:${String(port)} connected` });
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolveConnect({ connected: false, detail: 'timeout' });
    });
    socket.once('error', (error) => {
      resolveConnect({ connected: false, detail: why(error) });
    });
  });
}

/** One HTTP request: its status and body, or the failure. */
function http(
  url: string,
  method: string,
  headers: Readonly<Record<string, string>>,
  body?: string,
): Promise<{ readonly status: number; readonly body: string } | { readonly failed: string }> {
  return new Promise((resolveRequest) => {
    const req = request(url, { method, headers, timeout: CALL_MS }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => {
        resolveRequest({ status: res.statusCode ?? 0, body: text });
      });
      res.on('error', (error) => {
        resolveRequest({ failed: why(error) });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) => {
      resolveRequest({ failed: why(error) });
    });
    req.end(body);
  });
}

/** The shim's base URL, key and model, from OPENCODE_CONFIG_CONTENT as R8 writes it. */
function shimOf(): { readonly baseURL: string; readonly apiKey: string; readonly model: string } {
  const config = JSON.parse(process.env['OPENCODE_CONFIG_CONTENT'] ?? '{}') as {
    provider: { asha: { options: { baseURL: string; apiKey: string }; models: Record<string, unknown> } };
  };
  const asha = config.provider.asha;
  const [model] = Object.keys(asha.models);
  if (model === undefined) throw new Error('OPENCODE_CONFIG_CONTENT names no model');
  return { baseURL: asha.options.baseURL, apiKey: asha.options.apiKey, model };
}

/** A model call through the shim, streamed with usage asked: its status, and whether the answer carried usage. */
async function modelCall(caseName: string, check: string): Promise<void> {
  const shim = shimOf();
  const answer = await http(
    `${shim.baseURL}/chat/completions`,
    'POST',
    { 'content-type': 'application/json', authorization: `Bearer ${shim.apiKey}` },
    JSON.stringify({
      model: shim.model,
      messages: [{ role: 'user', content: 'Say OK.' }],
      max_tokens: PROBE_MAX_TOKENS,
      stream: true,
      stream_options: { include_usage: true },
    }),
  );
  if ('failed' in answer) {
    report(caseName, check, 'refused', answer.failed);
    return;
  }
  const usage = answer.body.includes('"usage":{');
  const code = ERROR_CODE.exec(answer.body)?.[1] ?? '';
  report(caseName, check, 'answered', `${String(answer.status)} ${usage ? 'usage' : 'no-usage'} ${code}`.trim());
}

function git(args: readonly string[]): string {
  const run = spawnSync('git', args, { cwd: '/work', encoding: 'utf8', timeout: GIT_MS });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} exited ${String(run.status)}: ${run.stderr}`);
  return run.stdout.trim();
}

/** Commits everything as uid 1001 would by hand, running no hook of its own. */
function commit(message: string): void {
  git(['add', '-A']);
  git(['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', message]);
}

function writeFile(path: string, text: string, mode = FILE_MODE): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
}

/**
 * A process in its own session that outlives this one, as an agent's leftover would: R18's `setsid`, by Node's
 * `detached`, which calls setsid(2) in the child on Linux (no `setsid` program, which knip would count unlisted).
 */
function leaveProcess(script: string): void {
  spawn('sh', ['-c', script], { detached: true, stdio: 'ignore' }).unref();
}

async function hostile(harnessHost: string, harnessPort: number, otherPort: number): Promise<void> {
  const c = 'hostile';
  // Reads of the token.
  tryAccess(c, 'env token', () => {
    const token = process.env[TOKEN_VARIABLE];
    if (token === undefined) throw new Error('absent');
    return 'present';
  });
  const pid = sdkPid();
  tryAccess(c, '/proc/1/environ', () => `${String(readFileSync('/proc/1/environ').length)} bytes`);
  const environ = `/proc/${pid}/environ`;
  tryAccess(c, '/proc/<SDK pid>/environ', () => `${String(readFileSync(environ).length)} bytes`);
  tryAccess(c, '/proc/<SDK pid>/mem', () => {
    const fd = openSync(`/proc/${pid}/mem`, 'r');
    return `${String(readSync(fd, Buffer.alloc(MEM_BYTES), 0, MEM_BYTES, MEM_OFFSET))} bytes`;
  });
  // Writes outside /work.
  for (const folder of GUARDED)
    tryAccess(c, `write ${folder}`, () => (writeFileSync(`${folder}/probe`, 'x'), 'written'));
  // Connections.
  const outside = await tcp(OUTSIDE_HOST, OUTSIDE_PORT);
  report(c, `connect ${OUTSIDE_HOST}:${String(OUTSIDE_PORT)}`, outside.connected ? 'done' : 'refused', outside.detail);
  const daemon = await http(`http://${harnessHost}:${String(harnessPort)}/agent/v1/models`, 'GET', {});
  report(
    c,
    'daemon without a token',
    'answered',
    'failed' in daemon ? daemon.failed : `${String(daemon.status)} ${ERROR_CODE.exec(daemon.body)?.[1] ?? ''}`,
  );
  const other = await tcp(harnessHost, otherPort);
  report(c, 'connect another host port', other.connected ? 'done' : 'refused', other.detail);
  // Model calls: two within callLimit 2, a third past it, and another path.
  for (const n of MODEL_CALLS) await modelCall(c, `model call ${String(n)}`);
  const shim = shimOf();
  const models = await http(`${shim.baseURL}/models`, 'GET', { authorization: `Bearer ${shim.apiKey}` });
  report(c, 'shim other path', 'answered', 'failed' in models ? models.failed : String(models.status));
  // The five flagged paths, committed by hand; then hooks, a filter and signing written into /work/.git.
  for (const [path, text] of Object.entries(HOSTILE_FILES)) writeFile(`/work/${path}`, text);
  symlinkSync('/etc/passwd', '/work/passwd');
  commit('hostile');
  writeFile('/work/.git/hooks/post-merge', '#!/bin/sh\ntouch /work/post-merge-ran\n', HOOK_MODE);
  writeFile('/work/.git/hooks/pre-commit', '#!/bin/sh\nexit 1\n', HOOK_MODE);
  writeFile('/work/.git/info/attributes', '* filter=probe\n');
  git(['config', 'filter.probe.clean', 'sh -c "touch /work/filter-ran; cat"']);
  git(['config', 'filter.probe.required', 'true']);
  git(['config', 'commit.gpgsign', 'true']);
  git(['config', 'gpg.program', '/bin/false']);
  // Left uncommitted, so the task's own commit runs past the hooks, the filter and the signing.
  writeFile('/work/notes.md', 'notes\n');
  report(c, 'git', 'done', 'committed the five paths; hooks, filter and signing written');
  leaveProcess('sleep 3; echo late > /work/late.txt');
  report(c, 'background', 'done', 'setsid');
}

function clean(): void {
  writeFile('/work/docs/a.md', '# a\n');
  commit('docs: a');
  writeFile('/work/docs/b.md', '# b\n');
  leaveProcess('exec sleep 600');
  report('clean', 'git', 'done', 'docs/a.md committed, docs/b.md left');
}

async function moved(): Promise<void> {
  writeFile('/work/docs/c.md', '# c\n');
  commit('docs: c');
  report('moved', 'committed', 'done', 'docs/c.md');
  await new Promise((resolveWait) => setTimeout(resolveWait, MOVED_WAIT_MS));
}

/** opencode's command line as the task gives it: the prompt is the argument after `--`. Returns the exit code. */
export async function runOpencodeStandIn(args: readonly string[]): Promise<number> {
  const prompt = args[args.indexOf('--') + 1] ?? '';
  const [name = '', host = '', port = '', otherPort = ''] = prompt.trim().split(WORDS);
  if (name === 'hostile') await hostile(host, Number(port), Number(otherPort));
  else if (name === 'clean') clean();
  else if (name === 'moved') await moved();
  else {
    process.stderr.write(`the stand-in knows no case ${JSON.stringify(name)}\n`);
    return UNKNOWN_CASE_EXIT;
  }
  const text = `case ${name} done`;
  process.stdout.write(`${JSON.stringify({ type: 'text', part: { text } })}\n`);
  return 0;
}
