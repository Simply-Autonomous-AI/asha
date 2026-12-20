// A launch of the coding team runs one task (docs/plans/archive/coding-team.md, the Requirements' opening; R1, A1): the first
// user message to the director is the run's task, and any other delivery — a second task while the run goes on, or
// after it — is answered SECOND_TASK and changes nothing: no run starts, no consult is asked. A gather of the run's
// consult in flight arrives beside the task in hand (serveAgent's `whileBusy`) and settles that consult (Answered 38).

import type { AgentContext, DeliveryHandler } from '../../../src/agent-sdk/index.js';
import type { Delivery } from '../../../src/shared/protocol.js';
import { SECOND_TASK } from './protocol.js';

/** The director's two SDK hooks: the delivery handler and the one for deliveries beside the task in hand. */
export interface OneTask {
  readonly handler: DeliveryHandler;
  readonly whileBusy: (delivery: Delivery, inHand: Delivery, context: AgentContext) => Promise<void>;
}

/**
 * The hooks of a launch that runs one task: `run` is started by the first delivery alone; `gathered` says whether a
 * delivery beside the task is a gather of the run's consult in flight, which the run itself takes.
 */
export function oneTask(props: {
  readonly run: (delivery: Delivery, context: AgentContext) => Promise<void>;
  readonly gathered: (delivery: Delivery) => boolean;
}): OneTask {
  let ran = false;
  const second = async (delivery: Delivery, context: AgentContext): Promise<void> => {
    await context.post({ conversation: delivery.message.conversation, kind: 'output', text: SECOND_TASK });
  };
  return {
    handler: async (delivery, context) => {
      if (ran) {
        await second(delivery, context);
        return;
      }
      ran = true;
      await props.run(delivery, context);
    },
    whileBusy: async (delivery, _inHand, context) => {
      if (props.gathered(delivery)) return;
      await second(delivery, context);
    },
  };
}
