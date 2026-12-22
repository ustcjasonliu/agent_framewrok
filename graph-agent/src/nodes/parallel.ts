/**
 * The parallel node: runs children concurrently under a bounded pool and
 * collects results in child order. "Multi-thread" here means async
 * concurrency — the right model for I/O-bound agent work (LLM calls, tool
 * execution, HTTP). CPU-bound work should move to worker_threads behind a
 * tool node rather than change this seam.
 *
 * Children share one `ctx.state`; each records under its own name, so
 * unique child names keep writes disjoint.
 *
 * @module graph-agent/nodes/parallel
 */

import { GraphNode } from '../core/node.ts'
import type { NodeBuildOptions } from '../core/registry.ts'
import { summarizeResult, throwIfAborted, type GraphContext, type NodeResult } from '../core/types.ts'

/** Default bounded pool size when config omits `maxConcurrency`. */
export const DEFAULT_MAX_CONCURRENCY = 5

/** One child's collected outcome. */
export interface ParallelChildOutcome {
  name: string
  nodeType: string
  ok: boolean
  value?: unknown
  error?: string
}

/**
 * Bounded concurrent composition of child nodes.
 */
export class ParallelNode extends GraphNode {
  /** Child nodes run concurrently. */
  readonly children: readonly GraphNode[]
  /** Maximum children in flight at once. */
  readonly maxConcurrency: number
  /** When true (default), the first failed child fails the whole node. */
  readonly failFast: boolean

  /**
   * @param options - assembler options; config may set `maxConcurrency`
   *   (positive integer) and `failFast` (boolean, default true).
   */
  constructor(options: NodeBuildOptions) {
    super('parallel', options.name)
    this.children = options.children
    const rawLimit = options.config.maxConcurrency
    const limit = typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit > 0
      ? rawLimit
      : DEFAULT_MAX_CONCURRENCY
    this.maxConcurrency = Math.min(limit, Math.max(this.children.length, 1))
    this.failFast = options.config.failFast !== false
  }

  /**
   * Run all children concurrently, results in child order.
   * @param input - the value every child receives (fan-out semantics).
   * @param ctx - the run context.
   * @returns `{ results, values }`; failed when any child failed and
   *   `failFast` is set (in-flight children still settle first).
   */
  override async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    if (this.children.length === 0) {
      return this.fail(`parallel "${this.nodeName}" has no children`)
    }
    throwIfAborted(ctx)
    ctx.log(`parallel/${this.nodeName} fan-out ×${this.children.length} (limit ${this.maxConcurrency})`)

    const outcomes: ParallelChildOutcome[] = new Array(this.children.length)
    let nextIndex = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = nextIndex++
        if (index >= this.children.length) return
        throwIfAborted(ctx)
        const child = this.children[index] as GraphNode
        ctx.log(`parallel/${this.nodeName} → ${child.nodeType}/${child.nodeName}`)
        const result = await runContained(child, input, ctx)
        ctx.state[child.nodeName] = summarizeResult(result)
        outcomes[index] = {
          name: child.nodeName,
          nodeType: child.nodeType,
          ok: result.ok,
          ...(result.ok ? { value: result.value } : { error: result.error }),
        }
      }
    }
    const workers: Promise<void>[] = []
    for (let i = 0; i < this.maxConcurrency; i++) workers.push(worker())
    // Close the parent trace only after all in-flight children have finished recording.
    const settled = await Promise.allSettled(workers)
    const rejected = settled.find((worker) => worker.status === 'rejected')
    if (rejected) throw rejected.reason

    const failed = outcomes.find((outcome) => !outcome.ok)
    if (failed && this.failFast) {
      return this.fail(`child "${failed.name}" failed: ${failed.error ?? 'unknown error'}`)
    }
    return this.pass({
      results: outcomes,
      values: outcomes.filter((o) => o.ok).map((o) => o.value),
    })
  }
}

/** Contain a child throw into a failed result (abort propagates). */
async function runContained(child: GraphNode, input: unknown, ctx: GraphContext): Promise<NodeResult> {
  try {
    return await child._execute(input, ctx)
  } catch (error) {
    if ((error as { code?: string }).code === 'ABORTED') throw error
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `threw: ${message}` }
  }
}