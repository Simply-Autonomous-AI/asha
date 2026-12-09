// One generation of the Image Generation team as it is since image-generation R37 (2026-12-05: "The director should
// just direct the other agents"), in the shapes the channel stream gives them: the person asks the director for "a blue
// mug"; the director consults the analyst, then the writer, then the artist, which runs the pack's `generate` on the
// rung `hidream-i1-fast` with three progress events and answers `drew b1 …`; the director consults the critic, then
// the artist again to finish the build (`kept b1` and the reply's pipeline lines); and it replies to the person with
// b1.png and b1.json. The page's tests assert exact values against it. The kit's own tests keep the four-member
// roster of tests/fixtures/apps/generation.ts, whose places R66 pins: the kit draws any roster.

import type { MessageEvent, RunEvent, RunState } from '../../../src/app-kit/contract.js';
import { B1_JSON, B1_PNG, CHAT, CONVERSATION, REPLY_TEXT, RUN_UP, USER } from './generation.js';

/** The team's roster in team.json's order: the director, the artist, the analyst, the writer, the critic. */
const roster = [
  { member: 'director', entry: true, model: CHAT },
  { member: 'artist', entry: false, model: CHAT },
  { member: 'analyst', entry: false, model: CHAT },
  { member: 'writer', entry: false, model: CHAT },
  { member: 'critic', entry: false, model: CHAT },
] as const;

/** The run with every member online. */
export const ARTIST_RUN_UP: RunState = {
  ...RUN_UP,
  roster,
  agents: roster.map((m) => ({ handle: `${m.member}-1`, member: m.member })),
};

/** The fixture's first time, the shared fixture's, 2026-12-03 15:00:00 UTC; each event a second after the last. */
const START_MS = Date.parse('2026-12-03T15:00:00.000Z');
const SECOND_MS = 1000;
let clock = 0;
/** An ISO time a second after the last. */
const at = (): string => new Date(START_MS + SECOND_MS * clock++).toISOString();

function message(
  id: string,
  from: string,
  to: string,
  kind: string,
  text: string,
  files: MessageEvent['files'] = [],
): MessageEvent {
  return {
    type: 'message',
    id,
    from,
    to,
    kind,
    text,
    at: at(),
    conversation: CONVERSATION,
    user: USER,
    asks: false,
    files,
    history: false,
  };
}

/** A model call's stream as the daemon sends it: begun on the model it names, a delta, a second, and its end. */
function modelCall(handle: string, call: string): readonly RunEvent[] {
  return [
    { type: 'model_start', handle, call, model: CHAT },
    { type: 'model_delta', handle, call, part: 'CASE' },
    { type: 'model_delta', handle, call, part: ': new' },
    { type: 'model_done', handle, call, outcome: 'ok', model: CHAT },
  ];
}

const RUNGS = 'generate=hidream-i1-fast edit=qwen-image-edit-2511-lightning s=89 quality=default';
/** The reply's lines from `Made with` on: the artist's, which the director places after its own (R37 (d)). */
const REPORT_FROM = REPLY_TEXT.split('\n').findIndex((line) => line.startsWith('Made with '));
const REPORT = REPLY_TEXT.split('\n').slice(REPORT_FROM).join('\n');
/** generate's steps on hidream-i1-fast, and the progress events' steps. */
const STEPS = 16;
const [FIRST, SECOND] = [1, 2];

/** The events up to and including the artist's generate's second progress event: the board's "mid-generate". */
export const ARTIST_UNTIL_MID_GENERATE: readonly RunEvent[] = [
  message(CONVERSATION, USER, 'director-1', 'input', 'a blue mug'),
  message('m-0002', 'director-1', 'analyst-1', 'internal', 'classify\nThe message: a blue mug'),
  ...modelCall('analyst-1', 'c-analyst'),
  message('m-0003', 'analyst-1', 'director-1', 'internal', 'CASE: new'),
  message('m-0004', 'director-1', 'writer-1', 'internal', 'caption\nThe message: a blue mug'),
  ...modelCall('writer-1', 'c-writer'),
  message(
    'm-0005',
    'writer-1',
    'director-1',
    'internal',
    'SHAPE: square\nQUALITY: default\nA blue ceramic mug on a table.',
  ),
  message(
    'm-0006',
    'director-1',
    'artist-1',
    'internal',
    'generate quality=default\nShape: square\nCaption: "A blue ceramic mug on a table."\nMessage: "a blue mug"\nThe analyst read the request as:\nCASE: new',
  ),
  {
    type: 'tool_start',
    handle: 'artist-1',
    call: 't-generate',
    module: 'image_generation',
    tool: 'generate',
    summary: 'generate name=b1 pipeline=hidream-i1-fast aspect=square seed=1',
    at: at(),
    rung: 'hidream-i1-fast',
  },
  { type: 'tool_progress', handle: 'artist-1', call: 't-generate', step: FIRST, total: STEPS, at: at() },
  { type: 'tool_progress', handle: 'artist-1', call: 't-generate', step: SECOND, total: STEPS, at: at() },
];

/** The rest: the generate's end, the artist's answer, the critic, the artist's finish, and the reply. */
export const ARTIST_AFTER_MID_GENERATE: readonly RunEvent[] = [
  { type: 'tool_progress', handle: 'artist-1', call: 't-generate', step: STEPS, total: STEPS, at: at() },
  { type: 'tool_done', handle: 'artist-1', call: 't-generate', at: at(), outcome: 'ok' },
  message('m-0007', 'artist-1', 'director-1', 'internal', `drew b1 ${RUNGS}`),
  message('m-0008', 'director-1', 'critic-1', 'internal', `look b1 ${RUNGS}\n/channel/b1-preview.png`),
  ...modelCall('critic-1', 'c-critic'),
  message(
    'm-0009',
    'critic-1',
    'director-1',
    'internal',
    'SEEN: a blue ceramic mug on a plain table, one handle.\nACCEPT',
  ),
  message('m-0010', 'director-1', 'artist-1', 'internal', `finish b1 ${RUNGS}\nVerdict: accept`),
  message('m-0011', 'artist-1', 'director-1', 'internal', `kept b1\n${REPORT}`),
  message('m-0012', 'director-1', USER, 'output', REPLY_TEXT, [B1_PNG, B1_JSON]),
];

/** The whole generation. */
export const ARTIST_GENERATION: readonly RunEvent[] = [...ARTIST_UNTIL_MID_GENERATE, ...ARTIST_AFTER_MID_GENERATE];

/** An edit's steps on qwen-image-edit-2511-lightning, the correction's rung. */
const EDIT_STEPS = 4;

/**
 * A generation whose first look is REVISE, corrected once (image-generation R37 (c) as amended 2026-12-07): the writer
 * consulted again, the artist's edit b1e, the critic's second look, ACCEPT, then the finish and the reply.
 */
export const ARTIST_CORRECTED: readonly RunEvent[] = [
  ...ARTIST_UNTIL_MID_GENERATE,
  { type: 'tool_done', handle: 'artist-1', call: 't-generate', at: at(), outcome: 'ok' },
  message('m-0107', 'artist-1', 'director-1', 'internal', `drew b1 ${RUNGS}`),
  message('m-0108', 'director-1', 'critic-1', 'internal', `look b1 ${RUNGS}\n/channel/b1-preview.png`),
  message('m-0109', 'critic-1', 'director-1', 'internal', 'SEEN: a mug, no steam.\nITEM 1: not met\nREVISE: add steam'),
  message(
    'm-0110',
    'director-1',
    'writer-1',
    'internal',
    `correct b1 ${RUNGS}\nCorrect the picture for this request: a blue mug`,
  ),
  message('m-0111', 'writer-1', 'director-1', 'internal', 'KIND: other\nMOVE: edit\nWHY: add it\nAdd steam.'),
  message('m-0112', 'director-1', 'artist-1', 'internal', 'correct b1'),
  {
    type: 'tool_start',
    handle: 'artist-1',
    call: 't-edit',
    module: 'image_generation',
    tool: 'edit',
    summary: 'edit name=b1e pipeline=qwen-image-edit-2511-lightning seed=11',
    at: at(),
    rung: 'qwen-image-edit-2511-lightning',
  },
  { type: 'tool_progress', handle: 'artist-1', call: 't-edit', step: FIRST, total: EDIT_STEPS, at: at() },
  { type: 'tool_done', handle: 'artist-1', call: 't-edit', at: at(), outcome: 'ok' },
  message(
    'm-0113',
    'artist-1',
    'director-1',
    'internal',
    'edited b1e edit=qwen-image-edit-2511-lightning s=30 seed=11',
  ),
  message('m-0114', 'director-1', 'critic-1', 'internal', `look b1 ${RUNGS}\n/channel/b1e-preview.png`),
  message('m-0115', 'critic-1', 'director-1', 'internal', 'SEEN: a mug with steam.\nITEM 1: met\nACCEPT'),
  message('m-0116', 'director-1', 'artist-1', 'internal', `finish b1 ${RUNGS}\nVerdict: accept`),
  message('m-0117', 'artist-1', 'director-1', 'internal', `kept b1\n${REPORT}`),
  message('m-0118', 'director-1', USER, 'output', REPLY_TEXT, [B1_PNG, B1_JSON]),
];
