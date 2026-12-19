/**
 * Business tool: aggregates the run blackboard into one decision artifact
 * and writes it under `output_dir`.
 *
 * This is the blackboard pattern in its purest form: the aggregator reads
 * every earlier node's recorded outcome from `ctx.state` (record, score,
 * document check, analyst notes, stamped decision) plus the original run
 * payload from `ctx.input` (output_dir, company_index). Node names are part
 * of the graph's public contract — the same contract switch `when`
 * conditions resolve against.
 *
 * @module graph-agent/business/loan_approval/tools/write-decision
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ToolNode } from '../../../src/nodes/tool.ts'
import type { GraphContext, NodeResult } from '../../../src/core/types.ts'

/**
 * Writes `<output_dir>/<prefix>-<company_index>.json` and returns its path.
 */
export class WriteDecisionTool extends ToolNode {
  static override toolName = 'write-decision'

  static override toolSchema = {
    description:
      'Aggregate the approval run blackboard (record, risk, documents, analyst notes, decision) into a JSON artifact under output_dir.',
    parameters: { type: 'object', properties: {} },
  }

  /**
   * @param input - the risk-gate outcome `{ matched, value }`.
   * @param ctx - the run context; reads state blackboard and original input.
   * @returns `{ path, decision, artifact }` or a failed outcome.
   */
  override async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    const runInput = isRecord(ctx.input) ? ctx.input : {}
    const outputDir = firstString(this.mergedArgs(input).output_dir, runInput.output_dir)
    if (outputDir === undefined) {
      return this.fail('write-decision requires "output_dir" in the run input payload')
    }
    const rawIndex = runInput.company_index
    const index =
      typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0

    const record = stateValue(ctx.state, 'load-application')
    const risk = stateValue(ctx.state, 'risk-score')
    const documents = stateValue(ctx.state, 'document-check')
    const analyst = stateValue(ctx.state, 'credit-analyst')
    const gate = stateValue(ctx.state, 'risk-gate')
    // `executed` names the node that actually ran — a matched branch node or
    // the default branch's node — so the stamp is found for any routing path.
    const stampName =
      isRecord(gate) && typeof gate.executed === 'string' ? (gate.executed as string) : undefined
    const stamp = stampName !== undefined ? stateValue(ctx.state, stampName) : undefined
    const decision = isRecord(stamp) && typeof stamp.decision === 'string' ? stamp.decision : 'undetermined'
    const label = isRecord(stamp) && typeof stamp.label === 'string' ? stamp.label : ''
    const notes = isRecord(analyst) && typeof analyst.content === 'string' ? analyst.content : undefined

    const artifact: Record<string, unknown> = {
      runId: ctx.runId,
      decision,
      label,
      decided_at: new Date().toISOString(),
      ...(isRecord(record) ? { record } : {}),
      ...(isRecord(risk) ? { risk } : {}),
      ...(isRecord(documents) ? { documents } : {}),
      ...(notes !== undefined ? { analyst_notes: notes } : {}),
    }

    const prefix =
      typeof ctx.config.output_filename === 'string' && ctx.config.output_filename !== ''
        ? ctx.config.output_filename
        : 'loan-approval'
    const file = join(outputDir, `${prefix}-${index}.json`)
    try {
      await mkdir(outputDir, { recursive: true })
      await writeFile(file, JSON.stringify(artifact, null, 2))
    } catch (error) {
      return this.fail(`cannot write decision file ${file}: ${errorMessage(error)}`)
    }
    ctx.log(`write-decision: ${decision} → ${file}`)
    return this.pass({ path: file, decision, artifact })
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}