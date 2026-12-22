/**
 * The standalone CLI: run, validate, and inspect YAML-composed graphs
 * without a dsh host. The same engine the plugin mounts — the CLI is just a
 * thinner runner around {@link Graph.run}.
 *
 * Usage:
 *   node --import tsx src/cli.ts run <graph.yaml|name> [task] [options]
 *   node --import tsx src/cli.ts trace <run-dir> [--step N] [--json]
 *   node --import tsx src/cli.ts validate <graph.yaml>
 *   node --import tsx src/cli.ts list-tools
 *   node --import tsx src/cli.ts list-businesses [--business-dir d]
 *   node --import tsx src/cli.ts business-run <name> [--input <json>] [options]
 *
 * `run` and `business-run` accept `--trace-dir <d>`: every node invocation is
 * dumped to `<d>/<runId>/` (per-node JSON folders plus the event and node
 * timelines), and a human-readable one-line-per-step summary is printed to
 * stderr after the run result.
 *
 * @module graph-agent/cli
 */

import { readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { assembleFromFile, GraphAssembler, parseGraphSpec } from './core/assembler.ts'
import { listBusinesses, Orchestrator } from './core/orchestrator.ts'
import { NodeRegistry } from './core/registry.ts'
import { scanToolFolder } from './core/scanner.ts'
import type { GraphRunResult } from './core/graph.ts'
import { inspectTrace } from './core/trace-reader.ts'
import { formatEventSummary } from './core/trace-summary.ts'
import { traceJson } from './core/trace-writer.ts'
import { createLLMProvider, type ProviderKind } from './llm/index.ts'
import { registerBuiltinNodes } from './nodes/index.ts'

/** Parsed command-line arguments. */
interface CliArgs {
  command: string
  graph?: string
  task?: string
  flags: Map<string, string | boolean>
}

/**
 * Parse argv into a command plus flags.
 * @param argv - process.argv.slice(2).
 * @returns the parsed command shape.
 */
export function parseArgs(argv: string[]): CliArgs {
  const [command, graph, ...rest] = argv
  const flags = new Map<string, string | boolean>()
  const positional: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] as string
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = rest[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(key, next)
        i++
      } else {
        flags.set(key, true)
      }
    } else {
      positional.push(token)
    }
  }
  return { command: command ?? '', graph, task: positional.join(' ') || undefined, flags }
}

/** Build a registry with built-ins plus a scanned tools folder. */
async function buildRegistry(toolsDir: string): Promise<NodeRegistry> {
  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  const report = await scanToolFolder(toolsDir, registry)
  for (const entry of report.entries) {
    if (entry.error) console.error(`[scan] ${entry.file}: ${entry.error}`)
  }
  return registry
}

/** Resolve a graph reference to a file path. */
function resolveGraphFile(ref: string, graphsDir: string): string {
  if (isAbsolute(ref)) return ref
  if (/\.(ya?ml)$/i.test(ref)) return resolve(ref)
  const inGraphsDir = resolve(graphsDir, `${ref}.yaml`)
  return inGraphsDir
}

/**
 * CLI entrypoint.
 * @param argv - process.argv.slice(2).
 * @returns the process exit code.
 */
export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv)
  const toolsDir = resolve(stringFlag(args, 'tools-dir') ?? './tools')
  const graphsDir = resolve(stringFlag(args, 'graphs-dir') ?? './graphs')

  if (args.command === 'trace') {
    const stepId = args.flags.has('step') ? Number(stringFlag(args, 'step')) : undefined
    if (!args.graph || (stepId !== undefined && (!Number.isSafeInteger(stepId) || stepId < 1))) {
      console.error('usage: cli.ts trace <run-dir> [--step N] [--json]')
      return 2
    }
    try {
      console.log(inspectTrace(resolve(args.graph), stepId, args.flags.has('json')))
      return 0
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return 1
    }
  }

  if (args.flags.has('trace-dir') && !stringFlag(args, 'trace-dir')) {
    console.error('--trace-dir requires a directory')
    return 2
  }

  if (args.command === 'list-tools') {
    const registry = await buildRegistry(toolsDir)
    const schemas = registry.toolSchemas()
    console.log(JSON.stringify({ toolsDir, types: registry.list(), toolSchemas: schemas }, null, 2))
    return 0
  }

  if (args.command === 'list-businesses') {
    const dirFlag = stringFlag(args, 'business-dir')
    const businesses = await listBusinesses(dirFlag ? resolve(dirFlag) : undefined)
    console.log(JSON.stringify(businesses, null, 2))
    return 0
  }

  if (args.command === 'business-run') {
    const name = args.graph
    if (!name) {
      console.error(
        'usage: cli.ts business-run <name> [--input <json>] [--llm kind] [--model m] ' +
          '[--external-log-dir d] [--trace-dir d] [--business-dir d] [--json]',
      )
      return 2
    }
    let input: unknown = {}
    const inputRaw = stringFlag(args, 'input')
    if (inputRaw !== undefined) {
      try {
        input = JSON.parse(inputRaw)
      } catch {
        console.error(`--input must be valid JSON (got "${inputRaw}")`)
        return 2
      }
    }
    const orchestrator = await Orchestrator.fromBusinessConfig(name, {
      ...(stringFlag(args, 'business-dir') ? { businessDir: resolve(stringFlag(args, 'business-dir') as string) } : {}),
      ...(stringFlag(args, 'external-log-dir')
        ? { externalLogDir: resolve(stringFlag(args, 'external-log-dir') as string) }
        : {}),
      ...(stringFlag(args, 'trace-dir') ? { traceDir: resolve(stringFlag(args, 'trace-dir') as string) } : {}),
      ...(stringFlag(args, 'llm') ? { llm: stringFlag(args, 'llm') as string } : {}),
      ...(stringFlag(args, 'model') ? { model: stringFlag(args, 'model') as string } : {}),
    })
    const json = args.flags.has('json')
    const result = await orchestrator.execute(name, input, {
      ...(json ? {} : { log: (message: string) => console.error(`[log] ${message}`) }),
    })
    if (json) {
      console.log(traceJson(result))
    } else {
      console.log(result.ok ? formatValue(result.value) : `FAILED: ${result.error}`)
      printTraceSummary(result)
    }
    return result.ok ? 0 : 1
  }

  if (!args.graph) {
    console.error(
      'usage: cli.ts <run|validate> <graph.yaml|name> [task] [--llm kind] [--model m] [--trace-dir d] [--json]\n' +
        '       cli.ts trace <run-dir> [--step N] [--json]\n' +
        '       cli.ts <list-tools|list-businesses> [--business-dir d]\n' +
        '       cli.ts business-run <name> [--input <json>] [--llm kind] [--model m] [--external-log-dir d] [--trace-dir d] [--json]',
    )
    return 2
  }
  const file = resolveGraphFile(args.graph, graphsDir)
  const registry = await buildRegistry(toolsDir)

  if (args.command === 'validate') {
    const text = readFileSync(file, 'utf8')
    const spec = parseGraphSpec(text)
    const graph = new GraphAssembler(registry).assemble(spec)
    console.log(JSON.stringify({ ok: true, file, root: graph.root.nodeType, name: graph.root.nodeName }, null, 2))
    return 0
  }

  if (args.command !== 'run') {
    console.error(
      `unknown command "${args.command}" (run | trace | validate | list-tools | list-businesses | business-run)`,
    )
    return 2
  }

  const graph = await assembleFromFile(file, registry)
  const providerKind = (stringFlag(args, 'llm') ?? 'auto') as ProviderKind
  const provider = createLLMProvider(providerKind, {
    ...(stringFlag(args, 'model') ? { model: stringFlag(args, 'model') as string } : {}),
    ...(stringFlag(args, 'base-url') ? { baseUrl: stringFlag(args, 'base-url') as string } : {}),
    ...(stringFlag(args, 'api-key') ? { apiKey: stringFlag(args, 'api-key') as string } : {}),
  })
  const json = args.flags.has('json')
  const traceDir = stringFlag(args, 'trace-dir')
  const result = await graph.run(args.task ?? '', {
    llm: provider,
    tools: registry,
    ...(traceDir ? { traceDir: resolve(traceDir) } : {}),
    log: json ? undefined : (message) => console.error(`[log] ${message}`),
  })
  if (json) {
    console.log(traceJson(result))
  } else {
    console.log(result.ok ? formatValue(result.value) : `FAILED: ${result.error}`)
    printTraceSummary(result)
  }
  return result.ok ? 0 : 1
}

/** Print the human-readable trace timeline to stderr; empty traces print nothing. */
function printTraceSummary(result: GraphRunResult): void {
  if (result.traceDir) console.error(`trace directory: ${result.traceDir}`)
  const summary = formatEventSummary(result.events, result.trace)
  if (summary !== '') console.error(summary)
}

/** Read one string flag. */
function stringFlag(args: CliArgs, key: string): string | undefined {
  const value = args.flags.get(key)
  return typeof value === 'string' ? value : undefined
}

/** Render a result value for humans. */
function formatValue(value: unknown): string {
  if (typeof value === 'string') return value
  return traceJson(value)
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href
if (isDirectRun) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.stack : String(error))
      process.exitCode = 1
    })
}