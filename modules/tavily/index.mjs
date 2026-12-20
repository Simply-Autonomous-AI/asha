// Tavily web search and page reading, a ToolModule (docs/plans/archive/extension-modules.md R24; docs/architecture/modules-tavily.md;
// docs/plans/chat.md R31). Plain JavaScript with no dependency (R23, R37): Node's fetch, which the module base sends
// through the egress proxy (NODE_USE_ENV_PROXY=1, R6 (b)). Two tools, both at Tavily's basic depth, each asking for its
// credit usage so the harness can settle its meter (R18b).
//
// `search`. Facts read 2026-10-01 from docs.tavily.com/documentation/api-reference/endpoint/search: POST
// https://api.tavily.com/search, `Authorization: Bearer <key>`, `search_depth` (default "basic"), `max_results`
// (default 10), `include_usage` (default false) adding `usage` with the request's credits.
//
// `extract`. Facts read 2026-12-16 from docs.tavily.com/documentation/api-reference/endpoint/extract and
// docs.tavily.com/documentation/api-credits (a page written by others: only its facts are used): POST
// https://api.tavily.com/extract, the same bearer header, a body of `urls` (1 to 20; this tool sends at most 5),
// `extract_depth` ("basic" by default; basic is 1 credit to every 5 successful extractions, a failed one is never
// charged), `include_usage` (default false; "the value may be 0 until 5 successful extractions"). The answer, HTTP 200,
// holds `results` ({url, raw_content}) and `failed_results` ({url, error}) in an order Tavily does not promise, either
// of them possibly empty; HTTP 400 with the same `failed_results` under `detail` is every address refused. Nothing says
// how long a page may be, how a read of fewer than 5 pages is rounded, or what address a page that was reached through
// a redirect is given.
//
// The cost of a read, in `units` (a credit each): 1 for a read that returned at least one page, or Tavily's own figure
// when that is higher, and nothing for a read that returned none. The documentation does not say how fewer than 5 pages
// are rounded, and a person's spending limit must never be counted too low, so the whole credit is counted, which is
// what Tavily may charge. A page that fails is never charged.
//
// The addresses are checked here before any request, because Tavily, not this machine, fetches the page: an address it
// could be told to fetch inside someone's network is refused. The check reads the address as the WHATWG URL parser
// writes it (the parser turns 2130706433, 0x7f.1 and 0177.0.0.1 into 127.0.0.1) and sends that spelling, so what was
// checked is what is sent. A name that resolves to a private address cannot be seen here: this module has no DNS, and
// a page that redirects to a private address is followed by Tavily, out of this module's sight.
//
// The whole result of either tool fits the 8,192 bytes of JSON the daemon lets a tool result carry (src/daemon/modules/
// cut.ts), whatever Tavily answers, so the daemon's own cut never applies: the daemon cuts an object that holds a list
// to the start of its JSON, which cannot be read as one. By construction: `extract` answers for the addresses that
// were asked, each once and under the spelling it was asked in (at most 5 of at most 1,000 bytes), in words of its own,
// naming the address a page came under (`returned_as`, at most 200 bytes, and only one this tool could be asked to
// read) where a page was given to an address it came under another of, and only counts the entries Tavily gave for
// no asked address; `search` shortens titles and leaves out a result whose address cannot fit. The texts share the
// room that is left evenly, a short text's unused share going to the others, and a cut text ends with a marker. A
// `search` answer that fits is Tavily's, unchanged. A last check refuses an answer over the bound rather than give it.

const SEARCH_ENDPOINT = 'https://api.tavily.com/search';
const EXTRACT_ENDPOINT = 'https://api.tavily.com/extract';
/** Bound on Tavily's answer: inside the tool's 30 s, so the module answers before the harness's bound. */
const REQUEST_MS = 25_000;

const timedOut = (error) => error?.name === 'TimeoutError';
/** What an exception is called in an answer: its class name, a plain word. Never its message, which may hold a secret:
 * Node's own error for a header value with a control character in it holds the value. */
const kindOf = (error) =>
  typeof error?.name === 'string' && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Error';
const timeoutFailure = () => ({
  ok: false,
  reason: 'timeout',
  detail: `Tavily did not answer within ${REQUEST_MS} ms`,
});

/** One POST to Tavily: `{response}` once it answered, else `{failure}`, the tool's answer. The key is only in the header. */
async function send(endpoint, payload, context) {
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${context.secrets.TAVILY_API_KEY}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    return { response };
  } catch (error) {
    return {
      failure: timedOut(error)
        ? timeoutFailure()
        : { ok: false, reason: 'module_unavailable', detail: `Tavily could not be reached (${kindOf(error)})` },
    };
  }
}

/** The failure for an answer that is not a 2xx: its status and nothing of its body. */
const statusFailure = (response) => ({
  ok: false,
  reason: 'module_unavailable',
  detail: `Tavily answered HTTP ${response.status}`,
});

/** An answer's JSON: `{body}`, else `{failure}`: a timeout while the body is read is a timeout, as one before it is. */
async function readJson(response) {
  try {
    return { body: await response.json() };
  } catch (error) {
    if (timedOut(error)) return { failure: timeoutFailure() };
    const detail =
      error instanceof SyntaxError
        ? "Tavily's answer is not JSON"
        : `Tavily's answer could not be read (${kindOf(error)})`;
    return { failure: { ok: false, reason: 'module_unavailable', detail } };
  }
}

/** The failure for a 200 that is not the documented object: a protocol break, not an answer with nothing in it. */
const NOT_DOCUMENTED = Object.freeze({
  ok: false,
  reason: 'module_unavailable',
  detail: "Tavily's answer is not the documented object",
});

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

// --- the bound on a tool's answer ---

/** The most JSON bytes the whole result may take: the daemon's bound for a tool result (src/daemon/modules/cut.ts). */
const RESULT_BYTES = 8192;

/** The UTF-8 bytes of a value's JSON, as the daemon counts a tool result. */
const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** The JSON bytes of `text` as a JSON string holds it, the quotes left out. */
const jsonBytes = (text) => Buffer.byteLength(JSON.stringify(text), 'utf8') - 2;

/** The marker a cut text ends with, naming the UTF-8 bytes left out (the form src/daemon/modules/cut.ts uses). */
const marker = (bytes) => ` [${bytes} bytes cut]`;

/** The room a cut text's marker may need at its longest, a text of 4 GiB. */
const MARKER_ROOM = marker(2 ** 32).length;

/** `text` as it fits `allowed` JSON bytes: whole, or its start cut at a whole character with the marker, the marker's
 * bytes counted. The marker is made room for at its longest, so the room is never passed. */
function fit(text, allowed) {
  if (jsonBytes(text) <= allowed) return text;
  const room = allowed - marker(Buffer.byteLength(text, 'utf8')).length;
  let used = 0;
  let end = 0;
  for (const point of text) {
    used += jsonBytes(point);
    if (used > room) break;
    end += point.length;
  }
  return `${text.slice(0, end)}${marker(Buffer.byteLength(text.slice(end), 'utf8'))}`;
}

/** What each of `sizes` may take of `room`: an equal share, a size under it taking only itself and leaving the rest to the others. */
function shares(room, sizes) {
  const allowed = new Array(sizes.length).fill(0);
  const smallestFirst = sizes.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b]);
  let left = room;
  smallestFirst.forEach((i, rank) => {
    const share = Math.floor(left / (sizes.length - rank));
    allowed[i] = Math.min(sizes[i], share);
    left -= allowed[i];
  });
  return allowed;
}

/** The end of every answer: the answer, or, should its result pass the bound, a failure, never a result over it. */
function within(answer) {
  if (bytesOf(answer.result) <= RESULT_BYTES) return answer;
  return {
    ok: false,
    reason: 'module_unavailable',
    detail: `The answer could not be held to ${RESULT_BYTES} bytes`,
  };
}

/** What reaches the model from each result: its title, URL and content, never raw_content (a whole page). */
function result(r) {
  return { title: String(r?.title ?? ''), url: String(r?.url ?? ''), content: String(r?.content ?? '') };
}

/** The most JSON bytes the query an answer echoes, and a title, may take when the answer has to be cut. */
const MAX_QUERY_BYTES = 400;
const MAX_TITLE_BYTES = 300;

/**
 * The answer of `search`: as Tavily gave it, byte for byte, when its JSON fits RESULT_BYTES. Else every title is cut to
 * MAX_TITLE_BYTES, and each result in turn is kept if its title and address, with room for a marker of its content and
 * of those kept before it, fit what is left: one that does not is left out by itself and the ones after it are still
 * tried, and `results_left_out` says how many were left out. The contents of those kept are shortened to an even share of
 * the room the rest leaves, each cut ending with the marker.
 */
function searchAnswer(query, results) {
  const whole = { query, results };
  if (bytesOf(whole) <= RESULT_BYTES) return whole;
  const shownQuery = fit(query, MAX_QUERY_BYTES);
  const titled = results.map((r) => ({ ...r, title: fit(r.title, MAX_TITLE_BYTES) }));
  const bare = (list, leftOut) => ({
    query: shownQuery,
    results: list.map((r) => ({ ...r, content: '' })),
    ...(leftOut > 0 ? { results_left_out: leftOut } : {}),
  });
  const kept = [];
  for (const candidate of titled) {
    const next = [...kept, candidate];
    // At most this many are left out whichever of the ones after it are kept, so the bound holds for any of them.
    const atMost = bare(next, titled.length - next.length);
    if (bytesOf(atMost) + next.length * MARKER_ROOM <= RESULT_BYTES) kept.push(candidate);
  }
  const skeleton = bare(kept, titled.length - kept.length);
  const allowed = shares(
    RESULT_BYTES - bytesOf(skeleton),
    kept.map((r) => jsonBytes(r.content)),
  );
  return { ...skeleton, results: kept.map((r, i) => ({ ...r, content: fit(r.content, allowed[i]) })) };
}

async function search(args, context) {
  const sent = await send(
    SEARCH_ENDPOINT,
    { query: args.query, search_depth: 'basic', max_results: args.max_results ?? 5, include_usage: true },
    context,
  );
  if (sent.failure !== undefined) return sent.failure;
  if (!sent.response.ok) return statusFailure(sent.response);
  const read = await readJson(sent.response);
  if (read.failure !== undefined) return read.failure;
  const { body } = read;
  if (!isObject(body) || !Array.isArray(body.results)) return NOT_DOCUMENTED;
  const credits = body.usage?.credits;
  return within({
    ok: true,
    result: searchAnswer(String(body.query ?? args.query), body.results.map(result)),
    ...(typeof credits === 'number' ? { usage: { units: credits } } : {}),
  });
}

// --- extract: the addresses ---

/** The most pages one call reads, and the most JSON bytes one address may take: five of them, the pages' own JSON and
 * the rest still leave the texts room inside RESULT_BYTES. */
const MAX_URLS = 5;
const MAX_ADDRESS_BYTES = 1000;
/** The IPv4 blocks no page is read from, as [first address, prefix length]: this network, private use, shared address
 * space, loopback, link-local, the IETF protocol and documentation blocks, benchmarking, multicast, and the reserved
 * block with the broadcast address. The same table as REFUSED_RANGES of the egress proxy (src/egress-proxy/proxy.ts),
 * which a module cannot import: a test holds the two to each other at every edge. */
const V4_BLOCKS = [
  [[0, 0, 0, 0], 8],
  [[10, 0, 0, 0], 8],
  [[100, 64, 0, 0], 10],
  [[127, 0, 0, 0], 8],
  [[169, 254, 0, 0], 16],
  [[172, 16, 0, 0], 12],
  [[192, 0, 0, 0], 24],
  [[192, 0, 2, 0], 24],
  [[192, 168, 0, 0], 16],
  [[198, 18, 0, 0], 15],
  [[198, 51, 100, 0], 24],
  [[203, 0, 113, 0], 24],
  [[224, 0, 0, 0], 4],
  [[240, 0, 0, 0], 4],
];
/** Names for a private network, which no public name ends in: RFC 6761, 6762 and 8375 (`localhost`, `local`,
 * `home.arpa`), ICANN's 2024 reservation (`internal`), and the names routers, hosts files and companies use for their
 * own (`localdomain`, `lan`, `corp`, `home`, `intranet`, `private`), none of them a delegated top-level name. Other
 * private names cannot be seen without DNS and are not covered. */
const PRIVATE_SUFFIXES = [
  'localhost',
  'local',
  'localdomain',
  'internal',
  'home.arpa',
  'lan',
  'corp',
  'home',
  'intranet',
  'private',
];

const v4Number = (octets) => octets.reduce((n, octet) => n * 256 + octet, 0);

/** Why an IPv4 address (four numbers) is not one to read, or null. */
function v4Problem(octets) {
  const n = v4Number(octets);
  const blocked = V4_BLOCKS.some(
    ([first, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(v4Number(first) / 2 ** (32 - bits)),
  );
  return blocked ? 'is a private, loopback, link-local or unspecified address' : null;
}

/** The eight 16-bit groups of an IPv6 address as the URL parser writes it (hex groups, one `::` at most). */
function v6Groups(text) {
  const [head, tail] = text.split('::');
  const part = (side) => (side === undefined || side === '' ? [] : side.split(':').map((hex) => parseInt(hex, 16)));
  const first = part(head);
  const last = part(tail);
  return [...first, ...new Array(8 - first.length - last.length).fill(0), ...last];
}

/** The IPv4 address an IPv6 one carries, or null: `::ffff:a.b.c.d`, NAT64 `64:ff9b::a.b.c.d`, 6to4 `2002:a.b.c.d::`.
 * The deprecated IPv4-compatible `::a.b.c.d` is no address to read anything from: it is outside 2000::/3 and refused. */
function embeddedV4(g) {
  const low = [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255];
  if (g.slice(0, 5).every((group) => group === 0) && g[5] === 0xffff) return low;
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((group) => group === 0)) return low;
  if (g[0] === 0x2002) return [g[1] >> 8, g[1] & 255, g[2] >> 8, g[2] & 255];
  return null;
}

/** Why an IPv6 address (the parser's `[...]` host) is not one to read, or null: one carrying an IPv4 address by that
 * address's rule, else only global unicast (2000::/3), less Teredo (2001::/32) and the documentation blocks
 * (2001:db8::/32 and 3fff::/20). */
function v6Problem(host) {
  const g = v6Groups(host.slice(1, -1));
  const v4 = embeddedV4(g);
  if (v4 !== null) return v4Problem(v4);
  const documentation = (g[0] === 0x2001 && g[1] === 0xdb8) || (g[0] === 0x3fff && g[1] < 0x1000);
  const global = (g[0] & 0xe000) === 0x2000 && !(g[0] === 0x2001 && g[1] === 0) && !documentation;
  return global ? null : 'is a private, loopback, link-local or unspecified address';
}

/** Whether four numbers in a row in a name, apart by dots or dashes, are a refused IPv4 address: `169.254.169.254.nip.io`,
 * `10-0-0-5.sslip.io`, names a wildcard DNS service answers with the address they spell. */
function spellsPrivateV4(name) {
  const parts = name.split(/[.-]/);
  for (let at = 0; at + 4 <= parts.length; at += 1) {
    const four = parts.slice(at, at + 4);
    if (four.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255) && v4Problem(four.map(Number)) !== null)
      return true;
  }
  return false;
}

/** Why a host (as the URL parser writes it) is not one to read, or null. */
function hostProblem(host) {
  if (host.startsWith('[')) return v6Problem(host);
  // One trailing dot is the root (`example.com.`). An empty label anywhere else is no host name, and the parser leaves
  // one as a name whatever the labels around it spell (`127.0.0.1..`), so it is refused before any rule reads the labels.
  const name = host.endsWith('.') ? host.slice(0, -1) : host;
  if (name.split('.').includes('')) return 'has an empty label in its host name';
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return v4Problem(host.split('.').map(Number));
  if (PRIVATE_SUFFIXES.some((suffix) => name === suffix || name.endsWith(`.${suffix}`)))
    return 'is a name for a private network';
  if (spellsPrivateV4(name)) return 'is a name that spells a private address';
  return name.includes('.') ? null : 'is a bare host name';
}

/**
 * `{url}` (the parsed address) for an address of the kind this tool may be asked to read: an http or https one with no
 * user name or password, and a host that is not refused; else `{problem}`. The length is `checkAddress`'s alone.
 */
function readable(raw) {
  if (typeof raw !== 'string') return { problem: 'is not a string' };
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { problem: 'is not a web address' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { problem: 'is not an http or https address' };
  // The authority is read from the text as well as from the parsed parts, so an `@` with nothing before it is refused too.
  if (url.username !== '' || url.password !== '' || /^[^:]+:[/\\]{2}[^/\\?#]*@/.test(raw.trim()))
    return { problem: 'has a user name or password' };
  const problem = hostProblem(url.hostname);
  return problem === null ? { url } : { problem };
}

/** `{href}` for an address that may be read (as the URL parser writes it), else `{problem}`. */
function checkAddress(raw) {
  const checked = readable(raw);
  if (checked.problem !== undefined) return checked;
  if (jsonBytes(checked.url.href) > MAX_ADDRESS_BYTES) return { problem: `is longer than ${MAX_ADDRESS_BYTES} bytes` };
  return { href: checked.url.href };
}

/** The addresses to send, each once, as the URL parser writes them; or `{detail}` naming the first refused, by its place. */
function checkUrls(urls) {
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > MAX_URLS)
    return { detail: `urls must be a list of 1 to ${MAX_URLS} addresses` };
  const hrefs = [];
  for (const [i, raw] of urls.entries()) {
    const checked = checkAddress(raw);
    if (checked.problem !== undefined) return { detail: `urls[${i}] ${checked.problem}` };
    if (!hrefs.includes(checked.href)) hrefs.push(checked.href);
  }
  return { hrefs };
}

// --- extract: the answer ---

/** The reasons an asked address was not read, the module's own words: a failure's text from Tavily is not passed on. */
const COULD_NOT_READ = 'Tavily could not read this address';
const NO_TEXT = 'Tavily returned no text for this address';
const NOTHING = 'Tavily returned nothing for this address';
const ANOTHER =
  'Tavily gave a page under another address that could not be matched to this one, so it was left out, reading it again costs a credit and gives the same';

/** The most JSON bytes the address a page came under (`returned_as`) may take, cut with the marker when longer. */
const RETURNED_AS_BYTES = 200;

const parsed = (url) => {
  try {
    return new URL(url);
  } catch {
    return null;
  }
};

/** An address as the URL parser writes it, without the fragment (no server is told one), or as given when it is not one. */
function spelled(url) {
  const address = parsed(url);
  if (address === null) return url;
  address.hash = '';
  return address.href;
}

/**
 * The page an address names, whatever its scheme, `www.`, fragment or one slash at the end of its path: the host
 * without `www.`, the port, the path and the query. Null for an address that is not an http or https one.
 */
function pageKey(url) {
  const address = parsed(url);
  if (address === null || (address.protocol !== 'http:' && address.protocol !== 'https:')) return null;
  const { pathname } = address;
  const path = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  return `${address.hostname.replace(/^www\./, '')}:${address.port}${path}${address.search}`;
}

const arrayOf = (value) => (Array.isArray(value) ? value : []);
const urlOf = (entry) => String(entry?.url ?? '');

/**
 * What Tavily's entries are for, of the addresses asked: each asked address's answer (by its place in `asked`), the
 * entries that were given to an address, and the reason for an address left without one. An entry is first matched to
 * an address asked by its address, the fragment of both left aside, a page with text before one without, which comes
 * before a failure, when Tavily lists an address twice.
 *
 * A page with text that is for no address asked (Tavily gives the address a page was reached at, which may not be the
 * one asked: `www.`, `https`, a slash, a redirect) is given to an asked address left without an answer only where it
 * can be no other: to the one such address of its page key when it is also the one page of that key, else to the one
 * address left when it is also the one page left. With two or more of either nothing is guessed: the addresses are
 * failed with a reason that says a page came under another address and was left out. A page given this way carries
 * `returnedAs`, the address it came under, cut to RETURNED_AS_BYTES: text of the page's world, never an address that was
 * asked and never one to read. An entry for an address that was asked is never given to another, and a page is given
 * only if the address it came under is one this tool could be asked to read (`readable`): a page that came from an
 * address this module refuses to send, a redirect Tavily followed into a private network, is left out and counted.
 * Two asked addresses that differ only in their fragment are one address, and are answered alike.
 */
function matchEntries(asked, withText, withoutText, failedResults) {
  const own = asked.map(spelled);
  const answers = new Map();
  const used = new Set();
  const claim = (entry, answer) => {
    const at = own.indexOf(spelled(urlOf(entry)));
    if (at === -1 || answers.has(at)) return;
    answers.set(at, answer);
    used.add(entry);
  };
  for (const r of withText) claim(r, { text: r.raw_content });
  for (const r of withoutText) claim(r, { reason: NO_TEXT });
  for (const f of failedResults) claim(f, { reason: COULD_NOT_READ });

  const spare = withText.filter((r) => !used.has(r) && !own.includes(spelled(urlOf(r))));
  const unused = () => spare.filter((r) => !used.has(r));
  const unanswered = () => asked.flatMap((_, at) => (answers.has(at) || own.indexOf(own[at]) !== at ? [] : [at]));
  const askable = (entry) => readable(urlOf(entry)).problem === undefined;
  const give = (entry, at) => {
    answers.set(at, { text: entry.raw_content, returnedAs: fit(parsed(urlOf(entry)).href, RETURNED_AS_BYTES) });
    used.add(entry);
  };
  for (const entry of spare) {
    const key = pageKey(urlOf(entry));
    if (key === null) continue;
    const pages = unused().filter((r) => pageKey(urlOf(r)) === key);
    const targets = unanswered().filter((at) => pageKey(asked[at]) === key);
    if (pages.length === 1 && targets.length === 1 && askable(entry)) give(entry, targets[0]);
  }
  const [last, ...others] = unused();
  const [only, ...more] = unanswered();
  if (last !== undefined && others.length === 0 && only !== undefined && more.length === 0 && askable(last))
    give(last, only);
  asked.forEach((_, at) => {
    const first = own.indexOf(own[at]);
    if (first !== at && answers.has(first)) answers.set(at, answers.get(first));
  });
  return { answers, used: used.size, reason: unused().length > 0 ? ANOTHER : NOTHING };
}

/**
 * The tool's answer from the addresses asked, Tavily's `results` and `failed_results`, and the credits it reports.
 * Every address asked is answered once, under the spelling it was asked in: a page with its text (and `returned_as`
 * when it came under another address, see `matchEntries`), else a failure with a reason of this module's. An entry that
 * was given to no address is not shown, and `entries_left_out` counts them.
 */
function extractAnswer(asked, results, failedResults, credits) {
  const withText = results.filter((r) => typeof r?.raw_content === 'string');
  const withoutText = results.filter((r) => typeof r?.raw_content !== 'string');
  const { answers, used, reason } = matchEntries(asked, withText, withoutText, failedResults);
  const leftOut = results.length + failedResults.length - used;
  const pages = [];
  const failed = [];
  asked.forEach((url, at) => {
    const answer = answers.get(at) ?? { reason };
    if (answer.text === undefined) failed.push({ url, reason: answer.reason });
    else
      pages.push({
        url,
        text: answer.text,
        ...(answer.returnedAs === undefined ? {} : { returned_as: answer.returnedAs }),
      });
  });
  const counted = leftOut > 0 ? { entries_left_out: leftOut } : {};
  // The room is what the rest of the JSON leaves; the pages share it by the JSON bytes of their texts.
  const skeleton = { pages: pages.map((p) => ({ ...p, text: '' })), failed, ...counted };
  const allowed = shares(
    RESULT_BYTES - bytesOf(skeleton),
    pages.map((p) => jsonBytes(p.text)),
  );
  const credited = typeof credits === 'number' && Number.isFinite(credits) && credits > 0 ? credits : 0;
  return {
    ok: true,
    result: { pages: pages.map((p, i) => ({ ...p, text: fit(p.text, allowed[i]) })), failed, ...counted },
    // 1 credit for a read that returned a page (Tavily's page does not say how fewer than 5 are rounded), or Tavily's
    // figure when higher; nothing for a read that returned none.
    usage: { units: Math.max(withText.length > 0 ? 1 : 0, credited) },
  };
}

async function extract(args, context) {
  const checked = checkUrls(args.urls);
  if (checked.detail !== undefined) return { ok: false, reason: 'invalid_arguments', detail: checked.detail };
  const sent = await send(
    EXTRACT_ENDPOINT,
    { urls: checked.hrefs, extract_depth: 'basic', include_usage: true },
    context,
  );
  if (sent.failure !== undefined) return sent.failure;
  const { response } = sent;
  if (response.ok) {
    const read = await readJson(response);
    if (read.failure !== undefined) return read.failure;
    const { body } = read;
    if (!isObject(body) || !(Array.isArray(body.results) || Array.isArray(body.failed_results))) return NOT_DOCUMENTED;
    return within(
      extractAnswer(checked.hrefs, arrayOf(body.results), arrayOf(body.failed_results), body.usage?.credits),
    );
  }
  // HTTP 400 with `failed_results` is every address refused: an answer. Any other non-2xx names its status alone.
  if (response.status !== 400) return statusFailure(response);
  const read = await readJson(response);
  if (read.failure?.reason === 'timeout') return read.failure;
  const refused = read.body?.detail?.failed_results;
  // A list that names none of the addresses asked (an empty one too) refuses none of them: it is no answer, and the
  // status says what Tavily did.
  const own = checked.hrefs.map(spelled);
  return Array.isArray(refused) && refused.some((entry) => own.includes(spelled(urlOf(entry))))
    ? within(extractAnswer(checked.hrefs, [], refused, undefined))
    : statusFailure(response);
}

export async function call(tool, args, context) {
  if (tool === 'search') return search(args, context);
  if (tool === 'extract') return extract(args, context);
  return { ok: false, reason: 'unknown_tool', detail: `no tool ${tool}` };
}
