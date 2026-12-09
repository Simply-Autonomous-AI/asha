// The `asha` CLI as its own process for tests/unit/cli-prompts-process.test.ts: this process's real stdin, stdout and
// terminal, read through process-context.ts's own context exactly as dist/src/cli/main.js reads them, so a command's
// questions are answered at a real terminal (script(1)'s) and the process must exit on its own after the last answer
// (the owner's `--cloud channels on`, 2026-12-01: the first question's read destroyed stdin, and the second ended the
// process with its top-level await unsettled). Only the cloud is fake (FakeCloud, a fake mint and thumbnailer notice),
// and the clock's waits between polls are skipped; the home is ASHA_HOME, which the test makes.
//
// Run by the test as `node --experimental-transform-types --import ./tools/demos/register.mjs <this file> <scenario>
// [args…]`, never imported. Scenarios: `run <asha args…>` runs runCli itself; `channels <mode>`, `artifacts on` and
// `login` run that command against the fakes on a binding this file saves first (none for `login`).

import { execFile, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isatty } from 'node:tty';

import { runCli, type Ctx } from '../../src/cli/commands.js';
import { cloud, login, type LoginIo } from '../../src/cli/login.js';
import { cliContext } from '../../src/cli/process-context.js';
import { ArtifactFiles } from '../../src/daemon/cloud/artifacts-settings.js';
import { ChannelFiles } from '../../src/daemon/cloud/channel-settings.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import type { RelayGrant } from '../../src/daemon/cloud/relay-api.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { THUMBNAILER_NOTICE } from '../../src/daemon/licences/thumbnailer.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { BOUND, FakeCloud, STARTED } from './fake-cloud.js';
import { RecordingLogger } from './fakes.js';

const ROOT = new URL('../..', import.meta.url).pathname;

/** An account's and a host's id length in the grant, the OCAL's, and the grant's lifetime: any valid values. */
const ID_LENGTH = 32;
const OCAL_LENGTH = 40;
const LIFETIME_SECONDS = 300;
/** A sha256's hex length: the notice offer's digest. */
const SHA256_HEX = 64;
/** process.argv's first two entries: node and this file. */
const ARGV_SKIP = 2;

/** The mint's grant: channels and file storage allowed. */
const GRANT: RelayGrant = {
  token: 'relay.token.value',
  stage: 'beta',
  acct: 'a'.repeat(ID_LENGTH),
  hst: 'b'.repeat(ID_LENGTH),
  ocal: 'c'.repeat(OCAL_LENGTH),
  lifetimeSeconds: LIFETIME_SECONDS,
  keys: new Map(),
  hosts: {
    http: 'abc.appsync-api.us-west-2.amazonaws.com',
    realtime: 'abc.appsync-realtime-api.us-west-2.amazonaws.com',
  },
  channels: true,
  artifacts: true,
  uploads: false,
  bucket: undefined,
  grants: [],
};

const [scenario, ...args] = process.argv.slice(ARGV_SKIP);
// cliContext fingerprints the root's dist/, which a checkout has only after `npm run build`; the gate runs the unit
// tier before its build step, so a fresh clone has none (the full gate of release 0.2.10, 2026-12-07). The context is
// therefore made over a built root of the test's own in the home it made (this checkout's package.json and one compiled
// file, as tests/unit/cli-process-context.test.ts's builtRoot), and the tree it reads stays this checkout's (`root`).
const builtRoot = join(harnessPaths(process.env).home, 'cli-root');
mkdirSync(join(builtRoot, 'dist', 'src'), { recursive: true });
copyFileSync(join(ROOT, 'package.json'), join(builtRoot, 'package.json'));
writeFileSync(join(builtRoot, 'dist', 'src', 'x.js'), 'export {};\n');
const real = {
  ...cliContext(process, { self: new URL(import.meta.url).pathname, root: builtRoot }, { spawn, execFile, isatty }),
  root: ROOT,
};
// A command's context as runCli gives it one, with no --verbose, and a fixed login name. The waits between bind/poll's polls (5 s and more)
// are skipped: what is tested is the input, not the clock.
const ctx: Ctx = {
  ...real,
  // A login name every machine's test takes the same way: the default user is never this machine's account's.
  loginName: () => 'olga',
  sleep: () => Promise.resolve(),
  progress: () => undefined,
  warnedBuilds: new Set<string>(),
  notedStalePorts: new Set<number>(),
  signal: new AbortController().signal,
  acceptAllLicenses: false,
};
const paths = harnessPaths(ctx.env);
const fake = new FakeCloud();
const store = bindingStore(
  paths,
  new RecordingLogger(),
  process.pid,
  () => false,
  () => Promise.resolve(false),
);
// The notice's agreement, kept in the home as the real one is, so a second run finds it agreed.
const noticeAgreed = join(paths.home, 'test-notice-agreed');
const io: LoginIo = {
  client: fake,
  store,
  newKey: newHostKey,
  hostName: () => 'lab-mac',
  platform: 'linux x64',
  insideGitTree: () => Promise.resolve(false),
  relay: new RelayFiles(paths.cloudDir),
  channels: new ChannelFiles(paths.cloudDir),
  artifacts: new ArtifactFiles(paths.cloudDir),
  thumbnailer: {
    outstanding: () =>
      Promise.resolve(
        existsSync(noticeAgreed)
          ? undefined
          : { licences: [], notices: [THUMBNAILER_NOTICE], digest: 'f'.repeat(SHA256_HEX) },
      ),
    agree: async () => {
      await writeFile(noticeAgreed, 'agreed\n');
      return true;
    },
  },
  relayToken: () => Promise.resolve({ kind: 'ok', grant: GRANT }),
};

async function bound(): Promise<void> {
  await store.save(
    {
      cloud: 'https://api-beta.simplyautonomous.ai',
      hostId: BOUND.hostId,
      name: 'lab-mac',
      userName: BOUND.userName,
      tokenExpiresAt: '2026-12-28T12:00:00.000Z',
      boundAt: '2026-11-28T11:00:00.000Z',
    },
    newHostKey().privateKey,
    BOUND.token,
  );
}

/** Each scenario: the command it runs. */
const SCENARIOS: Readonly<Record<string, () => Promise<number>>> = {
  run: () => runCli(args, ctx),
  channels: async () => {
    await bound();
    return cloud(ctx, ['channels', ...args], io);
  },
  artifacts: async () => {
    await bound();
    return cloud(ctx, ['artifacts', ...args], io);
  },
  login: () => {
    fake.starts.push({ kind: 'ok', value: { ...STARTED, relay: true, channels: true, artifacts: true } });
    fake.polls.push({ kind: 'ok', value: BOUND });
    return login(ctx, ['no-browser', ...args], io);
  },
};

const run = scenario === undefined ? undefined : SCENARIOS[scenario];
if (run === undefined) throw new Error(`no scenario ${JSON.stringify(scenario)}: ${Object.keys(SCENARIOS).join(', ')}`);
process.exitCode = await run();
