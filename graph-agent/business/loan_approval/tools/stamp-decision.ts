/**
 * Business tool: stamps a decision onto the flow. One class, three uses —
 * the risk gate references it three times with distinct instance names and
 * per-use `decision`/`label` config. No `toolSchema`: a pure orchestration
 * leaf that is never offered to the model (YAML-only by design).
 *
 * @module graph-agent/business/loan_approval/tools/stamp-decision
 */

import { ToolNode } from '../../../src/nodes/tool.ts'
import type { GraphContext, NodeResult } from '../../../src/core/types.ts'

/**
 * Returns `{ decision, label }` from its static config.
 */
export class StampDecisionTool extends ToolNode {
  static override toolName = 'stamp-decision'

  /**
   * @param input - the value flowing through the switch branch (ignored).
   * @param ctx - the run context.
   * @returns `{ decision, label }` taken from the reference-row config.
   */
  override async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    const args = this.mergedArgs(input)
    const decision = typeof args.decision === 'string' && args.decision !== '' ? args.decision : 'undetermined'
    const label = typeof args.label === 'string' ? args.label : decision
    ctx.log(`stamp-decision: ${decision}`)
    return this.pass({ decision, label })
  }
}