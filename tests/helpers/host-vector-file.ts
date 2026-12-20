// The vectors file of tests/fixtures/app-shell/host-event-vectors.json as the two tests that hold it read it (chat step 12a,
// T12a): its types, its loading, its form (what a case may say, and what is wrong with one that says more), and how an answer
// of the file is written as the daemon writes it. No DOM and no daemon code, so the test of the host (a `.dom.test.ts`, whose
// project has the DOM) and the test of the file's form and provenance (which runs the daemon's real routes) both use it.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { present } from '../../src/shared/assert-present.js';
import { sseEvent } from '../../src/shared/sse.js';

export const OK = 200;

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type Obj = { readonly [key: string]: unknown };

/** One event of a stream in the relay's form (design S-c): its kind, and the parsed JSON of the daemon's data line. */
export interface StreamEvent {
  readonly type: string;
  readonly data: Obj & { readonly type: string };
}

/** What the server answers a request with: one answer, or a stream's events (or, for the local host alone, its bytes). */
export interface Answer {
  readonly status?: number;
  readonly failure?: true;
  readonly text?: string;
  readonly events?: readonly StreamEvent[];
  readonly raw?: string;
  readonly then?: 'finish' | 'hold';
  readonly as?: string;
  readonly capture?: string;
  readonly madeUp?: string;
  readonly sentDiffers?: string;
  readonly fail?: string;
}

export interface Expects {
  readonly method: string;
  readonly target: string;
  readonly after?: string;
  readonly body?: Json;
}

/** What a capture sent: a request as a page sends it, in the form a server step expects it. */
export type Sent = Expects;

export interface Case {
  readonly id: string;
  readonly finds: string;
  readonly source: string;
  readonly hosts?: readonly string[];
  readonly why?: string;
  /** For a case of the website alone: the step at which the local host fails it today (the steps before it are held to). */
  readonly failsAt?: number;
  readonly steps: readonly Obj[];
}

export interface Vectors {
  readonly app: string;
  readonly user: string;
  readonly opening: Obj;
  readonly cases: readonly Case[];
}

/** What the daemon's real route wrote: its status, the mark `asha-failure: 1` (R40), its content type and its bytes. */
export interface Written {
  readonly status: number;
  readonly failure: boolean;
  readonly contentType: string | null;
  readonly text: string;
}

/** One request and what the daemon's real route wrote for it. */
export interface Captured extends Written {
  readonly request: Sent;
}

const VECTORS_FILE = join(import.meta.dirname, '..', 'fixtures', 'app-shell', 'host-event-vectors.json');

/** The file, read. */
export const loadVectors = (): Vectors => JSON.parse(readFileSync(VECTORS_FILE, 'utf8')) as Vectors;

const CALL_KEYS: Readonly<Record<string, readonly string[]>> = {
  run: [],
  launch: [],
  stop: [],
  describe: [],
  say: ['text', 'attached', 'options'],
  agree: ['offer'],
  request: ['method', 'path', 'query', 'body', 'signal'],
  stream: ['path', 'query', 'after', 'closeAfterEvents', 'signal'],
  watch: [],
};
const EXPECT_KEYS = [
  'result',
  'pending',
  'events',
  'steps',
  'ended',
  'timers',
  'requests',
  'waiting',
  'host',
  'is',
  'are',
];
const SERVER_KEYS = [
  'expects',
  'status',
  'failure',
  'text',
  'reads',
  'events',
  'raw',
  'then',
  'as',
  'capture',
  'madeUp',
  'sentDiffers',
  'fail',
];
const FAILS = ['network'];
const REQUEST_KEYS = ['method', 'target', 'after', 'body'];
const STEP_VERBS = ['call', 'abort', 'close', 'server', 'write', 'finish', 'cut', 'tick', 'expect'];
const CASE_KEYS = ['id', 'finds', 'source', 'hosts', 'why', 'failsAt', 'steps'];
/** `hosts` is absent for both, or names the one host that holds the case. */
const HOSTS = ['local', 'website'];
const keysOf = (value: unknown): string[] => (typeof value === 'object' && value !== null ? Object.keys(value) : []);
const unknownKeys = (value: unknown, allowed: readonly string[]): string[] =>
  keysOf(value).filter((key) => !allowed.includes(key));
export const has = (value: unknown, key: string): boolean => keysOf(value).includes(key);

/** What is wrong with the events of a stream: each is `{type, data}` with the data's own type the same, and no `id`. */
function eventProblems(events: readonly Obj[]): string[] {
  return events.flatMap((event) => [
    ...unknownKeys(event, ['type', 'data']).map(
      (key) => `an event has the key ${key}, which the daemon's line cannot carry`,
    ),
    ...(typeof event['type'] === 'string' && event['type'] === (event['data'] as Obj | undefined)?.['type']
      ? []
      : ['an event whose type is not its data line’s type']),
  ]);
}

/**
 * What is wrong with what a line of the file says of where it comes from: that a real route of the daemon wrote it
 * (`capture`, the name of the one that is run again and compared) or that it is made up (`madeUp`, and why, in words), the
 * one and not the other, so that a program can list the lines no daemon has written.
 */
function originProblems(step: Obj, what: string): string[] {
  const captured = has(step, 'capture');
  const madeUp = has(step, 'madeUp');
  return [
    ...(captured === madeUp
      ? [
          `${what} says ${captured ? 'both capture and madeUp' : 'neither capture nor madeUp (where its line comes from)'}`,
        ]
      : []),
    ...(madeUp && (typeof step['madeUp'] !== 'string' || step['madeUp'].length === 0)
      ? [`${what} has a madeUp that gives no reason`]
      : []),
    ...(has(step, 'sentDiffers') && !captured
      ? [`${what} says its request differs from a capture it has none of`]
      : []),
  ];
}

/** What is wrong with the shape of one answer. */
function answerProblems(server: Obj): string[] {
  const forms = ['text', 'events', 'raw', 'fail'].filter((key) => has(server, key));
  const stream = has(server, 'events') || has(server, 'raw');
  return [
    ...originProblems(server, 'the server step'),
    ...(has(server, 'fail') && !FAILS.includes(String(server['fail'])) ? [`fail is one of ${FAILS.join(', ')}`] : []),
    ...unknownKeys(server, SERVER_KEYS).map((key) => `the server step has the unknown key ${key}`),
    ...unknownKeys(server['expects'], REQUEST_KEYS).map((key) => `expects has the unknown key ${key}`),
    ...(typeof (server['expects'] as Obj | undefined)?.['target'] === 'string' ? [] : ['expects names no target']),
    ...(forms.length === 1 ? [] : [`the answer has ${forms.length === 0 ? 'no body' : forms.join(' and ')}`]),
    ...(has(server, 'text') && typeof server['status'] !== 'number' ? ['a text answer has no status'] : []),
    ...(!has(server, 'text') && (has(server, 'status') || has(server, 'failure') || has(server, 'reads'))
      ? ['only a text answer has a status, a failure or reads']
      : []),
    ...(!stream && (has(server, 'then') || has(server, 'as')) ? ['then and as are a stream’s'] : []),
    ...(has(server, 'then') && !['finish', 'hold'].includes(String(server['then'])) ? ['then is finish or hold'] : []),
    ...readsProblems(server),
    ...eventProblems((server['events'] as Obj[] | undefined) ?? []),
  ];
}

/** What is wrong with the `reads` beside a `text`: it is the same JSON, for the reader, or it is not. */
function readsProblems(server: Obj): string[] {
  if (!has(server, 'reads')) return [];
  try {
    return typeof server['text'] === 'string' && isDeepStrictEqual(JSON.parse(server['text']), server['reads'])
      ? []
      : ['reads is not what the text says'];
  } catch {
    return ['reads beside a text that is no JSON'];
  }
}

/** What is wrong with a step that writes more of a held stream: its events, or raw text in a case for the local host alone. */
function writeProblems(step: Obj): string[] {
  return [
    ...unknownKeys(step, ['write', 'events', 'raw', 'capture', 'madeUp']).map(
      (key) => `write has the unknown key ${key}`,
    ),
    ...originProblems(step, 'the write'),
    ...(has(step, 'events') !== has(step, 'raw') ? [] : ['write has events or raw, one of the two']),
    ...eventProblems((step['events'] as Obj[] | undefined) ?? []),
  ];
}

/** What is wrong with one step of a case that is for `hosts`. */
function stepProblems(step: Obj): string[] {
  const verbs = STEP_VERBS.filter((verb) => has(step, verb));
  if (verbs.length !== 1) return [`the step names ${verbs.length === 0 ? 'no verb' : verbs.join(' and ')}`];
  const verb = present(verbs[0], 'the verb');
  if (verb === 'server') return answerProblems(step['server'] as Obj);
  if (verb === 'expect')
    return unknownKeys(step['expect'], EXPECT_KEYS).map((key) => `expect has the unknown key ${key}`);
  if (verb === 'write') return writeProblems(step);
  if (verb !== 'call') return unknownKeys(step, [verb]).map((key) => `${verb} has the unknown key ${key}`);
  const call = String(step['call']);
  if (!(call in CALL_KEYS)) return [`the call ${call} is not one of ${Object.keys(CALL_KEYS).join(', ')}`];
  return [
    ...unknownKeys(step, ['call', 'as', ...present(CALL_KEYS[call], call)]).map(
      (key) => `the call ${call} has the unknown key ${key}`,
    ),
    ...(typeof step['as'] === 'string' ? [] : ['a call is not named (as)']),
  ];
}

// An id is a kebab-case name: it matches "api-own-401" and "say"; it rejects "Say Held" and "say_held".
// https://regex101.com/?regex=%5E%5Ba-z0-9%5D%2B%28-%5Ba-z0-9%5D%2B%29%2A%24&testString=api-own-401
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * What is wrong with the `failsAt` of a case: a case of the website alone says the step at which the local host fails it today
 * (the half it passes is held to the local host, the half after it is the website's alone), and no other case says it.
 */
function failsAtProblems(each: Case, steps: number): string[] {
  const website = each.hosts?.length === 1 && each.hosts[0] === 'website';
  if (!website) return has(each, 'failsAt') ? ['only a case for the website has a failsAt'] : [];
  return Number.isInteger(each.failsAt) && (each.failsAt ?? -1) >= 0 && (each.failsAt ?? steps) < steps
    ? []
    : ['a case for the website names no step of its own at which the local host fails it (failsAt)'];
}

/** A request as a case's `requests` writes it: "METHOD target", and " after=<position>" when it asks a stream to go on from one. */
function requestLine(expects: Obj): string {
  const after = has(expects, 'after') ? ` after=${String(expects['after'])}` : '';
  return `${String(expects['method'])} ${String(expects['target'])}${after}`;
}

/** `rest` without one request of `line`, if it holds one. */
const withoutOne = (rest: readonly string[], line: string): string[] => {
  const at = rest.indexOf(line);
  return rest.filter((_request, index) => index !== at);
};

/**
 * What is wrong with the requests a case says were made: each request of its last `requests` expectation is answered by a
 * server step of the case (a step answers one request, whatever order they were made in), or the case says that it is left
 * open, by a `waiting` (the last it expects) of at least as many. A request nothing answers is one the host's call waits on for
 * ever, so a case that expects the call's result is passed by no host, a right one least of all.
 */
function unansweredProblems(steps: readonly Obj[]): string[] {
  const listed = steps.flatMap((step) => {
    const list = (step['expect'] as Obj | undefined)?.['requests'];
    return Array.isArray(list) ? [list as string[]] : [];
  });
  // A malformed step has no request to answer; the form check of the step says so.
  const answers = steps.flatMap((step) =>
    has(step, 'server')
      ? [requestLine(((step['server'] as Obj | undefined)?.['expects'] as Obj | undefined) ?? {})]
      : [],
  );
  const waits = steps.flatMap((step) => {
    const waiting = (step['expect'] as Obj | undefined)?.['waiting'];
    return typeof waiting === 'number' ? [waiting] : [];
  });
  const unanswered = answers.reduce(withoutOne, listed.at(-1) ?? []);
  const open = waits.at(-1) ?? 0;
  return unanswered.length <= open
    ? []
    : unanswered.map(
        (line) =>
          `the request ${line} is one the case says was made, no server step answers it, and the case does not say it is left open (it expects waiting: ${String(open)})`,
      );
}

/** What is wrong with one case, each problem named by the case. */
function caseProblems(each: Case, captureNames: readonly string[]): string[] {
  const steps: readonly Obj[] = Array.isArray(each.steps) ? (each.steps as readonly Obj[]) : [];
  const own = [
    ...unknownKeys(each, CASE_KEYS).map((key) => `the unknown key ${key}`),
    ...(typeof each.id === 'string' && KEBAB.test(each.id) ? [] : ['an id that is not a kebab-case name']),
    ...(typeof each.finds === 'string' && each.finds.length > 0 ? [] : ['no line that says what it finds out (finds)']),
    ...(typeof each.source === 'string' && each.source.length > 0
      ? []
      : ['no say of where its lines come from (source)']),
    ...(each.hosts === undefined || (each.hosts.length === 1 && HOSTS.includes(String(each.hosts[0])))
      ? []
      : ['hosts is absent (both) or is ["local"] or ["website"]']),
    ...(each.hosts !== undefined && (typeof each.why !== 'string' || each.why.length === 0)
      ? ['a case for one host does not say why (why)']
      : []),
    ...(each.hosts === undefined && has(each, 'why') ? ['a case for both hosts has a why'] : []),
    ...failsAtProblems(each, steps.length),
    ...(steps.length > 0 ? [] : ['no steps']),
  ];
  const inSteps = steps.flatMap((step, at) => stepProblems(step).map((problem) => `step ${String(at)}: ${problem}`));
  const captures = steps.flatMap((step) => {
    const name = (step['server'] as Obj | undefined)?.['capture'];
    return typeof name === 'string' && !captureNames.includes(name)
      ? [`names the capture ${name}, which does not exist`]
      : [];
  });
  return [...own, ...inSteps, ...captures, ...unansweredProblems(steps)].map((problem) => `${each.id}: ${problem}`);
}

/**
 * What is wrong with the opening read (R144): the first `GET /v1/apps/run` of a host that learns its user from the run's
 * answer, which is answered before every case begins: a text answer to the file's application, with the file's user in it.
 */
function openingProblems(file: Vectors): string[] {
  const opening = file.opening as Obj | undefined;
  if (opening === undefined) return ['the file has no opening'];
  const text = typeof opening['text'] === 'string' ? opening['text'] : '';
  const parsed = ((): Obj => {
    try {
      return JSON.parse(text) as Obj;
    } catch {
      return {};
    }
  })();
  const target = (opening['expects'] as Obj | undefined)?.['target'];
  return [
    ...answerProblems(opening).map((problem) => `the opening: ${problem}`),
    ...(target === `/v1/apps/run?app=${file.app}` ? [] : ['the opening is not the read of the run of the file’s app']),
    ...(parsed['user'] === file.user ? [] : ['the opening’s answer does not hold the file’s user']),
    ...(has(parsed, 'run') ? [] : ['the opening’s answer holds no run']),
  ];
}

/** Everything wrong with the file, or nothing: the form the website's runner is written from. */
export function formProblems(file: Vectors, captureNames: readonly string[]): string[] {
  const ids = file.cases.map((each) => each.id);
  const repeated = ids.filter((id, at) => ids.indexOf(id) !== at).map((id) => `${id}: the id is used twice`);
  return [...repeated, ...openingProblems(file), ...file.cases.flatMap((each) => caseProblems(each, captureNames))];
}

/** A stream's events as the daemon's one writer writes them. */
export const writtenEvents = (events: readonly StreamEvent[]): string =>
  events.map((event) => sseEvent(event.data)).join('');

/** The text of an answer's body as the stand-in writes it. */
export const bodyOf = (answer: Answer): string =>
  answer.raw ?? (answer.events === undefined ? (answer.text ?? '') : writtenEvents(answer.events));

/** What the daemon's real route wrote that the answer says it is: its status, its mark, its content type and its bytes. */
function writtenBy(answer: Answer): Written {
  const text = bodyOf(answer);
  const streamed = answer.events !== undefined || answer.raw !== undefined;
  const typed = text === '' ? null : 'application/json';
  return {
    status: streamed ? OK : (answer.status ?? OK),
    failure: answer.failure === true,
    contentType: streamed ? 'text/event-stream' : typed,
    text,
  };
}

/** A stream's text as its frames, each with its blank line. */
const framesOf = (text: string): string[] =>
  text
    .split('\n\n')
    .filter((frame) => frame !== '')
    .map((frame) => `${frame}\n\n`);

/**
 * Where in the daemon's capture the line `event` is written as, if it is: itself, or, for a `start` that wraps an event of a team's
 * start (`POST /v1/conversations` with `start: true`, R45), the event it wraps, written as `POST /v1/apps/run` writes it.
 */
function place(frames: readonly string[], event: StreamEvent): number | undefined {
  const own = frames.indexOf(sseEvent(event.data));
  if (own >= 0) return own;
  const inner = event.type === 'start' ? (event.data['event'] as { readonly type: string } | undefined) : undefined;
  const wrapped = inner === undefined ? -1 : frames.indexOf(sseEvent(inner));
  return wrapped >= 0 ? wrapped : undefined;
}

/** What differs between an answer of the file and the daemon's capture it names, or nothing. */
export function captureDifference(answer: Answer, captured: Written): string[] {
  if (answer.events === undefined) {
    const written = writtenBy(answer);
    const { status, failure, contentType, text } = captured;
    const whole = { status, failure, contentType, text };
    return isDeepStrictEqual(written, whole)
      ? []
      : [`an answer ${JSON.stringify(written)} is not the capture ${JSON.stringify(whole)}`];
  }
  const frames = framesOf(captured.text);
  const isStream = captured.status === OK && !captured.failure && captured.contentType === 'text/event-stream';
  // Each line is a line of the capture, and in its order (a line may be left out, never moved).
  const places = answer.events.map((event) => place(frames, event));
  const found = places.filter((at): at is number => at !== undefined);
  return [
    ...(isStream ? [] : ['the capture is no stream']),
    ...answer.events
      .filter((_event, at) => places[at] === undefined)
      .map((event) => `the line ${JSON.stringify(sseEvent(event.data))} is not one the capture holds`),
    ...(found.every((at, index) => index === 0 || at > present(found[index - 1], 'a place'))
      ? []
      : ['the lines are not in the order the capture writes them']),
  ];
}

/**
 * What differs between the request a server step expects and the one the capture was sent, or nothing. A step whose request
 * cannot be the capture's says why (`sentDiffers`), and that says so only while it is true.
 */
export function requestDifference(expects: Expects, sent: Sent, differs: string | undefined): string[] {
  const same = isDeepStrictEqual(JSON.parse(JSON.stringify(expects)), JSON.parse(JSON.stringify(sent)));
  if (differs === undefined) {
    return same
      ? []
      : [`the request ${JSON.stringify(expects)} is not the one the capture was sent, ${JSON.stringify(sent)}`];
  }
  if (same) return [`the step says its request differs from the capture's (${differs}), and it does not`];
  // A reason excuses a different body, query or position, never another method or another route: a capture of one route used
  // for a step of another is what the check is there to refuse.
  return expects.method === sent.method && routeOf(expects.target) === routeOf(sent.target)
    ? []
    : [`the step says why its request differs (${differs}), but it is another method or route than the capture's`];
}

/** The route a target is of: an application's API by its slug (`/v1/apps/<slug>/api`), any other by its path, never its query. */
function routeOf(target: string): string {
  const parts = (target.split('?')[0] ?? '').split('/');
  const api = parts[1] === 'v1' && parts[2] === 'apps' && parts[4] === 'api';
  return api ? parts.slice(0, API_ROUTE_PARTS).join('/') : parts.join('/');
}

/** `/v1/apps/<slug>/api` split at its slashes: the empty part before the first, then four. */
const API_ROUTE_PARTS = 5;
