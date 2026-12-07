// `asha --set-tenant name=<name> path=<absolute executable path> claimGiB=<n>` and `asha --unset-tenant name=<name>`
// (docs/plans/archive/resource-scheduler.md R4): a server that is not asha's, and the memory the scheduler counts it at while
// it runs. The CLI alone writes `ASHA_HOME/tenants.json`; a running daemon reads it at its next decision.

import { LockHeld } from '../daemon/process/index.js';
import { TenantRefused, setTenant, unsetTenant } from '../daemon/resources/index.js';
import { EXIT } from '../shared/lines.js';
import { ensureHome, harnessPaths } from '../shared/paths.js';
import type { Ctx } from './commands.js';

const SET_USAGE = 'usage: asha --set-tenant name=<name> path=<absolute executable path> claimGiB=<n>\n';
const UNSET_USAGE = 'usage: asha --unset-tenant name=<name>\n';

/** What `words` makes of a command's words: each value by its key, or what is wrong with them. */
type Words = { readonly given: ReadonlyMap<string, string> } | { readonly problem: string };

/** `key=value` words of `keys`, each exactly once and nothing else, or what is wrong with them. */
function words(argv: readonly string[], keys: readonly string[]): Words {
  const given = new Map<string, string>();
  for (const arg of argv) {
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg : arg.slice(0, eq);
    if (eq === -1 || !keys.includes(key)) return { problem: `unrecognized argument: ${arg}` };
    if (given.has(key)) return { problem: `${key}= given twice` };
    given.set(key, arg.slice(eq + 1));
  }
  const missing = keys.filter((key) => !given.has(key)).map((key) => key + '=');
  return missing.length === 0 ? { given } : { problem: `${missing.join(', ')} required` };
}

/** Runs `change` on the home's tenants file; a refusal or a held lock is one ✗ line, exit 1. */
async function changing(
  ctx: Ctx,
  change: (props: Parameters<typeof setTenant>[0]) => Promise<string>,
): Promise<number> {
  const paths = harnessPaths(ctx.env);
  await ensureHome(paths);
  try {
    ctx.stdout(await change({ home: paths.home, pid: ctx.pid, isAlive: ctx.isAlive, logger: ctx.createLogger(paths) }));
    return EXIT.ok;
  } catch (error) {
    if (!(error instanceof TenantRefused || error instanceof LockHeld)) throw error;
    ctx.stderr(`✗ ${error.message}\n`);
    return EXIT.failed;
  }
}

/** --set-tenant: declares one tenant, or replaces the one of its name; its fields checked as R4 bounds them. */
export async function setTenantCommand(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const parsed = words(argv, ['name', 'path', 'claimGiB']);
  if ('problem' in parsed) {
    ctx.stderr(`${parsed.problem}\n${SET_USAGE}`);
    return EXIT.usage;
  }
  const { given } = parsed;
  const claim = given.get('claimGiB') ?? '';
  const tenant = {
    name: given.get('name') ?? '',
    path: given.get('path') ?? '',
    // A whole number: matches "305", rejects "30.5" and "-1".
    claimGiB: /^\d+$/.test(claim) ? Number(claim) : Number.NaN,
  };
  return changing(ctx, async (props) => {
    await setTenant(props, tenant);
    return `tenant ${tenant.name} declared: ${tenant.path}, ${String(tenant.claimGiB)} GiB while it runs\n`;
  });
}

/** --unset-tenant: removes the tenant of that name; one not declared is a ✗ line. */
export async function unsetTenantCommand(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const parsed = words(argv, ['name']);
  if ('problem' in parsed) {
    ctx.stderr(`${parsed.problem}\n${UNSET_USAGE}`);
    return EXIT.usage;
  }
  const { given } = parsed;
  const name = given.get('name') ?? '';
  return changing(ctx, async (props) => {
    if (!(await unsetTenant(props, name))) throw new TenantRefused(`no tenant ${name} is declared`);
    return `tenant ${name} removed\n`;
  });
}
