/**
 * Business tool: aggregates the ten audit rules into one verdict.
 *
 * The most minimal duck-typed tool form: no constructor, no config — it
 * reads everything from the state blackboard. The five code results come
 * from `code-check`; each model verdict is read from its llm node's parsed
 * JSON and mapped to a rule by expected value (code decides the mapping —
 * the model only judges semantics, which keeps the rule layer
 * crystallization-friendly).
 *
 * Verdict thresholds: 0 failed → pass · 1-3 failed → review · ≥4 failed → fail.
 *
 * @module graph-agent/business/bank_audit/tools/rule-verdict
 */

import type { GraphContext, NodeResult } from '../../../src/core/types.ts'

/** The five model-judged rules: which llm node feeds which rule, and the verdict that passes it. */
const LLM_RULES = [
  { node: 'office-fixed-check', id: 'R6', name: '办公场地固定', expect: 'fixed' },
  { node: 'operation-continuous-check', id: 'R7', name: '经营持续稳定', expect: 'yes' },
  { node: 'shell-signs-check', id: 'R8', name: '无空壳公司迹象', expect: 'no' },
  { node: 'compliance-risk-check', id: 'R9', name: '无合规/处罚风险', expect: 'no' },
  { node: 'reputation-check', id: 'R10', name: '信用/口碑良好', expect: 'yes' },
] as const

/**
 * Merges R1-R5 (code) with R6-R10 (model verdicts) into `{ verdict, results }`.
 */
export class RuleVerdictTool {
  static toolName = 'rule-verdict'

  static toolSchema = {
    description:
      'Aggregate the five code rules and five model verdicts into the overall audit verdict (pass | review | fail).',
    parameters: { type: 'object', properties: {} },
  }

  /**
   * @param _input - the llm-evidence fan-out result (ignored; state carries everything).
   * @param ctx - the run context; reads the state blackboard.
   * @returns `{ ok, value: { verdict, passedCount, failedCount, results, record? } }`.
   */
  async execute(_input: unknown, ctx: GraphContext): Promise<NodeResult> {
    const code = stateValue(ctx.state, 'code-check')
    const rawCodeResults = isRecord(code) && Array.isArray(code.results) ? code.results : []
    const codeResults = rawCodeResults.map((rule) => ({
      ...(isRecord(rule) ? rule : {}),
      source: 'code',
    }))
    const record = isRecord(code) ? code.record : undefined

    const llmResults = LLM_RULES.map((rule) => {
      const state = stateValue(ctx.state, rule.node)
      const parsed = isRecord(state) ? state.parsed : undefined
      const verdict =
        isRecord(parsed) && typeof parsed.verdict === 'string' ? parsed.verdict.toLowerCase() : undefined
      const reason = isRecord(parsed) && typeof parsed.reason === 'string' ? parsed.reason : ''
      return {
        id: rule.id,
        name: rule.name,
        source: 'llm',
        passed: verdict === rule.expect,
        detail:
          verdict === undefined
            ? '无法判定（模型未给出 verdict）'
            : `模型判定 ${verdict}${reason !== '' ? `：${reason}` : ''}`,
      }
    })

    const results = [...codeResults, ...llmResults]
    const passedCount = results.filter((rule) => rule.passed === true).length
    const failedCount = results.length - passedCount
    const verdict = failedCount === 0 ? 'pass' : failedCount <= 3 ? 'review' : 'fail'
    ctx.log(`rule-verdict: ${verdict}（${passedCount}/${results.length} 通过）`)
    return {
      ok: true,
      value: {
        verdict,
        passedCount,
        failedCount,
        results,
        ...(isRecord(record) ? { record } : {}),
      },
    }
  }
}

/** The recorded `value` of one blackboard entry, when present. */
function stateValue(state: Record<string, unknown>, key: string): unknown {
  const entry = state[key]
  return isRecord(entry) ? entry.value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}