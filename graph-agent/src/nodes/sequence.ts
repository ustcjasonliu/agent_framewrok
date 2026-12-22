/**
 * The sequence node: runs children in order, threading each output into the
 * next input, fail-fast. Every child outcome is recorded in `ctx.state`
 * under the child's name, so later switch/react rows can inspect any stage.
 *
 * @module graph-agent/nodes/sequence
 */

import { GraphNode } from '../core/node.ts'
import type { NodeBuildOptions } from '../core/registry.ts'
import { summarizeResult, throwIfAborted, type GraphContext, type NodeResult } from '../core/types.ts'

/**
 * Sequential composition of child nodes.
 */
export class SequenceNode extends GraphNode {
  /** Child nodes in execution order. */
  readonly children: readonly GraphNode[]

  /**
   * @param options - assembler options; `children` is the ordered row list.
   */
  constructor(options: NodeBuildOptions) {
    super('sequence', options.name)
    this.children = options.children
  }

  /**
   * Run children in order.
   * @param input - the value entering the first child.
   * @param ctx - the run context.
   * @returns `{ value, outputs }` of the last child; the first failed child
   *   fails the sequence with its name and error in the message.
   */
  override async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    if (this.children.length === 0) {
      return this.fail(`sequence "${this.nodeName}" has no children`)
    }
    let current = input
    const outputs: unknown[] = []
    for (const child of this.children) {
      throwIfAborted(ctx)
      ctx.log(`sequence/${this.nodeName} → ${child.nodeType}/${child.nodeName}`)
      const result = await this.runChild(child, current, ctx)
      ctx.state[child.nodeName] = summarizeResult(result)
      if (!result.ok) {
        return this.fail(`child "${child.nodeName}" failed: ${result.error ?? 'unknown error'}`)
      }
      outputs.push(result.value)
      current = result.value
    }
    return this.pass({ value: current, outputs })
  }

  /**
   * Contain child throws into failed results so one broken child reports
   * cleanly instead of unwinding the whole run as an exception.
   * @param child - the child to run.
   * @param input - the value flowing in.
   * @param ctx - the run context.
   * @returns the child result, or a synthetic failure when it threw.
   */
  private async runChild(child: GraphNode, input: unknown, ctx: GraphContext): Promise<NodeResult> {
    try {
      return await child._execute(input, ctx)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if ((error as { code?: string }).code === 'ABORTED') throw error
      return { ok: false, error: `threw: ${message}` }
    }
  }
}