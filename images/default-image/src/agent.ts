// The Hello World agent. On the channel it calls itself "hewo". Everything it
// knows about working on the channel — the shared instructions, the reply and
// send_message tools, and the common tools its recipe selects — comes from the
// SDK, and its role from its recipe's prompt, which the welcome event carries
// (docs/plans/archive/collaborating-agents.md R1): this image carries no role of its
// own, so one image serves every recipe that names it. For each message it receives, it asks the
// model (through the harness) — which may first look up the online agents with
// list_agents, or use its tools — and carries out the model's calls: a reply
// to the user, a send_message with a task for another agent or a question to
// the channel, or a consult whose answers come back to it — first saying "ok"
// in the conversation; or, asked in a call, its answer or pass to the caller.
// A pass says why. It implements one tool of
// its own, hold (image.json, src/hold.ts), which only a recipe built to stall
// selects (docs/plans/archive/patterns-phase-2.md R7).

import {
  PASS,
  ModelCallFailed,
  ToolCallInvalid,
  passInvalidCallTurn,
  passReason,
  passStatus,
  act,
  channelTurn,
  decide,
  turnPoster,
  type AgentPersona,
  type DeliveryHandler,
} from '../../../src/agent-sdk/index.js';
import { DEFAULT_MAX_TOKENS, type ChatRequest, type ConversationMessage } from '../../../src/shared/protocol.js';

/** The base name this agent joins the channel under; the channel numbers it (hewo-1, hewo-2, …). */
export const NAME = 'hewo';

/**
 * Bound on generated tokens per model call. 256, then 1,024 (agent-calls R20: a nine-request consult took 180–196
 * tokens and nine parallel send_message calls 271, probe P2), then 4,096 since 2026-10-31 (R20 as amended): the
 * 3D-modeler team's geometry modeler answers its consult with a whole manifold3d source in plain text, which truncated
 * at 1,024 and the truncated tool call killed the agent — the daemon's own request cap is 4,096. A bound, not a
 * target: at temperature 0 it changes no output that completed within the old bound. A recipe that names its own
 * `maxTokens` (a thinking modeler, docs/plans/archive/nonneural-3d-modeler.md R26(e)) has that bound instead, through
 * the welcome: helloWorldTurn's `maxTokens`, from the handler's context.
 */
export const MAX_TOKENS = DEFAULT_MAX_TOKENS;

/** Bound on list_agents rounds in one turn. */
export const MAX_ROUNDS = 3;

/** Bound on invalid replies or messages sent back to the model to fix, per message. */
export const MAX_CORRECTIONS = 2;

/**
 * The model request for one message, with the persona its recipe gives it: the prompt as its role and the tools it
 * selects. The routing eval runs exactly this, with the persona read from recipes/hello-world.json.
 */
export function helloWorldTurn(
  message: ConversationMessage,
  handle: string,
  others: readonly string[],
  persona: AgentPersona,
  maxTokens: number = MAX_TOKENS,
): ChatRequest {
  // hello-world recalls nothing: its per-agent block is the identity line and the message.
  return channelTurn({ handle, others, persona, message, maxTokens, memory: '' });
}

export const handleHelloWorld: DeliveryHandler = async (delivery, context) => {
  const { message } = delivery;
  const roster = await context.roster();
  let others = roster.map((a) => a.handle);
  // One working status for the turn, whether reply_with_files (posted inside decide) or act() says it first.
  const poster = turnPoster(delivery, context);
  const persona = {
    role: context.prompt,
    guidance: context.guidance,
    tools: context.tools.definitions,
    ...(context.nestedCalls ? { nestedCalls: true } : {}),
    ...(context.singleConsult ? { singleConsult: true } : {}),
    ...(context.answerSchema === undefined ? {} : { answerSchema: context.answerSchema }),
    ...(context.noPass ? { noPass: true } : {}),
  };
  let calls: Awaited<ReturnType<typeof decide>>;
  try {
    calls = await decide({
      model: context.model,
      request: helloWorldTurn(message, context.handle, others, persona, context.maxTokens),
      message,
      roster,
      maxRounds: MAX_ROUNDS,
      maxCorrections: MAX_CORRECTIONS,
      singleConsult: context.singleConsult,
      ...(context.answerSchema === undefined ? {} : { answerSchema: context.answerSchema }),
      tools: context.tools,
      replyWithFiles: poster.replyWithFiles,
      // A launch grant (docs/plans/archive/patterns-phase-3.md R30, R31): the turn rebuilt for the roster with the new agent on it.
      launchAgent: (recipe) => context.launchAgent(delivery.deliveryId, recipe),
      readRoster: () => context.roster(),
      rebuild: (now) =>
        helloWorldTurn(
          message,
          context.handle,
          now.map((a) => a.handle),
          persona,
          context.maxTokens,
        ),
      onRoster: (now) => {
        others = now.map((a) => a.handle);
      },
    });
  } catch (error) {
    // A failed model call — a truncated tool call among them (the 8B's degenerate transform loops against the
    // 4,096-token cap, the modeler-3d runs of 2026-11-01) — fails this turn, not the member: the asker's gather
    // times the consult out, and the next delivery still has its answerer. exitOnFailure keeps exiting at once on
    // every defect that is not the model's own failure class.
    if (error instanceof ModelCallFailed) {
      console.log(`model call failed: ${error.reason}`);
      return;
    }
    // A call turn whose model never made a valid tool call answers the caller with a pass (R23(d) of
    // docs/plans/archive/nonneural-3d-modeler.md): the gather proceeds and the member keeps its handle. Outside a call turn
    // the failure still exits, as every other defect does.
    if (error instanceof ToolCallInvalid && (await passInvalidCallTurn(error, delivery, context))) {
      console.log(`tool call invalid: ${error.message.slice(0, 200)}`);
      return;
    }
    throw error;
  }
  // The pass printed as the conversation says it, through the SDK's own text: a reason that is not a string is a
  // bare `pass`, never `pass: [object Object]` (lint-format R11).
  for (const call of calls.filter((c) => c.name === PASS)) console.log(passStatus(passReason(call)));
  await act(calls, others, delivery, context, poster);
};
