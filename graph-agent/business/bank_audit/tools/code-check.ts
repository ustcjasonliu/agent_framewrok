/**
 * Business tool: the five deterministic audit rules (R1-R5) over the Excel
 * columns. Duck-typed tool — no ToolNode inheritance, only `execute`.
 *
 * No model involved — plain arithmetic over the customer record:
 *
 *   R1 成立满五年        currentYear − established_year ≥ 5
 *   R2 注册资本大于1000万 registered_capital_wan > 1000
 *   R3 纳税评级不低于B    tax_rating ∈ {A, B}
 *   R4 参保人数不少于20   employee_count ≥ 20
 *   R5 无涉诉记录        legal_issues_count == 0
 *
 * Missing or non-numeric columns fail the rule (conservative: an unverifiable
 * column never passes an audit).
 *
 * @module graph-agent/business/bank_audit/tools/code-check
 */

import { mergeToolArgs } from '../../../src/nodes/tool.ts'
import type { GraphContext, NodeResult } from '../../../src/core/types.ts'

/** One deterministic rule outcome. */
export interface CodeRuleResult {
  id: string
  name: string
  passed: boolean
  detail: string
}

/**
 * Runs R1-R5 over the threaded customer record.
 */
export class CodeCheckTool {
  static toolName = 'code-check'

  static toolSchema = {
    description:
      'Run the five deterministic audit rules (age ≥ 5 years, capital > 1000万, tax rating A/B, headcount ≥ 20, no litigation) over the customer record.',
    parameters: { type: 'object', properties: {} },
  }

  private readonly config: Record<string, unknown>

  constructor(config: Record<string, unknown> = {}) {
    this.config = config
  }

  /**
   * @param input - the customer record threaded from load-customer.
   * @param ctx - the run context.
   * @returns `{ ok, value: { record, results, passedCount, failedCount } }`.
   */
  async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    const args = mergeToolArgs(this.config, input)
    const record = isRecord(args.record) ? args.record : args
    if (typeof record.company !== 'string' || record.company === '') {
      return { ok: false, error: 'code-check requires the customer record (load-customer output)' }
    }

    const currentYear = new Date().getFullYear()
    const established = numberAt(record, 'established_year')
    const age = established === undefined ? Number.NaN : currentYear - established
    const capital = numberAt(record, 'registered_capital_wan')
    const rating = String(record.tax_rating ?? '').trim().toUpperCase()
    const employees = numberAt(record, 'employee_count')
    const issues = numberAt(record, 'legal_issues_count')

    const results: CodeRuleResult[] = [
      {
        id: 'R1',
        name: '成立满五年',
        passed: Number.isFinite(age) && age >= 5,
        detail: `成立年份 ${text(record.established_year)}，至今约 ${Number.isFinite(age) ? age : '?'} 年`,
      },
      {
        id: 'R2',
        name: '注册资本大于1000万',
        passed: capital !== undefined && capital > 1000,
        detail: `注册资本 ${text(record.registered_capital_wan)} 万元`,
      },
      {
        id: 'R3',
        name: '纳税评级不低于B',
        passed: rating === 'A' || rating === 'B',
        detail: `纳税评级 ${text(record.tax_rating) || '?'}`,
      },
      {
        id: 'R4',
        name: '参保人数不少于20',
        passed: employees !== undefined && employees >= 20,
        detail: `参保人数 ${text(record.employee_count)}`,
      },
      {
        id: 'R5',
        name: '无涉诉记录',
        passed: issues !== undefined && issues === 0,
        detail: `涉诉记录 ${text(record.legal_issues_count)} 条`,
      },
    ]

    const passedCount = results.filter((rule) => rule.passed).length
    ctx.log(`code-check: ${passedCount}/5 通过`)
    return {
      ok: true,
      value: { record, results, passedCount, failedCount: results.length - passedCount },
    }
  }
}

function numberAt(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}