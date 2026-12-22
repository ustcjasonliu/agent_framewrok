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