// The unit suite's setup file for the resource scheduler's ledger (docs/plans/archive/resource-scheduler.md A5, A22): nothing
// unless ASHA_PLAN_LEDGER names a file, as only resources-signals.test.ts and resources-inspect.test.ts set it for the
// child vitest they run over the plan's own tests (tests/helpers/plan-ledger.ts).

const file = process.env['ASHA_PLAN_LEDGER'];
if (file !== undefined) {
  const { installPlanLedger } = await import('./plan-ledger.js');
  installPlanLedger(file);
}
