/**
 * The human-readable execution timeline. The machine channels — `ctx.trace`,
 * the per-node JSON folders, and `trace.jsonl` — carry full fidelity; this
 * module renders the same records as a compact table you can read at a glance
 * in a terminal: one line per invocation with status, identity, duration, the
 * context keys present at invocation time, and truncated input → output
 * previews. Failures show their error instead of a value.
 *
 * @module graph-agent/core/trace-summary
 */

import type { StepEnd, StepStart, TraceEvent } from './trace.ts'
import type { NodeExecutionRecord } from './types.ts'

/** Options accepted by {@link formatTraceSummary}. */
export interface TraceSummaryOptions {
  /** Max chars per input/output preview; longer values get an ellipsis. Default 60. */
  previewChars?: number
  /** Include the `ctx{…}` key list (what the blackboard held at invocation). Default true. */
  showContext?: boolean
}

/**
 * Render one invocation record as a single summary line.
 * @param record - the record to render.
 * @param index - 0-based position, rendered 1-based.
 * @param width - padded width of the `type/name` column (from the caller).
 * @param options - preview and context settings.
 * @returns the line, without trailing newline.
 */
function formatLine(record: NodeExecutionRecord, index: number, width: number, options: Required<TraceSummaryOptions>): string {
  const id = `${record.nodeType}/${record.nodeName}`.padEnd(width)
  const mark = record.output.ok ? '✓' : '✗'
  const ctx = options.showContext ? ` ctx{${Object.keys(record.context).join(',')}}` : ''
  const tail = record.output.ok
    ? `in ${preview(record.input, options.previewChars)} → ${preview(record.output.value, options.previewChars)}`
    : `in ${preview(record.input, options.previewChars)} → error: ${previewText(record.output.error ?? 'unknown error', options.previewChars)}`
  return `${String(index + 1).padStart(3)} ${mark} ${id} ${String(record.durationMs).padStart(6)}ms${ctx} ${tail}`
}

/**
 * Render a run trace as a readable timeline.
 * @param trace - the records to render, in completion order.
 * @param options - preview width and context-key toggle.
 * @returns the table; an empty trace renders as the empty string.
 */
export function formatTraceSummary(
  trace: readonly NodeExecutionRecord[],
  options: TraceSummaryOptions = {},
): string {
  if (trace.length === 0) return ''
  const opts: Required<TraceSummaryOptions> = {
    previewChars: options.previewChars ?? 60,
    showContext: options.showContext ?? true,
  }
  const width = Math.max(...trace.map((r) => `${r.nodeType}/${r.nodeName}`.length))
  const runId = trace[0]?.runId
  const header = runId
    ? `trace — run ${runId} — ${trace.length} invocation${trace.length === 1 ? '' : 's'} (completion order)`
    : `trace — ${trace.length} invocation${trace.length === 1 ? '' : 's'} (completion order)`
  const lines = trace.map((record, index) => formatLine(record, index, width, opts))
  return [header, ...lines].join('\n')
}

/** Collapse whitespace and clamp a string to the preview budget. */
function previewText(text: string, max: number): string {
  const flat = text.replaceAll(/\s+/g, ' ')
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** Render one value for the preview: JSON, one line, clamped. `undefined` shows as `·`. */
function preview(value: unknown, max: number): string {
  if (value === undefined) return '·'
  let text: string
  try {
    text = JSON.stringify(value) ?? String(value)
  } catch {
    text = String(value)
  }
  return previewText(text, max)
}

/** Steps in dispatch order. The parent column stays unambiguous across parallel workers. */
export function formatEventSummary(events: readonly TraceEvent[], nodes: readonly NodeExecutionRecord[] = []): string {
  if (!events.length) return ''
  const ends = new Map<number, StepEnd>()
  const snapshots = new Map(nodes.map((node) => [node.stepId, node]))
  for (const event of events) {
    if (event.phase === 'end') ends.set(event.stepId, event)
  }
  const starts = events.filter((event) => event.phase === 'start')
  const lines = starts.map((step) => {
    const end = ends.get(step.stepId)
    const status = !end ? 'open' : end.aborted ? 'aborted' : end.ok ? 'ok' : 'failed'
    const parent = step.parentStepId ? `#${step.parentStepId}` : '-'
    const duration = end ? `${end.durationMs}ms` : '-'
    const cols = [
      `#${step.stepId}`.padEnd(6), parent.padEnd(7), status.padEnd(8), duration.padStart(8),
    ]
    let text = describeStep(step, end)
    const node = snapshots.get(step.stepId)
    if (node) {
      text += `  in ${preview(node.input, 60)}`
      if (node.output.ok) text += ` → ${preview(node.output.value, 60)}`
    }
    if (end?.error) text += `  ${previewText(end.error, 140)}`
    return `${cols.join(' ')}  ${text}`
  })
  return [
    `trace — run ${events[0].runId} — ${starts.length} steps (start order)`,
    'step   parent  status       time  operation',
    ...lines,
  ].join('\n')
}

function describeStep(start: StepStart, end?: StepEnd): string {
  switch (start.kind) {
    case 'run': return `run/${start.graph}`
    case 'node': {
      const tool = start.toolName && start.toolName !== start.nodeName ? ` (${start.toolName})` : ''
      return `${start.nodeType}/${start.nodeName}${tool}`
    }
    case 'llm':
      return `llm/${start.nodeName} · ${start.callKind}[${start.callIndex}] · ${start.provider}${start.model ? '/' + start.model : ''}`
    case 'tool-call':
      return `tool-call/${start.toolName} · ${start.toolCallId} · react[${start.callIndex}]`
    case 'decision': {
      const decision = end?.value
      const condition = start.condition ? ` ${previewText(start.condition, 90)}` : ''
      const route = !decision ? '' : decision.matched ? ` → ${start.target}` : ' → no match'
      const why = decision?.reason ? ` (${previewText(decision.reason, 100)})` : ''
      return `decision/${start.nodeName} · ${start.mode}${condition}${route}${why}`
    }
  }
}
