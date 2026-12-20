// The words of the step line under "Starting Chat" (docs/plans/chat.md, Part 3; T23 fix rounds 1 and 2): the daemon names each
// step of bringing an agent online by an id of its own (`container_runtime`, `model_server`, `image`), and the page says it in
// words. The page may not import the daemon's type, so this file holds the two together at compile time: `SAME_IDS` is `true`
// only when the table's ids and the daemon's `OnlinePhase` are the same set, and `npm run typecheck` fails on an id either
// has that the other lacks. A step the table does not know is shown as the daemon wrote it. On the apps' fake DOM in its
// strict window.

import { describe, expect, it } from 'vitest';

import { PHASE_WORDS, phaseWords, startingBlock } from '../../modules/app_chat/src/starting.js';
import type { OnlinePhase } from '../../src/shared/protocol.js';
import { asFake, strictWindow } from '../fixtures/apps/app-dom.js';

const doc = strictWindow().document.asDocument();

// A sentence that starts with a capital: accepts "Loading the model"; rejects "loading the model" and "_x".
// Tester: https://regex101.com/?flavor=javascript&regex=%5E%5BA-Z%5D&testString=Loading%20the%20model%0Aloading%20the%20model%0A_x
const STARTS_WITH_A_CAPITAL = /^[A-Z]/;

/** `true` when `A` and `B` are the same set of names, and an error to the compiler when they are not. */
type SameSet<A extends string, B extends string> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

/** The table's ids against the daemon's: a missing id, and an id the daemon cannot send, are each a type error here. */
const SAME_IDS: SameSet<keyof typeof PHASE_WORDS, OnlinePhase> = true;

describe('the words of a step of the start', () => {
  it('has words for each id of the daemon’s OnlinePhase, and none for an id the daemon cannot send (held by the compiler)', () => {
    // The table has ids (a table with none would be the same set as a type with none), and the compiler has held them equal.
    expect(Object.keys(PHASE_WORDS).length > 0 && SAME_IDS).toBe(true);
  });

  it('is words, not the daemon’s id: no underscore, a capital first, and each different from every other', () => {
    const words: string[] = Object.values(PHASE_WORDS);
    expect(words.filter((each) => each.includes('_') || !STARTS_WITH_A_CAPITAL.test(each))).toEqual([]);
    expect(new Set(words).size).toBe(words.length);
    expect(Object.entries(PHASE_WORDS).filter(([id, each]) => each === id)).toEqual([]);
  });

  it('is what the step line says for each id, after the member and a dot', () => {
    const lines = Object.keys(PHASE_WORDS).map((phase) => {
      const line = asFake(startingBlock(doc, { member: 'chat', phase })).byClass('c-start__step')[0];
      return [phase, line?.textContent];
    });
    expect(lines).toEqual(Object.entries(PHASE_WORDS).map(([phase, words]) => [phase, `chat \u{b7} ${words}`]));
  });

  it('shows a step it has no words for as the daemon wrote it, and an inherited name is no id', () => {
    expect(phaseWords('pulling the model')).toBe('pulling the model');
    expect(phaseWords('constructor')).toBe('constructor');
    expect(phaseWords('toString')).toBe('toString');
  });
});
