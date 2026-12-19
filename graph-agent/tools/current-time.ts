/**
 * Example scanned tool: the current UTC timestamp.
 *
 * @module graph-agent/tools/current-time
 */

import { ToolNode } from '../src/nodes/tool.ts'
import type { GraphContext, NodeResult } from '../src/core/types.ts'

/**
 * Returns the current time as an ISO-8601 string.
 */
export class CurrentTimeTool extends ToolNode {
  static override toolName = 'current-time'

  static override toolSchema = {
    description: 'Return the current UTC time as an ISO-8601 string.',
    parameters: { type: 'object', properties: {} },
  }

  /**
   * @returns the outcome envelope carrying the ISO timestamp.
   */
  override async execute(_input: unknown, _ctx: GraphContext): Promise<NodeResult> {
    return this.pass(new Date().toISOString())
  }
}