// The addresses a chat's answer may link or read (docs/plans/chat.md 6.5; part 3 tasks, T9; R101, R137): what the person wrote
// in this chat, the cited sources of its saved messages, and each result of this message's searches. An address that only
// stands in the text of a page, which anyone could have planted there, is not among them. Addresses are compared as parsed
// by `keptUrl` (types.ts), without the fragment, so two spellings of one address are one.
//
// Loads under `node --experimental-strip-types`: no enum, no parameter property.

import { addressKey } from './sources.js';
import type { Source } from './types.js';

/** The longest address read out of what a person wrote: no page link is longer, and a token longer than this is no one's address. */
const MAX_WRITTEN_ADDRESS = 2_048;

/** How many marks of a sentence may stand after an address written in running text: "see https://a.example/x." ends with one. */
const MAX_TRAILING_MARKS = 8;

// An address as written in running text: "see https://a.example/x, then" holds "https://a.example/x,". The scheme is read in any case, and
// the address ends at a space, an angle bracket, a double quote or a backtick.
// https://regex101.com/?flavor=javascript&regex=https%3F%3A%5C%2F%5C%2F%5B%5E%5Cs%3C%3E%22%60%5D%2B&flags=gi&testString=see%20HTTPS%3A%2F%2Fa.example%2Fx%2C%20then
const WRITTEN_ADDRESS = /https?:\/\/[^\s<>"`]+/gi;

/** The marks that end a sentence or close a bracket round an address, and are no part of it unless the address ends with them. */
const TRAILING_MARKS = new Set(Array.from('.,;:!?\'*_~)]}>"'));

/** `token` as it stands, and with each of its last marks taken off in turn, up to `MAX_TRAILING_MARKS` of them. */
function candidates(token: string): string[] {
  const chars = Array.from(token);
  const marks = chars.length - chars.findLastIndex((char) => !TRAILING_MARKS.has(char)) - 1;
  return Array.from({ length: Math.min(marks, MAX_TRAILING_MARKS) + 1 }, (_, cut) =>
    chars.slice(0, chars.length - cut).join(''),
  );
}

/**
 * The addresses a chat's answer may link or read (R101): those the person wrote, the cited sources of the messages already saved, and
 * each result of this message's searches. A page's `returned_as` and the addresses inside a page's text are data, never offered (R137).
 */
export class Offered {
  readonly #keys = new Set<string>();

  /** Offers `address`: ignored when `keptUrl` says it is no address (not http or https, not parseable). */
  add(address: string): void {
    const key = addressKey(address);
    if (key !== undefined) this.#keys.add(key);
  }

  /** Offers the address each of `sources` was numbered with: the cited sources of a saved message, or the results of this message's searches. */
  addSources(sources: Iterable<Source>): void {
    [...sources].forEach((source) => {
      this.add(source.url);
    });
  }

  /**
   * Offers each http or https address in `text`, which the person wrote: whole, and with up to `MAX_TRAILING_MARKS` marks of a sentence
   * taken off its end. A token longer than 2,048 characters is no address anyone wrote, and a bare name (`a.example/page`) is none.
   */
  addWritten(text: string): void {
    [...text.matchAll(WRITTEN_ADDRESS)]
      .map((found) => found[0])
      .filter((token) => token.length <= MAX_WRITTEN_ADDRESS)
      .flatMap(candidates)
      .forEach((candidate) => {
        this.add(candidate);
      });
  }

  /**
   * `address` as it was offered, when it was: its kept form without the fragment (`keptUrl`'s, the form `addressKey` gives), else
   * undefined. This is what the reading tool is sent (T18), never what the model wrote: `ok` says yes to spellings that are not the
   * address they are read as (a line feed inside the host, a tab at the end, `https:host/path` with no slashes).
   */
  address(address: string): string | undefined {
    const key = addressKey(address);
    return key !== undefined && this.#keys.has(key) ? key : undefined;
  }

  /** Whether `address` was offered: its parsed form without the fragment is among those held. */
  ok(address: string): boolean {
    return this.address(address) !== undefined;
  }
}
