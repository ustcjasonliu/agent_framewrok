/**
 * Business tool: deterministic risk scoring for one loan application.
 *
 * The score is deliberately transparent arithmetic (no model involved):
 *   amount points      ≥ 500k → 40 · ≥ 200k → 25 · ≥ 50k → 15 · else 5
 *   late payments      +15 per late payment
 *   tenure discount    −5 per year in business, capped at −20
 *   score              clamped to 0..100; band: ≥60 high · ≥30 medium · else low
 *
 * The record arrives on the thread (the pipeline feeds it in directly) or is
 * recovered from the `load-application` blackboard entry, so the tool also
 * works when a react node calls it with empty arguments.
 *
 * @module graph-agent/business/loan_approval/tools/risk-score
 */

import { ToolNode } from '../../../src/nodes/tool.ts'
import type { GraphContext, NodeResult } from '../../../src/core/types.ts'

/** One transparent factor line of the score. */
interface RiskFactor {
  factor: string
  points: number
}

/**
 * Computes `{ score, band, factors }` for the incoming record.
 */
export class RiskScoreTool extends ToolNode {
  static override toolName = 'risk-score'

  static override toolSchema = {
    description:
      'Compute a deterministic risk score (0-100) and band (low|medium|high) for the loan application record.',
    parameters: { type: 'object', properties: {} },
  }

  /**
   * @param input - the record (or empty args when called by the model).
   * @param ctx - the run context; falls back to the load-application state.
   * @returns `{ score, band, factors }` or a failed outcome.
   */
  override async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    const record = recordFrom(this.mergedArgs(input), ctx)
    if (!record) {
      return this.fail('risk-score could not find the application record (thread input or load-application state)')
    }
    const amount = numberAt(record, 'amount')
    if (amount === undefined) {
      return this.fail('risk-score requires a numeric "amount" on the record')
    }
    const latePayments = numberAt(record, 'late_payments') ?? 0
    const years = numberAt(record, 'years_in_business') ?? 0

    const factors: RiskFactor[] = []
    const amountPoints = amount >= 500000 ? 40 : amount >= 200000 ? 25 : amount >= 50000 ? 15 : 5
    factors.push({ factor: `amount ${amount}`, points: amountPoints })
    const latePoints = latePayments * 15
    if (latePoints > 0) factors.push({ factor: `${latePayments} late payment(s) × 15`, points: latePoints })
    const yearsDiscount = Math.min(Math.max(years, 0) * 5, 20)
    if (yearsDiscount > 0) factors.push({ factor: `${years} year(s) in business (−${yearsDiscount})`, points: -yearsDiscount })

    const score = Math.max(0, Math.min(100, amountPoints + latePoints - yearsDiscount))
    const band = score >= 60 ? 'high' : score >= 30 ? 'medium' : 'low'
    ctx.log(`risk-score: score ${score} → band ${band}`)
    return this.pass({ score, band, factors })
  }
}

/** Resolve the record from thread args, a nested `record`, or the blackboard. */
function recordFrom(args: Record<string, unknown>, ctx: GraphContext): Record<string, unknown> | undefined {
  if (typeof args.amount !== 'undefined' || typeof args.company !== 'undefined') return args
  if (isRecord(args.record)) return args.record
  const loaded = ctx.state['load-application']
  if (isRecord(loaded) && isRecord(loaded.value)) return loaded.value
  return undefined
}

function numberAt(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}