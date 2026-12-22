/** A run-local timeline. Each async branch carries its own parent, never a shared stack. */
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ConditionResult } from './expr.ts'
import type { GraphContext, LlmCallRecord, NodeResult } from './types.ts'

export const RUN_EVENTS_FILE = 'events.jsonl'

export type StepDetail =
  | { kind: 'run'; graph: string; source?: string }
  | { kind: 'node'; nodeType: string; nodeName: string; toolName?: string; folder?: string }
  | { kind: 'llm'; nodeName: string; callKind: LlmCallRecord['kind']; callIndex: number; provider: string; model?: string; folder?: string }
  | { kind: 'tool-call'; nodeName: string; callIndex: number; toolCallId: string; toolName: string }
  | { kind: 'decision'; nodeName: string; mode: 'when' | 'whenLlm' | 'default' | 'none'; branchIndex?: number; condition?: string; target: string | null }

export interface StepIdentity {
  runId: string
  stepId: number
  parentStepId?: number
}

interface EventBase extends StepIdentity {
  /** Global event order within the run, independent of clock precision. */
  seq: number
  at: string
}

export type StepStart = EventBase & StepDetail & { phase: 'start' }
export interface StepEnd extends EventBase {
  phase: 'end'
  kind: StepDetail['kind']
  durationMs: number
  ok: boolean
  aborted?: boolean
  error?: string
  /** Only routing decisions inline their result. Large payloads live in the snapshots. */
  value?: ConditionResult
}
export type TraceEvent = StepStart | StepEnd

/** Owned by a single context tree. No process-wide queues or counters survive a run. */
export class TraceJournal {
  readonly events: TraceEvent[] = []
  readonly folders = new Set<string>()
  // The compiled runner and source-loaded tools may be different module instances.
  // Keep both sequence counters on their shared journal.
  readonly nodeStream = { tail: Promise.resolve(), count: 0 }
  nextStepId = 1
  private tail = Promise.resolve()
  private reported = false

  /** Queue immutable snapshots in observation order without delaying parallel dispatch. */
  enqueue(ctx: GraphContext, write: (dir: string) => Promise<unknown>): void {
    const dir = ctx.traceDir
    if (dir === undefined) return
    const step = ctx.step
    this.tail = this.tail.then(() => write(dir)).then(() => undefined).catch((error) => {
      // Keep future writes independent of a failed file, but don't flood the log.
      if (this.reported) return
      this.reported = true
      const label = step && step.kind !== 'run' ? `${step.kind} trace for "${step.nodeName}"` : 'run trace'
      ctx.log(`trace: could not write ${label}: ${String(error)}`)
    })
  }

  flush(): Promise<void> {
    return this.tail
  }

  record(ctx: GraphContext, event: TraceEvent): void {
    this.events.push(event)
    if (ctx.onTraceEvent) {
      try {
        ctx.onTraceEvent(structuredClone(event))
      } catch (error) {
        ctx.log(`trace: observer failed: ${String(error)}`)
      }
    }
    this.enqueue(ctx, async (dir) => {
      if (event.seq === 1) await mkdir(dir, { recursive: true })
      await appendFile(join(dir, RUN_EVENTS_FILE), JSON.stringify(event) + '\n')
    })
  }
}

// Preserve the original minimal GraphContext contract for hand-built contexts.
const fallbackJournals = new WeakMap<GraphContext, TraceJournal>()

export function journalFor(ctx: GraphContext): TraceJournal {
  if (ctx.journal) return ctx.journal
  let journal = fallbackJournals.get(ctx)
  if (!journal) {
    journal = new TraceJournal()
    fallbackJournals.set(ctx, journal)
  }
  return journal
}

export type StepContext = GraphContext & { journal: TraceJournal; step: StepStart }

export function startStep(ctx: GraphContext, detail: StepDetail, time = new Date()): StepContext {
  const journal = journalFor(ctx)
  const step: StepStart = {
    runId: ctx.runId,
    seq: journal.events.length + 1,
    stepId: journal.nextStepId++,
    ...(ctx.step ? { parentStepId: ctx.step.stepId } : {}),
    at: time.toISOString(),
    phase: 'start',
    ...detail,
  }
  const child = { ...ctx, journal, step }
  journal.record(child, step)
  return child
}

export function finishStep(ctx: StepContext, result: NodeResult): StepEnd {
  const { journal, step } = ctx
  const now = new Date()
  const event: StepEnd = {
    runId: ctx.runId,
    seq: journal.events.length + 1,
    stepId: step.stepId,
    ...(step.parentStepId !== undefined ? { parentStepId: step.parentStepId } : {}),
    kind: step.kind,
    phase: 'end',
    at: now.toISOString(),
    durationMs: now.getTime() - Date.parse(step.at),
    ok: result.ok,
    ...(!result.ok && ctx.signal?.aborted ? { aborted: true } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(step.kind === 'decision' && result.value !== undefined ? { value: result.value as ConditionResult } : {}),
  }
  journal.record(ctx, event)
  return event
}
