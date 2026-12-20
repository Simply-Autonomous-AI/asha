// `asha --app <slug>` hands the page a one-time opening code, never the daemon's key (docs/plans/chat.md R3, R4; step 4),
// through the daemon's own route over a fake daemon: the forwarding page's fragment is `#o=<code>` alone, the file still
// 0600 by the real writer, and no output, argument or page holds the credential; the code comes from `POST /v1/apps/open`
// with the daemon's key as its bearer; an application with an API always uses the Mac's account, so it sends no user and
// `user=` for it is refused with exit 2 and nothing asked to open; an application without one keeps `user=` as it was; a
// refusal, an answer that is no code and a daemon that does not answer are each a line and exit 1 with nothing written;
// and `asha --portal` still opens with the credential and the user, as before. The Mac's login name settles a default
// user only for an application without an API: for one with an API a login name that gives no user ID is no dead end of
// `user=` (which is refused) but the daemon's own refusal, naming the login name and offering no `user=`; and what the
// command line's `channel=app-<slug> user=bob` is refused with says why.

import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { EXIT, USAGE, runCli, type CliContext } from '../../src/cli/commands.js';
import type { LoadedApp } from '../../src/daemon/apps/index.js';
import { writePrivateFile } from '../../src/daemon/private-file/index.js';
import { USER_ID_REASONS, type AppsResponse } from '../../src/shared/protocol.js';
import { FakeFetch, NOT_INTERACTIVE, NO_PORTAL, RecordingLogger, hangUntilAborted, json } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

/** A secret's bytes: 64 hex characters. */
const BYTES = 32;
const SECRET_CHARS = 64;
const CREDENTIAL = 'c'.repeat(SECRET_CHARS);
const CODE = 'a1'.repeat(BYTES);
const PORT = 5555;
const OK = 200;
const FORBIDDEN_STATUS = 403;
const NOT_FOUND = 404;
const ANSWER_BOUND_MS = 200;
const DAEMON_PID = 222;
const CLI_PID = 111;
const UPLOAD_ANSWER_MS = 260_000;
const DOWNLOAD_IDLE_MS = 30_000;
const NOT_TEXT = 7;
const FILE_MODE = '600';
/** The permission bits of a file's mode, in octal: what a stat's `mode` holds beside the file's type. */
const PERMISSION_MASK = 0o777;
const OCTAL = 8;
const health = {
  ok: true,
  pid: DAEMON_PID,
  version: '9.9.9',
  build: 'cli-build-01',
  startedAt: '2026-12-07T00:00:00.000Z',
  agents: [],
};

/** The applications the fake daemon serves: Chat declares an API, Image Generation does not. */
const APPS = {
  contract: { major: 1, minor: 1 },
  capabilities: ['channels.say', 'channels.watch'],
  version: '0.0.0-test',
  build: 'b',
  apps: [
    {
      slug: 'chat',
      title: 'Chat',
      summary: 's',
      version: '0.1.0',
      bundle: 'f'.repeat(SECRET_CHARS),
      contract: { major: 1, minMinor: 0 },
      teams: ['chat_team'],
      api: { member: 'chat', major: 1 },
      state: 'ready',
    },
    {
      slug: 'image-generation',
      title: 'Image Generation',
      summary: 's',
      version: '0.1.0',
      bundle: 'f'.repeat(SECRET_CHARS),
      contract: { major: 1, minMinor: 0 },
      teams: ['image_generation'],
      state: 'ready',
    },
  ],
};

/** The request each route got, as `sent` shows it: method, URL, content type, credential, body (parsed when JSON text). */
function sent(requests: readonly { url: string; init: RequestInit | undefined }[]) {
  return requests.map((r) => ({
    method: r.init?.method ?? 'GET',
    path: r.url.replace(`http://127.0.0.1:${String(PORT)}`, ''),
    type: new Headers(r.init?.headers).get('content-type'),
    authorization: new Headers(r.init?.headers).get('authorization'),
    body: typeof r.init?.body === 'string' ? (JSON.parse(r.init.body) as unknown) : r.init?.body,
    withSignal: r.init?.signal instanceof AbortSignal,
  }));
}

const asDaemon = {
  method: 'GET',
  type: null,
  authorization: `Bearer ${CREDENTIAL}`,
  body: undefined,
  withSignal: true,
};
const healthCheck = { ...asDaemon, path: '/v1/health' };
const listing = { ...asDaemon, path: '/v1/apps' };
const opening = (body: unknown) => ({
  method: 'POST',
  path: '/v1/apps/open',
  type: 'application/json',
  authorization: `Bearer ${CREDENTIAL}`,
  body,
  withSignal: true,
});

type Handler = (url: string, init: RequestInit | undefined) => Promise<Response> | Response;

/** The fake daemon on PORT: health, the listing, and `open` for the opening route. */
function daemon(open: Handler = () => json(OK, { code: CODE })): Handler {
  return (url, init) => {
    if (url.endsWith('/v1/health')) return json(OK, health);
    if (url.endsWith('/v1/apps')) return json(OK, APPS);
    if (url.endsWith('/v1/apps/open')) return open(url, init);
    throw new Error(`--app requested ${url}`);
  };
}

/** A running CLI over a temporary home: the real 0600 writer, an opener exiting 0, and the login name olga. */
async function run(
  argv: readonly string[],
  handler: Handler = daemon(),
  options: { readonly login?: string; readonly realPort?: number } = {},
) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cli-app-open-'));
  await mkdir(home, { recursive: true });
  // With `realPort` the CLI talks to a real server on it, not to the fake daemon.
  const port = options.realPort ?? PORT;
  await writeFile(join(home, 'daemon.json'), JSON.stringify({ pid: DAEMON_PID, port, credential: CREDENTIAL }));
  const out: string[] = [];
  const err: string[] = [];
  const opened: string[][] = [];
  const written: string[] = [];
  const fake = new FakeFetch(handler);
  const logger = new RecordingLogger();
  const ctx: CliContext = {
    env: { ASHA_HOME: home },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: options.realPort === undefined ? fake.fetch : fetch,
    root: '/repo',
    version: '9.9.9',
    build: 'cli-build-01',
    pid: CLI_PID,
    startDaemon: () => Promise.reject(new Error('startDaemon not expected')),
    createLogger: () => logger,
    dependencies: () => {
      throw new Error('dependencies not expected');
    },
    shutdownSignals: () => () => undefined,
    exitWhenHeld: () => {
      throw new Error('exitWhenHeld not expected');
    },
    spawnServer: () => Promise.reject(new Error('spawnServer not expected')),
    kill: () => undefined,
    isAlive: () => false,
    processRunning: () => {
      throw new Error('processRunning not expected');
    },
    now: () => Date.now(),
    sleep: () => Promise.resolve(),
    processCommand: () => Promise.resolve(null),
    timing: {
      serverStartMs: ANSWER_BOUND_MS,
      serverStopMs: ANSWER_BOUND_MS,
      streamIdleMs: ANSWER_BOUND_MS,
      pollMs: 1,
      uploadAnswerMs: UPLOAD_ANSWER_MS,
      downloadIdleMs: DOWNLOAD_IDLE_MS,
    },
    ...NOT_INTERACTIVE,
    ...NO_PORTAL,
    input: {
      lines: { [Symbol.asyncIterator]: () => [][Symbol.iterator]() as unknown as AsyncIterator<string> },
      isTerminal: false,
    },
    loginName: () => options.login ?? 'olga',
    cwd: () => home,
    homeDir: () => home,
    portal: {
      writeFile: async (path, content) => {
        written.push(path);
        await writePrivateFile(path, content);
      },
      open: (...args) => {
        opened.push(args);
        return { exited: Promise.resolve(0), kill: () => undefined };
      },
    },
  };
  const code = await runCli(argv, ctx);
  return {
    code,
    home,
    file: join(home, 'portal.html'),
    out,
    err,
    opened,
    written,
    requests: sent(fake.requests),
    logger,
  };
}

/** A file's permission bits, in octal text. */
async function modeOf(path: string): Promise<string> {
  return ((await stat(path)).mode & PERMISSION_MASK).toString(OCTAL);
}

const page = (slug: string, fragment: string): string =>
  `<!doctype html>\n<meta charset="utf-8">\n<title>asha app</title>\n<script>location.replace("http://127.0.0.1:${String(PORT)}/apps/${slug}/#${fragment}");</script>\n`;

describe('asha --app: an application with an API (R3, R4)', () => {
  it('opens with the code alone: the 0600 page holds #o=<code> and not the credential, and the daemon names the user', async () => {
    const r = await run(['--app', 'chat']);
    expect(r.code).toBe(EXIT.ok);
    expect(await readFile(r.file, 'utf8')).toBe(page('chat', `o=${CODE}`));
    expect(await modeOf(r.file)).toBe(FILE_MODE);
    expect([r.written, r.opened]).toEqual([[r.file], [[r.file]]]);
    expect([r.out, r.err]).toEqual([[`app: http://127.0.0.1:${String(PORT)}/apps/chat/\n`], []]);
    // No user is sent: the daemon's own account is the user, and the daemon alone says which it is.
    expect(r.requests).toEqual([healthCheck, listing, opening({ app: 'chat' })]);
  });

  it('puts neither the credential nor the code in any output, argument or log record; only the page holds the code', async () => {
    const r = await run(['--app', 'chat']);
    expect(JSON.stringify([r.out, r.err, r.opened, r.written, r.logger.entries])).not.toMatch(`${CODE}|${CREDENTIAL}`);
    expect(await readFile(r.file, 'utf8')).not.toContain(CREDENTIAL);
  });

  it.each([['user=bob'], ['user=olga']])(
    '%s is refused: exit 2, the title and what to do, nothing asked to open, written or opened',
    async (argument) => {
      const r = await run(['--app', 'chat', argument]);
      expect(r.code).toBe(EXIT.usage);
      expect([r.out, r.err]).toEqual([[], ["✗ Chat always uses this Mac's account; leave out user=\n"]]);
      expect([r.written, r.opened]).toEqual([[], []]);
      expect(r.requests).toEqual([healthCheck, listing]);
    },
  );
});

describe('asha --app: an application without an API (R3)', () => {
  it('user=bob asks for a code for bob, and the page holds #o=<code> alone', async () => {
    const r = await run(['--app', 'image-generation', 'user=bob']);
    expect(r.code).toBe(EXIT.ok);
    expect(await readFile(r.file, 'utf8')).toBe(page('image-generation', `o=${CODE}`));
    expect(await modeOf(r.file)).toBe(FILE_MODE);
    expect(r.requests).toEqual([healthCheck, listing, opening({ app: 'image-generation', user: 'bob' })]);
    expect(JSON.stringify([r.out, r.err, r.opened])).not.toMatch(`${CODE}|${CREDENTIAL}`);
  });

  it('with no user= asks for a code for the login name', async () => {
    const r = await run(['--app', 'image-generation']);
    expect(r.code).toBe(EXIT.ok);
    expect(r.requests.at(-1)).toEqual(opening({ app: 'image-generation', user: 'olga' }));
  });
});

describe('asha --app: when the daemon will not give a code (R3)', () => {
  it('a refusal is its line and exit 1, nothing written or opened', async () => {
    const r = await run(
      ['--app', 'chat'],
      daemon(() => json(FORBIDDEN_STATUS, { error: 'forbidden' })),
    );
    expect(r.code).toBe(EXIT.failed);
    expect([r.out, r.err]).toEqual([
      [],
      ['✗ the daemon refused the application opening: HTTP 403: {"error":"forbidden"}\n'],
    ]);
    expect([r.written, r.opened]).toEqual([[], []]);
  });

  it('an unknown application is the same line', async () => {
    const r = await run(
      ['--app', 'chat'],
      daemon(() => json(NOT_FOUND, { error: 'no application "chat"' })),
    );
    expect(r.code).toBe(EXIT.failed);
    expect(r.err.join('')).toContain('HTTP 404');
  });

  it.each([
    ['no code', {}],
    ['a code that is not 64 lowercase hex', { code: 'nope' }],
    ['a code that is not text', { code: NOT_TEXT }],
  ])('an answer with %s is a line and exit 1, nothing written or opened', async (_name, answer) => {
    const r = await run(
      ['--app', 'chat'],
      daemon(() => json(OK, answer)),
    );
    expect(r.code).toBe(EXIT.failed);
    expect(r.err).toEqual(['✗ the daemon did not answer an opening code for chat\n']);
    expect([r.out, r.written, r.opened]).toEqual([[], [], []]);
  });

  it('a daemon that does not answer in time is a line naming the bound, exit 1', async () => {
    const r = await run(
      ['--app', 'chat'],
      daemon((_url, init) => hangUntilAborted(init)),
    );
    expect(r.code).toBe(EXIT.failed);
    expect(r.err).toEqual([`✗ the application opening: no answer in ${String(ANSWER_BOUND_MS)} ms\n`]);
    expect([r.written, r.opened]).toEqual([[], []]);
  });
});

describe('asha --portal is as it was (R3)', () => {
  it('still opens with the credential and the user, and asks for no opening code', async () => {
    const r = await run(['--portal', 'user=bob']);
    expect(r.code).toBe(EXIT.ok);
    expect(await readFile(r.file, 'utf8')).toBe(
      `<!doctype html>\n<meta charset="utf-8">\n<title>asha portal</title>\n<script>location.replace("http://127.0.0.1:${String(PORT)}/#c=${CREDENTIAL}&u=bob");</script>\n`,
    );
    expect(r.requests).toEqual([healthCheck]);
  });
});

/** The listed text of a login name that no user ID can be: what `asha` says of the Mac's account, for an application without an API. */
const NO_USER_LINE = (name: string, converted: string): string =>
  `✗ your login name "${name}" converts to "${converted}", which cannot be a user ID: ${USER_ID_REASONS.pattern}; type user=<id> to choose one\n`;

describe('asha --app: the login name settles a default user for an application without an API alone (fix 3)', () => {
  it('an application with an API: a login name that gives no user ID is no obstacle, and no default is announced or settled', async () => {
    const r = await run(['--app', 'chat'], daemon(), { login: 'Olga Smith' });
    expect(r.code).toBe(EXIT.ok);
    expect(r.err).toEqual([]);
    expect(r.requests).toEqual([healthCheck, listing, opening({ app: 'chat' })]);
  });

  it('an application with an API: a login name that is converted announces nothing, since no user is sent', async () => {
    const r = await run(['--app', 'chat'], daemon(), { login: 'Olga.Smith' });
    expect([r.code, r.err]).toEqual([EXIT.ok, []]);
    expect(r.requests.at(-1)).toEqual(opening({ app: 'chat' }));
  });

  it('an application without one: a login name that gives no user ID is refused, as it was, once the application is known', async () => {
    const r = await run(['--app', 'image-generation'], daemon(), { login: 'Olga Smith' });
    expect(r.code).toBe(EXIT.failed);
    expect([r.out, r.err]).toEqual([[], [NO_USER_LINE('Olga Smith', 'olga smith')]]);
    expect([r.written, r.opened]).toEqual([[], []]);
    expect(r.requests).toEqual([healthCheck, listing]);
  });

  it('an application without one: a converted login name is announced and sent', async () => {
    const r = await run(['--app', 'image-generation'], daemon(), { login: 'Olga.Smith' });
    expect(r.code).toBe(EXIT.ok);
    expect(r.err).toEqual(['› your login name "Olga.Smith" is sent as user ID "olga-smith"\n']);
    expect(r.requests.at(-1)).toEqual(opening({ app: 'image-generation', user: 'olga-smith' }));
  });

  it('user= settles it: an application without an API asks for none, whatever the login name', async () => {
    const r = await run(['--app', 'image-generation', 'user=bob'], daemon(), { login: 'Olga Smith' });
    expect([r.code, r.err]).toEqual([EXIT.ok, []]);
    expect(r.requests.at(-1)).toEqual(opening({ app: 'image-generation', user: 'bob' }));
  });

  it('a name the daemon does not serve is refused as it was, not for the login name', async () => {
    const r = await run(['--app', 'nope'], daemon(), { login: 'Olga Smith' });
    expect(r.code).toBe(EXIT.failed);
    expect(r.err).toEqual(['✗ no application named nope: the daemon serves chat, image-generation\n']);
  });
});

describe('over a real server: what the command line is refused with says why (fix 3, 4c)', () => {
  const served: ServerHarness[] = [];
  afterEach(async () => {
    await Promise.all(served.splice(0).map((h) => h.close()));
  });

  /** The applications the real server loads: Chat declares an API. */
  const loaded = (slug: string): LoadedApp | undefined => {
    const summary = APPS.apps.find((a) => a.slug === slug);
    if (summary === undefined) return undefined;
    return {
      application: {
        slug,
        title: summary.title,
        summary: summary.summary,
        entry: 'app.js',
        teams: summary.teams,
        contract: summary.contract,
        ...('api' in summary ? { api: summary.api } : {}),
      },
      version: summary.version,
      bundle: summary.bundle,
      intact: true,
    };
  };

  async function server(loginUser: string): Promise<number> {
    const h = await serverHarness(
      { isAgentToken: () => false, hasAgentsOn: () => false, list: () => [], spend: () => [] },
      {
        credential: CREDENTIAL,
        loginUser,
        // The build the CLI of `run` is, so the daemon found is not announced as another build's.
        version: '9.9.9',
        build: 'cli-build-01',
        telemetry: (channel) => ({ channel, agents: [] }),
        apps: { file: () => undefined, get: loaded },
        appRuns: {
          list: () => Promise.resolve(APPS as AppsResponse),
          run: () => Promise.reject(new Error('not asked')),
          check: () => Promise.reject(new Error('not asked')),
          start: () => Promise.reject(new Error('not asked')),
          cancel: () => false,
        },
      },
    );
    served.push(h);
    return Number(new URL(h.base).port);
  }

  it('asha --app of an application with an API, the daemon’s account no user ID: the daemon’s line names the login name and offers no user=', async () => {
    const realPort = await server('olga smith');
    const r = await run(['--app', 'chat'], daemon(), { realPort });
    expect(r.code).toBe(EXIT.failed);
    const why = `user: this Mac's login name, converted to "olga smith", cannot be a user ID: ${USER_ID_REASONS.pattern}`;
    expect(r.err).toEqual([
      `✗ the daemon refused the application opening: HTTP 400: ${JSON.stringify({ error: why })}\n`,
    ]);
    expect(r.err.join('')).not.toContain('user=');
    expect([r.written, r.opened]).toEqual([[], []]);
  });

  it('a message to an application’s channel as another user is refused saying why, not with a bare 403', async () => {
    const realPort = await server('olga');
    const r = await run(['message=hi', 'channel=app-chat', 'user=bob'], daemon(), { realPort });
    expect(r.code).toBe(EXIT.failed);
    expect(r.err).toEqual([
      `✗ the daemon rejected the message: HTTP 403: ${JSON.stringify({ error: "forbidden: an application with an API always uses this Mac's account" })}\n`,
    ]);
  });
});

describe('asha --app: what its help says (R3, R9; chat step 12a)', () => {
  /** The `--app` entry of the usage text, from its line to the next command's, its wrapping joined into one line. */
  const entryOf = (text: string): string => {
    const from = text.indexOf('  asha --app ');
    const to = text.indexOf('  asha --start', from);
    return text.slice(from, to).replace(/\s+/g, ' ').trim();
  };

  it('says only what is true of an application with an API, names none, and sends a person to no HTTP route', () => {
    const entry = entryOf(USAGE);
    expect(entry).toBe(
      "asha --app <application> [user=<id>] open an application, a page of its own for one team, in your browser; <application> is its name (one the daemon does not serve is answered with the ones it does); user= says who you are there, except for an application with an API, which always uses this Mac's account",
    );
    expect(entry).not.toMatch(/GET|\/v1\//u);
  });

  it('is the text docs/cli/index.md holds for the command, word for word', async () => {
    const docs = await readFile(join(import.meta.dirname, '..', '..', 'docs', 'cli', 'index.md'), 'utf8');
    expect(entryOf(docs)).toBe(entryOf(USAGE));
  });
});
