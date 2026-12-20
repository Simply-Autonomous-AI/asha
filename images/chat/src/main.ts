// Chat's agent (docs/plans/chat.md; part 3 tasks, T5a, T18; R172): the image's entry, one call. Its persisted folder is
// `/workspace`, image.json's workspace, which the daemon saves and restores; run.ts holds the agent and its erase mode.

import { runChat } from './run.js';

await runChat({ workspace: '/workspace' });
