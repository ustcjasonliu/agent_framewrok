/**
 * Business tool: loads one loan application record from a JSON data file.
 *
 * The run payload (`{ data_file, company_index, output_dir }`) arrives as the
 * graph input; this tool selects `records[company_index]` and threads the
 * plain record into the rest of the pipeline. `output_dir` stays reachable
 * via `ctx.input` for the aggregating leaf at the end of the sequence.
 *
 * @module graph-agent/business/loan_approval/tools/load-application
 */

import { readFile } from 'node:fs/promises'
import { ToolNode } from '../../../src/nodes/tool.ts'
import type { GraphContext, NodeResult } from '../../../src/core/types.ts'

/**
 * Reads the data file and passes the selected record downstream.
 */
export class LoadApplicationTool extends ToolNode {
  static override toolName = 'load-application'

  static override toolSchema = {
    description:
      'Load one loan application record (by company_index) from a JSON data file containing an array of records.',
    parameters: {
      type: 'object',
      properties: {
        data_file: {
          type: 'string',
          description: 'Absolute path to the JSON data file (array of application records).',
        },
        company_index: {
          type: 'number',
          description: 'Zero-based index of the record to process; defaults to 0.',
        },
      },
      required: ['data_file'],
    },
  }

  /**
   * @param input - the run payload `{ data_file, company_index, output_dir }`.
   * @param ctx - the run context.
   * @returns the selected record, or a failed outcome naming the problem.
   */
  override async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    const args = this.mergedArgs(input)
    const dataFile = args.data_file
    if (typeof dataFile !== 'string' || dataFile === '') {
      return this.fail('load-application requires a "data_file" argument')
    }
    const rawIndex = args.company_index
    const index =
      typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0

    let records: unknown
    try {
      records = JSON.parse(await readFile(dataFile, 'utf8'))
    } catch (error) {
      return this.fail(`cannot read data file ${dataFile}: ${errorMessage(error)}`)
    }
    if (!Array.isArray(records)) {
      return this.fail(`data file ${dataFile} must contain a JSON array of applications`)
    }
    if (index >= records.length) {
      return this.fail(`company_index ${index} is out of range (data file has ${records.length} records)`)
    }

    ctx.log(`load-application: selected record ${index} of ${records.length}`)
    return this.pass(records[index])
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}