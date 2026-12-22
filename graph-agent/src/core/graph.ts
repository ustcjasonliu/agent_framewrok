/**
 * The graph object: a root node plus run metadata, and the single entry the
 * CLI and the dsh `run_graph` tool both call. The graph owns no execution
 * logic — it builds a context and delegates to the root node, which composes
 * its children itself.
 *
 * @module graph-agent/core/graph
 */

import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { finishStep, startStep, type TraceEvent } from './trace.ts'
import { sanitizeFolderName } from './trace-writer.ts'
import type { GraphNode } from './node.ts'
import {
  createGraphContext,
  summarizeResult,
  type LlmCallRecord,
  type NodeExecutionRecord,
  type NodeResult,
} from './types.ts'
import type { LLMProvider } from '../llm/provider.ts'
import type { NodeRegistry } from './registry.ts'

/** Descriptive metadata recorded on an assembled graph. */
export interface GraphMeta {
  /** Graph name from the YAML `name:` field. */
  name?: string
  /** Graph-level config from the YAML `config:` block. */
  config?: Record<string, unknown>
  /** Source file path, when assembled from disk. */
  source?: string
}

/** Outcome of a whole run: the root result plus the final state blackboard. */
export interface GraphRunResult extends NodeResult {
  /** Final `ctx.state`: every node's recorded `{ ok, value, error }`. */
  state: Record<string, unknown>
  /**
   * Execution trace: one {@link NodeExecutionRecord} per node invocation
   * (context, input, output), in completion order — the observability channel
   * {@link GraphNode._execute} fills. Distinct from `state`, which is the
   * data-flow blackboard conditions and downstream nodes read.
   */
  trace: NodeExecutionRecord[]
  /** Provider snapshots, linked to their owning node or decision by parentStepId. */
  llmTrace: LlmCallRecord[]
  /** All starts and ends in observation order, including routing and tool requests. */
  events: TraceEvent[]
  /** Log lines captured during the run. */
  logs: string[]
  runId: string
  /**
   * The per-run trace folder (`<traceDir option>/<runId>`) when the run was
   * started with `traceDir`; each node's JSON dump lives one level below it.
   */
  traceDir?: string
}

/** Options accepted by {@link Graph.run}. */
export interface GraphRunOptions {
  llm?: LLMProvider
  tools?: NodeRegistry
  signal?: AbortSignal
  /** Synchronous start/end notifications, also available on runs that throw. */
  onTraceEvent?: (event: TraceEvent) => void
  /** Overrides merged over the graph YAML config. */
  config?: Record<string, unknown>
  /** Sink for structured log lines; defaults to capture-into-result. */
  log?: (message: string) => void
  /** Caller-supplied run id (correlates external logs); defaults to a fresh UUID. */
  runId?: string
  /**
   * Root folder for the per-node JSON trace dumps. Each invocation lands in
   * `<traceDir>/<runId>/<nodeName>_<timestamp>/` as `input.json`,
   * `output.json`, `context.json`, and `meta.json`; the runId level keeps
   * repeated runs of the same graph apart. Absent: in-memory trace only.
   */
  traceDir?: string
}

/**
 * A composed, runnable graph.
 */
export class Graph {
  /** The root node every run delegates to. */
  readonly root: GraphNode
  /** Assembly metadata. */
  readonly meta: GraphMeta

  /**
   * @param root - the assembled root node.
   * @param meta - graph name/config/source.
   */
  constructor(root: GraphNode, meta: GraphMeta = {}) {
    this.root = root
    this.meta = meta
  }

  /**
   * Run the graph once.
   * @param input - the task input handed to the root node.
   * @param options - LLM seam, tool registry, cancellation, config overrides.
   * @returns the root result plus the final state and captured logs.
   */
  async run(input: unknown, options: GraphRunOptions = {}): Promise<GraphRunResult> {
    const runId = options.runId ?? randomUUID()
    const logs: string[] = []
    const log = (message: string) => {
      logs.push(message)
      options.log?.(message)
    }
    let traceDir: string | undefined
    if (options.traceDir !== undefined) {
      try {
        traceDir = await reserveRunDirectory(options.traceDir, runId)
      } catch (error) {
        log(`trace: could not create run directory: ${String(error)}`)
      }
    }
    const ctx = createGraphContext({
      runId, input, log, traceDir,
      signal: options.signal,
      onTraceEvent: options.onTraceEvent,
      config: { ...(this.meta.config ?? {}), ...(options.config ?? {}) },
      llm: options.llm,
      tools: options.tools,
    })
    const run = startStep(ctx, {
      kind: 'run', graph: this.meta.name ?? this.root.nodeName,
      ...(this.meta.source ? { source: this.meta.source } : {}),
    })
    try {
      const result = await this.root._execute(input, run)
      ctx.state[this.root.nodeName] = summarizeResult(result)
      finishStep(run, result)
      return {
        ...result, state: ctx.state, logs, runId,
        trace: ctx.trace ?? [], llmTrace: ctx.llmTrace ?? [], events: run.journal.events,
        ...(traceDir !== undefined ? { traceDir } : {}),
      }
    } catch (error) {
      finishStep(run, { ok: false, error: error instanceof Error ? error.message : String(error) })
      if (traceDir) log(`trace: ${traceDir}`)
      throw error
    } finally {
      await run.journal.flush()
    }
  }
}

/** A reused external correlation id must not merge two runs into a single history. */
async function reserveRunDirectory(base: string, runId: string): Promise<string> {
  await mkdir(base, { recursive: true })
  const dir = join(base, sanitizeFolderName(runId))
  try {
    await mkdir(dir, { mode: 0o700 })
    return dir
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return mkdtemp(`${dir}-`)
  }
}
