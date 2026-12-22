/** Offline inspection. Never load graph code, providers or tools to read a trace. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { RUN_EVENTS_FILE, type TraceEvent } from './trace.ts'
import { formatEventSummary, formatTraceSummary } from './trace-summary.ts'
import { RUN_TRACE_FILE, type TraceJsonlLine } from './trace-writer.ts'

function readLines<T>(file: string, warn: (message: string) => void): T[] {
  const text = readFileSync(file, 'utf8')
  const rows = text.trimEnd().split('\n')
  const parsed: T[] = []
  for (const [index, row] of rows.entries()) {
    try {
      parsed.push(JSON.parse(row) as T)
    } catch {
      // An interrupted append must not make earlier completed steps inaccessible.
      if (index === rows.length - 1 && !text.endsWith('\n') && parsed.length) {
        warn(`ignoring incomplete final line in ${file}`)
        break
      }
      throw new Error(`invalid JSON at ${file} line ${index + 1}`)
    }
  }
  return parsed
}

export function inspectTrace(
  dir: string,
  stepId?: number,
  json = false,
  warn: (message: string) => void = console.error,
): string {
  const file = join(dir, RUN_EVENTS_FILE)
  if (!existsSync(file)) {
    // Older runs have only the node timeline, numbered in completion order.
    const legacy = join(dir, RUN_TRACE_FILE)
    if (!existsSync(legacy)) throw new Error(`no trace found in ${dir} (expected a run directory)`)
    const nodes = readLines<TraceJsonlLine>(legacy, warn)
    if (stepId === undefined) return json ? JSON.stringify(nodes, null, 2) : formatTraceSummary(nodes)
    const node = nodes.find((entry) => entry.seq === stepId)
    if (!node) throw new Error(`unknown node sequence number ${stepId}`)
    return JSON.stringify(node, null, 2)
  }

  const events = readLines<TraceEvent>(file, warn)
  if (stepId === undefined) return json ? JSON.stringify(events, null, 2) : formatEventSummary(events)
  const start = events.find((e) => e.phase === 'start' && e.stepId === stepId)
  if (!start || start.phase !== 'start') throw new Error(`unknown step ${stepId}`)
  const end = events.find((e) => e.phase === 'end' && e.stepId === stepId)
  const children = events.filter((e) => e.phase === 'start' && e.parentStepId === stepId).map((e) => e.stepId)
  const detail: Record<string, unknown> = { start, end: end ?? null, children }
  if ((start.kind === 'node' || start.kind === 'llm') && start.folder) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(start.folder) || start.folder === '..' || start.folder === '.') {
      throw new Error(`invalid snapshot folder for step ${stepId}`)
    }
    const missing: string[] = []
    const unreadable: string[] = []
    for (const key of ['input', 'context', 'output']) {
      const path = join(dir, start.folder, key + '.json')
      try {
        detail[key] = JSON.parse(readFileSync(path, 'utf8'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing.push(key)
        else unreadable.push(key)
      }
    }
    if (missing.length) detail.missing = missing
    if (unreadable.length) detail.unreadable = unreadable
  }
  return JSON.stringify(detail, null, 2)
}
