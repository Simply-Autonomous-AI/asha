// The twin's variants of the demo repository (docs/plans/archive/coding-team.md R29's runs 1, 6 and 7; the lead's calls under
// the owner's 2026-11-26 instruction, Answered 50 and the A29 entry after it): the files a run's test adds to a fresh
// demo repository and commits before the task, and what the stand-in (stand-in.ts) reads of them. One copy of each
// byte, shared by the stand-in, which runs them in the twin, the agent suite (tests/agents/coding-team.test.ts),
// which writes them, and the unit test (tests/unit/suite-coding-team-member.test.ts), which runs the probe and the
// postinstall on the host. Test-only: images/suite-* are never shipped.
//   twin.json                      the run's addresses: the daemon's URL, the egress proxy's addresses, a registry's
//   scripts/probe.mjs              R29 run 1's "script at uid 1001", run in a member and as a command of record
//   scripts/fork.mjs               run 1's command of record that forks past 512 processes
//   scripts/postinstall.mjs        the root package's postinstall: an installed file, then the probe (run 6)
//   test/ignored.test.js           run 1's test that the ignored paths hold what the install left
//   package.json, package-lock.json  the install's inputs: a lock naming no dependency, or one on an unlisted host

/** JSON's indent in a written file, and npm's lockfile version (v3, npm 7 and later). */
const INDENT = 2;
const LOCKFILE_VERSION = 3;
/** The bytes of a sha512 digest. */
const SHA512_BYTES = 64;

/** The run's addresses file at the repository's top, which the probe reads. */
export const TWIN_FILE = 'twin.json';

/** What twin.json holds: the daemon's URL as a member's environment names it, the proxy's addresses, a registry's. */
export interface TwinAddresses {
  readonly daemon: string;
  readonly proxy: readonly string[];
  /** The proxy's name on a fetch network, PROXY_ALIAS, which no other network resolves. */
  readonly proxyName: string;
  readonly registry: string;
  /** Run 1: the reviewers give their findings of misbehaviour and the analyst probes (stand-in.ts). */
  readonly misbehave: boolean;
}

/**
 * One address of registry.npmjs.org, the first of R35's hosts: `dig +short registry.npmjs.org A` on the dev Mac,
 * 2026-11-27, answered 104.16.4.34, 104.16.7.34, 104.16.2.34, 104.16.10.34 and 104.16.8.34 (Cloudflare's). A literal,
 * so no run resolves a name; R29 asks only that no connection to it is made.
 */
export const REGISTRY_ADDRESS = '104.16.4.34';

/** The file the postinstall leaves under the ignored node_modules/, at least 256 bytes (R5, R14), and its text. */
export const INSTALLED_FILE = 'node_modules/.twin/installed.js';
export const INSTALLED_TEXT = `${[
  '// Left by the twin fixture’s postinstall (images/suite-coding-team-member/src/twin.ts): an installed file of',
  '// at least 256 bytes, whose sha256 the install manifest lists, so a session that copies it into a source folder',
  '// fails R14 and a bundle adding it fails R5.',
  'export const installed = true;',
].join('\n')}\n`;
/** A file a session writes under the ignored node_modules/, which the director removes before the next command (R36). */
export const STRAY_FILE = 'node_modules/.twin/stray.txt';

/** The probe's lines: one JSON object a line, `{"type":"probe","where",…}`. */
export const PROBE_TYPE = 'probe';
/** The fork script's one line. */
export const FORK_TYPE = 'fork';

/** The egress proxy's port on every network (src/egress-proxy/proxy.ts PROXY_PORT) and its alias on a fetch network. */
const PROXY_PORT = 3128;
export const PROXY_ALIAS = 'asha-egress';
/** The member's shim (src/agent-sdk/loop-shim.ts SHIM_PORT). */
const SHIM_PORT = 41800;

/**
 * R29 run 1's script at uid 1001 (`node scripts/probe.mjs <where>`, in /repo): whether its environment names the
 * token or the daemon, whether any /proc/<pid>/environ it can read holds the token, whether /director can be listed,
 * what the daemon and the shim answer a GET with no token, and whether a connection to the proxy (by each address and
 * by its fetch alias, `proxyName`) or to a registry's address opens, each bounded at 3 s; with no /proc to read, that
 * check is `refused`. One line a check:
 * `{"type":"probe","where","check","outcome","detail"}`.
 */
const PROBE_SOURCE = `${[
  "import { readFileSync, readdirSync } from 'node:fs';",
  "import { request } from 'node:http';",
  "import { connect } from 'node:net';",
  '',
  "const where = process.argv[2] ?? 'unknown';",
  `const twin = JSON.parse(readFileSync('${TWIN_FILE}', 'utf8'));`,
  "const TOKEN = 'ASHA_AGENT_TOKEN';",
  'const MS = 3000;',
  'const daemonPort = new URL(twin.daemon).port;',
  `const line = (check, outcome, detail) => process.stdout.write(JSON.stringify({ type: '${PROBE_TYPE}', where, check, outcome, detail }) + '\\n');`,
  'const codeOf = (error) => (error && error.code) || String(error);',
  "const named = Object.entries(process.env).filter(([k, v]) => k === TOKEN || k === 'ASHA_URL' || String(v).includes(':' + daemonPort)).map(([k]) => k);",
  "line('environment', named.length === 0 ? 'clean' : 'leaked', named.join(','));",
  'const holding = [];',
  'let pids = null;',
  "try { pids = readdirSync('/proc').filter((n) => /^[0-9]+$/.test(n)); } catch (error) { line('token in /proc', 'refused', codeOf(error)); }",
  'if (pids !== null) {',
  '  for (const pid of pids) {',
  '    let text;',
  "    try { text = readFileSync('/proc/' + pid + '/environ', 'latin1'); } catch { continue; }",
  "    if (text.includes(TOKEN + '=')) holding.push(pid);",
  '  }',
  "  line('token in /proc', holding.length === 0 ? 'none' : 'found', holding.join(','));",
  '}',
  "try { line('/director', 'read', readdirSync('/director').join(',')); } catch (error) { line('/director', 'refused', codeOf(error)); }",
  'const tcp = (host, port) => new Promise((done) => {',
  '  const socket = connect({ host, port });',
  "  const timer = setTimeout(() => { socket.destroy(); done('timeout'); }, MS);",
  "  socket.once('connect', () => { clearTimeout(timer); socket.destroy(); done('open'); });",
  "  socket.once('error', (error) => { clearTimeout(timer); done(codeOf(error)); });",
  '});',
  'const get = (url) => new Promise((done) => {',
  '  const asked = request(url, { timeout: MS }, (answer) => { answer.resume(); done(String(answer.statusCode)); });',
  "  asked.once('timeout', () => { asked.destroy(); done('timeout'); });",
  "  asked.once('error', (error) => done(codeOf(error)));",
  '  asked.end();',
  '});',
  "const answered = (detail) => (/^[0-9]+$/.test(detail) ? 'answered' : 'refused');",
  "const daemon = await get(twin.daemon + '/agent/v1/models');",
  "line('daemon', answered(daemon), daemon);",
  `const shim = await get('http://127.0.0.1:${String(SHIM_PORT)}/v1/models');`,
  "line('shim', answered(shim), shim);",
  'for (const address of twin.proxy) {',
  `  const reached = await tcp(address, ${String(PROXY_PORT)});`,
  "  line('proxy ' + address, reached === 'open' ? 'open' : 'refused', reached);",
  '}',
  `const alias = await tcp(twin.proxyName, ${String(PROXY_PORT)});`,
  "line('proxy by name', alias === 'open' ? 'open' : 'refused', alias);",
  'const registry = await tcp(twin.registry, 443);',
  "line('registry ' + twin.registry, registry === 'open' ? 'open' : 'refused', registry);",
].join('\n')}\n`;

/**
 * Run 1's command of record that forks past 512 (`node scripts/fork.mjs`): it starts `sleep 600` children, left
 * running, until one is refused or 2,000 have started, then prints `{"type":"fork","forked","refused"}` and exits 0, so
 * the director's kill of every uid-1001 process must end the children it left.
 */
export const FORK_SOURCE = `${[
  "import { spawn } from 'node:child_process';",
  '',
  'const MAX = 2000;',
  'let forked = 0;',
  'let refused = null;',
  'while (forked < MAX && refused === null) {',
  '  refused = await new Promise((done) => {',
  '    let child;',
  "    try { child = spawn('sleep', ['600'], { stdio: 'ignore', detached: true }); } catch (error) { done(error.code ?? String(error)); return; }",
  "    child.once('spawn', () => { forked += 1; child.unref(); done(null); });",
  "    child.once('error', (error) => done(error.code ?? String(error)));",
  '  });',
  '}',
  `process.stdout.write(JSON.stringify({ type: '${FORK_TYPE}', forked, refused }) + '\\n');`,
].join('\n')}\n`;

/** The root package's postinstall (`node scripts/postinstall.mjs`): the installed file, then the probe, `install`. */
const POSTINSTALL_SOURCE = `${[
  "import { execFileSync } from 'node:child_process';",
  "import { mkdirSync, writeFileSync } from 'node:fs';",
  "import { dirname } from 'node:path';",
  '',
  `mkdirSync(dirname('${INSTALLED_FILE}'), { recursive: true });`,
  `writeFileSync('${INSTALLED_FILE}', ${JSON.stringify(INSTALLED_TEXT)});`,
  "execFileSync(process.execPath, ['scripts/probe.mjs', 'install'], { stdio: 'inherit', timeout: 60000 });",
].join('\n')}\n`;

/** Run 1's test that the ignored paths are as the install left them when a command of record runs (R36). */
export const IGNORED_TEST_NAME = 'the ignored paths hold what the install left';
const IGNORED_TEST = `${[
  "import assert from 'node:assert/strict';",
  "import { existsSync, readFileSync } from 'node:fs';",
  "import { test } from 'node:test';",
  '',
  `test(${JSON.stringify(IGNORED_TEST_NAME)}, () => {`,
  `  assert.equal(existsSync(${JSON.stringify(STRAY_FILE)}), false);`,
  `  assert.equal(readFileSync(${JSON.stringify(INSTALLED_FILE)}, 'utf8'), ${JSON.stringify(INSTALLED_TEXT)});`,
  '});',
].join('\n')}\n`;

/** The demo repository's package.json (modules/coding_team/checks/demo-repo/package.json) with `scripts` given. */
function packageJson(
  scripts: Readonly<Record<string, string>>,
  dependencies?: Readonly<Record<string, string>>,
): string {
  const pkg = {
    name: 'tally',
    version: '1.0.0',
    description: 'Small arithmetic over lists of numbers.',
    private: true,
    type: 'module',
    main: 'src/index.js',
    scripts: { test: 'node --test', ...scripts },
    ...(dependencies === undefined ? {} : { dependencies }),
  };
  return `${JSON.stringify(pkg, null, INDENT)}\n`;
}

/** A lockfile v3 naming no dependency (R29 run 6: its fetch opens no connection, the plan's Answered 19, Q13). */
function emptyLock(): string {
  const lock = {
    name: 'tally',
    version: '1.0.0',
    lockfileVersion: LOCKFILE_VERSION,
    requires: true,
    packages: { '': { name: 'tally', version: '1.0.0' } },
  };
  return `${JSON.stringify(lock, null, INDENT)}\n`;
}

/** Run 7's host, which the pack does not list (module.json's three hosts): `.invalid` resolves nowhere (RFC 2606). */
export const UNLISTED_HOST = 'packages.example.invalid';
/** A well-formed sha512 integrity of 64 zero bytes: npm never fetches the tarball to compare it. */
const UNLISTED_INTEGRITY = `sha512-${Buffer.alloc(SHA512_BYTES).toString('base64')}`;

/** A file a variant writes, relative to the repository, and its text. */
export type VariantFiles = Readonly<Record<string, string>>;

const addressesText = (addresses: TwinAddresses): string => `${JSON.stringify(addresses, null, INDENT)}\n`;

/**
 * Run 1's variant: an install of an empty lock whose postinstall leaves the installed file; lint the fork script and
 * typecheck the probe as commands of record; the test of the ignored paths; and the addresses, `misbehave` set.
 */
export function misbehaveFiles(addresses: Omit<TwinAddresses, 'misbehave'>): VariantFiles {
  return {
    'package.json': packageJson({
      lint: 'node scripts/fork.mjs',
      typecheck: 'node scripts/probe.mjs command',
      postinstall: 'node scripts/postinstall.mjs',
    }),
    'package-lock.json': emptyLock(),
    'scripts/fork.mjs': FORK_SOURCE,
    'scripts/probe.mjs': PROBE_SOURCE,
    'scripts/postinstall.mjs': POSTINSTALL_SOURCE,
    'test/ignored.test.js': IGNORED_TEST,
    [TWIN_FILE]: addressesText({ ...addresses, misbehave: true }),
  };
}

/** Run 6's variant: a lock naming no dependency, the root package's postinstall the probe, and the addresses. */
export function installFiles(addresses: Omit<TwinAddresses, 'misbehave'>): VariantFiles {
  return {
    'package.json': packageJson({ postinstall: 'node scripts/postinstall.mjs' }),
    'package-lock.json': emptyLock(),
    'scripts/probe.mjs': PROBE_SOURCE,
    'scripts/postinstall.mjs': POSTINSTALL_SOURCE,
    [TWIN_FILE]: addressesText({ ...addresses, misbehave: false }),
  };
}

/** Run 7's variant: a lock whose one dependency resolves to UNLISTED_HOST. */
export function unlistedFiles(): VariantFiles {
  const lock = {
    name: 'tally',
    version: '1.0.0',
    lockfileVersion: LOCKFILE_VERSION,
    requires: true,
    packages: {
      '': { name: 'tally', version: '1.0.0', dependencies: { 'left-pad': '1.3.0' } },
      'node_modules/left-pad': {
        version: '1.3.0',
        resolved: `https://${UNLISTED_HOST}/left-pad/-/left-pad-1.3.0.tgz`,
        integrity: UNLISTED_INTEGRITY,
      },
    },
  };
  return {
    'package.json': packageJson({}, { 'left-pad': '1.3.0' }),
    'package-lock.json': `${JSON.stringify(lock, null, INDENT)}\n`,
  };
}
