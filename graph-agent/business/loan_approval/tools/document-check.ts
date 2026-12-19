/**
 * Business tool: checks that a loan application record carries the required
 * fields and a non-empty document list. Completeness is data, not failure —
 * the result `{ complete, missing }` feeds the deterministic risk gate.
 *
 * @module graph-agent/business/loan_approval/tools/document-check
 */

import { ToolNode } from '../../../src/nodes/tool.ts'
import type { GraphContext, NodeResult } from '../../../src/core/types.ts'

/**
 * Reports `{ complete, missing }` for the incoming record. The required
 * fields are company, application_id, a positive amount, and a non-empty
 * documents list — checked inline below so each failure names its field.
 */
export class DocumentCheckTool extends ToolNode {
  static override toolName = 'document-check'

  static override toolSchema = {
    description:
      'Check that the loan application record carries company, application_id, a positive amount, and a non-empty documents list.',
    parameters: { type: 'object', properties: {} },
  }

  /**
   * @param input - the record (or empty args when called by the model).
   * @param ctx - the run context; falls back to the load-application state.
   * @returns `{ complete, missing }` or a failed outcome.
   */
  override async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    const record = recordFrom(this.mergedArgs(input), ctx)
    if (!record) {
      return this.fail('document-check could not find the application record (thread input or load-application state)')
    }
    const missing: string[] = []
    if (typeof record.company !== 'string' || record.company.trim() === '') missing.push('company')
    if (typeof record.application_id !== 'string' || record.application_id.trim() === '') {
      missing.push('application_id')
    }
    const amount = record.amount
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) missing.push('amount')
    const documents = record.documents
    if (!Array.isArray(documents) || documents.length === 0) missing.push('documents')

    const complete = missing.length === 0
    ctx.log(`document-check: ${complete ? 'complete' : `missing ${missing.join(', ')}`}`)
    return this.pass({ complete, missing })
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}