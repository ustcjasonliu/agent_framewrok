/**
 * Business tool: loads one customer record from the Excel customer book.
 *
 * Duck-typed tool: no ToolNode inheritance — the engine contract is the
 * single `execute(input, ctx)` method. The scanner constructs the class with
 * `(config, name)`; `mergeToolArgs` (optional sugar) merges the YAML config
 * with the runtime input.
 *
 * Reads the first worksheet with exceljs: row 1 is the header
 * (company / established_year / registered_capital_wan / tax_rating /
 * employee_count / legal_issues_count / business_description), rows 2+ are
 * customers. The selected record is threaded into the pipeline; `output_dir`
 * stays reachable via `ctx.input` for the writing leaf at the end.
 *
 * @module graph-agent/business/bank_audit/tools/load-customer
 */

import ExcelJS from 'exceljs'
import { mergeToolArgs } from '../../../src/nodes/tool.ts'
import type { GraphContext, NodeResult } from '../../../src/core/types.ts'

/**
 * Parses the workbook and passes the selected customer downstream.
 */
export class LoadCustomerTool {
  static toolName = 'load-customer'

  static toolSchema = {
    description:
      'Load one customer record (by customer_index) from an Excel customer book (first worksheet, header row 1).',
    parameters: {
      type: 'object',
      properties: {
        data_file: { type: 'string', description: 'Absolute path to the .xlsx customer book.' },
        customer_index: { type: 'number', description: 'Zero-based index of the customer to audit; defaults to 0.' },
      },
      required: ['data_file'],
    },
  }

  private readonly config: Record<string, unknown>

  constructor(config: Record<string, unknown> = {}) {
    this.config = config
  }

  /**
   * @param input - the run payload `{ data_file, customer_index, output_dir }`.
   * @param ctx - the run context.
   * @returns `{ ok, value: record }` or `{ ok: false, error }`.
   */
  async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    const args = mergeToolArgs(this.config, input)
    const dataFile = args.data_file
    if (typeof dataFile !== 'string' || dataFile === '') {
      return { ok: false, error: 'load-customer requires a "data_file" argument' }
    }
    const rawIndex = args.customer_index
    const index =
      typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0

    let records: Array<Record<string, unknown>>
    try {
      const workbook = new ExcelJS.Workbook()
      await workbook.xlsx.readFile(dataFile)
      const sheet = workbook.worksheets[0]
      if (!sheet) {
        return { ok: false, error: `customer book ${dataFile} contains no worksheet` }
      }
      records = readRecords(sheet)
    } catch (error) {
      return { ok: false, error: `cannot read customer book ${dataFile}: ${errorMessage(error)}` }
    }
    if (records.length === 0) {
      return { ok: false, error: `customer book ${dataFile} contains no customer rows` }
    }
    if (index >= records.length) {
      return { ok: false, error: `customer_index ${index} is out of range (book has ${records.length} customers)` }
    }

    ctx.log(`load-customer: selected ${String(records[index].company)} (${index} of ${records.length})`)
    return { ok: true, value: records[index] }
  }
}

/** Parse the first worksheet into header-keyed records, skipping blanks. */
function readRecords(sheet: ExcelJS.Worksheet): Array<Record<string, unknown>> {
  const header: string[] = []
  sheet.getRow(1).eachCell({ includeEmpty: true }, (cell, column) => {
    header[column - 1] = cellText(cell).trim()
  })
  const records: Array<Record<string, unknown>> = []
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber++) {
    const record: Record<string, unknown> = {}
    sheet.getRow(rowNumber).eachCell({ includeEmpty: true }, (cell, column) => {
      const key = header[column - 1]
      if (key === undefined || key === '') return
      record[key] = cellValue(cell)
    })
    if (typeof record.company === 'string' && record.company !== '') records.push(record)
  }
  return records
}

/** Cell text, unwrapping rich-text/hyperlink/formula shapes. */
function cellText(cell: ExcelJS.Cell): string {
  const value = cell.value
  if (value === null || value === undefined) return ''
  if (typeof value === 'object' && 'text' in value && typeof (value as { text?: unknown }).text === 'string') {
    return (value as { text: string }).text
  }
  if (typeof value === 'object' && 'result' in value) {
    const result = (value as { result?: unknown }).result
    return result === null || result === undefined ? '' : String(result)
  }
  return String(value)
}

/** Cell value: numbers stay numbers, everything else becomes trimmed text. */
function cellValue(cell: ExcelJS.Cell): unknown {
  const value = cell.value
  if (typeof value === 'number') return value
  return cellText(cell).trim()
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}