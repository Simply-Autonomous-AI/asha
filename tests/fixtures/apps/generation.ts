// One generation of the Image Generation team, in the shapes the channel stream gives them (docs/plans/applications.md,
// Version 1, A47): the person asks the director for "a blue mug"; the director consults the analyst, then the writer;
// it runs the pack's `generate` on the rung `hidream-i1-fast` with three progress events; it consults the critic; and it
// replies to the person with b1.png and b1.json. Handles, ids and times are the channel's forms (`director-1`, an id a
// message, ISO 8601); the analyst's, writer's and critic's turns each stream a model call. Used by the kit's and the
// page's tests, which assert exact values against it.

import type { MessageEvent, RosterTool, RunEvent, RunState } from '../../../src/app-kit/contract.js';

export const USER = 'user-1';
export const CHAT = 'qwen3-vl-8b-instruct-q4_k_m';
export const CONVERSATION = 'm-0001';

const generate: RosterTool = {
  module: 'image_generation',
  tool: 'generate',
  model: 'hidream-i1-fast',
  rungs: [
    'flux-2-klein-4b',
    'z-image-turbo',
    'hidream-i1-fast',
    'ovis-image-7b',
    'z-image',
    'chroma1-hd',
    'qwen-image-2512',
    'hidream-o1',
    'hidream-i1-full',
  ],
};
const edit: RosterTool = {
  module: 'image_generation',
  tool: 'edit',
  model: 'qwen-image-edit-2511-lightning',
  rungs: [
    'omnigen-v1',
    'longcat-image-edit',
    'hidream-o1',
    'joyai-image-edit',
    'firered-image-edit-1-1',
    'hidream-e1-1',
    'qwen-image-edit-2511-lightning',
    'qwen-image-edit-2511',
  ],
};

const roster = [
  { member: 'director', entry: true, model: CHAT },
  { member: 'analyst', entry: false, model: CHAT },
  { member: 'writer', entry: false, model: CHAT },
  { member: 'critic', entry: false, model: CHAT },
] as const;

/** The run with every member online. */
export const RUN_UP: RunState = {
  app: 'image-generation',
  team: 'image_generation',
  channel: 'app-image-generation',
  up: true,
  roster,
  tools: [generate, edit],
  agents: roster.map((m) => ({ handle: `${m.member}-1`, member: m.member })),
};

/** The same run with no member online. */
export const RUN_DOWN: RunState = { ...RUN_UP, up: false, agents: [] };

export const B1_PNG = {
  name: 'b1.png',
  size: 1_482_113,
  sha256: '9f2c1d7b6a5e4f3021c8b7a69584736251a0b9c8d7e6f5a4b3c2d1e0f9a8b7c6',
  id: 'f-0001',
} as const;
export const B1_JSON = {
  name: 'b1.json',
  size: 2_204,
  sha256: '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809',
  id: 'f-0002',
} as const;

/** The critic's one edit of b1 and its record (applications Version 1.4, R109: returned after the draft). */
export const B1E_PNG = {
  name: 'b1e.png',
  size: 1_533_708,
  sha256: '7e6d5c4b3a2918f7e6d5c4b3a2918f7e6d5c4b3a2918f7e6d5c4b3a2918f7e6',
  id: 'f-0003',
} as const;
export const B1E_JSON = {
  name: 'b1e.json',
  size: 2_391,
  sha256: '2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f80912',
  id: 'f-0004',
} as const;

/**
 * The director's reply in the team's wording (images/image-generation-director/src/protocol.ts, replyLines), the
 * critic's verdict on its own line; the other rungs' figures are this fixture's, not measurements.
 */
export const REPLY_TEXT = [
  'Read as: a new picture.',
  'SEEN: a blue ceramic mug on a plain table, one handle.',
  'ACCEPT',
  'Made with hidream-i1-fast (16 steps) in 89 s; it holds about 33.4 GiB of memory.',
  'Also here, faster to better:',
  '- flux-2-klein-4b: 4 steps, about 15.1 GiB, not yet run here (21 s on the M3 Ultra studio benchmark) — available',
  '- z-image-turbo: 8 steps, about 30.2 GiB, about 20 s here (1 run; 24 s on the M3 Ultra studio benchmark) — available',
  '- ovis-image-7b: 50 steps, about 24.6 GiB, not yet run here (142 s on the M3 Ultra studio benchmark) — available',
  '- z-image: 50 steps, about 30.2 GiB, not yet run here (160 s on the M3 Ultra studio benchmark) — available',
  '- chroma1-hd: 40 steps, about 26.9 GiB, not yet run here (240 s on the M3 Ultra studio benchmark) — available',
  '- qwen-image-2512: 50 steps, about 57.7 GiB, not yet run here (410 s on the M3 Ultra studio benchmark) — available',
  '- hidream-o1: 50 steps, about 28.6 GiB, not yet run here (797 s on the M3 Ultra studio benchmark) — available',
  '- hidream-i1-full: 50 steps, about 33.4 GiB, not yet run here (520 s on the M3 Ultra studio benchmark) — available',
  'Say "higher quality" or "faster", or name one, to use another.',
].join('\n');

let clock = 0;
/** An ISO time a second after the last. */
const at = (): string => new Date(Date.UTC(2026, 11, 3, 15, 0, clock++)).toISOString();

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

/** The events up to and including the generate's second progress event: the board's "mid-generate". */
export const UNTIL_MID_GENERATE: readonly RunEvent[] = [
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
  {
    type: 'tool_start',
    handle: 'director-1',
    call: 't-generate',
    module: 'image_generation',
    tool: 'generate',
    summary: 'generate name=b1 pipeline=hidream-i1-fast aspect=square seed=1',
    at: at(),
    rung: 'hidream-i1-fast',
  },
  { type: 'tool_progress', handle: 'director-1', call: 't-generate', step: 1, total: 16, at: at() },
  { type: 'tool_progress', handle: 'director-1', call: 't-generate', step: 2, total: 16, at: at() },
];

/** The rest of the generation: the last progress, the end of `generate`, the critic, and the reply. */
export const AFTER_MID_GENERATE: readonly RunEvent[] = [
  { type: 'tool_progress', handle: 'director-1', call: 't-generate', step: 16, total: 16, at: at() },
  { type: 'tool_done', handle: 'director-1', call: 't-generate', at: at(), outcome: 'ok' },
  message('m-0006', 'director-1', 'critic-1', 'internal', 'look\n/channel/b1-preview.png'),
  ...modelCall('critic-1', 'c-critic'),
  message(
    'm-0007',
    'critic-1',
    'director-1',
    'internal',
    'SEEN: a blue ceramic mug on a plain table, one handle.\nACCEPT',
  ),
  message('m-0008', 'director-1', USER, 'output', REPLY_TEXT, [B1_PNG, B1_JSON]),
];

/** The whole generation. */
export const GENERATION: readonly RunEvent[] = [...UNTIL_MID_GENERATE, ...AFTER_MID_GENERATE];

/** The generation as a channel's history replays it: its messages only, each marked. */
export function asHistory(events: readonly RunEvent[]): readonly RunEvent[] {
  return events.flatMap((e) => (e.type === 'message' ? [{ ...e, history: true }] : []));
}
