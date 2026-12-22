/**
 * Business tool: writes the audit artifacts under `output_dir`.
 *
 * The blackboard pattern again: the verdict aggregation comes from
 * `rule-verdict`, and the report text from whichever react node the switch
 * actually ran — located via the switch's `executed` field, so the brief and
 * full report paths are handled identically. The original run payload
 * (output_dir, customer_index) comes from `ctx.input`.
 *
 * Artifacts: `<prefix>-report-<index>.md` (the report) and
 * `<prefix>-verdict-<index>.json` (verdict + all ten rule results).
 *
 * @module graph-agent/business/bank_audit/tools/write-report
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GraphContext, NodeResult } from '../../../src/core/types.ts'

/**
 * Writes the report and verdict files, returning both paths.
 */
export class WriteReportTool {
  static toolName = 'write-report'

  static toolSchema = {
    description:
      'Write the audit report (markdown) and verdict (JSON, all ten rule results) under output_dir.',
    parameters: { type: 'object', properties: {} },
  }

  /**
   * @param input - the report-gate outcome `{ matched, executed, value }`.
   * @param ctx - the run context; reads state blackboard and original input.
   * @returns `{ ok, value: { path: { report, verdict }, verdict } }`.
   */
  async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    const runInput = isRecord(ctx.input) ? ctx.input : {}
    const gateInput = isRecord(input) ? input : {}
    const outputDir = firstString(gateInput.output_dir, runInput.output_dir)
    if (outputDir === undefined) {
      return { ok: false, error: 'write-report requires "output_dir" in the run input payload' }
    }
    const rawIndex = runInput.customer_index
    const index =
      typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0

    const verdictState = stateValue(ctx.state, 'rule-verdict')
    if (!isRecord(verdictState)) {
      return { ok: false, error: 'write-report: rule-verdict state missing — the audit did not run' }
    }
    const gate = stateValue(ctx.state, 'report-gate')
    const reportName = isRecord(gate) && typeof gate.executed === 'string' ? gate.executed : undefined
    const reportState = reportName !== undefined ? stateValue(ctx.state, reportName) : undefined
    const reportText =
      isRecord(reportState) && typeof reportState.content === 'string' ? reportState.content : ''

    const prefix =
      typeof ctx.config.output_prefix === 'string' && ctx.config.output_prefix !== ''
        ? ctx.config.output_prefix
        : 'audit'
    const reportFile = join(outputDir, `${prefix}-report-${index}.md`)
    const verdictFile = join(outputDir, `${prefix}-verdict-${index}.json`)
    const verdictDoc = {
      runId: ctx.runId,
      customer: verdictState.record,
      verdict: verdictState.verdict,
      passedCount: verdictState.passedCount,
      failedCount: verdictState.failedCount,
      results: verdictState.results,
      report_node: reportName,
      generated_at: new Date().toISOString(),
    }

    try {
      await mkdir(outputDir, { recursive: true })
      await writeFile(reportFile, reportText === '' ? '(empty report)\n' : `${reportText}\n`)
      await writeFile(verdictFile, JSON.stringify(verdictDoc, null, 2))
    } catch (error) {
      return {
        ok: false,
        error: `cannot write audit artifacts under ${outputDir}: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    ctx.log(`write-report: ${String(verdictState.verdict)} → ${reportFile}, ${verdictFile}`)
    return {
      ok: true,
      value: { path: { report: reportFile, verdict: verdictFile }, verdict: verdictState.verdict },
    }
  }
}

/** The recorded `value` of one blackboard entry, when present. */
function stateValue(state: Record<string, unknown>, key: string): unknown {
  const entry = state[key]
  return isRecord(entry) ? entry.value : undefined
}

function firstString(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}