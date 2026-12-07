// One request of the Image Generation team as the studio's daemon ran it on 2026-12-06 (its log, conversation
// 299ea1a8a7f88710, 23:49:29 to 23:51:32 UTC: the owner's "in the team agent dot visualization, I don't see any agents
// other than artist interacting with any models though they all do"), in the shapes the channel stream gives a page:
// the director, a script, makes no model call; the analyst and the writer each make one chat call (its tool `reply`);
// the artist, a script, runs the pack's `generate` on one rung; the critic makes two chat calls (`look_at`, then
// `reply`); the artist's finish makes none. Every model call is `model_start`, its pieces, then `model_done`, each
// naming the model the daemon called (image-generation R45). `LOCAL` is what the daemon's own page is given;
// `WEBSITE` what the website's relay gives, with no piece of a consequential tool's arguments (`reply`'s), as the log's
// `consequential-tool-args` drops show. The rung is this fixture's: the log keeps the call's arguments by hash only.

import type { MessageEvent, RunEvent, RunState } from '../../../src/app-kit/contract.js';

/** The person who asked, by a stand-in name: the log's own is the owner's login, which the export must not carry. */
export const STUDIO_USER = 'owner';
export const STUDIO_CHAT = 'qwen3-vl-8b-instruct-q4_k_m';
export const STUDIO_RUNG = 'z-image-turbo';
const CONVERSATION = '299ea1a8a7f88710';
/** z-image-turbo's steps. */
const STEPS = 8;

const roster = [
  { member: 'director', entry: true, model: STUDIO_CHAT },
  { member: 'artist', entry: false, model: STUDIO_CHAT },
  { member: 'analyst', entry: false, model: STUDIO_CHAT },
  { member: 'writer', entry: false, model: STUDIO_CHAT },
  { member: 'critic', entry: false, model: STUDIO_CHAT },
] as const;

export const STUDIO_RUN: RunState = {
  app: 'image-generation',
  team: 'image_generation',
  channel: 'app-image-generation',
  up: true,
  roster,
  tools: [
    {
      module: 'image_generation',
      tool: 'generate',
      model: 'hidream-i1-fast',
      rungs: ['flux-2-klein-4b', 'z-image-turbo', 'hidream-i1-fast', 'hidream-i1-full'],
    },
  ],
  agents: roster.map((m) => ({ handle: `${m.member}-1`, member: m.member })),
};

const message = (id: string, from: string, to: string, kind: string, at: string, text: string): MessageEvent => ({
  type: 'message',
  id,
  from,
  to,
  kind,
  text,
  at,
  conversation: CONVERSATION,
  user: STUDIO_USER,
  asks: false,
  files: [],
  history: false,
});

/** One chat call as the daemon streams it: begun, its tool's argument pieces when the host is given them, ended. */
function chat(handle: string, call: string, pieces: boolean): readonly RunEvent[] {
  return [
    { type: 'model_start', handle, call, model: STUDIO_CHAT },
    ...(pieces
      ? ([
          { type: 'model_delta', handle, call, part: 'tool_args' },
          { type: 'model_delta', handle, call, part: 'tool_args' },
        ] as const)
      : []),
    { type: 'model_done', handle, call, outcome: 'ok', model: STUDIO_CHAT },
  ];
}

/** The request's events; `website` leaves out the pieces of `reply`, a consequential tool, as the relay does. */
function stream(website: boolean): readonly RunEvent[] {
  const reply = !website;
  return [
    message(CONVERSATION, STUDIO_USER, 'director-1', 'input', '2026-12-06T23:49:29.501Z', 'a lighthouse at dusk'),
    message('dd8be1c70e5e143e', 'director-1', 'analyst-1', 'internal', '2026-12-06T23:49:29.509Z', 'classify'),
    ...chat('analyst-1', 'span-analyst', reply),
    message('efeeeac7647a94dd', 'analyst-1', 'director-1', 'internal', '2026-12-06T23:49:38.349Z', 'CASE: new'),
    message('2528b666a9539e2c', 'director-1', 'writer-1', 'internal', '2026-12-06T23:49:38.368Z', 'caption'),
    ...chat('writer-1', 'span-writer', reply),
    message('f9b48fd64361f9e4', 'writer-1', 'director-1', 'internal', '2026-12-06T23:49:40.148Z', 'A lighthouse.'),
    message('f30d9875fd60029c', 'director-1', 'artist-1', 'internal', '2026-12-06T23:49:40.151Z', 'generate'),
    {
      type: 'tool_start',
      handle: 'artist-1',
      call: 'tool-generate',
      module: 'image_generation',
      tool: 'generate',
      summary: `generate name=b5 pipeline=${STUDIO_RUNG}`,
      at: '2026-12-06T23:49:40.160Z',
      rung: STUDIO_RUNG,
    },
    {
      type: 'tool_progress',
      handle: 'artist-1',
      call: 'tool-generate',
      step: 1,
      total: STEPS,
      at: '2026-12-06T23:50:40.000Z',
    },
    { type: 'tool_done', handle: 'artist-1', call: 'tool-generate', at: '2026-12-06T23:51:30.319Z', outcome: 'ok' },
    message('f06177a2ae356bc5', 'artist-1', 'director-1', 'internal', '2026-12-06T23:51:30.343Z', 'drew b5'),
    message('4857a54b2a653763', 'director-1', 'critic-1', 'internal', '2026-12-06T23:51:30.350Z', 'look b5'),
    // look_at is no consequential tool: its pieces reach the website too.
    ...chat('critic-1', 'span-critic-look', true),
    ...chat('critic-1', 'span-critic-reply', reply),
    message('697947f41554e9d5', 'critic-1', 'director-1', 'internal', '2026-12-06T23:51:32.126Z', 'ACCEPT'),
    message('6771bd09423b55e3', 'director-1', 'artist-1', 'internal', '2026-12-06T23:51:32.129Z', 'finish b5'),
    message('4d702b952a0a802a', 'artist-1', 'director-1', 'internal', '2026-12-06T23:51:32.131Z', 'kept b5'),
    message(
      '980a9634630cd543',
      'director-1',
      STUDIO_USER,
      'output',
      '2026-12-06T23:51:32.247Z',
      `Made with ${STUDIO_RUNG} (${String(STEPS)} steps) in 110 s.`,
    ),
  ];
}

/** What the daemon's own page (`asha --app`) is given. */
export const STUDIO_LOCAL: readonly RunEvent[] = stream(false);
/** What the website's relay gives the page. */
export const STUDIO_WEBSITE: readonly RunEvent[] = stream(true);

/** Every model call of the request, in order: the member, the call, the model the server named. */
export const STUDIO_CALLS = [
  { member: 'analyst', call: 'span-analyst', model: STUDIO_CHAT },
  { member: 'writer', call: 'span-writer', model: STUDIO_CHAT },
  { member: 'artist', call: 'tool-generate', model: STUDIO_RUNG },
  { member: 'critic', call: 'span-critic-look', model: STUDIO_CHAT },
  { member: 'critic', call: 'span-critic-reply', model: STUDIO_CHAT },
] as const;
