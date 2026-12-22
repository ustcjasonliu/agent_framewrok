/**
 * The node base class. Every building block — built-in composite nodes and
 * user-written tool nodes alike — is a class extending {@link GraphNode} and
 * implements `execute(input, ctx)`. That single method is the whole contract:
 * the assembler, scanner, and runner only ever call it.
 *
 * On top of `execute` sits {@link GraphNode._execute}, the funnel the engine
 * actually drives nodes through: it records each invocation's input, output,
 * and a snapshot of the shared context tree (`ctx.state`) — all three frozen
 * at invocation time so in-place mutation cannot rewrite history — plus
 * start/duration timing, into the run trace (`ctx.trace`) — and, when the run
 * carries `ctx.traceDir`, materializes the same record as a
 * `<nodeName>_<timestamp>` JSON folder and one line of the run-level
 * `trace.jsonl` timeline — then delegates to `execute`.
 * Subclasses never override or call `_execute` — they implement `execute`; the
 * base class owns the recording wrapper.
 *
 * @module graph-agent/core/node
 */

import {
  snapshotResult,
  snapshotState,
  snapshotValue,
  type GraphContext,
  type NodeExecutionRecord,
  type NodeResult,
} from './types.ts'
import { appendTraceJsonl, writeNodeTrace } from './trace-writer.ts'

/**
 * Brand symbol marking every GraphNode subclass. The scanner detects nodes
 * through this brand instead of `instanceof`: a tool file compiled against
 * `src/` and the engine loaded from `lib/` are distinct module instances
 * where `instanceof` fails but inherited statics survive.
 */
export const GRAPH_NODE_BRAND: unique symbol = Symbol.for('graph-agent.GraphNode')

/**
 * Base class for every graph node.
 *
 * Subclasses must implement {@link GraphNode.execute}. Compose by holding
 * child nodes (built by the assembler) and calling their `execute` in turn.
 */
export abstract class GraphNode {
  /** Inherited by every subclass; the scanner's duck-typing anchor. */
  static readonly [GRAPH_NODE_BRAND]: true = true
  /** Node kind, e.g. `sequence`, `react`, `tool`. */
  readonly nodeType: string
  /** Unique-per-graph name; the key this node records under in `ctx.state`. */
  readonly nodeName: string

  /**
   * @param nodeType - the kind discriminator.
   * @param nodeName - explicit name; defaults to the type when omitted.
   */
  constructor(nodeType: string, nodeName?: string) {
    this.nodeType = nodeType
    this.nodeName = nodeName ?? nodeType
  }

  /**
   * Run this node. Implementations must not throw for expected failures;
   * return `{ ok: false, error }` instead. Unexpected throws are contained
   * by composite nodes, which convert them into failed results.
   * @param input - the value flowing into this node (graph input or the
   *   previous child's output inside a sequence).
   * @param ctx - the run context: state blackboard, LLM seam, tool registry.
   * @returns the outcome envelope; `value` shape is node-type specific.
   */
  abstract execute(input: unknown, ctx: GraphContext): Promise<NodeResult>

  /**
   * The execution funnel: record this invocation, then delegate to
   * {@link GraphNode.execute}. Every engine call site drives nodes through
   * here so each node's input, output, and the shared context tree as it
   * looked at invocation time land in the run trace (`ctx.trace`) — and in a
   * per-node JSON folder when `ctx.traceDir` is set. Nodes that throw are
   * recorded as a failed output before the throw propagates (composite nodes
   * still contain it). Subclasses never touch this; they implement `execute`.
   * @param input - the value flowing into this node.
   * @param ctx - the run context; its `trace` receives the record when present.
   * @returns whatever `execute` resolves with, unchanged.
   */
  async _execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    const startedAt = new Date()
    // All three observation channels are frozen at invocation time: every
    // node shares the same state tree, and input/output objects are threaded
    // by reference — snapshotting them is what keeps the record faithful
    // when a node (or a downstream node) mutates in place.
    const context = snapshotState(ctx)
    const frozenInput = snapshotValue(input)
    const record = (output: NodeResult): NodeExecutionRecord => ({
      nodeType: this.nodeType,
      nodeName: this.nodeName,
      input: frozenInput,
      output: snapshotResult(output),
      context,
      runId: ctx.runId,
      startedAt: startedAt.toISOString(),
      durationMs: Date.now() - startedAt.getTime(),
    })
    try {
      const result = await this.execute(input, ctx)
      await this.recordExecution(ctx, record(result), startedAt)
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await this.recordExecution(ctx, record({ ok: false, error: `threw: ${message}` }), startedAt)
      throw error
    }
  }

  /**
   * Append one execution record to the in-memory trace and, when the run
   * carries `ctx.traceDir`, materialize it as a `<nodeName>_<timestamp>` JSON
   * folder (input / output / context / meta). Both channels are best-effort:
   * hand-built contexts without a trace skip the first, and filesystem
   * failures are contained into a log line so an unwritable trace directory
   * never sinks a run.
   * @param ctx - the run context.
   * @param record - the invocation record (identity, input, output, context snapshot).
   * @param startedAt - when the node was invoked.
   */
  private async recordExecution(
    ctx: GraphContext,
    record: NodeExecutionRecord,
    startedAt: Date,
  ): Promise<void> {
    ctx.trace?.push(record)
    if (ctx.traceDir !== undefined) {
      try {
        // Both disk channels are best-effort and share one containment: an
        // unwritable trace directory degrades into a single log line, never
        // sinking the run. The JSONL append is serialized per directory
        // inside trace-writer so concurrent (parallel-node) records keep
        // whole lines.
        await writeNodeTrace(ctx, record, startedAt)
        await appendTraceJsonl(ctx, record, startedAt)
      } catch (error) {
        ctx.log(`trace: could not write node trace for "${record.nodeName}": ${String(error)}`)
      }
    }
  }

  /**
   * Build a successful result.
   * @param value - the node output.
   * @returns `{ ok: true, value }`.
   */
  protected pass(value?: unknown): NodeResult {
    return { ok: true, value }
  }

  /**
   * Build a failed result.
   * @param error - human-readable failure description.
   * @returns `{ ok: false, error }`.
   */
  protected fail(error: string): NodeResult {
    return { ok: false, error }
  }
}