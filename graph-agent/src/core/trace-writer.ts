/**
 * The per-node trace file writer. When a run carries `ctx.traceDir`, every
 * recorded node invocation is materialized on disk as one JSON folder named
 * `<node-id>_<timestamp>` under that directory:
 *
 * ```text
 * <traceDir>/
 *   echo_2026-12-20T14-03-05-123Z/
 *     input.json     ← the value that flowed into the node
 *     output.json    ← the node's { ok, value?, error? } outcome
 *     context.json   ← deep snapshot of the shared ctx.state at invocation
 *     meta.json      ← nodeType / nodeName / runId / timing
 * ```
 *
 * The folder name is the node id plus the invocation timestamp, so runs can
 * be browsed chronologically without opening files. Alongside the folders,
 * every invocation is appended as one line to a run-level `trace.jsonl` —
 * a single ordered timeline (`seq`, identity, timing, input, output,
 * context) that is far easier to browse or pipe through `jq` than opening
 * dozens of folders. Writing is best-effort: the caller
 * ({@link GraphNode._execute}) contains failures so an unwritable trace
 * directory never sinks a run.
 *
 * @module graph-agent/core/trace-writer
 */

import { existsSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { snapshotResult, snapshotState, snapshotValue, type GraphContext, type LlmCallRecord, type NodeExecutionRecord, type NodeResult } from './types.ts'
import type { CompleteOptions, LLMMessage, LLMProvider, LLMResponse, LLMToolSpec } from '../llm/provider.ts'

/** The files written inside one node's trace folder, in write order. */
export const NODE_TRACE_FILES = ['input.json', 'output.json', 'context.json', 'meta.json'] as const

/** The run-level JSONL timeline file name, inside the run's trace dir. */
export const RUN_TRACE_FILE = 'trace.jsonl'

/** Contents of `meta.json` — the invocation identity and timing. */
export interface NodeTraceMeta {
  /** Node kind discriminator (e.g. `tool`, `sequence`). */
  nodeType: string
  /** Node name — the folder-name prefix. */
  nodeName: string
  /** The run this invocation belongs to. */
  runId: string
  /** ISO instant the node was invoked. */
  startedAt: string
  /** ISO instant the invocation was recorded (result in hand or threw). */
  finishedAt: string
  /** `finishedAt - startedAt` in milliseconds. */
  durationMs: number
}

/**
 * Filesystem-safe ISO timestamp: colons and dots become dashes so the value
 * works as a folder-name segment on every platform.
 * @param date - the instant to render.
 * @returns e.g. `2026-12-20T14-03-05-123Z`.
 */
export function formatTimestamp(date: Date): string {
  return date.toISOString().replaceAll(':', '-').replaceAll('.', '-')
}

/**
 * Make a node name safe as a folder-name prefix: everything outside
 * `[A-Za-z0-9._-]` becomes `_`, and path-unsafe results (`''`, `.`, `..`)
 * collapse to `node`.
 * @param name - the raw node name.
 * @returns a sanitized segment.
 */
export function sanitizeFolderName(name: string): string {
  const cleaned = name.replaceAll(/[^A-Za-z0-9._-]/g, '_')
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return 'node'
  return cleaned
}

/**
 * Resolve the unique trace folder for one invocation. The base name is
 * `<sanitized node name>_<timestamp>`; when a folder with that name already
 * exists (two invocations inside the same millisecond), a `-N` suffix is
 * appended until the name is free.
 * @param baseDir - the run's trace directory.
 * @param nodeName - the node's name.
 * @param startedAt - the invocation instant.
 * @returns the absolute folder path (not yet created).
 */
export function nodeTraceFolder(baseDir: string, nodeName: string, startedAt: Date): string {
  const base = `${sanitizeFolderName(nodeName)}_${formatTimestamp(startedAt)}`
  let folder = join(baseDir, base)
  for (let suffix = 1; existsSync(folder); suffix++) {
    folder = join(baseDir, `${base}-${suffix}`)
  }
  return folder
}

/** Serialize a value for a trace file; unserializable values degrade to a string note. */
function toJson(value: unknown): string {
  try {
    return `${JSON.stringify(value, null, 2) ?? 'null'}\n`
  } catch {
    return `${JSON.stringify({ unserializable: String(value) }, null, 2)}\n`
  }
}

/**
 * Write one node invocation's input, output, context snapshot, and meta as
 * JSON files inside `<ctx.traceDir>/<nodeName>_<timestamp>/`.
 * @param ctx - the run context; `traceDir` absent is a silent no-op.
 * @param record - the execution record to materialize.
 * @param startedAt - when the node was invoked (folder timestamp + meta).
 * @param finishedAt - when the invocation was recorded; defaults to now.
 * @returns the folder written, or `undefined` when `traceDir` is absent.
 * @throws on any filesystem failure; the caller contains and logs it.
 */
export async function writeNodeTrace(
  ctx: GraphContext,
  record: NodeExecutionRecord,
  startedAt: Date,
  finishedAt: Date = new Date(),
): Promise<string | undefined> {
  if (ctx.traceDir === undefined) return undefined
  const folder = nodeTraceFolder(ctx.traceDir, record.nodeName, startedAt)
  await mkdir(folder, { recursive: true })
  const meta: NodeTraceMeta = {
    nodeType: record.nodeType,
    nodeName: record.nodeName,
    runId: ctx.runId,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
  }
  await writeFile(join(folder, 'input.json'), toJson(record.input))
  await writeFile(join(folder, 'output.json'), toJson(record.output))
  await writeFile(join(folder, 'context.json'), toJson(record.context))
  await writeFile(join(folder, 'meta.json'), toJson(meta))
  return folder
}

/** One `trace.jsonl` line: invocation identity, timing, and the full record. */
export interface TraceJsonlLine extends NodeTraceMeta {
  /** 1-based position in the run's completion order. */
  seq: number
  /** Node kind discriminator (e.g. `tool`, `sequence`). */
  nodeType: string
  /** Node name — the identity key within the run. */
  nodeName: string
  /** Frozen input value. */
  input: unknown
  /** Frozen outcome envelope. */
  output: NodeResult
  /** Frozen snapshot of `ctx.state` at invocation time. */
  context: Record<string, unknown>
}

/** Per-trace-dir append state: serializes JSONL writes so lines stay whole. */
interface JsonlState {
  /** Chain of pending appends; each links onto the previous. */
  tail: Promise<void>
  /** Lines written so far — the next `seq`. */
  count: number
}

/** Append serializers keyed by trace dir (one state per run folder). */
const jsonlStates = new Map<string, JsonlState>()

/**
 * Append one invocation as a single JSON line to `<ctx.traceDir>/trace.jsonl`,
 * the run-level timeline: `seq` (completion order), identity, timing, and the
 * full record (input / output / context). Appends are serialized per trace
 * dir, so concurrent records from parallel nodes interleave as whole lines
 * rather than tearing.
 * @param ctx - the run context; `traceDir` absent is a silent no-op.
 * @param record - the execution record to append.
 * @param startedAt - when the node was invoked (meta timing).
 * @param finishedAt - when the invocation was recorded; defaults to now.
 * @returns the 1-based `seq` assigned, or `undefined` when `traceDir` is absent.
 * @throws on any filesystem failure; the caller contains and logs it.
 */
export async function appendTraceJsonl(
  ctx: GraphContext,
  record: NodeExecutionRecord,
  startedAt: Date,
  finishedAt: Date = new Date(),
): Promise<number | undefined> {
  if (ctx.traceDir === undefined) return undefined
  const traceDir = ctx.traceDir
  let state = jsonlStates.get(traceDir)
  if (state === undefined) {
    state = { tail: Promise.resolve(), count: 0 }
    jsonlStates.set(traceDir, state)
  }
  state.count += 1
  const line: TraceJsonlLine = {
    seq: state.count,
    nodeType: record.nodeType,
    nodeName: record.nodeName,
    runId: ctx.runId,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: record.durationMs,
    input: record.input,
    output: record.output,
    context: record.context,
  }
  const text = `${JSON.stringify(line)}\n`
  const pending = state.tail.then(() => appendFile(join(traceDir, RUN_TRACE_FILE), text))
  // Keep the chain alive even when this append fails, so one bad line does
  // not stall every later one; the failure still surfaces to this caller.
  state.tail = pending.catch(() => undefined)
  await pending
  return line.seq
}

/** Input recorded for one LLM call: everything the provider saw except the AbortSignal. */
export interface LlmCallInput {
  messages: LLMMessage[]
  tools?: LLMToolSpec[]
  options?: Omit<CompleteOptions, 'signal'>
}

/** Arguments for {@link traceLlmCall}. */
export interface TraceLlmCallArgs {
  nodeType: string
  nodeName: string
  kind: LlmCallRecord['kind']
  callIndex: number
  provider: LLMProvider
  messages: LLMMessage[]
  tools?: LLMToolSpec[]
  options?: CompleteOptions
}

/**
 * Make one LLM call and record it as its own trace unit: an in-memory
 * `ctx.llmTrace` entry plus, when `ctx.traceDir` is set, a
 * `<nodeName>_llm_<callIndex>_<timestamp>/` folder holding `input.json`
 * (messages/tools/options), `output.json` (`{ok,value}` or `{ok:false,error}`),
 * `context.json` (ctx.state snapshot taken before the call), and `meta.json`.
 * Every LLM call — LLMNode, each react step, each switch `whenLlm` judge —
 * goes through here, so a node's folder alone never hides inner calls.
 * Disk failures are logged, never thrown; provider failures are recorded
 * and rethrown so callers keep their existing error handling.
 */
export async function traceLlmCall(ctx: GraphContext, args: TraceLlmCallArgs): Promise<LLMResponse> {
  const startedAt = new Date()
  const context = snapshotState(ctx)
  const input: LlmCallInput = {
    messages: snapshotValue(args.messages) as LLMMessage[],
    ...(args.tools !== undefined ? { tools: snapshotValue(args.tools) as LLMToolSpec[] } : {}),
    ...(args.options !== undefined
      ? { options: snapshotValue({ ...args.options, signal: undefined }) as Omit<CompleteOptions, 'signal'> }
      : {}),
  }
  let output: NodeResult
  let response: LLMResponse | undefined
  try {
    response = await args.provider.complete(args.messages, args.tools, args.options)
    output = { ok: true, value: snapshotValue(response) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    output = { ok: false, error: message }
  }
  const finishedAt = new Date()
  const record: LlmCallRecord = {
    nodeType: args.nodeType,
    nodeName: args.nodeName,
    kind: args.kind,
    callIndex: args.callIndex,
    provider: args.provider.name,
    input,
    output: snapshotResult(output),
    context,
    runId: ctx.runId,
    startedAt: startedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
  }
  ctx.llmTrace?.push(record)
  if (ctx.traceDir !== undefined) {
    try {
      const folder = nodeTraceFolder(ctx.traceDir, `${args.nodeName}_llm-${args.kind}-${args.callIndex}`, startedAt)
      await mkdir(folder, { recursive: true })
      const meta = {
        nodeType: args.nodeType, nodeName: args.nodeName, kind: args.kind, callIndex: args.callIndex,
        provider: args.provider.name, runId: ctx.runId,
        startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(),
        durationMs: record.durationMs,
      }
      await writeFile(join(folder, 'input.json'), toJson(record.input))
      await writeFile(join(folder, 'output.json'), toJson(record.output))
      await writeFile(join(folder, 'context.json'), toJson(record.context))
      await writeFile(join(folder, 'meta.json'), toJson(meta))
    } catch (error) {
      ctx.log(`trace: could not write llm trace for "${args.nodeName}" call ${args.callIndex}: ${String(error)}`)
    }
  }
  if (!output.ok) throw new Error(output.error ?? 'llm call failed')
  return response as LLMResponse
}
