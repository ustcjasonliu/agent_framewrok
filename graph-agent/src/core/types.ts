/**
 * Core value vocabulary shared by every graph-agent node: the result envelope
 * and the run context. Nodes never import concrete siblings; they compose
 * through these two types plus the {@link GraphNode} base class.
 *
 * @module graph-agent/core/types
 */

import { randomUUID } from 'node:crypto'
import { TraceJournal, type StepIdentity, type StepStart, type TraceEvent } from './trace.ts'
import type { LLMProvider } from '../llm/provider.ts'
import type { CompleteOptions, LLMMessage, LLMToolSpec } from '../llm/provider.ts'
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

/**
 * One node invocation recorded by {@link GraphNode._execute} for
 * observability: the node's identity (context), the value that flowed in, and
 * the outcome. A node that throws is recorded as a failed `output` rather than
 * going unrecorded. The trace is the execution timeline; the `ctx.state`
 * blackboard remains the data-flow channel conditions and downstream nodes read.
 */
export interface NodeExecutionRecord extends StepIdentity {
  /** Relative snapshot directory when traceDir was requested. */
  folder?: string
  finishedAt: string
  /** Registry tool name, preserved when YAML gives the invocation a different name. */
  toolName?: string
  /** Node kind discriminator (e.g. `sequence`, `react`, `tool`). */
  nodeType: string
  /** Node name — its identity key within the run. */
  nodeName: string
  /**
   * Snapshot of the value that flowed into the node when it ran. Frozen at
   * invocation time, so a node that mutates its input in place cannot
   * retroactively rewrite the record.
   */
  input: unknown
  /**
   * The node's outcome: `{ ok, value?, error? }`. `value` is a snapshot for
   * the same reason as `input` — later mutation of the threaded value (or of
   * what landed on the blackboard) cannot rewrite history.
   */
  output: NodeResult
  /**
   * Deep snapshot of the shared context tree (`ctx.state`) taken when the
   * node was invoked — before this node's own result landed on the
   * blackboard. Every node reads and writes the *same* tree; this is what
   * it looked like at that moment.
   */
  context: Record<string, unknown>
  /** ISO instant the node was invoked (start of {@link GraphNode._execute}). */
  startedAt: string
  /** `finishedAt - startedAt` in milliseconds; recording point latency included. */
  durationMs: number
}

/** One LLM call made inside a node, recorded by the trace helper. */
export interface LlmCallRecord extends StepIdentity {
  folder?: string
  finishedAt: string
  model?: string
  nodeType: string
  nodeName: string
  /** Call kind: `llm` (LLMNode), `react` (step), or `switch` (whenLlm judge). */
  kind: 'llm' | 'react' | 'switch'
  /** 1-based index within the node invocation (react step / switch branch). */
  callIndex: number
  provider: string
  input: { messages: LLMMessage[]; tools?: LLMToolSpec[]; options?: Omit<CompleteOptions, 'signal'> }
  output: NodeResult
  context: Record<string, unknown>
  startedAt: string
  durationMs: number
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
  /**
   * Per-run execution trace: {@link GraphNode._execute} appends one
   * {@link NodeExecutionRecord} per node invocation (context, input, output),
   * in completion order. Optional so hand-built contexts stay valid;
   * {@link createGraphContext} always initializes it.
   */
  readonly trace?: NodeExecutionRecord[]
  /** Shared event history and the current invocation in this branch. */
  readonly journal?: TraceJournal
  readonly step?: StepStart
  /** Optional synchronous observer of event copies. */
  readonly onTraceEvent?: (event: TraceEvent) => void
  /** Per-call LLM records, in completion order; populated only when a provider is used. */
  readonly llmTrace?: LlmCallRecord[]
  /**
   * Root folder for the per-node JSON trace dumps. When set, every recorded
   * invocation is also materialized as `<traceDir>/<nodeName>_<timestamp>/`
   * holding `input.json`, `output.json`, `context.json`, and `meta.json`.
   * Absent for runs that only want the in-memory trace.
   */
  readonly traceDir?: string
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
  onTraceEvent?: GraphContext['onTraceEvent']
  /** Base folder for per-node JSON trace dumps; see {@link GraphContext.traceDir}. */
  traceDir?: string
  log?: (message: string) => void
}

/**
 * Build a run context with safe defaults.
 * @param options - run identity, ambient seams, and sinks.
 * @returns a fresh context; `state` starts empty.
 */
export function createGraphContext(options: GraphContextOptions = {}): GraphContext {
  return {
    runId: options.runId ?? randomUUID(),
    journal: new TraceJournal(),
    onTraceEvent: options.onTraceEvent,
    signal: options.signal,
    state: {},
    trace: [],
    llmTrace: [],
    input: options.input,
    config: options.config ?? {},
    llm: options.llm,
    tools: options.tools,
    traceDir: options.traceDir,
    log: options.log ?? (() => {}),
  }
}

/**
 * Best-effort deep copy so a record keeps a value as it looked at invocation
 * time, immune to later mutation. Falls back to a JSON round-trip when a
 * value is not structured-cloneable, and to a shallow copy when it is not
 * serializable either — recording is best-effort.
 * @param value - the value to freeze.
 * @returns a snapshot safe to store and serialize.
 */
export function snapshotValue(value: unknown): unknown {
  try {
    return structuredClone(value)
  } catch {
    try {
      return JSON.parse(JSON.stringify(value)) as unknown
    } catch {
      return value !== null && typeof value === 'object' ? { ...(value as object) } : value
    }
  }
}

/**
 * Snapshot the shared context tree for one invocation record.
 * @param ctx - the run context.
 * @returns a snapshot of `ctx.state` safe to store and serialize.
 */
export function snapshotState(ctx: GraphContext): Record<string, unknown> {
  return snapshotValue(ctx.state) as Record<string, unknown>
}

/**
 * Snapshot a node result for the trace: `value` is frozen so later mutation
 * of the threaded value cannot rewrite the record; `ok` and `error` are
 * plain data and pass through.
 * @param result - the outcome to freeze.
 * @returns a snapshot of the envelope.
 */
export function snapshotResult(result: NodeResult): NodeResult {
  return {
    ok: result.ok,
    ...(result.value !== undefined ? { value: snapshotValue(result.value) } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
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
