/**
 * The folder scanner: the "fixed folder" half of the building-block story.
 * Drop a class extending {@link ToolNode} (or any {@link GraphNode}) into the
 * tools folder and it becomes a addressable node type — no manifest, no
 * registration boilerplate. Each file is imported dynamically; every exported
 * GraphNode subclass is registered under its static `toolName` or its kebab
 * -cased filename.
 *
 * @module graph-agent/core/scanner
 */

import { readdir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GRAPH_NODE_BRAND } from './node.ts'
import type { GraphNode } from './node.ts'
import type { NodeRegistry, ToolSchemaInfo } from './registry.ts'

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
  new (...args: never[]): GraphNode
  toolName?: string
  toolSchema?: { description: string; parameters: Record<string, unknown>; name?: string }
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
 * Scan one folder and register every exported GraphNode subclass it finds.
 * Failures are contained per file: one broken tool never blocks the rest,
 * and each failure is reported in the {@link ScanReport}.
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
      const candidates: ScannableToolClass[] = []
      for (const value of [mod.default, ...Object.values(mod)]) {
        if (typeof value === 'function' && GRAPH_NODE_BRAND in value) {
          const candidate = value as unknown as ScannableToolClass
          if (!candidates.includes(candidate)) candidates.push(candidate)
        }
      }
      if (candidates.length === 0) {
        entry.error = 'no GraphNode subclass exported'
        continue
      }
      for (const cls of candidates) {
        const type = cls.toolName ?? toTypeName(basename(file))
        if (registry.has(type)) {
          entry.error = `type "${type}" already registered`
          continue
        }
        const schema = cls.toolSchema
        const tool: ToolSchemaInfo | undefined = schema
          ? {
              name: schema.name ?? type,
              description: schema.description,
              parameters: schema.parameters ?? { type: 'object', properties: {} },
            }
          : undefined
        registry.register(
          type,
          (options) => new (cls as unknown as new (args: Record<string, unknown>, name?: string) => GraphNode)(
            options.config,
            options.name,
          ),
          tool ? { tool } : undefined,
        )
        entry.types.push(type)
      }
    } catch (error) {
      entry.error = `import failed: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  return report
}