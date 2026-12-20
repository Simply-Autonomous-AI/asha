// The block the thread ends with while the team starts (docs/plans/chat.md, Part 3), as the mock draws it (chat-v1.html,
// `STARTING`): an agent's row with its avatar (the robot of the agent's messages, message.ts), the words "Starting Chat", the step the daemon last reported, a bar, and
// the line that says the person's message is held. The mock's step line counts ("Step 3 of 4"), but a `LaunchStep` is
// a member and a phase and no count, so the line is the member and its phase in words (`phaseWords`), and the bar is a sweep
// in a track that counts nothing: it has no value and no width, and is hidden from a screen reader, which has the step line and
// the words. A block is made for one step; the thread replaces it with the next one's.

import { el } from './dom.js';
import { icon } from './icons.js';

import type { LaunchStep } from '../../../src/app-kit/contract.js';

const STARTING = 'Starting Chat\u{2026}';
const HINT = 'Your message is held and is sent once every part of Chat is ready.';

/**
 * What each step of bringing an agent online is called to a person. The daemon names a step by an id of its own (its
 * `OnlinePhase`: `container_runtime`, `model_server`, `image`), which says nothing to someone who has not read its code; this
 * is the same step in words, one for each id the daemon can send. The page may not import the daemon's type, so a test holds
 * the two together: the compiler refuses an id the table lacks or has too many (tests/unit/app-chat-start-words.dom.test.ts).
 */
export const PHASE_WORDS = {
  container_runtime: 'Starting the container runtime',
  modules: 'Preparing its tools',
  model_ladder: 'Choosing the model',
  model: 'Checking the model files',
  engine: 'Preparing the model engine',
  model_server: 'Loading the model',
  image: 'Preparing the agent',
  restoring: 'Restoring your chats',
  kept_results: 'Reading the kept results',
  agent: 'Starting the agent',
} as const;

/**
 * A step in words. A step a newer daemon names that this page has no words for is shown as the daemon wrote it, rather than
 * hidden: the person is told something is happening, in the daemon's words.
 */
export function phaseWords(phase: string): string {
  return Object.hasOwn(PHASE_WORDS, phase) ? PHASE_WORDS[phase as keyof typeof PHASE_WORDS] : phase;
}

/**
 * The block for `step`, or for a start that has reported no step yet: an agent's row with the member in bold and its
 * phase after it as text, a bar of an unknown length and the line that the message is held. It is no live region of its
 * own: it is a row added to the thread's log, announced like any other row in it, and a region of its own that is
 * replaced at each step would not be announced as a change.
 */
export function startingBlock(doc: Document, step?: LaunchStep): HTMLElement {
  const avatar = el(doc, 'div', 'c-msg__avatar c-msg__avatar--agent');
  avatar.setAttribute('aria-hidden', 'true');
  avatar.append(icon(doc, 'robot'));

  const start = el(doc, 'div', 'c-start');
  start.append(el(doc, 'div', 'c-typing__activity', STARTING));
  if (step !== undefined) {
    const line = el(doc, 'div', 'c-start__step');
    line.append(el(doc, 'b', '', step.member), ` \u{b7} ${phaseWords(step.phase)}`);
    start.append(line);
  }
  const bar = el(doc, 'div', 'c-prep__bar');
  bar.setAttribute('aria-hidden', 'true');
  bar.append(el(doc, 'span', 'c-prep__fill'));
  start.append(bar, el(doc, 'p', 'c-start__hint', HINT));

  const body = el(doc, 'div', 'c-msg__body');
  body.append(start);
  const row = el(doc, 'div', 'c-msg c-msg--agent c-msg--typing');
  row.append(avatar, body);
  return row;
}
