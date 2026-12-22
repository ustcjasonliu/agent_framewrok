/**
 * The bank-audit example: audit one customer from the Excel customer book
 * with the bank_audit business config — 5 deterministic code rules + 5 LLM
 * judgment rules + a react-written audit report.
 *
 * Run it:
 *   npm run example:audit -- --customer-index 0 --llm mock    # offline, scripted verdicts
 *   npm run example:audit -- --customer-index 0 --llm mock --trace-dir ./output/traces
 *   npm run example:audit -- --customer-index 2 --llm omlx    # local Qwen4 via oMLX
 *   npm run example:audit -- --customer-index 5 --llm deepseek
 *
 * Artifacts (report + verdict JSON + run log) default to `output/bank-audit/`
 * under the graph-agent directory; override with `--output-dir`.
 *
 * Customer book: examples/bank-audit/sample-customers.xlsx (regenerate with
 * examples/bank-audit/generate-sample-data.ts).
 *
 * @module graph-agent/examples/bank-audit/run-audit
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  Orchestrator,
  type OrchestratorOptions,
  type OrchestratorRunResult,
} from '../../src/core/orchestrator.ts'
import { formatEventSummary } from '../../src/core/trace-summary.ts'
import { MockProvider } from '../../src/llm/mock.ts'
import type { LLMResponse } from '../../src/llm/provider.ts'

const EXAMPLE_DIR = resolve(fileURLToPath(import.meta.url), '..')

/**
 * The offline script for this graph: five llm-node verdicts (in
 * llm-evidence child order: office / operation / shell / compliance /
 * reputation) followed by the react report's final text. The default mock
 * script (an echo tool call) targets the echo demo, not verdict-shaped
 * graphs — which is why `--llm mock` injects this one.
 */
function auditMockResponses(): LLMResponse[] {
  return [
    { content: '{"verdict":"fixed","reason":"自有产权厂房，场地稳定"}' },
    { content: '{"verdict":"yes","reason":"持续盈利，产能稳定"}' },
    { content: '{"verdict":"no","reason":"有实际经营场所与参保员工"}' },
    { content: '{"verdict":"no","reason":"描述未提及行政处罚"}' },
    { content: '{"verdict":"yes","reason":"合作方评价良好"}' },
    { content: '# 审计报告（离线示例）\n客户：见工件 JSON。结论：10/10 规则通过。' },
  ]
}

/**
 * Audit one customer end to end.
 * @param dataFile - path to the Excel customer book.
 * @param customerIndex - index of the customer to audit.
 * @param outputDir - where the report, verdict, and run log are written.
 * @param llm - optional provider kind (mock | deepseek | omlx | openai | auto).
 * @param traceDir - optional root for per-run traces.
 * @returns the run result: `{ ok, value: { path, verdict }, state, logs, logFile, … }`.
 */
export async function runAudit(
  dataFile: string,
  customerIndex: number,
  outputDir: string,
  llm?: string,
  traceDir?: string,
): Promise<OrchestratorRunResult> {
  const options: OrchestratorOptions = { externalLogDir: outputDir }
  if (traceDir) options.traceDir = resolve(traceDir)
  if (llm === 'mock') {
    options.llm = new MockProvider({ responses: auditMockResponses() })
  } else if (llm !== undefined) {
    options.llm = llm
  }
  const orchestrator = await Orchestrator.fromBusinessConfig('bank_audit', options)
  return await orchestrator.execute('bank_audit', {
    data_file: resolve(dataFile),
    customer_index: customerIndex,
    output_dir: resolve(outputDir),
  })
}

/** Parse `--flag value` pairs into a map. */
function parseFlags(argv: string[]): Map<string, string> {
  const flags = new Map<string, string>()
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(key, next)
      i++
    } else if (key === 'json') {
      flags.set(key, 'true')
    }
  }
  return flags
}

/**
 * CLI wrapper around {@link runAudit}.
 * @param argv - process.argv.slice(2).
 * @returns the process exit code.
 */
export async function main(argv: string[]): Promise<number> {
  const flags = parseFlags(argv)
  const dataFile = flags.get('data-file') ?? resolve(EXAMPLE_DIR, 'sample-customers.xlsx')
  const rawIndex = flags.get('customer-index') ?? '0'
  const customerIndex = Number(rawIndex)
  const outputDir = flags.get('output-dir') ?? resolve('output', 'bank-audit')
  const llm = flags.get('llm')
  const traceDir = flags.get('trace-dir')

  if (!Number.isInteger(customerIndex) || customerIndex < 0) {
    console.error(`--customer-index must be a non-negative integer (got "${rawIndex}")`)
    return 2
  }

  const result = await runAudit(dataFile, customerIndex, outputDir, llm, traceDir)
  if (flags.has('json')) {
    console.log(JSON.stringify(result, null, 2))
    return result.ok ? 0 : 1
  }

  // The root is a sequence: its value is the `{ value, outputs }` envelope,
  // and the last child's (write-report) value carries the artifact paths.
  const envelope = result.value as { value?: unknown } | undefined
  const leaf = envelope?.value as { path?: { report?: string; verdict?: string }; verdict?: string } | undefined
  console.log(result.ok ? `verdict: ${leaf?.verdict ?? 'unknown'}` : `FAILED: ${result.error}`)
  if (leaf?.path?.report) console.log(`report:  ${leaf.path.report}`)
  if (leaf?.path?.verdict) console.log(`verdict: ${leaf.path.verdict}`)
  if (result.logFile) console.log(`log:     ${result.logFile}`)
  if (result.traceDir) console.log(`trace:   ${result.traceDir}`)
  const summary = formatEventSummary(result.events)
  if (summary !== '') console.log(`\n${summary}`)
  return result.ok ? 0 : 1
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href
if (isDirectRun) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.stack : String(error))
      process.exitCode = 1
    })
}
