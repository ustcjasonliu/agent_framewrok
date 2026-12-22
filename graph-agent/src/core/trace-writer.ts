/** Snapshot files and the backwards-compatible, node-only completion stream. */
import { existsSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { finishStep, journalFor, startStep, type StepContext, type StepDetail } from './trace.ts'
import {
  snapshotResult, snapshotState, snapshotValue,
  type GraphContext, type LlmCallRecord, type NodeExecutionRecord, type NodeResult,
} from './types.ts'
import type { CompleteOptions, LLMMessage, LLMProvider, LLMResponse, LLMToolSpec } from '../llm/provider.ts'

export const NODE_TRACE_FILES = ['input.json', 'output.json', 'context.json', 'meta.json'] as const
export const RUN_TRACE_FILE = 'trace.jsonl'

export type NodeTraceMeta = Omit<NodeExecutionRecord, 'input' | 'output' | 'context'>
export interface TraceJsonlLine extends NodeExecutionRecord {
  /** Position in node completion order, independent of the event timeline. */
  seq: number
}

export function formatTimestamp(date: Date): string {
  return date.toISOString().replaceAll(':', '-').replaceAll('.', '-')
}

export function sanitizeFolderName(name: string): string {
  const cleaned = name.replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 180)
  return !cleaned || cleaned === '.' || cleaned === '..' ? 'node' : cleaned
}

/** Reserve names synchronously, including invocations whose mkdir is still queued. */
export function nodeTraceFolder(baseDir: string, nodeName: string, startedAt: Date, reserved?: Set<string>): string {
  const base = `${sanitizeFolderName(nodeName)}_${formatTimestamp(startedAt)}`
  let folder = join(baseDir, base)
  for (let suffix = 1; reserved?.has(folder.toLowerCase()) || existsSync(folder); suffix++) {
    folder = join(baseDir, `${base}-${suffix}`)
  }
  // Case-insensitive file systems can also alias two differently cased names.
  reserved?.add(folder.toLowerCase())
  return folder
}

/** Preserve the rest of a trace line even when one payload has cycles or BigInts. */
export function traceJson(value: unknown, pretty = true): string {
  const parents: unknown[] = []
  return JSON.stringify(value, function (_key, current: unknown) {
    if (typeof current === 'bigint') return String(current)
    if (current !== null && typeof current === 'object') {
      while (parents.length && parents.at(-1) !== this) parents.pop()
      if (parents.includes(current)) return '[Circular]'
      parents.push(current)
    }
    return current
  }, pretty ? 2 : undefined) ?? 'null'
}

async function writeInputs(folder: string, input: unknown, context: Record<string, unknown>): Promise<void> {
  await mkdir(folder, { recursive: true })
  await Promise.all([
    writeFile(join(folder, 'input.json'), traceJson(input) + '\n'),
    writeFile(join(folder, 'context.json'), traceJson(context) + '\n'),
  ])
}

async function writeOutcome(folder: string, record: NodeExecutionRecord | LlmCallRecord): Promise<void> {
  const { input, context, output, ...meta } = record
  await Promise.all([
    writeFile(join(folder, 'output.json'), traceJson(output) + '\n'),
    writeFile(join(folder, 'meta.json'), traceJson(meta) + '\n'),
  ])
}

/** Standalone writer for callers materializing an already-completed invocation. */
export async function writeNodeTrace(
  ctx: GraphContext,
  record: NodeExecutionRecord,
  startedAt: Date,
  finishedAt = new Date(record.finishedAt ?? startedAt.getTime() + record.durationMs),
): Promise<string | undefined> {
  if (ctx.traceDir === undefined) return undefined
  const folder = nodeTraceFolder(ctx.traceDir, record.nodeName, startedAt, journalFor(ctx).folders)
  await writeInputs(folder, record.input, record.context)
  await writeOutcome(folder, {
    ...record, folder: basename(folder), startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(), durationMs: finishedAt.getTime() - startedAt.getTime(),
  })
  return folder
}

/** Also serialize direct calls from users of the standalone writer API. */
export async function appendTraceJsonl(
  ctx: GraphContext,
  record: NodeExecutionRecord,
  startedAt: Date,
  finishedAt = new Date(record.finishedAt ?? startedAt.getTime() + record.durationMs),
): Promise<number | undefined> {
  const dir = ctx.traceDir
  if (dir === undefined) return undefined
  const state = journalFor(ctx).nodeStream
  const line: TraceJsonlLine = {
    ...record, seq: ++state.count, input: record.input ?? null,
    startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(),
  }
  const pending = state.tail.then(() => appendFile(join(dir, RUN_TRACE_FILE), traceJson(line, false) + '\n'))
  state.tail = pending.catch(() => undefined)
  await pending
  return line.seq
}

type Invocation = Extract<StepDetail, { kind: 'node' | 'llm' }>

/** Queue the input before dispatch, so even a stalled call is visible on disk. */
export function startInvocation<T>(ctx: GraphContext, detail: Invocation, input: T) {
  const time = new Date()
  const name = detail.kind === 'llm'
    ? `${detail.nodeName}_llm-${detail.callKind}-${detail.callIndex}`
    : detail.nodeName
  const path = ctx.traceDir === undefined ? undefined : nodeTraceFolder(ctx.traceDir, name, time, journalFor(ctx).folders)
  const folder = path ? { folder: basename(path) } : {}
  const scope = startStep(ctx, { ...detail, ...folder }, time)
  const snapshot = {
    runId: ctx.runId, stepId: scope.step.stepId,
    ...(ctx.step ? { parentStepId: ctx.step.stepId } : {}),
    startedAt: scope.step.at, ...folder,
    input: snapshotValue(input) as T, context: snapshotState(ctx),
  }
  if (path) scope.journal.enqueue(scope, () => writeInputs(path, snapshot.input, snapshot.context))
  return { scope, snapshot }
}

/** Link the full snapshot to the same clock and outcome as the timeline. */
export function finishInvocation(scope: StepContext, result: NodeResult) {
  const output = snapshotResult(result)
  const end = finishStep(scope, output)
  return { output, finishedAt: end.at, durationMs: end.durationMs }
}

export async function storeInvocation(ctx: StepContext, record: NodeExecutionRecord | LlmCallRecord): Promise<void> {
  const { journal } = ctx
  if ('callIndex' in record) {
    ctx.llmTrace?.push(record)
  } else {
    ctx.trace?.push(record)
    journal.enqueue(ctx, () => appendTraceJsonl(ctx, record, new Date(record.startedAt)))
  }
  const folder = record.folder
  if (folder) journal.enqueue(ctx, (dir) => writeOutcome(join(dir, folder), record))
  // Graph.run drains the whole journal. Standalone _execute calls own their flush.
  if (!ctx.step.parentStepId) await journal.flush()
}

export type LlmCallInput = LlmCallRecord['input']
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

/** Record the provider request and response, preserving the original exception on failure. */
export async function traceLlmCall(ctx: GraphContext, args: TraceLlmCallArgs): Promise<LLMResponse> {
  const { nodeName, nodeType, kind, callIndex } = args
  const provider = args.provider.name
  const model = args.options?.model ?? args.provider.model
  const { signal, ...options } = args.options ?? {}
  const { scope, snapshot } = startInvocation<LlmCallInput>(ctx, {
    kind: 'llm', nodeName, callKind: kind, callIndex, provider, ...(model ? { model } : {}),
  }, {
    messages: args.messages,
    ...(args.tools ? { tools: args.tools } : {}),
    ...(args.options ? { options } : {}),
  })
  let output: NodeResult
  try {
    const response = await args.provider.complete(args.messages, args.tools, args.options)
    output = { ok: true, value: response }
    return response
  } catch (error) {
    output = { ok: false, error: error instanceof Error ? error.message : String(error) }
    throw error
  } finally {
    await storeInvocation(scope, {
      ...snapshot, nodeType, nodeName, kind, callIndex, provider, ...(model ? { model } : {}),
      ...finishInvocation(scope, output!),
    })
  }
}
