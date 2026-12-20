// The scripted twin of Chat's image as its build leaves it (docs/plans/chat.md, part 3 tasks, T20; R78, R196): the twin's entry
// compiled with the repository's own TypeScript settings into a folder laid out as an image lays its files out under /app,
// then run by plain `node`, as its container's entrypoint runs it, with no type stripping and no loader. It holds what the
// sources cannot show: that the entry's compiled closure is its own folder, Chat's compiled code (the image `includes` it) and
// the SDK, and not Chat's own entry, which would serve Chat; that the compiled twin loads, which a `.js` specifier across two
// images that did not resolve would break; and that its erase mode, which is Chat's, erases a person from a folder it is
// given. The container itself is not started here (the studio's: docs/architecture/modules-suite-app-chat.md).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { chatDeps } from '../../images/chat/src/run.js';
import { fileOf } from '../../images/chat/src/store.js';
import {
  BUILD_AGENTS_BUDGET_MS,
  REMOVE_AGENTS_BUDGET_MS,
  buildAgents,
  type BuiltAgents,
} from '../helpers/agent-process-build.js';
import { RecordingAgentLog } from '../helpers/fakes.js';

const REPO = resolve(import.meta.dirname, '..', '..');
const ALICE = 'alice';
const CHAT = 'c1';
const TWIN = 'suite-app-chat';

let built: BuiltAgents | undefined;
const made: string[] = [];
beforeAll(async () => {
  built = await buildAgents([TWIN]);
}, BUILD_AGENTS_BUDGET_MS);
afterAll(async () => {
  await built?.remove();
  made.splice(0).forEach((folder) => {
    rmSync(folder, { recursive: true, force: true });
  });
}, REMOVE_AGENTS_BUDGET_MS);

/** The folder the compiled image is laid out in, as `/app` is in the container. */
function appFolder(): string {
  if (built === undefined) throw new Error('the twin was not compiled');
  return dirname(dirname(dirname(dirname(built.main(TWIN)))));
}

describe('the twin compiled as an image is built', () => {
  it('holds its own compiled folder, Chat’s compiled code, the SDK and the shared code, and not Chat’s entry', () => {
    const app = appFolder();
    // Every source of the twin's own folder is there compiled: a file added to it is compiled, or the entry does not reach it.
    const sources = readdirSync(join(REPO, 'images', TWIN, 'src')).filter((name) => name.endsWith('.ts'));
    expect(sources).toEqual(expect.arrayContaining(['main.ts', 'script.ts', 'twin.ts']));
    expect(sources.map((name) => existsSync(join(app, 'images', TWIN, 'src', name.replace('.ts', '.js'))))).toEqual(
      sources.map(() => true),
    );
    expect(
      ['images/chat/src/answer.js', 'images/chat/src/api.js', 'images/chat/src/run.js', 'src/agent-sdk/index.js'].map(
        (file) => existsSync(join(app, file)),
      ),
    ).toEqual([true, true, true, true]);
    // `stageAgentImage` stages the whole of an included image's compiled folder, so its entry is there too in a container;
    // what the closure must not do is load it: the twin's own entry is the only `main.js` the compile reached.
    expect(existsSync(join(app, 'images/chat/src/main.js'))).toBe(false);
    expect(readdirSync(join(app, 'images')).toSorted(byCodeUnit)).toEqual(['chat', TWIN]);
  });

  it('loads under plain node and runs Chat’s erase mode: it erases one person from the folder it is given', async () => {
    const app = appFolder();
    const root = mkdtempSync(join(tmpdir(), 'suite-app-chat-built-'));
    made.push(root);
    const workspace = join(root, 'workspace');
    mkdirSync(workspace);
    const deps = chatDeps(workspace, new RecordingAgentLog());
    const begun = deps.store.begin(ALICE, CHAT, 'k', 'conv', 'words', deps.now(), {
      user: deps.newId(),
      reply: deps.newId(),
    });
    expect(typeof begun === 'object' && 'reply' in begun).toBe(true);
    await deps.store.flush(ALICE);
    deps.store.close();
    expect(readdirSync(workspace)).toEqual([fileOf(ALICE)]);
    // An entry beside the compiled files, as main.js is, with the folder of this test where main.js has /workspace.
    const entry = join(app, 'entry.mjs');
    writeFileSync(
      entry,
      `import { runTwin } from './images/suite-app-chat/src/twin.js';\nawait runTwin({ workspace: ${JSON.stringify(workspace)} });\n`,
    );
    const run = spawnSync(process.execPath, [entry, 'erase-user', '--channel', 'chat', '--user', ALICE], {
      cwd: app,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '' },
    });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ erased: { files: 1 } });
    expect(readdirSync(workspace)).toEqual([]);
  });
});
