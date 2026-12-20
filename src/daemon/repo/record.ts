// The coding team's run record (docs/plans/archive/coding-team.md R21). The record leaves the director's container only with
// the copy-out, through the runtime's copyOut, as one regular-file entry holding one uncompressed tar of at most 64 MiB.
// That tar is read as a stream and refused whole, logged repo.copy_out_refused, unless every entry is a regular file
// or a folder whose name matches RECORD_NAME (no leading /, no .., no component beginning with .), there are at most 10,000
// entries, and the sizes counted as they are read (each header's declared size, then the bytes) stay within 64 MiB.
// Each entry is written with exclusive create, no link followed, under a run-unique temporary folder in the run's
// folder, which is renamed to record/ only once the whole tar has been read (PRINCIPLES §13). report.html is drawn
// there, before the rename, by a deterministic renderer that escapes every character of text it did not write, up to
// REPORT_MAX_BYTES, twice the record's bound, past which it stops and says so. The runs' folders are kept as R21
// says: the 20 newest finished records holding no result.bundle, every record holding one (the user's to delete), and
// every running one (holding base.bundle). The director packs the record by the same names and bounds (Answered 37).

import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { join } from 'node:path';

import { RECORD_MAX_BYTES, RECORD_MAX_ENTRIES, RECORD_NAME } from '../../shared/coding-team-record.js';
import { hasErrno } from '../../shared/errno.js';
import { byCodeUnit } from '../../shared/order.js';
import type { Logger } from '../log.js';
import { TarParser, type TarFormatFailure, type TarHeader, type TarReader } from '../state/tar.js';
import { BASE_BUNDLE, RESULT_BUNDLE } from './copy-in.js';

// R21's bounds and names rule are the director's too, which packs the record by them (src/shared/coding-team-record.ts).
export { RECORD_MAX_BYTES, RECORD_MAX_ENTRIES } from '../../shared/coding-team-record.js';
/** The record's folder in the run's, `ASHA_HOME/coding-team-runs/<run id>/record/` (R21). */
export const RECORD_FOLDER = 'record';
/** The report the daemon draws in the record's folder; an entry of that name at the top is refused. */
export const REPORT_FILE = 'report.html';
/**
 * The most report.html may hold: twice the record's bound. Escaping grows text up to eightfold (a byte that is not
 * UTF-8 is drawn as `&#xfffd;`), so a report past this stops, saying so; every file stays whole in the folder.
 */
export const REPORT_MAX_BYTES = 2 * RECORD_MAX_BYTES;
/** The finished records holding no result.bundle that are kept (R21). */
export const RECORDS_KEPT = 20;
/** The words an entry's type is refused in. */
const KINDS: Readonly<Record<string, string>> = {
  '1': 'a hard link',
  '2': 'a symbolic link',
  '3': 'a character device',
  '4': 'a block device',
  '6': 'a FIFO',
  '7': 'a contiguous file',
};

/** A refusal of the record, its reason in the builder's words for R21's rules. */
export class RecordRefused extends Error {
  constructor(
    readonly reason: string,
    readonly detail = '',
  ) {
    super(reason);
    this.name = 'RecordRefused';
  }
}

const TOO_LARGE = 'the record is larger than 64 MiB';
const NOT_ONE_FILE = 'the record must come out as one regular file';

const isRegular = (type: string): boolean => type === '0' || type === '\0';

/** The record's own tar: each entry checked by R21's rules and written under `root`, counted as it streams. */
class RecordWriter implements TarReader {
  private entries = 0;
  private bytes = 0;
  private file: FileHandle | undefined;

  constructor(private readonly root: string) {}

  async entry(header: TarHeader): Promise<TarFormatFailure | undefined> {
    this.entries += 1;
    if (this.entries > RECORD_MAX_ENTRIES) throw new RecordRefused('the record holds more than 10,000 entries');
    const folder = header.type === '5';
    if (!folder && !isRegular(header.type)) {
      const kind = KINDS[header.type] ?? `an entry of type ${JSON.stringify(header.type)}`;
      throw new RecordRefused(
        `the record holds ${JSON.stringify(header.name)}, ${kind}, not a regular file or a folder`,
      );
    }
    const name = folder && header.name.endsWith('/') ? header.name.slice(0, -1) : header.name;
    if (!RECORD_NAME.test(name))
      throw new RecordRefused(
        `the record holds an entry named ${JSON.stringify(header.name)}, which its names rule refuses`,
      );
    if (name === REPORT_FILE)
      throw new RecordRefused(`the record holds "${REPORT_FILE}", the name of the report the daemon draws`);
    this.count(header.size);
    const path = join(this.root, name);
    if (name.includes('/')) await this.folder(join(this.root, name.slice(0, name.lastIndexOf('/'))), name);
    if (folder) {
      await this.folder(path, name);
      return undefined;
    }
    try {
      this.file = await open(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
    } catch (error) {
      if (hasErrno(error, 'EEXIST')) throw new RecordRefused(`the record holds ${JSON.stringify(name)} twice`);
      throw error;
    }
    return undefined;
  }

  /** Makes `path` a folder under the root, refusing a name a file already holds. */
  private async folder(path: string, name: string): Promise<void> {
    try {
      await mkdir(path, { recursive: true, mode: 0o700 });
    } catch (error) {
      if (hasErrno(error, 'EEXIST', 'ENOTDIR'))
        throw new RecordRefused(`the record holds ${JSON.stringify(name)} under a name that is not a folder`);
      throw error;
    }
  }

  private count(size: number): void {
    this.bytes += size;
    if (this.bytes > RECORD_MAX_BYTES) throw new RecordRefused(TOO_LARGE, `${String(this.bytes)} bytes declared`);
  }

  async data(chunk: Buffer): Promise<void> {
    await this.file?.write(chunk);
  }

  async entryEnd(): Promise<TarFormatFailure | undefined> {
    await this.file?.close();
    this.file = undefined;
    return undefined;
  }

  async end(): Promise<void> {
    await Promise.resolve();
  }

  async close(): Promise<void> {
    await this.file?.close();
    this.file = undefined;
  }
}

/** copyOut's archive: exactly one regular-file entry of at most 64 MiB, whose bytes are the record's tar. */
class OneRecord implements TarReader {
  private entries = 0;
  private bytes = 0;
  private ended = false;
  readonly inner: TarParser;

  constructor(readonly writer: RecordWriter) {
    this.inner = new TarParser(writer);
  }

  async entry(header: TarHeader): Promise<TarFormatFailure | undefined> {
    this.entries += 1;
    if (this.entries > 1 || !isRegular(header.type)) throw new RecordRefused(NOT_ONE_FILE, header.name);
    if (header.size > RECORD_MAX_BYTES) throw new RecordRefused(TOO_LARGE, `${String(header.size)} bytes declared`);
    return Promise.resolve(undefined);
  }

  async data(chunk: Buffer): Promise<void> {
    this.bytes += chunk.length;
    if (this.bytes > RECORD_MAX_BYTES) throw new RecordRefused(TOO_LARGE, `${String(this.bytes)} bytes read`);
    malformed(await this.inner.push(chunk));
  }

  async entryEnd(): Promise<TarFormatFailure | undefined> {
    malformed(this.inner.finish());
    this.ended = true;
    return Promise.resolve(undefined);
  }

  async end(): Promise<void> {
    await Promise.resolve();
  }

  /** Whether the archive held its one entry, read to its end. */
  get complete(): boolean {
    return this.entries === 1 && this.ended;
  }
}

/** A tar format failure of the record's own tar, as a refusal. */
function malformed(failure: TarFormatFailure | undefined): void {
  if (failure !== undefined)
    throw new RecordRefused(`the record is not well formed: ${failure.detail}`, `at ${JSON.stringify(failure.entry)}`);
}

export interface TakeRecordProps {
  /** copyOut's stream of the record's archive in the director's container. */
  readonly archive: AsyncIterable<Uint8Array>;
  /** The run's folder, `ASHA_HOME/coding-team-runs/<run id>/`, which exists. */
  readonly runDir: string;
  readonly logger: Logger;
  /** The team, the run and the delivery, which every record carries (coding-team R32). */
  readonly team: string;
  readonly run: string;
  readonly delivery: string;
}

/**
 * Takes the record into `<runDir>/record/` (R21), with report.html drawn there, and returns that folder. A record
 * that breaks a rule is refused whole: logged repo.copy_out_refused, the temporary folder removed, RecordRefused
 * thrown. A run that already has a record/ is an impossible case and throws an Error.
 */
export async function takeRecord(props: TakeRecordProps): Promise<string> {
  const target = join(props.runDir, RECORD_FOLDER);
  const temp = await mkdtemp(join(props.runDir, '.record-'));
  const writer = new RecordWriter(temp);
  const reader = new OneRecord(writer);
  const parser = new TarParser(reader);
  try {
    for await (const chunk of props.archive) malformedOuter(await parser.push(chunk));
    malformedOuter(parser.finish());
    if (!reader.complete) throw new RecordRefused(NOT_ONE_FILE, 'the archive holds no entry');
    await writeFile(join(temp, REPORT_FILE), await renderReport(temp), { flag: 'wx', mode: 0o600 });
    if (await exists(target)) throw new Error(`${target} exists: a run has one record`);
    await rename(temp, target);
    return target;
  } catch (error) {
    await writer.close();
    await rm(temp, { recursive: true, force: true });
    if (error instanceof RecordRefused)
      props.logger.warn('repo.copy_out_refused', {
        team: props.team,
        run: props.run,
        delivery: props.delivery,
        reason: error.reason,
        detail: error.detail,
      });
    throw error;
  }
}

/** A failure of copyOut's own archive: a refusal the reader threw, else a malformed record. */
function malformedOuter(failure: TarFormatFailure | undefined): void {
  if (failure !== undefined)
    throw new RecordRefused(`the record is not well formed: ${failure.detail}`, `at ${JSON.stringify(failure.entry)}`);
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (hasErrno(error, 'ENOENT')) return false;
    throw error;
  }
}

/** Every regular file under `dir` by lstat, as a path relative to it, sorted by code unit; a link is never followed. */
async function filesUnder(dir: string, prefix = ''): Promise<readonly string[]> {
  const out: string[] = [];
  for (const name of (await readdir(dir)).sort(byCodeUnit)) {
    const info = await lstat(join(dir, name));
    const relative = prefix === '' ? name : `${prefix}/${name}`;
    if (info.isDirectory()) out.push(...(await filesUnder(join(dir, name), relative)));
    else if (info.isFile()) out.push(relative);
  }
  return out;
}

/** Every character the report does not show as itself: all but printable ASCII, a newline and a tab, and `& < > " '`. */
const ESCAPED = /[^\t\n\x20-\x7e]|[&<>"']/gu;
/** A control or format character (a bidi control, a zero-width one, a byte-order mark): shown as visible text. */
const INVISIBLE = /^[\p{Cc}\p{Cf}]$/u;
const REFERENCES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** One character `ESCAPED` matched, as the report draws it. */
function escapeChar(char: string): string {
  const named = REFERENCES[char];
  if (named !== undefined) return named;
  const cp = char.codePointAt(0) ?? 0;
  if (INVISIBLE.test(char)) return `<mark>U+${cp.toString(16).toUpperCase().padStart(4, '0')}</mark>`;
  return `&#x${cp.toString(16)};`;
}

/**
 * `text` as the report draws it: printable ASCII, newlines and tabs as themselves, `& < > " '` as references, a
 * control or format character as `<mark>U+XXXX</mark>` so that none reorders or hides the text around it, and any
 * other character as a numeric reference. What it returns is ASCII, so its length is its size in bytes.
 */
const escapeText = (text: string): string => text.replace(ESCAPED, escapeChar);

/** How much of a file's text is escaped at once: a slice never splits a surrogate pair. */
const SLICE = 65_536;
const END = '</body>\n</html>\n';
/** The words a report that reached its bound ends with, after the closing tag of what it stopped inside. */
const STOPPED = `<p><strong>The report stops here: it is bounded at ${String(REPORT_MAX_BYTES)} bytes, twice the record's. Every file of the record is whole in this folder.</strong></p>\n`;

/** The report's parts, within REPORT_MAX_BYTES less what its end needs; once one does not fit, nothing more is added. */
class BoundedReport {
  private readonly parts: string[] = [];
  private bytes = 0;
  private stopped = false;
  private readonly budget = REPORT_MAX_BYTES - '</pre>\n'.length - STOPPED.length - END.length;

  /** Adds `part`, which is ASCII, whole or not at all; false once the report has stopped. */
  add(part: string): boolean {
    if (this.stopped || this.bytes + part.length > this.budget) {
      this.stopped = true;
      return false;
    }
    this.parts.push(part);
    this.bytes += part.length;
    return true;
  }

  /** Adds `text` escaped, a slice at a time, and character by character in the slice that reaches the bound. */
  addText(text: string): boolean {
    for (let at = 0; at < text.length;) {
      let end = Math.min(at + SLICE, text.length);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
      const slice = text.slice(at, end);
      if (!this.add(escapeText(slice))) {
        this.stopped = false;
        for (const char of slice) if (!this.add(escapeText(char))) return false;
      }
      at = end;
    }
    return true;
  }

  /** The report's bytes: its parts and its end, with `closer` and the stop's words when it stopped. */
  finish(closer: '' | '</ul>\n' | '</pre>\n'): Buffer {
    const stop = this.stopped ? closer + STOPPED : '';
    return Buffer.from(`${this.parts.join('')}${stop}${END}`, 'utf8');
  }
}

/**
 * The record's report (R21): every regular file under `dir` but report.html, sorted by code unit, listed and then
 * shown whole as text read as UTF-8, every character of it escaped, up to REPORT_MAX_BYTES. It reads nothing but the
 * files' names and bytes, so the same files draw the same bytes.
 */
export async function renderReport(dir: string): Promise<Buffer> {
  const files = (await filesUnder(dir)).filter((f) => f !== REPORT_FILE);
  const report = new BoundedReport();
  const head = [
    '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Coding team run record</title>\n</head>\n<body>\n<h1>Coding team run record</h1>\n<ul>\n',
    ...files.map((f) => `<li>${escapeText(f)}</li>\n`),
    '</ul>\n',
  ];
  if (!head.every((part) => report.add(part))) return report.finish('</ul>\n');
  for (const f of files) {
    if (!report.add(`<h2>${escapeText(f)}</h2>\n<pre>`)) return report.finish('');
    const text = (await readFile(join(dir, f))).toString('utf8');
    if (!report.addText(text) || !report.add('</pre>\n')) return report.finish('</pre>\n');
  }
  return report.finish('');
}

/** The runs' folders under `runsDir`, each with its modification time and whether it holds base.bundle or result.bundle. */
async function runs(
  runsDir: string,
): Promise<
  readonly { readonly name: string; readonly mtime: number; readonly running: boolean; readonly bundle: boolean }[]
> {
  let names: string[];
  try {
    names = await readdir(runsDir);
  } catch (error) {
    if (hasErrno(error, 'ENOENT')) return [];
    throw error;
  }
  const out = [];
  for (const name of names) {
    const info = await lstat(join(runsDir, name));
    if (!info.isDirectory()) continue;
    out.push({
      name,
      mtime: info.mtimeMs,
      running: await exists(join(runsDir, name, BASE_BUNDLE)),
      bundle: await exists(join(runsDir, name, RESULT_BUNDLE)),
    });
  }
  return out;
}

/**
 * R21's retention: every finished run's folder holding no result.bundle past the `kept` newest, by modification time
 * and then name, is removed, and the removed folders returned. A folder holding result.bundle is the user's to delete
 * and never removed; a running one (holding base.bundle) is never touched. A runs' folder not yet made holds none.
 */
export async function pruneRecords(runsDir: string, kept = RECORDS_KEPT): Promise<readonly string[]> {
  const finished = (await runs(runsDir)).filter((r) => !r.running && !r.bundle);
  const sorted = [...finished].sort((a, b) => b.mtime - a.mtime || byCodeUnit(b.name, a.name));
  const removed = sorted.slice(kept).map((r) => join(runsDir, r.name));
  for (const dir of removed) await rm(dir, { recursive: true, force: true });
  return removed;
}

/** How many runs' folders hold result.bundle, and the bytes of every regular file under them: the launch's line (R21). */
export async function keptBundles(runsDir: string): Promise<{ readonly count: number; readonly bytes: number }> {
  const holding = (await runs(runsDir)).filter((r) => r.bundle);
  let bytes = 0;
  for (const r of holding) {
    const dir = join(runsDir, r.name);
    for (const f of await filesUnder(dir)) bytes += (await lstat(join(dir, f))).size;
  }
  return { count: holding.length, bytes };
}

/**
 * The launch's line of R21's kept records (A21): how many records under `runsDir` hold result.bundle and their total
 * size, in bytes and in MiB to one place, with the way to free it; the `kept_results` phase a workspace team's launch says.
 */
export function keptResultsLine(runsDir: string, kept: { readonly count: number; readonly bytes: number }): string {
  if (kept.count === 0) return `no record under ${runsDir} holds a result.bundle`;
  const records = kept.count === 1 ? '1 record' : `${String(kept.count)} records`;
  const hold = kept.count === 1 ? 'holds' : 'hold';
  const mib = (kept.bytes / 2 ** 20).toFixed(1);
  return `${records} under ${runsDir} ${hold} a result.bundle, ${String(kept.bytes)} bytes (${mib} MiB) in all; delete a record's folder to free its space`;
}
