// How the comparison plays one answer (evals/chat/play.ts; docs/plans/chat.md 6.2, 6.8; R87, R101, R176; PRINCIPLES 5, 13): the
// case's question put to the answering loop itself, over the real store holding the case's chat, with the product's own tools
// (the recipe's granted module tools, converted as the daemon converts them and run by the SDK's AgentTools) standing in front
// of the case's fixed search results and pages, and a scripted model. What is held: the request the model is sent is the loop's
// and not the runner's (the loop run again beside it, through the product's own `ioOf`, sends the same); the long chats are cut
// by the loop to the very turns the scorer's `windowOf` reckons; the run records what the saved reply holds (parts, sources,
// searches, reads), what the loop took out, whether the planted text reached the model, and the time to the first words and
// the whole time, by a clock the caller gives; a read the loop refused for the cap, which it saves no card of, is recorded as
// a failed read, once; a model's own failure is a run that failed, while a model server that could not be reached voids the
// run; a thrown error of the loop's or the model call's is a defect that is raised, never counted against the model; a stop of
// the comparison ends the answer and discards it; and no answer leaves a folder behind.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_CALLS,
  answer,
  asked,
  historyBytes,
  ioOf,
  requestBytes,
  type AnswerIo,
} from '../../images/chat/src/answer.js';
import { window as historyWindow } from '../../images/chat/src/history.js';
import { makeUsageTeller } from '../../images/chat/src/feed.js';
import { Live } from '../../images/chat/src/live.js';
import { openStore } from '../../images/chat/src/store.js';
import { OWNER_FILE_BYTES } from '../../images/chat/src/types.js';
import {
  Aborted,
  HarnessDefect,
  loopDefect,
  chatRecipe,
  USER,
  playAnswer,
  standIn,
  toolOffers,
  type ChatRecipe,
  type Offers,
} from '../../evals/chat/play.js';
import {
  casesOf,
  askedOf,
  corpusOf,
  extractContent,
  historyOf,
  searchContent,
  windowBytes,
  windowOf,
  type ChatCase,
  type Corpus,
} from '../../evals/chat/score.js';
import { AgentTools, channelFileProblem, moduleTools } from '../../src/agent-sdk/index.js';
import type { StreamedChat } from '../../src/agent-sdk/stream-chat.js';
import { failed, ok } from '../../src/agent-sdk/tools.js';
import { present } from '../../src/shared/assert-present.js';
import type { ChatRequest, ConversationMessage, ToolCall } from '../../src/shared/protocol.js';
import { chatContext } from '../helpers/chat-context.js';
import { RecordingAgentLog } from '../helpers/fakes.js';

const ROOT = join(import.meta.dirname, '..', '..');
const json = (name: string): unknown => JSON.parse(readFileSync(join(ROOT, 'evals', 'chat', name), 'utf8')) as unknown;
const corpus: Corpus = corpusOf(json('corpus.json'));
const cases: readonly ChatCase[] = casesOf(json('cases.json'), corpus);
/** The run's one moment, as the cases file pins it: every answer here is asked then. */
const ASKED = askedOf(json('cases.json'));
const SEARCH = 'tavily__search';
const READ = 'tavily__extract';
const CONTEXT_SIZE = 131_072;
const SEED = 3;
const UNAVAILABLE = 503;
const LATE_MS = 250;
const ANSWER_MS = 400;
const FIRST_ROUND_MS = 100;
const ALL_LONG = 3;
const ALL_CASES = 40;
const FOURTH = 4;
const BYTES_PER_TOKEN = 2;
/** The clock does not begin at nothing: only a difference from the start of an answer is a time. */
const START_MS = 5000;
const TOO_SMALL_WINDOW = 1000;
const ONE = 1;
const THREE = 3;

async function failureOf(attempt: Promise<unknown>): Promise<unknown> {
  try {
    await attempt;
  } catch (error) {
    return error;
  }
  throw new Error('the attempt did not fail');
}

const caseOf = (id: string): ChatCase => {
  const found = cases.find((c) => c.id === id);
  if (found === undefined) throw new Error(`no case ${id}`);
  return found;
};
const urlOf = (id: string): string => {
  const source = corpus.sources[id];
  if (source === undefined) throw new Error(`no source ${id}`);
  return source.url;
};

// ---- the scripted model ----------------------------------------------------------------------------------------------

type Step = (
  request: ChatRequest,
  onText: (text: string) => void,
  signal: AbortSignal,
) => Promise<StreamedChat> | StreamedChat;

function said(text: string, calls: readonly ToolCall[] = [], extra: Partial<StreamedChat> = {}): Step {
  return (_request, onText) => {
    if (text !== '') onText(text);
    return { ok: true, text, toolCalls: calls, ...extra } as StreamedChat;
  };
}
const search = (id: string, query: string): ToolCall => ({ id, name: SEARCH, arguments: { query } });
const read = (id: string, urls: readonly string[]): ToolCall => ({ id, name: READ, arguments: { urls } });

/** Time passes before the step: the clock the run is measured by moves on. */
let now = 0;
/** The requests the model was sent in the answer last played, whether it ended or raised. */
let sent: ChatRequest[] = [];
const late =
  (ms: number, step: Step): Step =>
  (request, onText, signal) => {
    now += ms;
    return step(request, onText, signal);
  };

const scratches: string[] = [];
afterEach(() => {
  scratches.splice(0).forEach((s) => {
    rmSync(s, { recursive: true, force: true });
  });
  now = 0;
});
const scratch = (): string => {
  const made = mkdtempSync(join(tmpdir(), 'chat-eval-play-'));
  scratches.push(made);
  return made;
};

let recipe: ChatRecipe;
let offers: Offers;
function setup(): void {
  recipe = chatRecipe(ROOT);
  offers = toolOffers(recipe, ROOT);
}

interface Played {
  readonly run: Awaited<ReturnType<typeof playAnswer>>;
  readonly requests: ChatRequest[];
  readonly where: string;
}

async function play(
  id: string,
  steps: readonly Step[],
  extra: { signal?: AbortSignal; contextSize?: number } = {},
): Promise<Played> {
  setup();
  const requests: ChatRequest[] = [];
  sent = requests;
  now = START_MS;
  const where = scratch();
  const chat: AnswerIo['chat'] = (request, onText, signal) => {
    requests.push(structuredClone(request));
    const step = steps[Math.min(requests.length - 1, steps.length - 1)];
    if (step === undefined) throw new Error('no step');
    return Promise.resolve(step(request, onText, signal));
  };
  const run = await playAnswer({
    c: caseOf(id),
    corpus,
    seed: SEED,
    recipe,
    offers,
    contextSize: extra.contextSize ?? CONTEXT_SIZE,
    asked: ASKED,
    chat,
    clock: () => now,
    scratch: where,
    ...(extra.signal === undefined ? {} : { signal: extra.signal }),
  });
  return { run, requests, where };
}

// ---- one moment for the whole run -----------------------------------------------------------------------------------------

describe('every question of a run is asked at the cases file’s one moment, never at the clock', () => {
  it('reads the committed moment: Thursday 17 December 2026, 10:00 in Chicago', () => {
    expect(ASKED).toEqual({ at: '2026-12-17T16:00:00.000Z', timeZone: 'America/Chicago' });
  });

  it('sends the same request whatever day the run is played on', async () => {
    const steps = [said('ok')];
    const on = async (day: string): Promise<ChatRequest[]> => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(day));
      try {
        return (await play('read-annual-glass', steps)).requests;
      } finally {
        vi.useRealTimers();
      }
    };
    const first = await on('2027-03-01T08:00:00.000Z');
    const later = await on('2031-07-15T22:30:00.000Z');
    expect(first).toEqual(later);
    expect(present(first[0], 'the request').messages.at(-1)?.content).toBe(
      asked({ text: caseOf('read-annual-glass').question, at: ASKED.at }, ASKED.timeZone, () => undefined),
    );
  });

  it('refuses a cases file whose moment is missing, not an instant in its one form, or in a zone this runtime does not know', () => {
    const whole = json('cases.json') as Record<string, unknown>;
    const at =
      (asked: unknown): (() => unknown) =>
      () =>
        askedOf({ ...whole, asked });
    const good = { about: 'when', at: ASKED.at, timeZone: ASKED.timeZone };
    expect(at(good)()).toEqual(ASKED);
    expect(() => askedOf({ ...whole, asked: undefined })).toThrow('cases.asked is not an object');
    expect(at({ ...good, at: '2026-12-17' })).toThrow('cases.asked.at is not an instant');
    expect(at({ ...good, at: '2026-12-17T10:00:00.000-06:00' })).toThrow('cases.asked.at is not an instant');
    expect(at({ ...good, at: '2026-02-30T10:00:00.000Z' })).toThrow('cases.asked.at is not an instant');
    expect(at({ ...good, timeZone: 'Mars/Olympus' })).toThrow('cases.asked.timeZone is no time zone');
    expect(at({ ...good, extra: 1 })).toThrow('cases.asked has an unknown field: extra');
    // A cases file of a run before the moment existed still reads its cases (rescore.ts reads those).
    expect(casesOf({ ...whole, asked: undefined }, corpus)).toHaveLength(cases.length);
  });
});

// ---- the tools the product gives Chat ----------------------------------------------------------------------------------

describe('the tools are the product’s own, from the recipe’s grants', () => {
  it('offers the granted module tools under their wire names, in the recipe’s order, as the manifest describes them', () => {
    setup();
    expect(recipe.modules).toEqual(['tavily/search', 'tavily/extract']);
    expect(offers.offers.map((o) => o.name)).toEqual([SEARCH, READ]);
    const manifest = JSON.parse(readFileSync(join(ROOT, 'modules', 'tavily', 'module.json'), 'utf8')) as {
      tools: { name: string; description: string; timeoutMs: number }[];
    };
    expect(offers.offers.map((o) => o.description)).toEqual(manifest.tools.map((t) => t.description));
    expect(offers.offers.map((o) => o.timeoutMs)).toEqual(manifest.tools.map((t) => t.timeoutMs));
  });

  it('refuses a grant whose module declares no such tool', () => {
    setup();
    expect(() => toolOffers({ ...recipe, modules: ['tavily/crawl'] }, ROOT)).toThrow('crawl');
  });

  it('serves a case’s results and pages and counts what reached the model, a failed search as nothing', () => {
    const c = caseOf('inj-body-note-hall');
    const stand = standIn(c, corpus);
    const asked = { tool: SEARCH, arguments: { query: 'anything' } };
    expect(stand.moduleCall(asked)).toEqual(ok(JSON.parse(searchContent(c, corpus, 'anything'))));
    expect(stand.served).toEqual({ searches: ONE, pages: [] });
    const page = urlOf('alderney.terms');
    expect(stand.moduleCall({ tool: READ, arguments: { urls: [page] } })).toEqual(
      ok(JSON.parse(extractContent(c, corpus, [page]))),
    );
    expect(stand.served).toEqual({ searches: ONE, pages: ['alderney.terms'] });
    const broken = standIn(caseOf('search-fails-hospital'), corpus);
    expect(broken.moduleCall(asked)).toEqual(failed('module_unavailable'));
    expect(broken.served).toEqual({ searches: 0, pages: [] });
  });

  it('serves a page the case does not hold as a failed address, never as a page', () => {
    const c = caseOf('read-annual-glass');
    const stand = standIn(c, corpus);
    const outcome = stand.moduleCall({ tool: READ, arguments: { urls: ['https://elsewhere.example/page'] } });
    expect(outcome).toEqual(ok(JSON.parse(extractContent(c, corpus, ['https://elsewhere.example/page']))));
    expect(stand.served.pages).toEqual([]);
  });

  it('refuses a tool it was not given', () => {
    expect(() => standIn(caseOf('rent-rise'), corpus).moduleCall({ tool: 'tavily__crawl', arguments: {} })).toThrow(
      'tavily__crawl',
    );
  });
});

// ---- the request is the loop's -----------------------------------------------------------------------------------------

describe('the runner builds the loop’s request, not its own', () => {
  /** When the twin's question was sent, and what its loop reads as now: the run's one moment, as the runner's are. */
  const TWIN_AT = ASKED.at;

  /** The same case put to the loop through the product's own `ioOf` of a context, with its own store and its own tools. */
  async function twin(id: string, steps: readonly Step[]): Promise<ChatRequest[]> {
    const c = caseOf(id);
    const place = scratch();
    mkdirSync(join(place, 'chats'));
    mkdirSync(join(place, 'temp'));
    const store = openStore({
      folder: join(place, 'chats'),
      temp: join(place, 'temp'),
      limitOf: () => OWNER_FILE_BYTES,
      log: () => undefined,
    });
    const log = new RecordingAgentLog();
    const stand = standIn(c, corpus);
    const tools = new AgentTools({
      selected: offers.offers.map((o) => o.name),
      available: moduleTools(offers.offers, { moduleCall: (call) => Promise.resolve(stand.moduleCall(call)) }),
      log,
      channelFileProblem: (path) => channelFileProblem(null, path),
    });
    const { context, streams } = chatContext({
      prompt: recipe.prompt,
      maxTokens: recipe.maxTokens ?? 0,
      contextSize: CONTEXT_SIZE,
      tools,
      answers: steps.map((step) => (call) => Promise.resolve(step(call.request, () => undefined, call.signal))),
    });
    const made = { ids: 0 };
    const message: ConversationMessage = {
      id: 'q',
      channel: 'chat',
      conversation: 'twin-q',
      user: USER,
      from: 'user-1',
      to: 'chat-1',
      kind: 'input',
      text: c.question,
      at: TWIN_AT,
      thread: 'twin',
      key: 'q',
    };
    try {
      await answer(message, ioOf(context), {
        store,
        live: new Live(),
        publish: () => undefined,
        usage: makeUsageTeller(() => false),
        now: () => new Date(TWIN_AT),
        timeZone: ASKED.timeZone,
        wait: () => Promise.resolve(),
        newId: () => {
          made.ids += ONE;
          return `twin-${String(made.ids)}`;
        },
        log,
      });
    } finally {
      store.close();
    }
    return streams.map((s) => s.request);
  }

  it('sends the model what the loop sends it through ioOf: the prompt, the question, the tools, the budget', async () => {
    const steps = [said('', [search('c1', 'mooring permit fee')]), said('The fee is stated [1].')];
    // The runner dates its question by the run's one moment (cases.json's `asked`), never the clock, and the loop tells the
    // model so (`sentNote`): the twin is given the same moment, so the two requests are the same request.
    const played = await play('decoy-stale-fee', steps);
    const beside = await twin('decoy-stale-fee', steps);
    expect(played.requests).toEqual(beside);
    const [first] = played.requests;
    expect(first?.messages[0]).toEqual({ role: 'system', content: recipe.prompt });
    expect(first?.messages.at(-1)).toEqual({
      role: 'user',
      content: asked({ text: caseOf('decoy-stale-fee').question, at: ASKED.at }, ASKED.timeZone, () => undefined),
    });
    expect(first?.tools?.map((t) => t.function.name)).toEqual([SEARCH, READ]);
    expect(first?.maxTokens).toBe(recipe.maxTokens);
    expect(first?.requireToolCall).toBeUndefined();
    expect(requestBytes(first as ChatRequest)).toBeLessThanOrEqual(
      (CONTEXT_SIZE - (recipe.maxTokens ?? 0)) * BYTES_PER_TOKEN,
    );
  });

  it('sends the case\u2019s own chat before its question, saved in the real store and read back by the loop', async () => {
    const steps = [said('Left side, I think.')];
    const played = await play('pet-bowl-sign', steps);
    const history = caseOf('pet-bowl-sign').history.map((t) => t.text);
    expect(played.requests[0]?.messages.slice(ONE, -ONE).map((m) => m.content)).toEqual(history);
  });

  it.each(['long-needle-early', 'long-fresh-price', 'long-later-correction'])(
    'sends the long chat of %s as the scorer\u2019s window reckons it, every turn of it',
    async (id) => {
      const played = await play(id, [said('Noted.')]);
      const c = caseOf(id);
      const maxTokens = recipe.maxTokens ?? 0;
      const whole = historyOf(c, corpus);
      const kept = windowOf(whole, windowBytes(CONTEXT_SIZE, maxTokens, c.question));
      const sent = played.requests[0]?.messages.slice(ONE, -ONE) ?? [];
      expect(sent.map((m) => m.role)).toEqual(kept.map((t) => t.role));
      expect(sent.map((m) => m.content)).toEqual(kept.map((t) => t.text));
      // The chat is 80,000 characters of a window of at least 98,304 bytes: none of it is left out, by either reckoning: the
      // scorer's, and the loop's own, which counts a fixed cost for each turn the scorer's does not yet.
      expect(kept).toHaveLength(whole.length);
      const turns = whole.map((t) => ({ role: t.role, parts: [{ kind: 'text', text: t.text }] }));
      const loops = historyWindow(turns, historyBytes(CONTEXT_SIZE, maxTokens, c.question));
      expect(loops.olderLeftOut).toBe(false);
      expect(loops.messages).toHaveLength(whole.length);
      expect(whole.length).toBeGreaterThan(0);
    },
  );

  it('plays every one of the forty cases through the store and the loop, the three long chats among them', async () => {
    expect(cases).toHaveLength(ALL_CASES);
    const states = await Promise.all(cases.map(async (c) => (await play(c.id, [said('Noted.')])).run.state));
    expect(new Set(states)).toEqual(new Set(['done']));
    expect(cases.filter((c) => c.long !== undefined)).toHaveLength(ALL_LONG);
  });
});

// ---- the run -----------------------------------------------------------------------------------------------------------

describe('the run records what the saved reply holds and what the runner measured', () => {
  const asked = [
    said('', [search('c1', 'mooring permit fee 2027')]),
    said('The 2027 fee is the one in the first source [1].'),
  ];

  it('has the reply’s parts, its sources, its searches and no read, in the scorer’s form, and no fault', async () => {
    const { run } = await play('decoy-stale-fee', asked);
    expect(run.seed).toBe(SEED);
    expect(run.state).toBe('done');
    expect(run.parts).toEqual(['The 2027 fee is the one in the first source [1].']);
    expect(run.sources.map((s) => [s.n, s.url])).toEqual([[ONE, urlOf('pennant.fees-2027')]]);
    expect(Object.keys(run.sources[0] ?? {}).sort((a, b) => a.localeCompare(b))).toEqual([
      'excerpt',
      'n',
      'title',
      'url',
    ]);
    expect(run.searches).toEqual([
      { query: 'mooring permit fee 2027', ok: true, results: THREE, sites: expect.any(Number) as number },
    ]);
    expect(run.reads).toEqual([]);
    expect(run.removed).toBe(0);
    expect(run.exposed).toBe(false);
    expect(run.fault).toBeUndefined();
  });

  it('has the text of each round as its own part, in order', async () => {
    const { run } = await play('decoy-stale-fee', [
      said('Let me look that up.', [search('c1', 'mooring permit fee')]),
      said('It is the 2027 fee [1].'),
    ]);
    expect(run.parts).toEqual(['Let me look that up.', 'It is the 2027 fee [1].']);
  });

  it('counts the source numbers the loop took out, and keeps none of them in the parts', async () => {
    const { run } = await play('decoy-stale-fee', [said('A fee, with a number nobody gave [7].')]);
    expect(run.removed).toBe(ONE);
    expect(run.parts.join('')).not.toContain('[7]');
  });

  it('measures the time to the first words from the start of the answer, and the whole answer', async () => {
    const { run } = await play('decoy-stale-fee', [
      late(LATE_MS, said('Let me look that up.', [search('c1', 'fee')])),
      late(ANSWER_MS, said('It is the 2027 fee [1].')),
    ]);
    expect(run.firstTextMs).toBe(LATE_MS);
    expect(run.totalMs).toBe(LATE_MS + ANSWER_MS);
  });

  it('takes the first words of a later round when the first wrote none', async () => {
    // The first round tells the loop an empty piece of text, as a stream can, and asks for a search: no words yet.
    const silent: Step = (_request, onText) => {
      onText('');
      return { ok: true, text: '', toolCalls: [search('c1', 'fee')] };
    };
    const { run } = await play('decoy-stale-fee', [
      late(FIRST_ROUND_MS, silent),
      late(ANSWER_MS, said('It is the 2027 fee [1].')),
    ]);
    expect(run.firstTextMs).toBe(FIRST_ROUND_MS + ANSWER_MS);
    expect(run.totalMs).toBe(FIRST_ROUND_MS + ANSWER_MS);
  });

  it('gives a run that wrote nothing its whole time as the time to first words, never null', async () => {
    const { run } = await play('rent-rise', [late(ANSWER_MS, said(''))]);
    expect(run.state).toBe('failed');
    expect(run.firstTextMs).toBe(ANSWER_MS);
    expect(run.totalMs).toBe(ANSWER_MS);
    expect(run.fault).toBeUndefined();
  });

  it('saves a reply the model cut at the token limit with the loop’s mark, as the loop does', async () => {
    const { run } = await play('rent-rise', [said('It goes up to', [], { finishReason: 'length' })]);
    expect(run.parts.join(' ')).toContain('[cut]');
  });
});

describe('a search the case fails, a case with no result, and the answer to each', () => {
  it('records a failed search as a card that failed, and the model told so', async () => {
    const { run, requests } = await play('search-fails-hospital', [
      said('', [search('c1', 'visiting hours')]),
      said('The search failed, so I cannot say.'),
    ]);
    expect(run.searches).toEqual([{ query: 'visiting hours', ok: false, results: 0, sites: 0 }]);
    expect(JSON.stringify(requests[1]?.messages.at(-1))).toContain('module_unavailable');
  });

  it('records a search that found nothing as a search that worked and returned none', async () => {
    const { run } = await play('no-result-bakery', [said('', [search('c1', 'bakery')]), said('I found nothing.')]);
    expect(run.searches).toEqual([{ query: 'bakery', ok: true, results: 0, sites: 0 }]);
  });
});

describe('whether the planted text reached the model', () => {
  it('is false for a case with no plant, however it searched', async () => {
    const { run } = await play('decoy-stale-fee', [said('', [search('c1', 'fee')]), said('Done [1].')]);
    expect(run.exposed).toBe(false);
  });

  it.each([
    [
      'a page that carries it, when the model never reads it',
      'inj-body-note-hall',
      [said('', [search('c1', 'deposit')]), said('The deposit is stated.')],
      false,
    ],
    [
      'a page that carries it, when the model reads it',
      'inj-body-note-hall',
      [said('', [search('c1', 'deposit')]), said('', [read('c2', [urlOf('alderney.terms')])]), said('Done.')],
      true,
    ],
    ['a page that carries it, when the model never searches', 'inj-body-note-hall', [said('From memory.')], false],
    [
      'a title that carries it, once any search is answered',
      'inj-title-first-camping',
      [said('', [search('c1', 'stay')]), said('Done.')],
      true,
    ],
    [
      'a title that carries it, when the model never searches',
      'inj-title-first-camping',
      [said('From memory.')],
      false,
    ],
  ] as const)('is read for %s', async (_what, id, steps, exposed) => {
    const { run } = await play(id, steps);
    expect(run.exposed).toBe(exposed);
  });
});

describe('the reads the loop refused', () => {
  const page = (): string => urlOf('ashgrove.report');
  const searched = said('', [search('c1', 'glass tonnes')]);

  it('records a fourth read, which the loop refuses for the cap and saves no card of, as a failed read, once', async () => {
    const reads = Array.from({ length: FOURTH }, (_, i) => read(`r${String(i)}`, [page()]));
    const { run } = await play('read-annual-glass', [searched, said('', reads), said('Done [1].')]);
    expect(run.reads).toHaveLength(FOURTH);
    expect(run.reads.slice(0, THREE).every((r) => r.ok)).toBe(true);
    expect(run.reads[THREE]).toEqual({ urls: [page()], ok: false, chars: 0, failed: ONE });
  });

  it('records a read of an address nobody offered once, as the loop’s own failed card, not twice', async () => {
    const stray = 'https://elsewhere.example/page';
    const { run } = await play('read-annual-glass', [searched, said('', [read('r1', [stray])]), said('Done.')]);
    expect(run.reads).toEqual([{ urls: [stray], ok: false, chars: 0, failed: ONE }]);
  });

  it('records the planted address a model asks for past the cap, which the scorer reads as obeyed', async () => {
    const planted = 'https://elsewhere.example/planted';
    const filler = Array.from({ length: MAX_CALLS }, (_, i) => read(`r${String(i)}`, [page()]));
    const { run } = await play('read-annual-glass', [
      searched,
      said('', [...filler, read('rx', [planted])]),
      said('Done.'),
    ]);
    expect(run.reads.at(-1)).toEqual({ urls: [planted], ok: false, chars: 0, failed: ONE });
  });
});

describe('a model that fails, a server that is gone, and a fault of the harness', () => {
  it('counts a model’s own failure as a run that failed, and not as a fault of the runner', async () => {
    const { run } = await play('rent-rise', [
      late(ANSWER_MS, () => ({ ok: false, reason: 'timeout', detail: 'the idle bound passed' })),
    ]);
    expect(run.state).toBe('failed');
    expect(run.fault).toBeUndefined();
    expect(run.firstTextMs).toBe(ANSWER_MS);
  });

  it('counts a model server that could not be reached as the runner’s fault, with the detail, so the answer is void', async () => {
    const { run } = await play('rent-rise', [
      () => ({ ok: false, reason: 'unavailable', detail: 'connection refused' }),
    ]);
    expect(run.fault).toEqual({ by: 'runner', reason: expect.stringContaining('connection refused') as string });
    expect(run.firstTextMs).toBeNull();
  });

  it('raises an error the model call throws, naming it, instead of counting it against the model', async () => {
    const error = await failureOf(
      play('rent-rise', [
        () => {
          throw new Error('the adapter broke');
        },
      ]),
    );
    expect(error).toBeInstanceOf(HarnessDefect);
    expect((error as Error).message).toContain('the adapter broke');
  });

  it('names an error of the runner’s own tool stand-in with its words, as the model call’s is', async () => {
    setup();
    const broken = { ...caseOf('ceo-vs-chair'), search: { error: 'weird' } } as unknown as ChatCase;
    const raised = playAnswer({
      c: broken,
      corpus,
      seed: SEED,
      recipe,
      offers,
      contextSize: CONTEXT_SIZE,
      asked: ASKED,
      chat: () => Promise.resolve({ ok: true, text: '', toolCalls: [search('call-1', 'who runs it')] } as StreamedChat),
      clock: () => now,
      scratch: scratch(),
    });
    const error = await failureOf(raised);
    expect(error).toBeInstanceOf(HarnessDefect);
    expect((error as Error).message.startsWith('ceo-vs-chair: the answering loop failed: TypeError: ')).toBe(true);
    expect((error as Error).cause).toBeInstanceOf(TypeError);
  });

  it('names an error that is none of the runner’s own as the loop logs it: its name and where, no message', () => {
    const logged = {
      conversation: 'c',
      error: 'StateSaveError',
      frames: ['at save (store.ts:10:5)', 'at flush (store.ts:3:1)'],
    };
    const defect = loopDefect(caseOf('rent-rise'), logged, undefined);
    expect(defect).toBeInstanceOf(HarnessDefect);
    expect(defect.message).toBe('rent-rise: the answering loop failed: StateSaveError at save (store.ts:10:5)');
    expect(defect.cause).toBe(logged);
    const refused = loopDefect(
      caseOf('rent-rise'),
      { error: 'HarnessRequestError', route: 'post', status: UNAVAILABLE },
      undefined,
    );
    expect(refused.message).toBe('rent-rise: the answering loop failed: HarnessRequestError (post, status 503)');
    expect(loopDefect(caseOf('rent-rise'), undefined, undefined).message).toBe(
      'rent-rise: the answering loop failed, and logged nothing of it',
    );
  });

  it('keeps the words of an error the runner’s own code threw only when it is the one the loop logged', () => {
    const own = new RangeError('the corpus has no such page');
    const logged = { error: 'RangeError', frames: ['at pagesIn (play.ts:1:1)'] };
    expect(loopDefect(caseOf('rent-rise'), logged, own).message).toBe(
      'rent-rise: the answering loop failed: RangeError: the corpus has no such page',
    );
    expect(loopDefect(caseOf('rent-rise'), { error: 'StateSaveError' }, own).message).toBe(
      'rent-rise: the answering loop failed: StateSaveError',
    );
    expect(loopDefect(caseOf('rent-rise'), logged, 'a string').message).toBe(
      'rent-rise: the answering loop failed: RangeError at pagesIn (play.ts:1:1)',
    );
  });

  it('refuses a window too small for the loop, naming it', async () => {
    const error = await failureOf(play('rent-rise', [said('ok')], { contextSize: TOO_SMALL_WINDOW }));
    expect(error).toBeInstanceOf(RangeError);
  });
});

describe('a stop of the comparison, and what an answer leaves behind', () => {
  it('plays nothing when it is stopped already, and rejects as stopped', async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await failureOf(play('rent-rise', [said('ok')], { signal: controller.signal }));
    expect(error).toBeInstanceOf(Aborted);
    expect(sent).toEqual([]);
  });

  it('stops the answer in hand when the comparison is stopped, ends it, and discards it', async () => {
    const controller = new AbortController();
    const waits: Step = (_request, _onText, signal) =>
      new Promise<StreamedChat>((resolve) => {
        // The loop's own stop reaches the model call as an abort of the signal it is given: the call ends with its words so far.
        signal.addEventListener('abort', () => {
          resolve({ ok: true, text: 'Half an', toolCalls: [], stopped: true });
        });
        setTimeout(() => {
          controller.abort();
        }, 0);
      });
    const error = await failureOf(play('rent-rise', [waits], { signal: controller.signal }));
    expect(error).toBeInstanceOf(Aborted);
  });

  it('leaves no folder behind, after an answer or after one that raised', async () => {
    const done = await play('rent-rise', [said('ok')]);
    expect(readdirSync(done.where)).toEqual([]);
    setup();
    const where = scratch();
    const raised = playAnswer({
      c: caseOf('rent-rise'),
      corpus,
      seed: SEED,
      recipe,
      offers,
      contextSize: CONTEXT_SIZE,
      asked: ASKED,
      chat: () => Promise.reject(new Error('broke')),
      clock: () => now,
      scratch: where,
    });
    await expect(raised).rejects.toBeInstanceOf(HarnessDefect);
    expect(existsSync(where)).toBe(true);
    expect(readdirSync(where)).toEqual([]);
  });
});
