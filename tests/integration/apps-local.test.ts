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
import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { RunningDaemon } from '../../src/daemon/compose.js';
import { bundleIdOf } from '../../src/daemon/apps/index.js';
import { AppReads, READ_CALL_MS } from '../../src/daemon/cloud/app-reads.js';
import { AppRequests, type AppAnswer } from '../../src/daemon/cloud/app-requests.js';
import { DirectUploads, readUpS3 } from '../../src/daemon/cloud/app-uploads-s3.js';
import { uploadAnswerMs } from '../../src/shared/timing.js';
import { LoopbackControl } from '../../src/daemon/cloud/channel-control.js';
import { DiskSpool } from '../../src/daemon/cloud/spool.js';
import { removeStagedTree } from '../../src/daemon/images/index.js';
import { timerSchedule } from '../../src/daemon/refusal-log/index.js';
import { PORTAL_CSP } from '../../src/daemon/portal/index.js';
import { present } from '../../src/shared/assert-present.js';
import { LICENCE_AGREEMENT_FILE, harnessPaths } from '../../src/shared/paths.js';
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
/** The daemon's container runtime: its spaces' fake volumes hold what an upload copied in. */
const runtime = new FakeRuntime('127.0.0.1');
let base: string;
let credential: string;
/** The daemon's own log. */
const daemonLog = new RecordingLogger();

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
    logger: daemonLog,
    dependencies: {
      ...REAL_PROCESSES,
      datasetHost: NO_DATASET_HOST,
      runtime,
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
  // The space asked for with the fixture's recipe staged its image's build context, immutable: removed as the daemon does.
  await removeStagedTree(home);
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
      spool: new DiskSpool(join(tmpdir(), `asha-int-spool-${String(process.pid)}-${String(Date.now())}`)),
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
    await expect(
      (async () => {
        const got = await clientOf(port, 'c').file(STALLED, 90_007, 300);
        if (got.ok) for await (const chunk of got.body) expect(chunk.length).toBeGreaterThan(0);
      })(),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    const took = Date.now() - began;
    expect(took).toBeGreaterThanOrEqual(290);
    expect(took).toBeLessThan(1_300);
  });
});

// 2026-12-07, the owner: "it should not have any such limit. Some phones take photos at up to 200 MBs." A picture of
// 200,000,000 bytes on a real daemon over the wire: posted to its upload route as the local page posts it, streamed and
// never held by the client; uploaded from the website as the host takes it since 2026-12-09 (the web plan
// direct-uploads.md, `amend-sdk`), fetched whole from the bucket into the spool on the host's disk and posted from there; and read back to the website from a file route of that size through
// the spool in 4,445 pieces. Each arrives with its sha256, and the spool is empty after.
describe('a picture of 200,000,000 bytes (2026-12-07: no largest size)', () => {
  const SIZE = 200_000_000;
  const CHANNEL_OF_APP = 'app-image-generation';
  /** 1 MB of a pattern that begins as a PNG, repeated: the picture, made by its pieces and never held whole here. */
  const UNIT = ((): Buffer => {
    const unit = Buffer.from(Array.from({ length: 1_000_000 }, (_, i) => (i * 31 + 7) % 256));
    Buffer.from('89504e470d0a1a0a', 'hex').copy(unit);
    return unit;
  })();
  async function* picture(): AsyncIterable<Uint8Array> {
    for (let at = 0; at < SIZE; at += UNIT.length) yield await Promise.resolve(UNIT);
  }
  const PICTURE_SHA256 = ((): string => {
    const hash = createHash('sha256');
    for (let at = 0; at < SIZE; at += UNIT.length) hash.update(UNIT);
    return hash.digest('hex');
  })();

  /**
   * The daemon over loopback as the uploads reach it, but for the space: asked for with the fixture's recipe, since no
   * team is launched here and a space with no agent to read it is refused (an application's run has one).
   */
  const control = (): LoopbackControl =>
    new LoopbackControl({
      port: () => daemon.port,
      credential,
      fetch: (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (!url.endsWith('/v1/channel/space') || typeof init?.body !== 'string') return globalThis.fetch(input, init);
        const body = JSON.stringify({ ...(JSON.parse(init.body) as object), recipe: FIXTURE_RECIPE.id });
        return globalThis.fetch(input, { ...init, body });
      },
    });

  /** The file the space holds under `name`, by its sha256 and size, then dropped from the fake volume. */
  function held(name: string): readonly [number, string] {
    const volume = present(
      [...runtime.volumes.entries()].find(([volumeName]) => volumeName.endsWith(`-${CHANNEL_OF_APP}`)),
      "the application channel's volume",
    )[1];
    const [path, entry] = present(
      [...volume.entries.entries()].find(([each]) => each.endsWith(`/${name}`)),
      `the uploaded ${name}`,
    );
    volume.entries.delete(path);
    const content = entry.type === 'file' ? entry.content : Buffer.alloc(0);
    return [content.length, createHash('sha256').update(content).digest('hex')];
  }

  it("is taken by the daemon's upload route, streamed, its copy bounded by its size", async () => {
    const own = control();
    expect(await own.space(CHANNEL_OF_APP, 30_000)).toEqual({ ok: true });
    const posted = await own.upload(
      CHANNEL_OF_APP,
      'local-user',
      { name: 'phone.png', size: SIZE, sha256: PICTURE_SHA256, bytes: picture },
      uploadAnswerMs(SIZE),
    );
    expect(posted).toMatchObject({ ok: true });
    expect(held('phone.png')).toEqual([SIZE, PICTURE_SHA256]);
    expect(runtime.copyInBounds.at(-1)).toBe(460_000);
  }, 300_000);

  it('is fetched whole from the bucket into the spool and posted to the daemon, the spool empty after', async () => {
    const spoolDir = join(await mkdtemp(join(tmpdir(), 'asha-int-spool-')), 'spool');
    const bucket = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';
    const answers: unknown[] = [];
    const fetches: string[] = [];
    const logger = new RecordingLogger();
    const uploads = new DirectUploads({
      logger,
      schedule: timerSchedule,
      elapsed: () => performance.now(),
      control: control(),
      spool: new DiskSpool(spoolDir),
      // The fetch route and the bucket's GET, as the cloud answers them; the GET over the wire is
      // tests/integration/cloud-upload-fetch.test.ts's. The picture is given a megabyte at a time, never held whole.
      cloud: {
        fetch: (upload) => {
          fetches.push(upload);
          return Promise.resolve({
            kind: 'granted',
            url: `https://${bucket}/connect/a/hosts/h/uploads/${upload}`,
            bytes: SIZE,
          });
        },
      },
      get: {
        get: async (_url, sink) => {
          for await (const chunk of picture()) sink(Buffer.from(chunk));
          return { kind: 'complete' };
        },
      },
      bucket: () => bucket,
    });
    const answered = new Promise<void>((resolve) => {
      const up = readUpS3({
        k: 'up_s3',
        uid: 'u1',
        form: 'ready',
        upload: 'f'.repeat(32),
        app: 'image-generation',
        name: 'web.png',
        size: SIZE,
        sha256: PICTURE_SHA256,
      });
      if (up === undefined) throw new Error('the ready did not read');
      const uploader = { sid: 's1', cal: 'cal-1', role: 'owner' as const, user: 'local-user', relayOn: true };
      uploads.frame(uploader, up, (each) => {
        answers.push(each);
        resolve();
        return true;
      });
    });
    await answered;
    expect(answers).toEqual([
      { rid: 'u1', ok: true, upload: expect.stringMatching(/^[0-9a-f]{32}$/) as string, name: 'web.png' },
    ]);
    expect(fetches).toEqual(['f'.repeat(32)]);
    // The answer is given, then the spooled file removed, a step after it.
    await vi.waitFor(() => {
      expect([readdirSync(spoolDir), uploads.fetching()]).toEqual([[], 0]);
    });
    expect(held('web.png')).toEqual([SIZE, PICTURE_SHA256]);
    expect(
      logger.entries.filter((each) => each.event === 'cloud.app_upload_s3').map((each) => each.fields['outcome']),
    ).toEqual(['ok']);
  }, 300_000);

  it('is read back to the website from a file route of its size, through the spool, in 4,445 pieces', async () => {
    const standIn = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(SIZE) });
      void (async () => {
        for await (const chunk of picture()) if (!res.write(chunk)) await new Promise((go) => res.once('drain', go));
        res.end();
      })();
    });
    await new Promise<void>((resolve) => standIn.listen(0, '127.0.0.1', resolve));
    const spoolDir = join(await mkdtemp(join(tmpdir(), 'asha-int-spool-')), 'spool');
    try {
      const reads = new AppReads({
        logger: new RecordingLogger(),
        schedule: timerSchedule,
        control: new LoopbackControl({
          port: () => (standIn.address() as AddressInfo).port,
          credential: 'c',
          fetch: globalThis.fetch,
        }),
        spool: new DiskSpool(spoolDir),
        appChannel: (channel) => Promise.resolve(channel === CHANNEL_OF_APP),
      });
      reads.note(CHANNEL_OF_APP, [{ id: HELD_BIG, name: 'b1.png', size: SIZE, sha256: PICTURE_SHA256 }], null);
      const answers: Record<string, unknown>[] = [];
      await new Promise<void>((woken) => {
        void reads.request(
          { sid: 's1', cal: 'cal-1', role: 'owner', allowed: true, sees: () => true },
          { id: 7, form: 'read', app: 'image-generation', sha256: PICTURE_SHA256 },
          (answer) => {
            answers.push({ ...answer });
            if ('why' in answer) woken();
          },
          woken,
        );
      });
      expect(answers).toEqual([{ id: 7, form: 'read', size: SIZE, parts: 4_445 }]);
      expect(readdirSync(spoolDir)).toHaveLength(1);
      const hash = createHash('sha256');
      let pieces = 0;
      for (let piece = reads.next('s1'); piece !== undefined; piece = reads.next('s1')) {
        hash.update(Buffer.from(String(piece['data']), 'base64'));
        pieces += 1;
        reads.sent('s1');
      }
      expect([pieces, hash.digest('hex'), readdirSync(spoolDir), reads.held()]).toEqual([4_445, PICTURE_SHA256, [], 0]);
    } finally {
      standIn.closeAllConnections();
      await new Promise((resolve) => standIn.close(resolve));
    }
  }, 300_000);
});

const HELD_BIG = 'b'.repeat(32);

// A launch from the website in a home that has not agreed (docs/plans/licence-agreement.md R3; the completion review's
// M2, 2026-12-07): the relay's own `app_req` handler, over its own loopback client, against this daemon's real
// `POST /v1/apps/run` and supervisor — no link faked — is refused for licences, and nothing starts. The home's
// agreement is put back byte for byte after.
describe('a website launch in a home that has not agreed (licence-agreement R3)', () => {
  it('answers the app_req launch `licences`, the daemon logging no failure, and starts no runtime, image or container', async () => {
    const file = join(home, LICENCE_AGREEMENT_FILE);
    const agreed = await readFile(file);
    await rm(file);
    const callsBefore = runtime.calls.length;
    const logBefore = daemonLog.entries.length;
    try {
      const logger = new RecordingLogger();
      const requests = new AppRequests({
        logger,
        now: Date.now,
        control: new LoopbackControl({ port: () => daemon.port, credential, fetch: globalThis.fetch }),
        launchOn: () => Promise.resolve(true),
        granted: () => Promise.resolve([]),
      });
      const answers: AppAnswer[] = [];
      await requests.handle(
        { cal: 'cal-1', role: 'owner' },
        { rid: 'r-1', op: 'launch', app: 'image-generation' },
        (a) => {
          answers.push(a);
        },
      );
      expect(answers).toEqual([
        {
          rid: 'r-1',
          ok: false,
          reason: 'licences',
          detail: 'Open the application on the server once (asha --app <slug>) and agree to its licences there.',
        },
      ]);
      expect(logger.entries).toEqual([
        {
          level: 'info',
          event: 'cloud.app_launch',
          fields: { cal: 'cal-1', role: 'owner', app: 'image-generation', outcome: 'licences' },
        },
      ]);
      // The daemon's refusal is logged at info, once, and nothing at error (R3).
      const logged = daemonLog.entries.slice(logBefore);
      expect([
        logged.filter((e) => e.event === 'agent.licences_not_agreed').map((e) => e.level),
        logged.filter((e) => e.level === 'error'),
      ]).toEqual([['info'], []]);
      expect(runtime.calls.slice(callsBefore)).toEqual([]);
    } finally {
      await writeFile(file, agreed, { mode: 0o600 });
    }
  });
});
