// The applications served by a real daemon (docs/plans/applications.md, Version 1, R56, R58, R59; A55): the daemon
// started on a fixture tree holding the image-generation application, built, and a tree team named image_generation,
// with the container runtime, model store and model server faked; no team is launched, so no model loads and no
// container starts. The launch itself is A43's (injected) and A56's (live).
//
// A picture read to the website (Version 1.1, R93, R95, R96), on the wall clock: the relay's own loopback client and
// its reads against this daemon's routes — the application found ready, and a file the daemon no longer holds answered
// `gone` after its head from the file route's real 404 — and against a stand-in of the file route that serves the
// shared vectors' file, since no agent runs here to return one: its pieces as the vectors name them, and a route that
// never ends its body cut at the caller's bound.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { RunningDaemon } from '../../src/daemon/compose.js';
import { bundleIdOf } from '../../src/daemon/apps/index.js';
import { AppReads, READ_CALL_MS } from '../../src/daemon/cloud/app-reads.js';
import { LoopbackControl } from '../../src/daemon/cloud/channel-control.js';
import { timerSchedule } from '../../src/daemon/refusal-log/index.js';
import { PORTAL_CSP } from '../../src/daemon/portal/index.js';
import { present } from '../../src/shared/assert-present.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { startDaemon } from '../helpers/agreed-daemon.js';
import {
  FAKE_VM,
  FIXTURE_RECIPE,
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  NO_DATASET_HOST,
  REAL_PROCESSES,
  REAL_STATE,
  TEST_LIFETIME,
  fixtureRoot,
} from '../helpers/daemon-fakes.js';
import { ManualSchedule, RecordingLogger } from '../helpers/fakes.js';
import { portalStub } from '../helpers/portal-folders.js';

const ROOT = join(import.meta.dirname, '..', '..');
const APP_JS = "import { x } from './kit/x.js';\nexport function mount() { return x; }\n";
const KIT_JS = 'export const x = 1;\n';
const APP_CSS = '.asha-app { color: #eef3ff; }\n';
const SHELL_JS = "import './local-host.js';\n";
const LOCAL_HOST_JS = 'export const host = 1;\n';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const FILES = { 'app.css': sha256(APP_CSS), 'app.js': sha256(APP_JS), 'kit/x.js': sha256(KIT_JS) };
const BUNDLE_ID = bundleIdOf(FILES);

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

/**
 * The daemon's fixture tree with the tree's own app_image_generation manifest, its bundle built (by hand, as the
 * bundler lays it out: tests/unit/apps-bundle.test.ts holds the bundler to it), the shell's modules, and a team named
 * image_generation of one member on the fixture recipe, so that the application is `ready` with nothing to install.
 */
async function appsRoot(): Promise<string> {
  const root = await fixtureRoot();
  await put(
    join(root, 'modules', 'app_image_generation', 'module.json'),
    await readFile(join(ROOT, 'modules', 'app_image_generation', 'module.json'), 'utf8'),
  );
  const app = join(root, 'dist', 'apps', 'image-generation');
  await put(join(app, 'ui', 'app.js'), APP_JS);
  await put(join(app, 'ui', 'app.css'), APP_CSS);
  await put(join(app, 'ui', 'kit', 'x.js'), KIT_JS);
  await put(
    join(app, 'bundle.json'),
    JSON.stringify({
      slug: 'image-generation',
      version: '0.1.0',
      contract: { major: 1, minMinor: 0 },
      entry: 'app.js',
      id: BUNDLE_ID,
      files: FILES,
    }),
  );
  await put(
    join(root, 'dist', 'apps', 'shell.json'),
    JSON.stringify({ modules: ['src/app-shell/local-host.js', 'src/app-shell/shell.js'] }),
  );
  await put(join(root, 'dist', 'apps-build', 'src', 'app-shell', 'shell.js'), SHELL_JS);
  await put(join(root, 'dist', 'apps-build', 'src', 'app-shell', 'local-host.js'), LOCAL_HOST_JS);
  await put(
    join(root, 'teams', 'image_generation', 'team.json'),
    JSON.stringify({
      id: 'image_generation',
      description: 'A fixture team standing in for the image generation pack.',
      entry: 'director',
      members: [{ name: 'director', recipe: 'director.json' }],
    }),
  );
  await put(
    join(root, 'teams', 'image_generation', 'director.json'),
    JSON.stringify({ ...FIXTURE_RECIPE, id: 'director' }),
  );
  return root;
}

let root: string;
let home: string;
let daemon: RunningDaemon;
let base: string;
let credential: string;

beforeAll(async () => {
  root = await appsRoot();
  home = await mkdtemp(join(tmpdir(), 'asha-apps-local-'));
  const paths = harnessPaths({ ASHA_HOME: home });
  daemon = await startDaemon({
    paths,
    root,
    version: '0.0.0-test',
    build: 'test-build-1',
    pid: process.pid,
    logger: new RecordingLogger(),
    dependencies: {
      ...REAL_PROCESSES,
      datasetHost: NO_DATASET_HOST,
      runtime: new FakeRuntime('127.0.0.1'),
      modelServer: new FakeModelServer('http://127.0.0.1:1'),
      store: new FakeStore(),
      ...REAL_STATE,
      ...FAKE_VM,
      fetch: globalThis.fetch,
    },
    heartbeatMs: 1_000,
    chatTimeoutMs: 5_000,
    schedule: new ManualSchedule().schedule,
    lifetime: TEST_LIFETIME,
    portal: await portalStub(),
  });
  base = `http://127.0.0.1:${String(daemon.port)}`;
  credential = (JSON.parse(await readFile(paths.daemonFile, 'utf8')) as { credential: string }).credential;
});

afterAll(async () => {
  await daemon.stop();
  await rm(home, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

/** A GET with exactly these headers (a foreign `host` among them, which fetch cannot send): its status. */
function rawStatus(path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: daemon.port, method: 'GET', path, headers }, (res) => {
      res.resume();
      resolve(present(res.statusCode, 'res.statusCode'));
    });
    req.on('error', reject);
    req.end();
  });
}

const authorized = (): Record<string, string> => ({ authorization: `Bearer ${credential}` });

describe('the applications on a real daemon (R56, R58, R59; A55)', () => {
  it('serves the shell at /apps/image-generation/ and its ui/app.js byte for byte, each with the portal policy', async () => {
    const shell = await fetch(`${base}/apps/image-generation/`);
    expect([shell.status, shell.headers.get('content-type'), shell.headers.get('content-security-policy')]).toEqual([
      200,
      'text/html; charset=utf-8',
      PORTAL_CSP,
    ]);
    expect(await shell.text()).toContain('<script type="module" src="/apps/shell/src/app-shell/shell.js"></script>');
    const app = await fetch(`${base}/apps/image-generation/ui/app.js`);
    expect([app.status, app.headers.get('content-security-policy'), await app.text()]).toEqual([
      200,
      PORTAL_CSP,
      APP_JS,
    ]);
  });

  it('lists image-generation ready in GET /v1/apps, with the built bundle id', async () => {
    const response = await fetch(`${base}/v1/apps`, { headers: authorized() });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { apps: unknown[]; contract: unknown; capabilities: unknown };
    expect(body.contract).toEqual({ major: 1, minor: 3 });
    expect(body.capabilities).toEqual([
      'channels.say',
      'channels.watch',
      'files.attach',
      'files.view',
      'licences.agree',
      'run.launch',
    ]);
    expect(body.apps).toEqual([
      {
        slug: 'image-generation',
        title: 'Image Generation',
        summary: 'Make a picture from words, or edit one, and watch the team work.',
        version: '0.1.0',
        bundle: BUNDLE_ID,
        contract: { major: 1, minMinor: 0 },
        teams: ['image_generation'],
        state: 'ready',
      },
    ]);
  });

  it('answers GET /v1/apps/run?app=image-generation with the run down and an empty history', async () => {
    const response = await fetch(`${base}/v1/apps/run?app=image-generation`, { headers: authorized() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      run: {
        app: 'image-generation',
        team: 'image_generation',
        channel: 'app-image-generation',
        up: false,
        roster: [{ member: 'director', entry: true, model: FIXTURE_RECIPE.model }],
        tools: [],
        agents: [],
      },
      history: [],
    });
  });

  it('answers each /v1/apps route 401 without the credential and 403 with a foreign Host', async () => {
    const port = String(daemon.port);
    const paths = ['/v1/apps', '/v1/apps/run?app=image-generation'];
    const statuses = await Promise.all(
      paths.flatMap((path) => [
        rawStatus(path, {}),
        rawStatus(path, { ...authorized(), host: `evil.example:${port}` }),
      ]),
    );
    expect(statuses).toEqual([401, 403, 401, 403]);
    const post = await fetch(`${base}/v1/apps/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'image-generation' }),
    });
    expect(post.status).toBe(401);
  });
});

describe('a picture read to the website, on the wall clock (Version 1.1, R93, R95, R96)', () => {
  const CHANNEL = 'app-image-generation';
  const HELD = '0123456789abcdef0123456789abcdef';
  const STALLED = 'fedcba9876543210fedcba9876543210';
  /** The shared vectors' file (tests/fixtures/cloud/app-read-vectors.json): byte i is (i * 31 + 7) mod 256. */
  const FILE = Buffer.from(Array.from({ length: 90_007 }, (_, i) => (i * 31 + 7) % 256));
  const FILE_SHA256 = '305d5a5965370a20f2bfb84482dd2a4c0fda4f4f9fdf18b20aeaeb4601f8ed54';
  const PART_SHA256 = [
    'e21cce2da89eaa6e80c834e890e1d3fa2f7463f4528218cf35834ea5733d20e4',
    'e69dc18b566238d094380943dc30eb5427f2454fafd750e53a68c1c531dce10b',
    'fd72dee950effaaf3cc60bebd6b4d4bdfd77f0b01d23e70a8ec49ec401e7074c',
  ];
  const REQUEST = { id: 7, form: 'read', app: 'image-generation', sha256: FILE_SHA256 } as const;
  let standIn: Server;
  const seen: string[] = [];

  beforeAll(async () => {
    // The daemon's file route as agent-files R12a answers it: the bytes with their length, or 404 `not_found`.
    standIn = createServer((req, res) => {
      seen.push(`${String(req.method)} ${String(req.url)} ${String(req.headers.authorization)}`);
      if (req.url === `/v1/channel/files/${HELD}`) {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(FILE.length) });
        res.end(FILE);
        return;
      }
      if (req.url === `/v1/channel/files/${STALLED}`) {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(FILE.length) });
        res.write(FILE.subarray(0, 10));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'no such file', reason: 'not_found' }));
    });
    await new Promise<void>((resolve) => standIn.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    standIn.closeAllConnections();
    await new Promise((resolve) => standIn.close(resolve));
  });

  const clientOf = (port: number, token: string): LoopbackControl =>
    new LoopbackControl({ port: () => port, credential: token, fetch: globalThis.fetch });

  /** The reads over `files`' file route, the application's channel found by this daemon's own `GET /v1/apps`. */
  function readsOver(files: LoopbackControl): {
    readonly reads: AppReads;
    readonly logger: RecordingLogger;
    ask: (sha256: string, app?: string) => Promise<Record<string, unknown>[]>;
  } {
    const own = clientOf(daemon.port, credential);
    const logger = new RecordingLogger();
    const reads = new AppReads({
      logger,
      schedule: timerSchedule,
      control: files,
      appChannel: async (channel) =>
        (await own.apps(3_000)).apps.some((each) => each.state === 'ready' && `app-${each.slug}` === channel),
    });
    return {
      reads,
      logger,
      ask: async (sha256, app = REQUEST.app) => {
        const answers: Record<string, unknown>[] = [];
        let woken: () => void = () => undefined;
        const ready = new Promise<void>((resolve) => {
          woken = resolve;
        });
        await reads.request(
          { sid: 's1', cal: 'cal-1', role: 'owner', allowed: true, sees: () => true },
          { ...REQUEST, app, sha256 },
          (answer) => {
            answers.push({ ...answer });
            // A refusal ends the wait as the pieces' readiness does.
            if ('why' in answer) woken();
          },
          woken,
        );
        await ready;
        return answers;
      },
    };
  }

  it("answers the head, then gone from this daemon's own file route, for a file it holds no more", async () => {
    const own = clientOf(daemon.port, credential);
    expect(await own.file(HELD, 90_007, READ_CALL_MS)).toEqual({ ok: false, gone: true, status: 404 });
    const t = readsOver(own);
    t.reads.note(CHANNEL, [{ id: HELD, name: 'b1.png', size: 90_007, sha256: FILE_SHA256 }], null);
    expect(await t.ask(FILE_SHA256)).toEqual([
      { id: 7, form: 'read', size: 90_007, parts: 3 },
      { id: 7, why: 'gone' },
    ]);
    expect(t.reads.held()).toBe(0);
    expect(t.logger.entries.map((each) => [each.event, each.fields['outcome']])).toEqual([['cloud.app_read', 'gone']]);
  });

  it('answers unknown for a file the channel did not return, and for an application this daemon does not serve', async () => {
    const t = readsOver(clientOf(daemon.port, credential));
    t.reads.note('app-other', [{ id: HELD, name: 'b1.png', size: 90_007, sha256: FILE_SHA256 }], null);
    expect(await t.ask(FILE_SHA256)).toEqual([{ id: 7, why: 'unknown' }]);
    expect(await t.ask(FILE_SHA256, 'other')).toEqual([{ id: 7, why: 'unknown' }]);
  });

  it("gives the vectors' file in its three pieces from the file route, asked once with the credential", async () => {
    const port = (standIn.address() as AddressInfo).port;
    const t = readsOver(clientOf(port, 'stand-in-credential'));
    t.reads.note(CHANNEL, [{ id: HELD, name: 'b1.png', size: 90_007, sha256: FILE_SHA256 }], null);
    expect(await t.ask(FILE_SHA256)).toEqual([{ id: 7, form: 'read', size: 90_007, parts: 3 }]);
    expect(t.reads.held()).toBe(90_007);
    const pieces: Record<string, unknown>[] = [];
    for (let piece = t.reads.next('s1'); piece !== undefined; piece = t.reads.next('s1')) {
      pieces.push({ ...piece });
      t.reads.sent('s1');
    }
    expect(pieces.map((each) => [each['id'], each['form'], each['seq'], sha256(String(each['data']))])).toEqual([
      [7, 'part', 0, PART_SHA256[0]],
      [7, 'part', 1, PART_SHA256[1]],
      [7, 'part', 2, PART_SHA256[2]],
    ]);
    expect(Buffer.concat(pieces.map((each) => Buffer.from(String(each['data']), 'base64'))).equals(FILE)).toBe(true);
    expect(t.reads.held()).toBe(0);
    expect(seen).toEqual([`GET /v1/channel/files/${HELD} Bearer stand-in-credential`]);
  });

  it('cuts a file route that never ends its body at the bound, within a second of it', async () => {
    const port = (standIn.address() as AddressInfo).port;
    const began = Date.now();
    await expect(clientOf(port, 'c').file(STALLED, 90_007, 300)).rejects.toMatchObject({ name: 'TimeoutError' });
    const took = Date.now() - began;
    expect(took).toBeGreaterThanOrEqual(290);
    expect(took).toBeLessThan(1_300);
  });
});
