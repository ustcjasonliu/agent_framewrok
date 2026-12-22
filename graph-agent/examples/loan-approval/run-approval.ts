/**
 * The loan-approval example: the programmatic entry the framework is built
 * around. This is the TypeScript twin of the reference usage:
 *
 * ```python
 * async def run_approval(data_file: str, company_index: int, output_dir: str) -> dict:
 *     orchestrator = await Orchestrator.from_business_config('loan_approval', external_log_dir=output_dir)
 *     return await orchestrator.execute('loan_approval', {
 *         "data_file": os.path.abspath(data_file),
 *         "company_index": company_index,
 *         "output_dir": os.path.abspath(output_dir),
 *     })
 * ```
 *
 * Run it:
 *   npm run example:approval -- --company-index 0 --llm mock
 *   npm run example:approval -- --company-index 2 --llm omlx
 *   npm run example:approval -- --company-index 0 --llm mock --trace-dir ./output/traces
 *
 * Artifacts (decision JSON + run log) default to `output/loan-approval/`
 * under the graph-agent directory; override with `--output-dir`.
 *
 * With `--trace-dir`, every node invocation lands in
 * `<trace-dir>/<runId>/<node>_<timestamp>/{input,output,context,meta}.json`.
 * @module graph-agent/examples/loan-approval/run-approval
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Orchestrator, type OrchestratorRunResult } from '../../src/core/orchestrator.ts'
import { formatEventSummary } from '../../src/core/trace-summary.ts'

const EXAMPLE_DIR = resolve(fileURLToPath(import.meta.url), '..')

/**
 * Run one loan-approval business config end to end.
 * @param dataFile - path to the JSON data file (array of applications).
 * @param companyIndex - index of the record to process.
 * @param outputDir - where the decision artifact and run log are written.
 * @param llm - optional provider kind override (mock | deepseek | omlx | openai | auto).
 * @param traceDir - optional root for per-node JSON trace dumps
 * (`<traceDir>/<runId>/<node>_<timestamp>/{input,output,context,meta}.json`).
 * @returns the run result: `{ ok, value: { path, decision, artifact }, state, trace, logs, logFile, traceDir?, … }`.
 */
export async function runApproval(
  dataFile: string,
  companyIndex: number,
  outputDir: string,
  llm?: string,
  traceDir?: string,
): Promise<OrchestratorRunResult> {
  const orchestrator = await Orchestrator.fromBusinessConfig('loan_approval', {
    externalLogDir: outputDir,
    ...(llm ? { llm } : {}),
    ...(traceDir ? { traceDir: resolve(traceDir) } : {}),
  })
  return await orchestrator.execute('loan_approval', {
    data_file: resolve(dataFile),
    company_index: companyIndex,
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
 * CLI wrapper around {@link runApproval}.
 * @param argv - process.argv.slice(2).
 * @returns the process exit code.
 */
export async function main(argv: string[]): Promise<number> {
  const flags = parseFlags(argv)
  const dataFile = flags.get('data-file') ?? resolve(EXAMPLE_DIR, 'sample-data.json')
  const companyIndex = Number(flags.get('company-index') ?? '0')
  const outputDir = flags.get('output-dir') ?? resolve('output', 'loan-approval')
  const llm = flags.get('llm')
  const traceDir = flags.get('trace-dir')

  if (!Number.isInteger(companyIndex) || companyIndex < 0) {
    console.error(`--company-index must be a non-negative integer (got "${flags.get('company-index')}")`)
    return 2
  }

  const result = await runApproval(dataFile, companyIndex, outputDir, llm, traceDir)
  if (flags.has('json')) {
    console.log(JSON.stringify(result, null, 2))
    return result.ok ? 0 : 1
  }

  // The root is a sequence: its value is the `{ value, outputs }` envelope,
  // and the last child's (write-decision) value carries the artifact path.
  const envelope = result.value as { value?: unknown } | undefined
  const leaf = envelope?.value as { path?: string; decision?: string } | undefined
  console.log(result.ok ? `decision: ${leaf?.decision ?? 'undetermined'}` : `FAILED: ${result.error}`)
  if (leaf?.path) console.log(`artifact: ${leaf.path}`)
  if (result.logFile) console.log(`log:      ${result.logFile}`)
  if (result.traceDir) console.log(`trace:    ${result.traceDir}`)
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
