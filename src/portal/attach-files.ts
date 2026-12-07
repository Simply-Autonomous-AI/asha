// A message's files, uploaded from the page (docs/plans/archive/portal.md R8a; docs/plans/image-generation.md R20): the one
// implementation the Send view and the Watch view's message box share. Every file is checked as the CLI checks file=
// — its name, the credential deny list's file-name entries, its size, the count — then the channel's file space made
// ready (its cloud warnings said), its bounds checked, each file's sha256 taken and one upload made. It is converse()'s
// `attach`, so a launch refused for licences not agreed makes the space, the upload and the message once more.

import { deniedName } from '../shared/credentials.js';
import { MAX_ATTACHMENT_BYTES, MAX_FILES_PER_MESSAGE, fileNameProblem } from '../shared/files.js';
import {
  attachedLine,
  cloudWarning,
  daemonRefusedLine,
  errorReasonOf,
  licencesRefusalOf,
  spaceBoundRule,
  spaceEvent,
  SPACE_CLOSED,
  type Out,
  type SpaceReady,
} from '../shared/lines.js';
import { Routes, type ConversationRequest, type LicencesNotAgreedEvent, type SpaceEvent } from '../shared/protocol.js';
import { present } from '../shared/assert-present.js';
import { sha256Hex, type DaemonClient } from './client.js';
import { LicencesRefused } from './licences.js';
import { report } from './view.js';

/** The status the space route answers a refusal with, read as an answer rather than a failure (R8a). */
const SPACE_REFUSED_STATUS = 400;

/** One file's entry in the upload's manifest line (R3a). */
interface ManifestEntry {
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

/** The first of `files` that `rule` refuses, with the rule's words, or undefined when it refuses none. */
function firstRefused(
  files: readonly File[],
  rule: (file: File, i: number) => string | undefined,
): { readonly file: File; readonly rule: string } | undefined {
  return files
    .map((file, i) => ({ file, rule: rule(file, i) }))
    .find((r): r is { file: File; rule: string } => r.rule !== undefined);
}

export interface AttachFilesProps {
  readonly client: DaemonClient;
  /** The message the files go with: its channel, its user, and the recipe its space is made ready for. */
  readonly request: ConversationRequest;
  readonly files: readonly File[];
  /** Where the CLI's lines go: each ✗ and ⚠ line on stderr, each `attached …` line as --verbose progress. */
  readonly out: Out;
  /** Told of each file once the daemon has taken it, with the /channel path it was given (R20's thumbnails). */
  readonly sent?: (file: File, path: string) => void;
  /** Ends the space's stream and the upload when it aborts (docs/plans/applications.md R79: an application's cancel). */
  readonly signal?: AbortSignal;
}

/** The first rule one of `files[i]` breaks, in the CLI's own order: its name, the deny list, its size, the count (R8a). */
function fileNameRule(file: File, i: number): string | undefined {
  const denied = deniedName(file.name);
  return (
    fileNameProblem(file.name, { returned: false }) ??
    (denied === undefined ? undefined : `on the credential deny list (${denied})`) ??
    (file.size > MAX_ATTACHMENT_BYTES ? `over ${MAX_ATTACHMENT_BYTES.toLocaleString('en-US')} bytes` : undefined) ??
    (i >= MAX_FILES_PER_MESSAGE ? `more than ${String(MAX_FILES_PER_MESSAGE)} files` : undefined)
  );
}

/**
 * Streams the channel's file space ready for `request` (R8a): its usage once it is, or the refusal shown and 'failed'
 * — a bad status, the stream cut, or it ending with no space ready — or the refusal of the launch the message would
 * make, for licences not agreed (licence-agreement R3), shown by nobody yet.
 */
async function openSpace(
  client: DaemonClient,
  out: Out,
  request: ConversationRequest,
  signal: AbortSignal | undefined,
): Promise<SpaceReady | 'failed' | LicencesRefused> {
  let ready: SpaceReady | undefined;
  let errorReason: string | undefined;
  let refused: LicencesNotAgreedEvent | undefined;
  const outcome = await client.stream(
    Routes.channelSpace,
    {
      method: 'POST',
      body: { channel: request.channel, ...(request.recipe === undefined ? {} : { recipe: request.recipe }) },
    },
    (raw) => {
      // Asked about by converse(), never printed nor reported (licence-agreement R5).
      refused = licencesRefusalOf(raw);
      if (refused !== undefined) return true;
      errorReason ??= errorReasonOf(raw);
      const answer = spaceEvent(out, raw as SpaceEvent);
      if (answer === 'failed') return true;
      if (answer !== undefined) ready = answer;
      return answer !== undefined;
    },
    signal,
    [SPACE_REFUSED_STATUS],
  );
  if (refused !== undefined) return new LicencesRefused(refused);
  if (typeof outcome === 'object') {
    out.stderr(daemonRefusedLine(`refused the file space of channel ${request.channel}`, outcome.status, outcome.text));
    await report(client, 'bad_status', `${Routes.channelSpace} ${String(outcome.status)}`, out.stderr);
    return 'failed';
  }
  if (outcome === 'ended') {
    out.stderr(SPACE_CLOSED);
    const cut = client.cut(Routes.channelSpace);
    await report(client, present(cut.reason, 'cut.reason'), present(cut.detail, 'cut.detail'), out.stderr);
    return 'failed';
  }
  if (ready === undefined) {
    if (errorReason !== undefined)
      await report(client, 'stream_error', `${Routes.channelSpace} ${errorReason}`, out.stderr);
    return 'failed';
  }
  return ready;
}

/**
 * R8a: every file checked in order — the name rules, the deny list's file-name entries, the size, the count — then the
 * space made ready, its cloud warnings said, its bounds checked; each file's sha256; one upload. The upload's id, or
 * 'failed' once a refusal is shown, or the space's refusal for licences not agreed (licence-agreement R3). The page
 * never checks a file's bytes for secrets: the daemon does (R8b).
 */
export async function attachFiles(props: AttachFilesProps): Promise<string | LicencesRefused> {
  const { client, request, files, out } = props;
  const named = firstRefused(files, fileNameRule);
  if (named !== undefined) {
    out.stderr(`✗ ${named.file.name}: ${named.rule}\n`);
    return 'failed';
  }
  const space = await openSpace(client, out, request, props.signal);
  if (space === 'failed' || space instanceof LicencesRefused) return space;
  space.cloudAgents.forEach((agent) => {
    out.stderr(cloudWarning(agent, request.channel));
  });
  // Strict, as file= is: every file before this one is kept, or the message was refused at it — so the bytes kept
  // before file i are the sizes of the files before it.
  const keptBefore = files.reduce<number[]>(
    (sums, file) => [...sums, present(sums.at(-1), 'sums.at(-1)') + file.size],
    [0],
  );
  const bound = firstRefused(files, (file, i) =>
    spaceBoundRule(request.channel, space, { count: i, bytes: present(keptBefore[i], 'keptBefore[i]') }, file.size),
  );
  if (bound !== undefined) {
    out.stderr(`✗ ${bound.file.name}: ${bound.rule}\n`);
    return 'failed';
  }
  // One file's bytes held at a time while its sha256 is taken.
  const manifest = await files.reduce<Promise<ManifestEntry[]>>(
    async (entries, file) => [...(await entries), { name: file.name, size: file.size, sha256: await sha256Hex(file) }],
    Promise.resolve([]),
  );
  const answer = await client.upload(
    request.channel,
    present(request.user, 'request.user'),
    `${JSON.stringify(manifest)}\n`,
    files,
    // Named only when given: the portal's own uploads call it as they always have.
    ...(props.signal === undefined ? [] : [props.signal]),
  );
  if (!answer.ok) {
    out.stderr(answer.line);
    return 'failed';
  }
  answer.answer.files.forEach((f, i) => {
    const file = present(files[i], 'files[i]');
    out.progress(attachedLine(file.name, f));
    props.sent?.(file, f.path);
  });
  return answer.answer.upload;
}
