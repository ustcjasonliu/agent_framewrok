/**
 * Example scanned tool: echoes text back. The default mock provider's script
 * calls it, so it doubles as the offline demo workhorse.
 *
 * @module graph-agent/tools/echo
 */

import { ToolNode } from '../src/nodes/tool.ts'
import type { GraphContext, NodeResult } from '../src/core/types.ts'

/**
 * Echoes `args.text` (or the incoming input when `text` is absent).
 */
export class EchoTool extends ToolNode {
  static override toolName = 'echo'

  static override toolSchema = {
    description: 'Echo the given text back unchanged.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The text to echo.' },
      },
      required: ['text'],
    },
  }

  /**
   * @param input - runtime input; `text` arg wins, scalar input is echoed.
   * @returns the outcome envelope carrying the echoed text.
   */
  override async execute(input: unknown, _ctx: GraphContext): Promise<NodeResult> {
    const args = this.mergedArgs(input)
    const text = typeof args.text === 'string' ? args.text : typeof input === 'string' ? input : JSON.stringify(input ?? null)
    return this.pass(text)
  }
}