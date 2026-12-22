/**
 * The YAML assembler: turns a declarative graph spec into a tree of node
 * instances. Every `type:` resolves through the {@link NodeRegistry} —
 * built-in composite types plus scanned tool classes — so adding a tool to
 * the fixed folder immediately makes it addressable from YAML.
 *
 * @module graph-agent/core/assembler
 */

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { Graph, type GraphMeta } from './graph.ts'
import type { GraphNode } from './node.ts'
import type { NodeBuildOptions, NodeRegistry } from './registry.ts'

/** One node row in a YAML graph spec. */
export interface NodeSpec {
  /** Registry key: `sequence`, `parallel`, `switch`, `react`, `tool`, or a scanned tool name via `tool:`. */
  type: string
  /** Explicit node name; auto-generated as `<type><n>` when omitted. */
  name?: string
  /** Node config block; for `type: tool` these become the tool's static args. */
  config?: Record<string, unknown>
  /** Scanned tool name, required when `type` is `tool`. */
  tool?: string
  /** Child rows for composite nodes. */
  children?: NodeSpec[]
  /** Branch rows for switch nodes. */
  branches?: Array<{ when?: string; whenLlm?: string; node: NodeSpec }>
  /** Default branch row for switch nodes. */
  default?: NodeSpec
}

/** A whole YAML graph document. */
export interface GraphSpec {
  name?: string
  config?: Record<string, unknown>
  root: NodeSpec
}

/**
 * Parse and minimally validate a YAML graph document.
 * @param text - the raw YAML source.
 * @returns the validated spec.
 * @throws Error when the document is not a mapping or lacks `root.type`.
 */
export function parseGraphSpec(text: string): GraphSpec {
  const doc = parseYaml(text) as unknown
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new Error('graph-agent: graph spec must be a YAML mapping')
  }
  const spec = doc as Partial<GraphSpec>
  if (typeof spec.root !== 'object' || spec.root === null || typeof spec.root.type !== 'string') {
    throw new Error('graph-agent: graph spec requires "root" with a "type"')
  }
  return { name: spec.name, config: spec.config ?? {}, root: spec.root }
}

/**
 * Builds node trees from specs against one registry.
 */
export class GraphAssembler {
  private readonly registry: NodeRegistry
  private readonly counters = new Map<string, number>()

  /**
   * @param registry - the registry every `type:` resolves through.
   */
  constructor(registry: NodeRegistry) {
    this.registry = registry
  }

  /**
   * Build one node row, recursively building children/branches/fallback.
   * @param spec - the YAML row.
   * @returns the constructed node instance.
   * @throws Error on unknown type, missing `tool:` reference, or malformed rows.
   */
  build(spec: NodeSpec): GraphNode {
    if (spec.type === 'tool') {
      const toolName = spec.tool ?? spec.name
      if (!toolName) {
        throw new Error('graph-agent: "type: tool" requires a "tool:" name')
      }
      const entry = this.registry.get(toolName)
      if (!entry) {
        throw new Error(
          `graph-agent: unknown tool "${toolName}" (scanned types: ${this.registry.list().join(', ') || 'none'})`,
        )
      }
      const node = entry.factory(emptyBuildOptions(spec))
      node.registeredTool = toolName
      return node
    }
    const entry = this.registry.get(spec.type)
    if (!entry) {
      throw new Error(
        `graph-agent: unknown node type "${spec.type}" (registered: ${this.registry.list().join(', ') || 'none'})`,
      )
    }
    const children = (spec.children ?? []).map((child) => this.build(child))
    const branches = (spec.branches ?? []).map((branch) => {
      if (typeof branch.node !== 'object' || branch.node === null) {
        throw new Error('graph-agent: every switch branch requires a "node:" row')
      }
      return { when: branch.when, whenLlm: branch.whenLlm, node: this.build(branch.node) }
    })
    const fallback = spec.default ? this.build(spec.default) : undefined
    const options: NodeBuildOptions = {
      config: spec.config ?? {},
      children,
      branches,
      name: spec.name ?? this.autoName(spec.type),
      ...(fallback ? { fallback } : {}),
    }
    return entry.factory(options)
  }

  /**
   * Build a whole document into a runnable {@link Graph}.
   * @param spec - the parsed graph spec.
   * @returns the assembled graph.
   */
  assemble(spec: GraphSpec): Graph {
    const meta: GraphMeta = {
      ...(spec.name ? { name: spec.name } : {}),
      config: spec.config ?? {},
    }
    return new Graph(this.build(spec.root), meta)
  }

  private autoName(type: string): string {
    const next = (this.counters.get(type) ?? 0) + 1
    this.counters.set(type, next)
    return `${type}${next}`
  }
}

/**
 * Read, parse, and assemble a graph file.
 * @param file - path to the YAML graph.
 * @param registry - the registry every `type:` resolves through.
 * @returns the assembled graph, with `meta.source` set to the resolved path.
 * @throws Error when the file is unreadable, malformed, or references unknown types.
 */
export async function assembleFromFile(file: string, registry: NodeRegistry): Promise<Graph> {
  const abs = resolve(file)
  const text = await readFile(abs, 'utf8')
  const graph = new GraphAssembler(registry).assemble(parseGraphSpec(text))
  graph.meta.source = abs
  return graph
}

/** Empty options for leaf tool construction (no children/branches). */
function emptyBuildOptions(spec: NodeSpec): NodeBuildOptions {
  return {
    config: spec.config ?? {},
    children: [],
    branches: [],
    name: spec.name ?? spec.tool ?? 'tool',
  }
}