// The licence agreement on the wire (docs/plans/licence-agreement.md R3, R4; A3, A4), against the real server
// (tests/helpers/server-harness.ts): every launch route's refusal as one `error` event carrying the lists and their
// digest — `POST /v1/agents` for a recipe and a team, `POST /v1/conversations` naming a recipe, `POST
// /v1/channel/space` — and `POST /agent/v1/agents` as its CONFLICT, none logged as a failure; and `POST /v1/licences`, the
// yes, over a real LicenceAgreements on a fixture tree: written once, refused when stale, answered with R1's line for a
// file that does not parse, reached only with the control credential. The refusals are LicenceAgreements.check's own,
// on the same tree, so the event carries exactly what the supervisor's would.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import { fixedRecipe, parseRecipe } from '../../src/daemon/definitions/index.js';
import { LicenceAgreements, LicencesNotAgreed, readLicenceAgreement } from '../../src/daemon/licences/index.js';
import { THUMBNAILER_NOTICE } from '../../src/daemon/licences/thumbnailer.js';
import { present } from '../../src/shared/assert-present.js';
import { LICENCE_AGREEMENT_FILE } from '../../src/shared/paths.js';
import { Routes, type AgreementLists, type AgreementOffer, type WatchEvent } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { FIXTURE_RECIPE, fixtureRoot } from '../helpers/daemon-fakes.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

let h: ServerHarness | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await h?.close();
  h = undefined;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const AT = '2026-11-04T12:00:00.000Z';
/** The HTTP statuses these routes answer. */
const OK = 200;
const BAD_REQUEST = 400;
const UNAUTHORIZED = 401;
const CONFLICT = 409;
/** A sha256's hex digits, and a git revision's. */
const SHA256_DIGITS = 64;
const REVISION_DIGITS = 40;
const TOKEN = 'a'.repeat(SHA256_DIGITS);
const DETAIL = `licences not agreed: apache-2.0 (tiny-model): launch from the portal or a terminal to agree, or add --accept-all-licenses`;
const CHANGED = 'the licences or notices changed since they were shown, or are already agreed: ask again';

/** A model of the fixture tree (tests/helpers/daemon-fakes.ts), as R2 lists it: an apache-2.0 card at its revision. */
const card = (id: string, repo: string, revision: string) => ({
  id,
  source: `https://huggingface.co/${repo}/blob/${revision}/README.md`,
  fingerprint: revision,
});
/**
 * Every item the fixture tree knows (R2) — tiny-embed and tiny-model, both apache-2.0 cards, and the harness's own
 * thumbnail container notice (R11) — written out, never computed by the code under test (the unit-test review's
 * R1-SEM-002); and its digest, the sha256 of its RFC 8785 text, computed once by hand (2026-11-29, by a script of its
 * own: it gave this file's old digest for the lists without the notice, a3754c4c…).
 */
const KNOWN: AgreementLists = {
  licences: [
    {
      id: 'apache-2.0',
      models: [
        card('tiny-embed', 'Org/Tiny-Embed-GGUF', 'e'.repeat(40)),
        card('tiny-model', 'Org/Tiny-GGUF', 'a'.repeat(40)),
      ],
    },
  ],
  notices: [THUMBNAILER_NOTICE],
};
const KNOWN_DIGEST = '2a095cf24bd75ff9ff172c831301dd5ce2e4c0e202608b0b7e7ff0636ab90fb6';
/** The empty lists, and their digest, computed by hand. */
const NOTHING: AgreementLists = { licences: [], notices: [] };
const NOTHING_DIGEST = 'acd72bb7b0016f7328eaa93ab1f7f5a427ccae71b8bbab94912db3621c974903';

/** The fixture tree (tiny-model and tiny-embed, both apache-2.0 cards) and a fresh home's agreement over it. */
async function tree() {
  const root = await fixtureRoot();
  const home = await mkdtemp(join(tmpdir(), 'asha-licences-home-'));
  dirs.push(root, home);
  const file = join(home, LICENCE_AGREEMENT_FILE);
  const logger = new RecordingLogger();
  const licences = new LicenceAgreements({ file, root, installed: new Map(), clock: () => new Date(AT), logger });
  return { root, file, licences, logger };
}

const offer = (lists: AgreementLists, digest: string): AgreementOffer => ({ ...lists, digest });

/** The refusal the supervisor would throw for a launch of greeter in a home with no agreement. */
async function refusal(): Promise<LicencesNotAgreed> {
  const { licences } = await tree();
  const greeter = fixedRecipe(parseRecipe(FIXTURE_RECIPE, 'greeter.json'));
  return present(await licences.check('greeter', { recipes: [greeter], team: null }), 'the refusal');
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  present(h, 'h').request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

async function events(response: Response): Promise<unknown[]> {
  return new SseDecoder().push(await response.text());
}

/** The sink a stream route hands the supervisor: each of its methods, by name (the stream's writers). */
const sinkOf = (...methods: readonly string[]) =>
  Object.fromEntries(methods.map((m) => [m, expect.any(Function) as unknown]));

describe('a launch refused for licences not agreed, on every control route (R3; A3)', () => {
  it.each([
    ['POST /v1/agents, a recipe', 'launchNew', Routes.agents, { channel: 'lab', recipe: 'greeter' }],
    ['POST /v1/agents, a team', 'launchTeam', Routes.agents, { channel: 'lab', team: 'crew' }],
    ['POST /v1/channel/space', 'prepareSpace', Routes.channelSpace, { channel: 'lab', recipe: 'greeter' }],
  ] as const)(
    '%s: one error event, licences_not_agreed, with the lists and their digest; nothing logged',
    async (_l, method, path, body) => {
      const refused = await refusal();
      const call = vi.fn(() => Promise.reject(refused));
      h = await serverHarness({ [method]: call });
      const response = await post(path, body);
      expect([response.status, response.headers.get('content-type')]).toEqual([OK, 'text/event-stream']);
      expect(await events(response)).toEqual([
        { type: 'error', reason: 'licences_not_agreed', detail: DETAIL, agreement: offer(KNOWN, KNOWN_DIGEST) },
      ]);
      // What the route asked of the supervisor (the unit-test review's R1-MCK-003): the channel, the recipe or team,
      // and the stream's sink.
      const lab = h.channels.get('lab');
      expect(call.mock.calls).toEqual(
        {
          launchNew: [['greeter', lab, sinkOf('phase', 'announced', 'resent'), {}]],
          launchTeam: [['crew', lab, sinkOf('member', 'phase', 'announced', 'launched', 'teamLaunched', 'resent'), {}]],
          prepareSpace: [[lab, 'greeter', sinkOf('phase'), {}]],
        }[method],
      );
      // Not a failure: nothing logged at all — no launch.failed, files.space_failed or other record.
      expect(h.logger.entries).toEqual([]);
    },
  );

  it('POST /v1/conversations naming a recipe: the error event, the user not left online', async () => {
    const refused = await refusal();
    const ensureOnline = vi.fn<AgentSupervisor['ensureOnline']>(() => Promise.reject(refused));
    h = await serverHarness({ ensureOnline });
    const response = await post(Routes.conversations, {
      channel: 'lab',
      user: 'alice',
      recipe: 'greeter',
      message: 'hi',
    });
    // An event stream, as every stream route answers (the unit-test review's R2-ASR-007).
    expect([response.status, response.headers.get('content-type')]).toEqual([OK, 'text/event-stream']);
    expect(await events(response)).toEqual([
      { type: 'error', reason: 'licences_not_agreed', detail: DETAIL, agreement: offer(KNOWN, KNOWN_DIGEST) },
    ]);
    expect(ensureOnline.mock.calls).toEqual([
      ['greeter', h.channels.get('lab'), sinkOf('phase', 'announced', 'resent'), {}],
    ]);
    expect(h.channels.get('lab').users()).toEqual([]);
    // The user's coming online is the channel's own record (it logs no going offline); no agent unavailable beside it.
    expect(h.logger.entries).toEqual([
      { level: 'info', event: 'channel.user_online', fields: { channel: 'lab', user: 'alice' } },
    ]);
  });

  it("the refusal's agreement is every known item with its digest, as R2 lists them", async () => {
    expect((await refusal()).agreement).toEqual(offer(KNOWN, KNOWN_DIGEST));
  });

  // The unit-test review's R1-SEM-005: in a home that has agreed, a route carries the refusal's lists as they are —
  // the one item outstanding, not every known one.
  it('POST /v1/agents in a home that has agreed, after a model is added: the refusal lists that model alone', async () => {
    const t = await tree();
    await writeFile(
      t.file,
      `{"agreements":[\n${JSON.stringify({ agreedAt: AT, how: 'flag', harnessVersion: 't', ...KNOWN })}\n]}\n`,
    );
    const tiny = JSON.parse(await readFile(join(t.root, 'catalogue', 'tiny-model.json'), 'utf8')) as object;
    await writeFile(join(t.root, 'catalogue', 'new-model.json'), JSON.stringify({ ...tiny, id: 'new-model' }));
    const newer = fixedRecipe(parseRecipe({ ...FIXTURE_RECIPE, id: 'newer', model: 'new-model' }, 'newer.json'));
    const refused = present(await t.licences.check('newer', { recipes: [newer], team: null }), 'the refusal');
    const launchNew = vi.fn(() => Promise.reject(refused));
    h = await serverHarness({ launchNew });
    const response = await post(Routes.agents, { channel: 'lab', recipe: 'newer' });
    const item = {
      licences: [{ id: 'apache-2.0', models: [card('new-model', 'Org/Tiny-GGUF', 'a'.repeat(40))] }],
      notices: [],
    };
    expect(await events(response)).toEqual([
      {
        type: 'error',
        reason: 'licences_not_agreed',
        detail: `licences not agreed: apache-2.0 (new-model): launch from the portal or a terminal to agree, or add --accept-all-licenses`,
        agreement: offer(item, 'b364c7e193bafa591a75632eb09530c0f264e031a63dfbdfdb57eabc1f5f56c8'),
      },
    ]);
    // Asked once, for the recipe the request named, on its channel, with the stream's sink (R2-MCK-005).
    expect(launchNew.mock.calls).toEqual([
      ['newer', h.channels.get('lab'), sinkOf('phase', 'announced', 'resent'), {}],
    ]);
    expect(h.logger.entries).toEqual([]);
  });

  it('POST /agent/v1/agents: 409, licences_not_agreed, naming what the launch would use', async () => {
    const launchFor = vi.fn<AgentSupervisor['launchFor']>(() =>
      Promise.resolve({ ok: false, reason: 'licences_not_agreed', detail: DETAIL }),
    );
    const isAgentToken = vi.fn((token: string) => token === TOKEN);
    h = await serverHarness({ launchFor, isAgentToken });
    const response = await fetch(`${h.base}${Routes.agentLaunch}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ delivery: 'd1', recipe: 'helper' }),
    });
    expect([response.status, await response.json()]).toEqual([
      CONFLICT,
      { error: `licences_not_agreed: ${DETAIL}`, reason: 'licences_not_agreed' },
    ]);
    // The agent's own token, its delivery and recipe, and the signal its hanging up would abort (R1-MCK-003).
    expect(launchFor.mock.calls).toEqual([
      [TOKEN, { delivery: 'd1', recipe: 'helper' }, expect.any(AbortSignal) as unknown],
    ]);
    // The request's token checked once, before the launch (R2-MCK-006).
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('a watch stream never carries the refusal: no WatchEvent has its reason', () => {
    expectTypeOf<Extract<WatchEvent, { reason: 'licences_not_agreed' }>>().toBeNever();
  });
});

describe('POST /v1/licences, the yes (R4; A4)', () => {
  /** The server over a real LicenceAgreements: only the supervisor's `licences` is used. */
  async function serving() {
    const t = await tree();
    h = await serverHarness({ licences: t.licences });
    return t;
  }

  it('answers 200 with the file, written with how and the version, its yes logged at info', async () => {
    const t = await serving();
    const response = await post(Routes.licences, { how: 'portal', agreement: offer(KNOWN, KNOWN_DIGEST) });
    const written = { agreedAt: AT, how: 'portal', harnessVersion: 't', ...KNOWN };
    expect([response.status, await response.json()]).toEqual([OK, { agreements: [written] }]);
    expect(await readLicenceAgreement(t.file)).toEqual({ agreements: [written] });
    expect(t.logger.entries).toEqual([
      {
        level: 'info',
        event: 'licences.agreed',
        fields: { how: 'portal', models: ['tiny-embed', 'tiny-model'], notices: ['thumbnailer'] },
      },
    ]);
  });

  it('a stale digest: 409 with the lists to ask again, nothing written', async () => {
    const t = await serving();
    const response = await post(Routes.licences, {
      how: 'portal',
      agreement: { ...KNOWN, digest: '0'.repeat(SHA256_DIGITS) },
    });
    expect([response.status, await response.json()]).toEqual([
      CONFLICT,
      { error: CHANGED, reason: 'agreement_changed', agreement: offer(KNOWN, KNOWN_DIGEST) },
    ]);
    await expect(readFile(t.file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a second call with the same lists: 409, the file unchanged', async () => {
    const t = await serving();
    expect((await post(Routes.licences, { how: 'terminal', agreement: offer(KNOWN, KNOWN_DIGEST) })).status).toBe(OK);
    const once = await readFile(t.file, 'utf8');
    const second = await post(Routes.licences, { how: 'terminal', agreement: offer(KNOWN, KNOWN_DIGEST) });
    expect([second.status, await second.json()]).toEqual([
      CONFLICT,
      { error: CHANGED, reason: 'agreement_changed', agreement: offer(NOTHING, NOTHING_DIGEST) },
    ]);
    expect(await readFile(t.file, 'utf8')).toBe(once);
  });

  // The item's digest beside each, computed by hand (the unit-test review's R1-SEM-002).
  it.each([
    ['a model is added', 'added', '9c32a53d489e7f24ec85826626c8ae77923302bea89a71ad3a2b615d21f66634'],
    ['a fingerprint changes', 'changed', 'f318f08f72ac49b9b775835f36e5315e037c276ed87c5a7b6051d1c5c522d771'],
  ])(
    'after %s, the item alone is agreed: one entry appended, the first kept byte for byte',
    async (_l, which, digest) => {
      const t = await serving();
      expect((await post(Routes.licences, { how: 'flag', agreement: offer(KNOWN, KNOWN_DIGEST) })).status).toBe(OK);
      const first = await readFile(t.file, 'utf8');
      const tinyFile = join(t.root, 'catalogue', 'tiny-model.json');
      const tiny = JSON.parse(await readFile(tinyFile, 'utf8')) as Record<string, unknown>;
      const revision = 'd'.repeat(REVISION_DIGITS);
      const repinned = {
        ...tiny,
        revision,
        license: {
          id: 'apache-2.0',
          source: `https://huggingface.co/Org/Tiny-GGUF/blob/${revision}/README.md`,
          verified: '2026-11-04',
        },
      };
      const id = which === 'added' ? 'new-model' : 'tiny-model';
      await writeFile(join(t.root, 'catalogue', `${id}.json`), JSON.stringify({ ...repinned, id }));
      const recipe = fixedRecipe(parseRecipe({ ...FIXTURE_RECIPE, model: id }, 'greeter.json'));
      const refused = present(await t.licences.check('greeter', { recipes: [recipe], team: null }), 'the refusal');
      const item = {
        licences: [
          {
            id: 'apache-2.0',
            models: [
              { id, source: `https://huggingface.co/Org/Tiny-GGUF/blob/${revision}/README.md`, fingerprint: revision },
            ],
          },
        ],
        notices: [],
      };
      expect(refused.agreement).toEqual(offer(item, digest));
      const response = await post(Routes.licences, { how: 'flag', agreement: refused.agreement });
      const entries = [
        { agreedAt: AT, how: 'flag', harnessVersion: 't', ...KNOWN },
        { agreedAt: AT, how: 'flag', harnessVersion: 't', ...item },
      ];
      expect([response.status, await response.json()]).toEqual([OK, { agreements: entries }]);
      expect((await readFile(t.file, 'utf8')).startsWith(first.slice(0, -'\n]}\n'.length))).toBe(true);
      expect(await t.licences.check('greeter', { recipes: [recipe], team: null })).toBeUndefined();
    },
  );

  it("a file that does not parse: 409 with R1's line, the file left as it is", async () => {
    const t = await serving();
    await writeFile(t.file, '{"agreements":[]}');
    const response = await post(Routes.licences, { how: 'portal', agreement: offer(KNOWN, KNOWN_DIGEST) });
    expect([response.status, await response.json()]).toEqual([
      CONFLICT,
      {
        error: `${t.file} is not a valid licence agreement: agreements holds no agreement: remove it, and the next launch asks again`,
        reason: 'agreement_invalid',
      },
    ]);
    expect(await readFile(t.file, 'utf8')).toBe('{"agreements":[]}');
  });

  it('a body not of the request shape: 400 naming the field, nothing written', async () => {
    const t = await serving();
    const response = await post(Routes.licences, { how: 'yes', agreement: offer(KNOWN, KNOWN_DIGEST) });
    expect([response.status, await response.json()]).toEqual([
      BAD_REQUEST,
      {
        error:
          'a licences request is {how, agreement: {licences, notices, digest}}: the body.how must be one of portal, terminal, flag',
      },
    ]);
    await expect(readFile(t.file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // The unit-test review's R1-SEM-004: the run token is one the daemon knows, so its 401 is the route's own refusal of an
  // agent's credential, not an unknown token's — and the route never asks whether it is one.
  it('no credential: 401; a run token: 401; nothing written', async () => {
    const t = await tree();
    const isAgentToken = vi.fn((token: string) => token === TOKEN);
    h = await serverHarness({ licences: t.licences, isAgentToken });
    const body = JSON.stringify({ how: 'portal', agreement: offer(KNOWN, KNOWN_DIGEST) });
    const base = present(h, 'h').base;
    const none = await fetch(`${base}${Routes.licences}`, { method: 'POST', body });
    const asAgent = await fetch(`${base}${Routes.licences}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
      body,
    });
    expect([none.status, asAgent.status]).toEqual([UNAUTHORIZED, UNAUTHORIZED]);
    expect([await none.json(), await asAgent.json()]).toEqual([
      { error: 'missing control credential; the CLI reads it from daemon.json' },
      { error: 'invalid control credential' },
    ]);
    expect(isAgentToken.mock.calls).toEqual([]);
    await expect(readFile(t.file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('two calls at once write once: one 200, one 409', async () => {
    const t = await serving();
    const body = { how: 'portal', agreement: offer(KNOWN, KNOWN_DIGEST) };
    const [a, b] = await Promise.all([post(Routes.licences, body), post(Routes.licences, body)]);
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([OK, CONFLICT]);
    expect((await readLicenceAgreement(t.file))?.agreements.length).toBe(1);
  });
});
