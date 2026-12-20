// The owner, 2026-12-11: "Uploading files, whether in the image application or wherever should NOT require that any team
// is running." (docs/plans/archive/applications.md R81a). Two things hold it. The ways a file comes in are listed here, found in
// the sources: the daemon's handlers that read a request's bytes as they come, and every caller of the routes a file is
// sent through; a new one fails until it is added, and whoever adds it reads this rule and proves it below. And the
// daemon's own route is run, over a real supervisor and real spaces, with nobody on the channel, while its agent stops and
// after: each time it takes the file, asks the container runtime for nothing, and the next message delivers it.

import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import { LoopbackControl } from '../../src/daemon/cloud/channel-control.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { Routes } from '../../src/shared/protocol.js';
import { FIXTURE_RECIPE } from '../helpers/daemon-fakes.js';
import { harness, persistenceRoot } from '../helpers/persistence.js';
import { serverHarness } from '../helpers/server-harness.js';

const ROOT = join(import.meta.dirname, '..', '..');

/** Every TypeScript source under src/ and the modules' own src/, by its path from the repository's root. */
async function sources(): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const top of ['src', 'modules'])
    for (const path of await readdir(join(ROOT, top), { recursive: true }))
      if (path.endsWith('.ts') && (top === 'src' || path.includes('/src/')))
        found.set(`${top}/${path}`, await readFile(join(ROOT, top, path), 'utf8'));
  return found;
}

/**
 * The name of the function each match of `what` is in: the nearest `function <name>(` before it at the margin.
 * Matches "async function readJson("; rejects "  function inner(".
 */
function functionsWith(source: string, what: RegExp): string[] {
  const names = [...source.matchAll(new RegExp(what, 'g'))].map((match) =>
    [...source.slice(0, match.index).matchAll(/^(?:export )?(?:async )?function (\w+)/gm)].at(-1),
  );
  return [...new Set(names.map((name) => present(name?.[1], 'a function')))].sort(byCodeUnit);
}

describe('the ways a file comes in (applications R81a)', () => {
  it("are, in the daemon, one route that takes a file's bytes; every other request body is bounded JSON", async () => {
    const server = present((await sources()).get('src/daemon/server.ts'), 'server.ts');
    expect(
      functionsWith(
        server,
        /\bbody: req\b|for await \(const \w+ of req\)|\breq\.(?:on|pipe|read)\(|pipeline\(\s*req\b/,
      ),
    ).toEqual(
      [
        // A person's file: any channel, whoever is on it (the cases below).
        'handleChannelFilesUpload',
        // A page's failure report, and every other JSON body.
        'portalError',
        'readJson',
      ].sort(byCodeUnit),
    );
  });

  it('are sent by these clients alone, each through the one route the cases below run', async () => {
    const calls = /Routes\.channelFiles\}\?|POST \$\{Routes\.channelFiles\}|'\/v1\/channel\/files'/;
    const senders = [...(await sources())].filter(([, source]) => calls.test(source)).map(([path]) => path);
    expect(senders.toSorted(byCodeUnit)).toEqual([
      // A message's files from the terminal, and from a line of an interactive one.
      'src/cli/files.ts',
      // Not a sender: the route's row in what an application key reaches (docs/plans/chat.md, step 3).
      'src/daemon/apps/key-routes.ts',
      // The website's applications, through the relay.
      'src/daemon/cloud/channel-control.ts',
      // The route itself, and below its name.
      'src/daemon/server.ts',
      // The portal's Send view and Watch chat, and the server's own application page (attach-files.ts, its one caller).
      'src/portal/client.ts',
      'src/shared/protocol.ts',
    ]);
  });
});

describe('a file is taken with nobody to read it (applications R81a)', () => {
  const CONTENT = Buffer.from('a person sent this\n');
  const FILE = {
    name: 'notes.txt',
    size: CONTENT.length,
    sha256: createHash('sha256').update(CONTENT).digest('hex'),
    bytes: async function* () {
      yield await Promise.resolve(CONTENT);
    },
  };

  /** The daemon's routes over its real supervisor and file spaces, and the relay's client of the one a file is sent by. */
  async function daemon() {
    const root = await persistenceRoot({ 'recipes/greeter.json': JSON.stringify(FIXTURE_RECIPE) });
    const h = await harness({ root, base: 'greet' });
    const server = await serverHarness(
      { prepareSpace: (...call) => h.supervisor.prepareSpace(...call) },
      { files: h.files },
    );
    onTestFinished(async () => {
      await server.close();
      await h.supervisor.stopAll('test');
    });
    const control = new LoopbackControl({
      port: () => 1,
      credential: '',
      fetch: (url, init) => {
        const { pathname, search } = new URL(url instanceof Request ? url.url : url);
        return server.request(`${pathname}${search}`, {
          ...init,
          headers: { 'content-type': new Headers(init?.headers).get('content-type') ?? '' },
        });
      },
    });
    /** Sends the file to `channel`: its upload's id. The runtime is asked for nothing on the way. */
    const send = async (channel: string): Promise<string> => {
      const before = h.runtime.copyIns.length + h.runtime.volumes.size + h.runtime.starts.length;
      const sent = await control.upload(channel, 'ivy', FILE, 30_000);
      if (!sent.ok) throw new Error(`${sent.reason}: ${sent.detail}`);
      // Less, while a stop of the channel takes its own away.
      expect(h.runtime.copyIns.length + h.runtime.volumes.size + h.runtime.starts.length).toBeLessThanOrEqual(before);
      return sent.upload;
    };
    /** What a message naming the upload hands an agent: the file's bytes, copied into its channel's space. */
    const read = async (channel: string, upload: string): Promise<string> => {
      const held = present(await server.uploads.find(channel, 'ivy', upload), 'the kept upload');
      const placed = await h.files.upload({ channel, user: 'ivy', body: server.uploads.body(held) });
      if (!placed.ok) throw new Error(placed.detail);
      const path = present(placed.answer.files[0], 'the file').path.slice('/channel/'.length);
      const volume = [...h.runtime.volumes].find(([name]) => name.endsWith(`-${channel}`))?.[1];
      const entry = volume?.entries.get(path);
      return entry?.type === 'file' ? entry.content.toString('utf8') : 'no file';
    };
    return { h, server, send, read };
  }

  it('on a channel of no application that nobody has ever been on, with nothing held for it to fit beside', async () => {
    const { h, server, send } = await daemon();
    const space = await server.request(Routes.channelSpace, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'holidays' }),
    });
    expect(await space.text()).toContain('"type":"space_ready","channel":"holidays","bytes":0,"entries":0');
    expect(await send('holidays')).toMatch(/^[0-9a-f]{32}$/);
    expect([h.runtime.calls, h.files.exists('holidays')]).toEqual([[], false]);
  });

  it('sent before its agent stops, while it stops and after, each delivered once an agent is back', async () => {
    const { h, send, read } = await daemon();
    await h.supervisor.launchNew('greeter', h.main, h.sink);
    const before = await send('main');
    const stopping = h.supervisor.stopChannel('main', 'cli', () => undefined);
    const during = await send('main');
    await stopping;
    const after = await send('main');
    await h.supervisor.launchNew('greeter', h.main, h.sink);
    for (const upload of [before, during, after]) expect(await read('main', upload)).toBe(CONTENT.toString('utf8'));
  });
});
