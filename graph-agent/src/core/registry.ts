/**
 * The node registry: a name → factory map with reversible registrations.
 * Built-in composite types and folder-scanned tool classes both land here,
 * and the assembler resolves every YAML `type:` through it. Following the
 * DeepSeek Harness convention, `register()` returns a disposer — removing a
 * registration is a first-class operation, not a lifecycle accident.
 *
 * @module graph-agent/core/registry
 */

import type { GraphNode } from './node.ts'

/** Everything the assembler hands to a factory when building one node. */
export interface NodeBuildOptions {
  /** The YAML `config:` block for this node, already defaulted by the node. */
  config: Record<string, unknown>
  /** Constructed child nodes (sequence/parallel); empty for leaves. */
  children: GraphNode[]
  /** Constructed switch branches (switch only). */
  branches: Array<{ when?: string; whenLlm?: string; node: GraphNode }>
  /** Constructed default/fallback node (switch only), when present. */
  fallback?: GraphNode
  /** The node's resolved name (explicit in YAML, or auto-generated). */
  name: string
}

/** Builds one node instance from assembler-resolved options. */
export type NodeFactory = (options: NodeBuildOptions) => GraphNode

/** Model-facing tool declaration extracted from a scanned tool class. */
export interface ToolSchemaInfo {
  name: string
  description: string
  /** JSON Schema object describing the tool arguments. */
  parameters: Record<string, unknown>
}

/** One registry entry: the factory plus optional tool schema metadata. */
export interface RegistryEntry {
  factory: NodeFactory
  /** Present for scanned tool classes; drives ReactNode tool declarations. */
  tool?: ToolSchemaInfo
}

/**
 * A scoped, disposable collection of node factories.
 */
export class NodeRegistry {
  private readonly entries = new Map<string, RegistryEntry>()

  /**
   * Register one node type.
   * @param type - the YAML `type:` discriminator (or scanned tool name).
   * @param factory - builds instances from assembler options.
   * @param meta - optional tool schema for model-facing exposure.
   * @returns the disposer that removes exactly this registration.
   * @throws Error when `type` is already registered (duplicate names fail loud).
   */
  register(type: string, factory: NodeFactory, meta?: { tool?: ToolSchemaInfo }): () => void {
    if (this.entries.has(type)) {
      throw new Error(`graph-agent: duplicate node type "${type}"`)
    }
    this.entries.set(type, { factory, tool: meta?.tool })
    return () => {
      this.entries.delete(type)
    }
  }

  /**
   * Resolve one entry.
   * @param type - the registered type name.
   * @returns the entry, or undefined when nothing is registered under it.
   */
  get(type: string): RegistryEntry | undefined {
    return this.entries.get(type)
  }

  /**
   * Check registration without resolving.
   * @param type - the registered type name.
   * @returns true when a factory is registered.
   */
  has(type: string): boolean {
    return this.entries.has(type)
  }

  /**
   * List every registered type name, in registration order.
   * @returns the type names.
   */
  list(): string[] {
    return [...this.entries.keys()]
  }

  /**
   * Project the model-facing tool declarations of every entry that carries
   * one — what ReactNode offers to the LLM.
   * @returns tool specs sorted by name for stable prompt prefixes.
   */
  toolSchemas(): ToolSchemaInfo[] {
    const schemas: ToolSchemaInfo[] = []
    for (const entry of this.entries.values()) {
      if (entry.tool) schemas.push(entry.tool)
    }
    return schemas.sort((a, b) => a.name.localeCompare(b.name))
  }
}