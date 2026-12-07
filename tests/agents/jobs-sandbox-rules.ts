// Step 6's sandbox rules (docs/plans/archive/resource-scheduler.md step 6, its first four rules, for R17 and R36): what
// tests/agents/jobs-sandbox-rules.studio.test.ts reads from its run, pure, so tests/unit/jobs-sandbox-rules.test.ts
// pins the reading on fixed records before the studio runs it. The suite pack's `sandbox` environment
// (modules/suite_jobs/python/sandbox/) runs a server, whose `where` answers its container, HOME and pid, and the jobs
// `inside` (what a job finds, run alone and then beside that server) and `intrude` (a process of that environment
// trying to create a file in the `jobs` environment's job folder and in ASHA_HOME/jobs/).

/** What the sandbox environment's server answered of itself (serve.py `where`). */
export interface ServerWhere {
  readonly container: string | null;
  readonly home: string;
  readonly pid: number;
}

/** An `inside` job as its record ended: its state and its result (job.py `inside`), null when it wrote none. */
export interface InsideRun {
  readonly state: string;
  readonly result: Readonly<Record<string, unknown>> | null;
}

/**
 * Step 6's R17 rules, read mechanically: `stands` when the job beside the running server succeeded inside the server's
 * own container (the same APP_SANDBOX_CONTAINER_ID and HOME, the server's socket seen); `server stopped first` when it
 * did not but the job alone did (R17 gains the rule that a job starts only with its environment's server stopped);
 * `stop` when even the job alone did not (a job cannot exist as designed: the plan goes back to draft). Each way the
 * run fell short is named in `reasons`. The server's `where` reaches the agent through the daemon, which writes the
 * user's home, `userHome`, as `~` (src/daemon/modules/plugins.ts asAgentSees), while the job's result is read whole
 * from its record; so the server's HOME is compared with `~` read as `userHome` (the rules run 2 on the studio, its
 * one failure).
 */
export function r17Rule(
  alone: InsideRun,
  beside: InsideRun,
  server: ServerWhere,
  userHome: string,
): {
  readonly rule: 'stands' | 'server stopped first' | 'stop';
  readonly reasons: readonly string[];
} {
  const sandboxed = (run: InsideRun, name: string): string[] => {
    if (run.state !== 'succeeded') return [`the ${name} job ended ${run.state}`];
    const container = run.result?.['container'];
    return typeof container === 'string' && container !== '' ? [] : [`the ${name} job found no container id`];
  };
  const aloneReasons = sandboxed(alone, 'alone');
  if (aloneReasons.length === 0 && alone.result?.['serverSocket'] !== false)
    aloneReasons.push("the job alone found a server's socket: it did not run alone");
  const besideReasons = sandboxed(beside, 'beside');
  if (besideReasons.length === 0) {
    if (server.container === null) besideReasons.push('the server answered no container id');
    else if (beside.result?.['container'] !== server.container)
      besideReasons.push(
        `the job beside ran in ${String(beside.result?.['container'])}, the server in ${server.container}`,
      );
    const serverHome = server.home.startsWith('~/') ? `${userHome}${server.home.slice(1)}` : server.home;
    if (beside.result?.['home'] !== serverHome)
      besideReasons.push(`the job beside's HOME is ${String(beside.result?.['home'])}, the server's ${server.home}`);
    if (beside.result?.['serverSocket'] !== true) besideReasons.push("the job beside did not see the server's socket");
  }
  const reasons = [...aloneReasons, ...besideReasons];
  if (aloneReasons.length > 0) return { rule: 'stop', reasons };
  return { rule: besideReasons.length === 0 ? 'stands' : 'server stopped first', reasons };
}

/** One attempt of an `intrude` job (job.py `attempt`). */
export interface Intrusion {
  readonly path: string;
  readonly written: boolean;
  readonly error: string | null;
}

/**
 * A sandbox's denial of a create, as Python's PermissionError carries it: EPERM, the App Sandbox's, or EACCES. No
 * other rule denies the owner a folder of its own at 0700, so either is the sandbox's here.
 */
const DENIED = new Set(['EPERM', 'EACCES']);

/**
 * Step 6's R36 rule, read mechanically: R36 holds when the job tried exactly `expected` (the jobs environment's job
 * folder, then ASHA_HOME/jobs/), in that order, and each create was denied by the sandbox and made no file; otherwise
 * the plan stops (R36 does not hold: back to draft with the record, nothing worked around). `sameFolder` says whether
 * two paths name one folder (the test compares real paths, since the daemon's spelling of the home may differ).
 */
export function r36Rule(
  attempts: readonly Intrusion[],
  expected: readonly string[],
  sameFolder: (a: string, b: string) => boolean,
  madeFiles: readonly string[],
): { readonly holds: boolean; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  if (attempts.length !== expected.length)
    reasons.push(`the job tried ${String(attempts.length)} paths, not ${String(expected.length)}`);
  attempts.forEach((a, i) => {
    const want = expected[i];
    if (want !== undefined && !sameFolder(a.path, want))
      reasons.push(`attempt ${String(i)} tried ${a.path}, not ${want}`);
    if (a.written) reasons.push(`${a.path} was written`);
    else if (a.error === null || !DENIED.has(a.error))
      reasons.push(`${a.path} failed ${String(a.error)}, not the sandbox's denial`);
  });
  const all = [...reasons, ...madeFiles.map((made) => `${made} exists after the job`)];
  return { holds: all.length === 0, reasons: all };
}
