// TEST-ONLY IMAGE — never shipped (see ../Dockerfile). The scripted twin of Chat's image (docs/plans/chat.md; part 3 tasks,
// T20; R78, R174): what stands in for the two things Chat's answering loop uses that cost something, the language model and
// the web search. The loop (images/chat/src/answer.ts), the store and the API are Chat's own; only these two are replaced, by
// a script that is the same each time. This file is that script and nothing else, so it is pure: it reads no clock and draws
// no chance (a test reads this source for `Date`, `Math.random`, `randomUUID`, `setTimeout` and `performance`), and the one
// thing that takes time, the slow reply's wait, is given to it (`Wait`; twin.ts's `pause` is the real one).
//
// The script follows the last user message of the request it is sent, by whole words, in any case, and the first of these
// that the message holds is the answer it gets:
//   fail   a search that fails: the model asks for one, the search is refused, and the model says it failed;
//   search a search that finds two pages: the model asks for it, and answers citing the two pages as [1] and [2];
//   slow   a reply that takes a minute, in which its first piece is already written and which a stop ends: the stage
//          suite's flow for the stop button;
//   (none) a plain answer, `a b c`: any prompt that holds none of the three words, which is every prompt it does not know.
// A prompt of the person's own is never echoed back: the answers are fixed words, so that a page's expected text is a
// constant. The model's first reply to a search or fail prompt is a call and no words, as the loop saves a round's words as a
// part of the message, and the answer's words come after the result.
//
// Loads under `node --experimental-strip-types`: no enum, no parameter property.

import type { AgentContext } from '../../../src/agent-sdk/index.js';
import type { AgentLog } from '../../../src/agent-sdk/log.js';
import type { StreamedChat } from '../../../src/agent-sdk/stream-chat.js';
import type { ChatRequest, ToolCall, ToolDefinition } from '../../../src/shared/protocol.js';
import type { TurnTools } from '../../../src/agent-sdk/tools.js';
import { READ_TOOL, SEARCH_TOOL, searchFailed } from '../../chat/src/answer.js';

/** The prompts' kinds, in the order the first that a prompt holds wins. */
export type Kind = 'fail' | 'search' | 'slow' | 'plain';

/** How long a slow reply waits between its first piece and the rest: a minute, long enough that a person's stop is what ends it. */
export const SLOW_WAIT_MS = 60_000;
/** How many requests the script keeps for `requests()`: the last of them. */
export const MAX_RECORDED = 64;

/**
 * Waits `ms` milliseconds or until `signal` aborts: true when the time has passed, false when the signal ended the wait (or
 * had already). The script is given it, as it reads no clock.
 */
export type Wait = (ms: number, signal: AbortSignal) => Promise<boolean>;

/** What the script is given: the wait, and the agent's log, to which each request it is sent is told. */
export interface ScriptProps {
  readonly wait: Wait;
  readonly log: AgentLog;
}

/**
 * Whose delivery a request belongs to, as the log line of the request names it so that the lines of two chats can be told
 * apart: the id of the conversation the delivery's message started, and the application's id of the chat it is in, or null
 * for a message with none. Ids only: never a word of anything a person wrote, and not the person.
 */
export interface Source {
  readonly conversation: string;
  readonly chat: string | null;
}

/** The scripted model and tools, and the record of what the model was sent. */
export interface Script {
  /** A model as the SDK's `context.streamChat` is, for the delivery `source` names: told the text as it is written, stopped by `signal`. */
  chatFor(source: Source): AgentContext['streamChat'];
  /** The scripted search and read, in the forms of the Tavily module's tools. */
  readonly tools: TurnTools;
  /** A copy of each request the model was sent, the last `MAX_RECORDED` of them, oldest first. */
  requests(): ChatRequest[];
}

// ---- the words ---------------------------------------------------------------------------------------------------------

const PLAIN_PIECES = ['a', ' b', ' c'] as const;
const SEARCHED_PIECES = ['Alpha comes first [1]', ' and beta comes second [2].'] as const;
const FAILED_PIECES = ['The search failed, so nothing from the web can be cited.'] as const;
const CALL_ID = 'scripted-call';
const SEARCH_QUERY = 'scripted search';
const FAILING_QUERY = 'scripted search that fails';
const PAGES = [
  { title: 'Scripted source one', url: 'https://one.example/scripted-one', content: 'Alpha comes first.' },
  { title: 'Scripted source two', url: 'https://two.example/scripted-two', content: 'Beta comes second.' },
] as const;
const REFUSED = JSON.stringify({ error: 'module_unavailable' });
const INVALID = JSON.stringify({ error: 'invalid_arguments' });
const UNKNOWN = JSON.stringify({ error: 'unknown_tool' });
const NOT_SCRIPTED = 'not one of the scripted pages';

// ---- which prompt gets which answer -----------------------------------------------------------------------------------

// The word `fail`, whole and in any case: "this should fail" and "FAIL" hold it; "failure" and "unfailing" do not.
// https://regex101.com/?flavor=javascript&regex=%5Cbfail%5Cb&flags=iu&testString=this%20should%20fail%0AFAIL%0Afailure%0Aunfailing
const FAIL_WORD = /\bfail\b/iu;
// The word `search`, whole and in any case: "search for it" and "SEARCH" hold it; "research" and "searching" do not.
// https://regex101.com/?flavor=javascript&regex=%5Cbsearch%5Cb&flags=iu&testString=search%20for%20it%0ASEARCH%0Aresearch%0Asearching
const SEARCH_WORD = /\bsearch\b/iu;
// The word `slow`, whole and in any case: "a slow one" and "SLOW" hold it; "slowly" and "slower" do not.
// https://regex101.com/?flavor=javascript&regex=%5Cbslow%5Cb&flags=iu&testString=a%20slow%20one%0ASLOW%0Aslowly%0Aslower
const SLOW_WORD = /\bslow\b/iu;

/** The kind of answer a prompt gets: the first of fail, search and slow that its words hold, else plain. */
export function kindOf(text: string): Kind {
  if (FAIL_WORD.test(text)) return 'fail';
  if (SEARCH_WORD.test(text)) return 'search';
  if (SLOW_WORD.test(text)) return 'slow';
  return 'plain';
}

// ---- the model ---------------------------------------------------------------------------------------------------------

/** The model's answer that is only its words. */
const wordsOf = (text: string): StreamedChat => ({ ok: true, text, toolCalls: [], finishReason: 'stop' });

/** The model's answer that is a call and no words. */
const callOf = (query: string): StreamedChat => {
  const call: ToolCall = { id: CALL_ID, name: SEARCH_TOOL, arguments: { query } };
  return { ok: true, text: '', toolCalls: [call], finishReason: 'tool_calls' };
};

/** The model's answer when it was stopped: what it had written, as a plain answer, and `stopped`. */
const stoppedAt = (text: string): StreamedChat => ({ ok: true, text, toolCalls: [], stopped: true });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** What a tool result the loop sent back says: the search found its pages, or failed (R259). Throws on anything else. */
function outcomeOf(content: string): 'found' | 'refused' {
  if (content === searchFailed('module_unavailable')) return 'refused';
  const parsed: unknown = (() => {
    try {
      const value: unknown = JSON.parse(content);
      return value;
    } catch (error) {
      throw new Error('the scripted model was sent a tool result that is not JSON', { cause: error });
    }
  })();
  if (isRecord(parsed) && typeof parsed['error'] === 'string') return 'refused';
  if (isRecord(parsed) && Array.isArray(parsed['results']) && parsed['results'].length === PAGES.length) return 'found';
  throw new Error('the scripted model was sent a tool result that is neither a refusal nor the two scripted pages');
}

/** The user message the answer follows: the last of the request's. Throws when it holds none. */
function promptOf(request: ChatRequest): string {
  const prompt = request.messages.findLast((message) => message.role === 'user');
  if (prompt === undefined) throw new Error('the scripted model was sent no user message');
  return prompt.content;
}

/** The answer to a request whose last message is a tool result: the words that follow the search, by the prompt's kind. */
function afterResult(kind: Kind, content: string): readonly string[] {
  if (kind === 'plain' || kind === 'slow')
    throw new Error('the scripted model was sent a tool result for a prompt that makes no call');
  const outcome = outcomeOf(content);
  if (kind === 'search') {
    if (outcome === 'refused')
      throw new Error('the scripted model was sent a refusal where the search should have found two pages');
    return SEARCHED_PIECES;
  }
  if (outcome === 'found')
    throw new Error('the scripted model was sent two pages where the search should have been refused');
  return FAILED_PIECES;
}

/** Tells each piece of the words as it is written, and answers them whole. */
function told(pieces: readonly string[], onText: (text: string) => void): StreamedChat {
  pieces.forEach((piece) => {
    onText(piece);
  });
  return wordsOf(pieces.join(''));
}

/** The slow reply: its first piece at once, then the wait that a stop ends, then the rest. */
async function slowly(wait: Wait, onText: (text: string) => void, signal: AbortSignal): Promise<StreamedChat> {
  if (signal.aborted) return stoppedAt('');
  const [first, ...rest] = PLAIN_PIECES;
  onText(first);
  if (!(await wait(SLOW_WAIT_MS, signal))) return stoppedAt(first);
  rest.forEach((piece) => {
    onText(piece);
  });
  return wordsOf(PLAIN_PIECES.join(''));
}

/**
 * The fields of the log line a request is told in: its number, whose it is, how many messages, their roles and whether tools
 * were offered; no word of any message.
 */
function lineOf(request: ChatRequest, number: number, source: Source): Record<string, unknown> {
  return {
    request: number,
    conversation: source.conversation,
    chat: source.chat,
    messages: request.messages.length,
    roles: request.messages.map((message) => message.role).join(','),
    tools: request.tools !== undefined && request.tools.length > 0,
  };
}

// ---- the tools ---------------------------------------------------------------------------------------------------------

/** The longest part of a query the search tells back, in characters: its result is held to the 8 KiB one result may be. */
const QUERY_ECHO_CHARS = 200;
/** One result's most, in bytes: the SDK's bound on a tool result (src/agent-sdk/tools.ts). */
const RESULT_BYTES = 8_192;
/** The most addresses one read takes, as the Tavily module's extract has it. */
const MOST_URLS = 5;

/** The tools as the model is offered them: the Tavily module's search and extract, by the names Chat's loop calls them. */
const DEFINITIONS: readonly ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: SEARCH_TOOL,
      description:
        'Scripted search: two fixed pages, whatever is asked. The query "scripted search that fails" is refused.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to search for' },
          max_results: { type: 'integer', minimum: 1, description: 'How many results, at most (5 by default)' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: READ_TOOL,
      description: 'Scripted read: the text of the two fixed pages by their addresses; any other address is not read.',
      parameters: {
        type: 'object',
        properties: {
          urls: {
            type: 'array',
            minItems: 1,
            maxItems: MOST_URLS,
            items: { type: 'string' },
            description: 'The addresses of the pages to read: 1 to 5, each starting with http:// or https://',
          },
        },
        required: ['urls'],
      },
    },
  },
];

/** A result as the tool message carries it, or the invalid-arguments refusal when it would be over the bound. */
const bounded = (result: unknown): string => {
  const json = JSON.stringify(result);
  return Buffer.byteLength(json, 'utf8') > RESULT_BYTES ? INVALID : json;
};

/** The scripted search: refused for the failing query, else the two pages. Arguments that are not a query are invalid. */
function search(args: Readonly<Record<string, unknown>>): string {
  const { query, max_results: most } = args;
  const mostIsValid = most === undefined || (typeof most === 'number' && Number.isInteger(most) && most >= 1);
  if (typeof query !== 'string' || !mostIsValid) return INVALID;
  if (query === FAILING_QUERY) return REFUSED;
  return bounded({ query: Array.from(query).slice(0, QUERY_ECHO_CHARS).join(''), results: PAGES });
}

/** The scripted read: the text of each asked address that is a scripted page, and the others failed, each address as asked. */
function read(args: Readonly<Record<string, unknown>>): string {
  const { urls } = args;
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > MOST_URLS) return INVALID;
  if (!urls.every((url): url is string => typeof url === 'string')) return INVALID;
  const page = (url: string): (typeof PAGES)[number] | undefined => PAGES.find((candidate) => candidate.url === url);
  return bounded({
    pages: urls.flatMap((url) => {
      const found = page(url);
      return found === undefined ? [] : [{ url, text: found.content }];
    }),
    failed: urls.filter((url) => page(url) === undefined).map((url) => ({ url, reason: NOT_SCRIPTED })),
  });
}

// ---- the script --------------------------------------------------------------------------------------------------------

/** The scripted model and tools, with the record of the requests the model was sent. */
export function script(props: ScriptProps): Script {
  const recorded: ChatRequest[] = [];
  let sent = 0;

  const chatFor =
    (source: Source): AgentContext['streamChat'] =>
    async (request, onText, signal) => {
      sent += 1;
      recorded.push(structuredClone(request));
      if (recorded.length > MAX_RECORDED) recorded.shift();
      props.log.info('twin.request', lineOf(request, sent, source));
      const kind = kindOf(promptOf(request));
      const tail = request.messages.at(-1);
      if (tail?.role === 'tool') return told(afterResult(kind, tail.content), onText);
      if (tail?.role !== 'user')
        throw new Error('the scripted model was sent a request that ends in neither a user message nor a tool result');
      if (kind === 'search') return callOf(SEARCH_QUERY);
      if (kind === 'fail') return callOf(FAILING_QUERY);
      if (kind === 'slow') return slowly(props.wait, onText, signal);
      return told(PLAIN_PIECES, onText);
    };

  const tools: TurnTools = {
    definitions: DEFINITIONS,
    run: (call) => {
      if (call.name === SEARCH_TOOL) return Promise.resolve(search(call.arguments));
      if (call.name === READ_TOOL) return Promise.resolve(read(call.arguments));
      return Promise.resolve(UNKNOWN);
    },
  };

  return { chatFor, tools, requests: () => structuredClone(recorded) };
}
