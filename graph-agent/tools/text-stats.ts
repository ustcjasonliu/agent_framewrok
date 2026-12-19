/**
 * Example scanned tool: character/word/line counts of a text.
 *
 * @module graph-agent/tools/text-stats
 */

import { ToolNode } from '../src/nodes/tool.ts'
import type { GraphContext, NodeResult } from '../src/core/types.ts'

/**
 * Counts chars, words, and lines of `args.text`.
 */
export class TextStatsTool extends ToolNode {
  static override toolName = 'text-stats'

  static override toolSchema = {
    description: 'Count characters, words, and lines of the given text.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The text to measure.' },
      },
      required: ['text'],
    },
  }

  /**
   * @param input - runtime input carrying (or being) the text.
   * @returns the outcome envelope with `{ chars, words, lines }`.
   */
  override async execute(input: unknown, _ctx: GraphContext): Promise<NodeResult> {
    const args = this.mergedArgs(input)
    const text = typeof args.text === 'string' ? args.text : typeof input === 'string' ? input : ''
    if (text === '') {
      return this.fail('text-stats requires a non-empty "text" argument')
    }
    return this.pass({
      chars: text.length,
      words: text.split(/\s+/).filter((w) => w.length > 0).length,
      lines: text.split('\n').length,
    })
  }
}