/**
 * Core value vocabulary shared by every graph-agent node: the result envelope
 * and the run context. Nodes never import concrete siblings; they compose
 * through these two types plus the {@link GraphNode} base class.
 *
 * @module graph-agent/core/types
 */

import type { LLMProvider } from '../llm/provider.ts'
import type { NodeRegistry } from './registry.ts'

/** Outcome of one node execution. Failures are values, not throws. */
export interface NodeResult {
  /** True when the node reached its contract; false carries `error`. */
  ok: boolean
  /** Node output; shape is node-type specific (see each node's README section). */
  value?: unknown
  /** Failure description present exactly when `ok` is false. */
  error?: string
}

/** Per-run mutable and ambient state handed to every node. */
export interface GraphContext {
  /** Unique id of this run, for log correlation. */
  readonly runId: string
  /** Caller cancellation; nodes check it between units of work. */
  readonly signal?: AbortSignal
  /**
   * Shared blackboard: each node records `{ ok, value, error }` under its
   * node name. Switch conditions and later nodes read earlier results here.
   */
  readonly state: Record<string, unknown>
  /** The graph-level input this run started with. */
  readonly input: unknown
  /** Graph-level config from the YAML `config:` block. */
  readonly config: Record<string, unknown>
  /** LLM seam; absent when the run was started without a provider. */
  llm?: LLMProvider
  /** Scanned tool registry; ReactNode resolves its tool calls through it. */
  tools?: NodeRegistry
  /** Structured log sink supplied by the runner or host. */
  log(message: string): void
}

/** Options accepted by {@link createGraphContext}. */
export interface GraphContextOptions {
  runId?: string
  signal?: AbortSignal
  input?: unknown
  config?: Record<string, unknown>
  llm?: LLMProvider
  tools?: NodeRegistry
  log?: (message: string) => void
}

/**
 * Build a run context with safe defaults.
 * @param options - run identity, ambient seams, and sinks.
 * @returns a fresh context; `state` starts empty.
 */
export function createGraphContext(options: GraphContextOptions = {}): GraphContext {
  return {
    runId: options.runId ?? `run-${Date.now().toString(36)}`,
    signal: options.signal,
    state: {},
    input: options.input,
    config: options.config ?? {},
    llm: options.llm,
    tools: options.tools,
    log: options.log ?? (() => {}),
  }
}

/** Compact record stored in `ctx.state` for one node's outcome. */
export interface StateRecord {
  ok: boolean
  value?: unknown
  error?: string
}

/**
 * Summarize a result for the state blackboard. Undefined fields are omitted
 * so recorded entries stay lean and deep-equal assertions see only facts.
 * @param result - the node outcome to record.
 * @returns a plain record safe to store and reference from conditions.
 */
export function summarizeResult(result: NodeResult): StateRecord {
  return {
    ok: result.ok,
    ...(result.value !== undefined ? { value: result.value } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
  }
}

/**
 * Throw when the run was cancelled, so nodes stop between units of work.
 * @param ctx - the current run context.
 * @throws Error with code `ABORTED` when `ctx.signal` is already aborted.
 */
export function throwIfAborted(ctx: GraphContext): void {
  if (ctx.signal?.aborted) {
    const error = new Error('graph run aborted')
    ;(error as Error & { code?: string }).code = 'ABORTED'
    throw error
  }
}