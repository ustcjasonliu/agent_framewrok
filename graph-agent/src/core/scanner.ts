/**
 * The folder scanner: the "fixed folder" half of the building-block story.
 * Drop any tool into the tools folder and it becomes an addressable node
 * type — no manifest, no registration boilerplate. The engine contract is a
 * single method, `execute(input, ctx) → { ok, value | error }`; extending
 * {@link ToolNode} is optional sugar (static args, mergedArgs, pass/fail).
 *
 * Each file is imported dynamically. Every exported value implementing the
 * contract is registered under its static `toolName` (classes) or its
 * kebab-cased filename:
 * - a class whose instances have `execute` — duck-typed, no inheritance
 *   required; constructed with `(config, name)`
 * - an object literal with an `execute` method — a stateless singleton tool
 * - a {@link GraphNode} subclass (ToolNode or otherwise) — registered as-is
 *
 * @module graph-agent/core/scanner
 */

import { readdir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GRAPH_NODE_BRAND, GraphNode } from './node.ts'
import type { GraphContext, NodeResult } from './types.ts'
import type { ToolLike } from '../nodes/tool.ts'
import type { NodeBuildOptions, NodeRegistry, ToolSchemaInfo } from './registry.ts'

/** One scanned file's contribution (or failure). */
export interface ScanReportEntry {
  file: string
  /** Registered type names this file contributed. */
  types: string[]
  /** Import or registration failure description, when the file failed. */
  error?: string
}

/** Aggregate outcome of one scan. */
export interface ScanReport {
  dir: string
  entries: ScanReportEntry[]
}

/** The static surface a scanned tool class may declare. */
interface ScannableToolClass {
  new (...args: never[]): unknown
  toolName?: string
  toolSchema?: { description: string; parameters: Record<string, unknown>; name?: string }
  readonly prototype?: { execute?: unknown }
}

/** A stateless singleton tool: an object literal with an execute method. */
interface ToolObject {
  execute(input: unknown, ctx: GraphContext): Promise<NodeResult>
}

/** Anything the scanner registers: a class or an object implementing execute. */
type ToolCandidate = ScannableToolClass | ToolObject

/** The constructor convention class tools follow: optional (config, name). */
type ToolConstructor = new (args?: Record<string, unknown>, name?: string) => unknown

/**
 * Adapts a duck-typed tool to the engine's GraphNode contract: nodeType
 * `tool`, the resolved node name, delegated execution. ToolNode stays
 * available as optional sugar — the engine only ever needs this one method.
 */
class ToolAdapter extends GraphNode {
  private readonly tool: ToolLike

  constructor(tool: ToolLike, name: string) {
    super('tool', name)
    this.tool = tool
  }

  override async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    return this.tool.execute(input, ctx)
  }
}

/** Detect an exported value that implements the execute contract. */
function asToolCandidate(value: unknown): ToolCandidate | undefined {
  if (typeof value === 'function') {
    const cls = value as ScannableToolClass
    // A GraphNode subclass (ToolNode or otherwise), or any class whose
    // instances carry execute — inheritance from the engine is never required.
    if (GRAPH_NODE_BRAND in cls) return cls
    if (typeof cls.prototype?.execute === 'function') return cls
    return undefined
  }
  if (typeof value === 'object' && value !== null) {
    const obj = value as { execute?: unknown }
    if (typeof obj.execute === 'function') return obj as ToolObject
  }
  return undefined
}

/** Build the node one registered tool type produces for an assembler row. */
function buildToolNode(cls: ToolCandidate, options: NodeBuildOptions): GraphNode {
  if (typeof cls === 'function') {
    const instance: unknown = new (cls as unknown as ToolConstructor)(options.config, options.name)
    if (GRAPH_NODE_BRAND in cls && typeof (instance as GraphNode).execute === 'function') {
      return instance as GraphNode
    }
    return new ToolAdapter(instance as ToolLike, options.name)
  }
  return new ToolAdapter(cls, options.name)
}

/**
 * Convert `current-time.ts` to `current-time`, `WordCount` to `word-count`.
 * @param raw - the filename (without extension) or class name.
 * @returns a kebab-case type name.
 */
export function toTypeName(raw: string): string {
  return raw
    .replace(/\.(ts|js|mts|mjs)$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[\s_]+/g, '-')
    .toLowerCase()
}

/**
 * Scan one folder and register every exported tool implementation it finds
 * (any class or object with `execute`; GraphNode/ToolNode inheritance is
 * optional). Failures are contained per file: one broken tool never blocks
 * the rest, and each failure is reported in the {@link ScanReport}.
 * @param dir - the fixed tools folder (absolute, or resolved against cwd).
 * @param registry - the registry to register discovered types into.
 * @returns a report of what loaded and what failed.
 */
export async function scanToolFolder(dir: string, registry: NodeRegistry): Promise<ScanReport> {
  const abs = resolve(dir)
  const report: ScanReport = { dir: abs, entries: [] }
  let names: string[]
  try {
    const dirents = await readdir(abs, { withFileTypes: true })
    names = dirents
      .filter((d) => d.isFile() && /\.(ts|js|mts|mjs)$/.test(d.name) && !d.name.endsWith('.d.ts'))
      .map((d) => d.name)
      .sort()
  } catch (error) {
    report.entries.push({ file: abs, types: [], error: `cannot read folder: ${String(error)}` })
    return report
  }

  for (const file of names) {
    const entry: ScanReportEntry = { file, types: [] }
    report.entries.push(entry)
    try {
      const moduleUrl = pathToFileURL(join(abs, file)).href
      const mod = (await import(moduleUrl)) as Record<string, unknown>
      const candidates: ToolCandidate[] = []
      for (const value of [mod.default, ...Object.values(mod)]) {
        const candidate = asToolCandidate(value)
        if (candidate !== undefined && !candidates.includes(candidate)) candidates.push(candidate)
      }
      if (candidates.length === 0) {
        entry.error = 'no tool exported (a class or object with execute())'
        continue
      }
      for (const cls of candidates) {
        const statics = cls as ScannableToolClass
        const type = statics.toolName ?? toTypeName(basename(file))
        if (registry.has(type)) {
          entry.error = `type "${type}" already registered`
          continue
        }
        const schema = statics.toolSchema
        const tool: ToolSchemaInfo | undefined = schema
          ? {
              name: schema.name ?? type,
              description: schema.description,
              parameters: schema.parameters ?? { type: 'object', properties: {} },
            }
          : undefined
        registry.register(type, (options) => buildToolNode(cls, options), tool ? { tool } : undefined)
        entry.types.push(type)
      }
    } catch (error) {
      entry.error = `import failed: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  return report
}