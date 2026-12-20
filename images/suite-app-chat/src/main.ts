// TEST-ONLY IMAGE — never shipped: `images/suite-*` and `dist/images/suite-*` are left out of every release
// (tools/release/pack.mts, NOT_SHIPPED and the dist clean-up; guarded by tests/unit/suite-app-chat.test.ts).
//
// The scripted twin of Chat's image (docs/plans/chat.md; part 3 tasks, T20): Chat's own answering loop, store and API over
// the persisted /workspace, with a scripted model and a scripted search (twin.ts, script.ts).
import { runTwin } from './twin.js';

await runTwin({ workspace: '/workspace' });
