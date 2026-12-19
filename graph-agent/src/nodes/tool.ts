/**
 * The tool node base class. A tool is the leaf of every graph: a class with
 * a static model-facing schema and an `execute` that turns arguments into a
 * value. Drop a subclass into the fixed tools folder and the scanner makes
 * it addressable both from YAML (`type: tool, tool: <name>`) and from
 * ReactNode tool-calling (its `toolSchema` becomes the LLM declaration).
 *
 * @module graph-agent/nodes/tool
 */

import { GraphNode } from '../core/node.ts'
import type { GraphContext, NodeResult } from '../core/types.ts'

/** The static model-facing declaration a tool class exposes. */
export interface ToolSchemaDeclaration {
  /** Override the registration name; defaults to the kebab-case file name. */
  name?: string
  /** One-sentence description shown to the model. */
  description: string
  /** JSON Schema object for the arguments. */
  parameters: Record<string, unknown>
}

/**
 * Base class for user-written tool nodes.
 *
 * Subclasses implement {@link ToolNode.execute}; `this.args` carries the
 * static config from the YAML row merged with the runtime input.
 */
export abstract class ToolNode extends GraphNode {
  /** Registry name override; defaults to the kebab-case filename. */
  static toolName?: string
  /** Model-facing schema; when absent the tool is YAML-only (no LLM exposure). */
  static toolSchema?: ToolSchemaDeclaration

  /** Static args from the YAML `config:` block (or ReactNode call args). */
  readonly args: Record<string, unknown>

  /**
   * @param args - static args from the assembler row.
   * @param name - resolved node name; defaults to the static toolName.
   */
  constructor(args: Record<string, unknown> = {}, name?: string) {
    super('tool', name ?? (new.target as { toolName?: string }).toolName ?? 'tool')
    this.args = args
  }

  /**
   * Merge static args with the runtime input (input wins on key collisions
   * when it is an object; a scalar input is passed through as `input`).
   * @param input - the value flowing into this node.
   * @returns the merged argument object tools should read.
   */
  protected mergedArgs(input: unknown): Record<string, unknown> {
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
      return { ...this.args, ...(input as Record<string, unknown>) }
    }
    return { ...this.args, input }
  }

  /**
   * Run the tool. Expected failures return `{ ok: false, error }`; the
   * ReactNode turns that into an error tool-result message the model can
   * recover from, mirroring the DeepSeek Harness tool contract.
   * @param input - runtime input (YAML flow value or parsed call arguments).
   * @param ctx - the run context.
   * @returns the outcome envelope; `value` is any JSON-serializable result.
   */
  abstract override execute(input: unknown, ctx: GraphContext): Promise<NodeResult>
}