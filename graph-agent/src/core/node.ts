/**
 * The node base class. Every building block — built-in composite nodes and
 * user-written tool nodes alike — is a class extending {@link GraphNode} and
 * implements `execute(input, ctx)`. That single method is the whole contract:
 * the assembler, scanner, and runner only ever call it.
 *
 * @module graph-agent/core/node
 */

import type { GraphContext, NodeResult } from './types.ts'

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