// The bounds the CLI and the portal's page both wait with (docs/plans/archive/portal.md R18): one module, imported by both,
// so the page can never wait longer, or less, than the command it stands for. Browser-safe: it imports nothing.

/** A JSON request to the daemon's control API: health, telemetry, state, a report, a stop. */
export const HEALTH_TIMEOUT_MS = 3_000;
/** Silence on a stream — no event and no heartbeat — that ends it (the daemon's heartbeats come every 10 s). */
export const STREAM_IDLE_MS = 60_000;
/** An upload's answer (docs/plans/archive/agent-files.md R3a): the daemon answers within 240 s; a client waits 20 s more. */
export const UPLOAD_ANSWER_MS = 260_000;
/** The slowest an upload's body is taken to arrive, as the daemon's copy bound assumes: half a megabyte a second. */
const UPLOAD_MIN_BYTES_PER_S = 500_000;
const MS_PER_S = 1_000;
/**
 * An upload's answer for a body of `bytes` (2026-12-07: an upload has no largest size): UPLOAD_ANSWER_MS, and the bytes
 * at half a megabyte a second, as the daemon's own bound on the copy grows with them.
 */
export function uploadAnswerMs(bytes: number): number {
  return UPLOAD_ANSWER_MS + Math.ceil((bytes * MS_PER_S) / UPLOAD_MIN_BYTES_PER_S);
}
/** A returned file's body: no bytes for this long ends the download (agent-files R12a). */
export const DOWNLOAD_IDLE_MS = 30_000;
/**
 * How long a stop may take before the client says the daemon is still running: a daemon's slowest clean stop is an
 * agent's stop grace (AGENT_STOP_GRACE_MS, 2,230 s, one model call at its bound and the drain's margins; a loop image's
 * call, which has no bound, is cut at the drain's end, docs/plans/archive/coding-agent.md R26), a persisted
 * channel's final checkpoint after it (5 s), the isolation reclaim (about 1 s), then a model server's 10 s SIGTERM grace
 * (docs/plans/archive/agent-persistence.md R10): 2,245 s, inside the grace and 20 s. (90,000 until film-crew decision 86, 2026-11-18, raised the model-call bound.)
 */
export const SERVER_STOP_MS = 2_250_000;
