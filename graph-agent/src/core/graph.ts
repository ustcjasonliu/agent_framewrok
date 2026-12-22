/**
 * The graph object: a root node plus run metadata, and the single entry the
 * CLI and the dsh `run_graph` tool both call. The graph owns no execution
 * logic — it builds a context and delegates to the root node, which composes
 * its children itself.
 *
 * @module graph-agent/core/graph
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { GraphNode } from './node.ts'
import {
  createGraphContext,
  summarizeResult,
  type GraphContext,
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
    // Per-run trace folder: node dumps land under <traceDir>/<runId>/ so
    // repeated runs of the same graph never interleave.
    const traceDir = options.traceDir !== undefined ? join(options.traceDir, runId) : undefined
    const ctx: GraphContext = createGraphContext({
      runId,
      signal: options.signal,
      input,
      config: { ...(this.meta.config ?? {}), ...(options.config ?? {}) },
      llm: options.llm,
      tools: options.tools,
      ...(traceDir !== undefined ? { traceDir } : {}),
      log:
        options.log ??
        ((message: string) => {
          logs.push(message)
        }),
    })
    // The root runs through _execute so its own context/input/output land in
    // the trace; composite children are recorded by their parents' _execute.
    const result = await this.root._execute(input, ctx)
    // Composite nodes record their children; the runner records the root so
    // every node in the tree — including a bare switch/react root — lands in
    // the state blackboard under its own name.
    ctx.state[this.root.nodeName] = summarizeResult(result)
    return {
      ...result,
      state: ctx.state,
      logs,
      trace: ctx.trace ?? [],
      runId,
      ...(traceDir !== undefined ? { traceDir } : {}),
    }
  }
}