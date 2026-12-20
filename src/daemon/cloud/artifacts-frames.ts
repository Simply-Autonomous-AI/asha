// Cloud Connect 4's two frame kinds, their fields (the web plan cloud-connect-artifacts.md, "What a session carries";
// R7, R29, R31, R39): the tab's `file_req`, read of its exact form, and the host's `file_info`, checked before it is
// sealed. The registry entries are in relay-frames.ts.
//
// `file_req` `{k, id, form: 'list', page}` asks for a page of the host's record of the session's own files, and
// `{k, id, form: 'reupload', rid}` for one record copied to the website again. `file_info` answers either, `{k, id,
// form: 'list', entries, more}` or `{k, id, form: 'reupload', stored}`, or `{k, id, why}` (`busy`, `gone`, `off`, or
// the answer for a file it does not know, `unknown`); or announces a file stored `{k, form: 'stored', message, file,
// id, sha256, thumb}` or not `{k, form: 'refused', message, file, why}`.
//
// A picture read to the website (docs/plans/archive/applications.md, Version 1.1, R92) adds a form of each, read and checked in
// app-reads.ts: `file_req` `{k, id, form: 'read', app, sha256}` (or `cancel: true`), and `file_info` `{k, id, form:
// 'read', size, parts}` and `{k, id, form: 'part', seq, data}`.
//
// The owner's Delete and Rename (docs/plans/archive/files-delete-rename.md R9): `file_req` `{k, id, form: 'delete', rid}` and
// `{k, id, form: 'rename', rid, name}`, answered `{k, id, form: 'delete', stored}` and `{k, id, form: 'rename', name}`,
// or refused, a name the uploader does not accept as `invalid`. Only `name`'s length is checked here: R12's rule is
// the uploader's, so a bad name is answered, not dropped.

import { byCodeUnit } from '../../shared/order.js';
import { readInfoOk } from './app-reads.js';
import type { Role } from './channel-content.js';

/** A `file_req`'s `id`: an integer from 0 to 2^31 − 1, as a `ch_action`'s. */
const ID_MAX = 2_147_483_647;
/** The most list pages asked for: 100 entries a page. */
const PAGE_MAX = 1_000;
/**
 * 32 lower hex: a record's or a stored file's id. Matches 32 `"0"`s; rejects 31 and `"A"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=00000000000000000000000000000000
 */
const HEX32 = /^[0-9a-f]{32}$/;

export type FileRequest =
  | { readonly id: number; readonly form: 'list'; readonly page: number }
  | { readonly id: number; readonly form: 'reupload'; readonly rid: string }
  | { readonly id: number; readonly form: 'delete'; readonly rid: string }
  | { readonly id: number; readonly form: 'rename'; readonly rid: string; readonly name: string };

/** R9: a rename's name, in UTF-8 bytes. */
const NAME_MAX_BYTES = 255;

type Fields = Readonly<Record<string, unknown>>;

function keysAre(value: Fields, keys: readonly string[]): boolean {
  return Object.keys(value).sort(byCodeUnit).join(',') === [...keys].sort(byCodeUnit).join(',');
}

function whole(value: unknown, high: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= high;
}

function ridOk(rid: unknown): rid is string {
  return typeof rid === 'string' && HEX32.test(rid);
}

function nameOk(name: unknown): name is string {
  if (typeof name !== 'string') return false;
  const bytes = Buffer.byteLength(name, 'utf8');
  return bytes >= 1 && bytes <= NAME_MAX_BYTES;
}

/** A tab's `file_req` of its exact form, or undefined: dropped and counted by the caller. */
export function readFileRequest(value: Fields): FileRequest | undefined {
  const { id, form, page, rid, name } = value;
  if (!whole(id, ID_MAX)) return undefined;
  if (form === 'list')
    return keysAre(value, ['k', 'id', 'form', 'page']) && whole(page, PAGE_MAX) ? { id, form, page } : undefined;
  if (form === 'reupload' || form === 'delete')
    return keysAre(value, ['k', 'id', 'form', 'rid']) && ridOk(rid) ? { id, form, rid } : undefined;
  return form === 'rename' && keysAre(value, ['k', 'id', 'form', 'rid', 'name']) && ridOk(rid) && nameOk(name)
    ? { id, form, rid, name }
    : undefined;
}

/** Why a file was not stored, as `file_info` says it (What a session carries). */
const FILE_WHYS = [
  'too_large',
  'over_quota',
  'upload_limit',
  'account_limit',
  'stage_limit',
  'not_agreed',
  'off',
  'failed',
  'gone',
  'busy',
] as const;

/**
 * The answers to a request, beyond a refusal's: the file is not one of this session's, or is not known; or a rename's
 * name is not one the uploader accepts (files-delete-rename R9, R12).
 */
const REQUEST_WHYS: readonly string[] = [...FILE_WHYS, 'unknown', 'invalid'];

/**
 * R39: into a session that is not the owner's, an account limit is `account_limit`, naming no limit; `stage_limit`
 * and `not_agreed` go unchanged.
 */
export function whyFor(role: Role, why: string): string {
  return role !== 'owner' && (why === 'over_quota' || why === 'upload_limit') ? 'account_limit' : why;
}

/** A list page's largest plaintext: `file_info`'s 60 KB. */
export const FILE_INFO_BYTES = 61_440;
/** The most entries a list page carries. */
export const LIST_ENTRIES = 100;

const ENTRY_KEYS = ['rid', 'stored', 'name', 'type', 'size', 'sha256', 'channel', 'at', 'state'];
const STATES = ['stored', 'server', 'gone'];

function entryOk(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const each = value as Fields;
  return (
    keysAre(each, ENTRY_KEYS) &&
    typeof each['rid'] === 'string' &&
    HEX32.test(each['rid']) &&
    (each['stored'] === null || (typeof each['stored'] === 'string' && HEX32.test(each['stored']))) &&
    ['name', 'type', 'sha256', 'channel', 'at'].every((key) => typeof each[key] === 'string') &&
    typeof each['size'] === 'number' &&
    STATES.includes(String(each['state']))
  );
}

/** An answer to one request, its `id` already checked: a list page, a copy, a delete, a rename or a refusal. */
function answerOk(body: Fields, form: unknown): boolean {
  if (form === 'list') {
    const entries = body['entries'];
    return (
      keysAre(body, ['k', 'id', 'form', 'entries', 'more']) &&
      Array.isArray(entries) &&
      entries.length <= LIST_ENTRIES &&
      entries.every(entryOk) &&
      typeof body['more'] === 'boolean'
    );
  }
  if (form === 'reupload') return keysAre(body, ['k', 'id', 'form', 'stored']) && ridOk(body['stored']);
  if (form === 'delete')
    return keysAre(body, ['k', 'id', 'form', 'stored']) && (body['stored'] === null || ridOk(body['stored']));
  if (form === 'rename') return keysAre(body, ['k', 'id', 'form', 'name']) && nameOk(body['name']);
  return keysAre(body, ['k', 'id', 'why']) && REQUEST_WHYS.includes(String(body['why']));
}

/** Whether a `file_info` body, `k` included, is exactly one of its forms. */
export function fileInfoOk(body: Fields): boolean {
  if (body['k'] !== 'file_info') return false;
  const { form } = body;
  if (form === 'stored')
    return (
      keysAre(body, ['k', 'form', 'message', 'file', 'id', 'sha256', 'thumb']) &&
      typeof body['id'] === 'string' &&
      HEX32.test(body['id']) &&
      typeof body['thumb'] === 'boolean'
    );
  if (form === 'refused')
    return keysAre(body, ['k', 'form', 'message', 'file', 'why']) && FILE_WHYS.some((each) => each === body['why']);
  if (form === 'read' || form === 'part') return readInfoOk(body);
  return whole(body['id'], ID_MAX) && answerOk(body, form);
}
