/** The engine dispatches nodes through _execute to record every invocation. */
import { throwIfAborted, type GraphContext, type NodeResult } from './types.ts'
import { finishInvocation, startInvocation, storeInvocation } from './trace-writer.ts'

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
 * child nodes (built by the assembler) and calling their `_execute` in turn.
 */
export abstract class GraphNode {
  /** Inherited by every subclass; the scanner's duck-typing anchor. */
  static readonly [GRAPH_NODE_BRAND]: true = true
  /** Node kind, e.g. `sequence`, `react`, `tool`. */
  readonly nodeType: string
  /** Unique-per-graph name; the key this node records under in `ctx.state`. */
  readonly nodeName: string
  /** Set by the assembler for YAML tool references, including renamed tools. */
  registeredTool?: string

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

  /** Allow leaves to describe their effective arguments without changing data flow. */
  protected traceInput(input: unknown): unknown {
    return input
  }

  /** Freeze inputs at dispatch and outputs at completion, even on throws or cancellation. */
  async _execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    const { nodeType, nodeName } = this
    const toolName = ctx.step?.kind === 'tool-call' ? ctx.step.toolName : this.registeredTool
    const identity = { nodeType, nodeName, ...(toolName ? { toolName } : {}) }
    const { scope, snapshot } = startInvocation(ctx, { kind: 'node', ...identity }, this.traceInput(input))
    let output: NodeResult
    try {
      throwIfAborted(scope)
      output = await this.execute(input, scope)
      return output
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      output = { ok: false, error: `threw: ${message}` }
      throw error
    } finally {
      await storeInvocation(scope, {
        ...snapshot, ...identity, ...finishInvocation(scope, output!),
      })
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
