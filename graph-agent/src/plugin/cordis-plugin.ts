/**
 * The Cordis function plugin: graph-agent's presence inside DeepSeek Harness.
 * It reuses the dsh framework as third-party packages — `@deepseek-ai/cordis`
 * for the plugin lifecycle, `@deepseek-ai/dsh-tools` `defineTool` for the
 * model-facing tool contract (guards, approval, sandbox, and logging all
 * apply for free), and `@deepseek-ai/schemastery` for the config schema.
 *
 * The plugin mounts the graph engine as two dsh tools:
 * - `run_graph` — assemble a YAML graph and run it with the task input.
 * - `list_graphs` — list the graphs available under the configured dir.
 *
 * @module graph-agent/plugin/cordis-plugin
 */

import { readdir } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { assembleFromFile } from '../core/assembler.ts'
import { NodeRegistry } from '../core/registry.ts'
import { scanToolFolder, type ScanReport } from '../core/scanner.ts'
import { createLLMProvider, type ProviderKind } from '../llm/index.ts'
import { registerBuiltinNodes } from '../nodes/index.ts'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'graph-agent'

/** The tool registry service this plugin mounts into. */
export const inject = ['tools']

/** Plugin configuration, validated by the Loader against {@link Config}. */
export interface Config {
  /** Graph specs folder; relative paths resolve against the package root. */
  graphsDir?: string
  /** Scanned tool-node folder; relative paths resolve against the package root. */
  toolsDir?: string
  /** Graph name (or file) used when `run_graph` omits one. */
  defaultGraph?: string
  /** LLM provider kind: auto | mock | deepseek | omlx | openai. */
  llmProvider?: string
  /** Model route override for every run. */
  model?: string
  /** Optional trace root relative to the package root. Empty disables disk traces. */
  traceDir?: string
}

/** Schemastery config for Loader defaults. */
export const Config: z<Config> = z.object({
  graphsDir: z.string().default('./graphs'),
  toolsDir: z.string().default('./tools'),
  defaultGraph: z.string().default('demo'),
  llmProvider: z.string().default('auto'),
  model: z.string().default(''),
  traceDir: z.string().default(''),
})

/** Canonical text output shared by both tools. */
const TEXT_OUTPUT = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

/** The package root, derived from this module's location (lib/plugin/ → ../../). */
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * Mount the graph engine. Registration is an effect: the dsh fiber unwinds
 * the tool registrations when this plugin unloads.
 * @param ctx - the Cordis context carrying the `tools` service.
 * @param config - Loader-resolved plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)

  const toolsDir = resolvePath(config.toolsDir ?? './tools')
  const graphsDir = resolvePath(config.graphsDir ?? './graphs')
  const traceDir = config.traceDir ? resolvePath(config.traceDir) : undefined
  const providerKind = (config.llmProvider ?? 'auto') as ProviderKind
  const modelOverride = config.model && config.model !== '' ? config.model : undefined

  // Scan once, lazily awaited by the first tool call; a broken tools folder
  // degrades to "no scanned tools", never to a failed plugin load.
  let scanPromise: Promise<ScanReport> | undefined
  const ensureScanned = (): Promise<ScanReport> => {
    scanPromise ??= scanToolFolder(toolsDir, registry)
    return scanPromise
  }

  const resolveGraphFile = (ref: string | undefined): string => {
    const value = ref && ref.trim() !== '' ? ref.trim() : config.defaultGraph ?? 'demo'
    if (isAbsolute(value)) return value
    if (/\.(ya?ml)$/i.test(value)) return resolve(graphsDir, value)
    return resolve(graphsDir, `${value}.yaml`)
  }

  ctx.tools.register(
    defineTool({
      name: 'run_graph',
      host: 'independent',
      description:
        'Run a YAML-composed graph agent (sequence / parallel / switch / react / tool nodes) and return its result. ' +
        'The graph drives deterministic control flow; only react nodes consult the model. ' +
        'Use list_graphs to see available graphs.',
      parameters: {
        graph: {
          type: 'string',
          description: 'Graph name or .yaml file under the graphs dir. Defaults to the configured default graph.',
        },
        input: {
          type: 'string',
          required: true,
          description: 'The task input handed to the graph root node.',
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      execute: async (args, exec) => {
        await ensureScanned()
        const file = resolveGraphFile(typeof args.graph === 'string' ? args.graph : undefined)
        const graph = await assembleFromFile(file, registry)
        const provider = createLLMProvider(providerKind, modelOverride ? { model: modelOverride } : {})
        const result = await graph.run(args.input, {
          llm: provider,
          tools: registry,
          signal: exec.signal,
          traceDir,
        })
        return JSON.stringify(
          {
            ok: result.ok,
            runId: result.runId,
            stepCount: result.events.filter((event) => event.phase === 'start').length,
            traceDir: result.traceDir,
            graph: graph.meta.name ?? file,
            ...(result.ok ? { value: result.value } : { error: result.error }),
            state: result.state,
            logs: result.logs.slice(-50),
          },
          null,
          2,
        )
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'list_graphs',
      host: 'independent',
      description: 'List the YAML graph specs available to run_graph, with the scanned tool-node types.',
      parameters: {},
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      execute: async (_args, exec) => {
        const scan = await ensureScanned()
        exec.signal.throwIfAborted()
        let files: string[] = []
        try {
          const dirents = await readdir(graphsDir)
          files = dirents.filter((f) => /\.(ya?ml)$/i.test(f)).sort()
        } catch {
          files = []
        }
        return JSON.stringify(
          {
            graphsDir,
            graphs: files,
            toolsDir,
            scannedTools: scan.entries.flatMap((e) => e.types),
            scanFailures: scan.entries.filter((e) => e.error).map((e) => ({ file: e.file, error: e.error })),
            builtinTypes: ['sequence', 'parallel', 'switch', 'react', 'tool'],
          },
          null,
          2,
        )
      },
    }),
  )
}

/** Resolve a config path: absolute wins, otherwise relative to the package root. */
function resolvePath(value: string): string {
  return isAbsolute(value) ? value : resolve(PACKAGE_ROOT, value)
}
