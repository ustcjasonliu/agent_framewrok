/**
 * Plugin wiring test: the Cordis function-plugin surface against a stub
 * context. Verifies the third-party dsh reuse actually loads (defineTool /
 * schemastery imports resolve) and that `run_graph` executes a real graph
 * offline with the mock provider.
 *
 * @module graph-agent/tests/plugin
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import { RUN_EVENTS_FILE, type TraceEvent } from '../src/core/trace.ts'
import { apply, Config, inject, name } from '../src/plugin/cordis-plugin.ts'

/** One captured tool definition from the stub registry. */
interface CapturedTool {
  name: string
  description: string
  parameters: unknown
  execute: (args: Record<string, unknown>, exec: { signal: AbortSignal }) => Promise<unknown>
}

/** Minimal stand-in for the dsh `tools` service. */
function stubContext(): { ctx: { tools: { register: (tool: CapturedTool) => void } }; tools: CapturedTool[] } {
  const tools: CapturedTool[] = []
  return { ctx: { tools: { register: (tool) => tools.push(tool) } }, tools }
}

test('plugin exports the Cordis function-plugin surface', () => {
  assert.equal(name, 'graph-agent')
  assert.deepEqual(inject, ['tools'])
  assert.equal(typeof apply, 'function')
  assert.ok(Config)
})

test('apply registers run_graph and list_graphs through defineTool', () => {
  const { ctx, tools } = stubContext()
  apply(ctx as never, {
    graphsDir: 'graphs',
    toolsDir: 'tools',
    defaultGraph: 'demo',
    llmProvider: 'mock',
    model: '',
  })
  assert.deepEqual(tools.map((t) => t.name).sort(), ['list_graphs', 'run_graph'])
  assert.equal(tools.every((t) => t.description.length > 0), true)
})

test('run_graph executes demo.yaml offline with the mock provider', async () => {
  const { ctx, tools } = stubContext()
  apply(ctx as never, {
    graphsDir: 'graphs',
    toolsDir: 'tools',
    defaultGraph: 'demo',
    llmProvider: 'mock',
    model: '',
  })
  const runGraph = tools.find((t) => t.name === 'run_graph')
  assert.ok(runGraph)
  const controller = new AbortController()
  const raw = await runGraph.execute({ input: 'plugin path task' }, { signal: controller.signal })
  assert.equal(typeof raw, 'string')
  const parsed = JSON.parse(raw) as {
    ok: boolean
    error?: string
    graph: string
    stepCount: number
    traceDir?: string
    value?: unknown
    state: Record<string, { ok: boolean }>
    logs: string[]
  }
  assert.equal(parsed.ok, true, `run_graph failed: ${JSON.stringify(parsed.error ?? parsed)}`)
  assert.equal(parsed.graph, 'demo')
  assert.ok(parsed.stepCount > 0)
  assert.equal(parsed.traceDir, undefined)
  assert.equal(parsed.state['planner']?.ok, true)
  assert.equal(parsed.state['branchA']?.ok, true)
})

test('run_graph returns the trace directory and event step count when tracing to disk', async (t) => {
  const traceRoot = await mkdtemp(join(tmpdir(), 'graph-agent-plugin-'))
  t.after(() => rm(traceRoot, { recursive: true, force: true }))
  const { ctx, tools } = stubContext()
  apply(ctx as never, { llmProvider: 'mock', traceDir: relative(join(import.meta.dirname, '..'), traceRoot) })
  const runGraph = tools.find((tool) => tool.name === 'run_graph')
  assert.ok(runGraph)
  const raw = await runGraph.execute({ input: 'trace demo' }, { signal: new AbortController().signal })
  assert.equal(typeof raw, 'string')
  const result = JSON.parse(raw) as { ok: boolean; runId: string; traceDir: string; stepCount: number }
  assert.equal(result.ok, true)
  assert.equal(result.traceDir, join(traceRoot, result.runId))
  const text = await readFile(join(result.traceDir, RUN_EVENTS_FILE), 'utf8')
  const events = text.trim().split('\n').map((line) => JSON.parse(line) as TraceEvent)
  assert.ok(events.every((event) => event.runId === result.runId))
  assert.equal(result.stepCount, events.filter((event) => event.phase === 'start').length)
})

test('list_graphs reports graphs, scanned tools, and scan failures', async () => {
  const { ctx, tools } = stubContext()
  apply(ctx as never, {
    graphsDir: 'graphs',
    toolsDir: 'tools',
    defaultGraph: 'demo',
    llmProvider: 'mock',
    model: '',
  })
  const listGraphs = tools.find((t) => t.name === 'list_graphs')
  assert.ok(listGraphs)
  const raw = await listGraphs.execute({}, { signal: new AbortController().signal })
  const parsed = JSON.parse(raw) as {
    graphs: string[]
    scannedTools: string[]
    scanFailures: unknown[]
  }
  assert.deepEqual(parsed.graphs, ['demo.yaml'])
  assert.deepEqual(parsed.scannedTools.sort(), ['current-time', 'echo', 'text-stats'])
  assert.deepEqual(parsed.scanFailures, [])
})
