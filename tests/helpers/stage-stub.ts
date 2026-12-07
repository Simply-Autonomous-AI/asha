// The stage suite's stub team and the pack it stands in for (the web repository's plan stage-e2e.md, R12), for the
// shipped tests/unit/suite-app-stage.test.ts: tools/stage-e2e/place-stub.mts, which places the one over the other,
// is left out of the public export with the pack, so its internal twin, tests/unit/suite-app-stage-tree.test.ts,
// asserts these equal its own (the short review of 2026-12-06, L3).

/** The stub's own id, as the tree holds it. */
export const STAGE_STUB_ID = 'suite_app_stage';

/** The pack the stub stands in for, whose commands the member's turn is granted. */
export const STAGE_PLACED_ID = 'image_generation';
