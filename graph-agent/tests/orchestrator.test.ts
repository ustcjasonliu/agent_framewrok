/**
 * Orchestrator-layer tests: orchestrator.yaml parsing, node definition
 * loading, reference expansion (tool leaves inline without YAML, renames,
 * config overrides, cycles, duplicates), and the full `Orchestrator`
 * business flow — the loan_approval config run offline against the mock
 * provider, covering all four routing paths plus external log files.
 *
 * @module graph-agent/tests/orchestrator
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import type { NodeSpec } from '../src/core/assembler.ts'
import {
  buildFromDefinitions,
  listBusinesses,
  loadNodeDefinitions,
  Orchestrator,
  parseOrchestrator,
  type NodeDefinitions,
} from '../src/core/orchestrator.ts'
import { NodeRegistry } from '../src/core/registry.ts'
import { scanToolFolder } from '../src/core/scanner.ts'
import { MockProvider } from '../src/llm/mock.ts'
import { registerBuiltinNodes } from '../src/nodes/index.ts'

const SAMPLE_DATA = resolve('examples/loan-approval/sample-data.json')
const ORCHESTRATOR_FILE = resolve('business/loan_approval/orchestrator.yaml')

let tmpRoot: string

before(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), 'graph-agent-orch-'))
})

after(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

/** A registry with built-ins plus the shared tools folder (echo, …). */
async function sharedRegistry(): Promise<NodeRegistry> {
  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  await scanToolFolder(resolve('tools'), registry)
  return registry
}

/** One run payload for the loan_approval business config. */
function payload(companyIndex: number, outputDir: string): Record<string, unknown> {
  return { data_file: SAMPLE_DATA, company_index: companyIndex, output_dir: outputDir }
}

// ---------------------------------------------------------------- parse

test('parseOrchestrator: defaults, arrays, and validation errors', () => {
  const spec = parseOrchestrator('toolsDir: ./t\nnodesDir: ./n\nentry: root\n')
  assert.equal(spec.toolsDir, './t')
  assert.equal(spec.nodesDir, './n')
  assert.equal(spec.entry, 'root')
  assert.deepEqual(spec.config, {})

  const defaults = parseOrchestrator('nodesDir: ./n\nentry: root')
  assert.equal(defaults.toolsDir, './tools')

  const multi = parseOrchestrator('toolsDir:\n  - ./a\n  - ./b\nnodesDir: ./n\nentry: root')
  assert.deepEqual(multi.toolsDir, ['./a', './b'])

  assert.throws(() => parseOrchestrator('- a\n- b'), /must be a YAML mapping/)
  assert.throws(() => parseOrchestrator('nodesDir: ./n'), /requires "entry"/)
  assert.throws(() => parseOrchestrator('entry: root'), /requires "nodesDir"/)
  assert.throws(() => parseOrchestrator('toolsDir: ""\nnodesDir: ./n\nentry: root'), /"toolsDir"/)
})

// ------------------------------------------------------- definitions

test('loadNodeDefinitions: duplicate names and missing types fail loud', async () => {
  const dir = join(tmpRoot, 'defs-1')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'alpha.yaml'), 'type: sequence\nchildren: [x]\n')
  await writeFile(join(dir, 'beta.yaml'), 'name: alpha\ntype: tool\ntool: echo\n')
  await assert.rejects(() => loadNodeDefinitions(dir), /duplicate node definition "alpha"/)

  await writeFile(join(dir, 'beta.yaml'), 'name: beta\n')
  await assert.rejects(() => loadNodeDefinitions(dir), /requires a "type:"/)

  // Without the conflict, the kebab-case file name becomes the definition name.
  await rm(join(dir, 'beta.yaml'))
  await writeFile(join(dir, 'gamma-tool.yaml'), 'type: tool\ntool: echo\n')
  const defs = await loadNodeDefinitions(dir)
  assert.deepEqual([...defs.defs.keys()].sort(), ['alpha', 'gamma-tool'])
})

// ------------------------------------------------- reference expansion

/** Build a definition map in memory (no files needed for expansion tests). */
function defsOf(entries: Array<[string, Record<string, unknown>]>): NodeDefinitions {
  return {
    defs: new Map(
      entries.map(([name, spec]) => [
        name,
        { name, spec: spec as unknown as NodeSpec, source: '<test>' },
      ]),
    ),
  }
}

test('expansion: tool leaves inline without YAML; definitions compose', async () => {
  const registry = await sharedRegistry()
  const defs = defsOf([
    ['root', { type: 'sequence', children: ['echo', 'worker'] }],
    ['worker', { type: 'tool', tool: 'echo', config: { text: 'from-def' } }],
  ])
  const graph = buildFromDefinitions(registry, defs, 'root', { name: 't' })
  const result = await graph.run('ignored', { tools: registry })
  assert.equal(result.ok, true, `run failed: ${result.error}`)
  // The bare `echo` row resolved through the scanned-tool fallback…
  assert.deepEqual(result.state['echo'], { ok: true, value: 'ignored' })
  // …and the definition row expanded into a concrete tool row with its config.
  assert.deepEqual(result.state['worker'], { ok: true, value: 'from-def' })
})

test('expansion: reference rows rename and override config', async () => {
  const registry = await sharedRegistry()
  const defs = defsOf([
    [
      'root',
      {
        type: 'sequence',
        children: [
          { ref: 'echo', name: 'first' },
          { ref: 'worker', name: 'second', config: { text: 'override' } },
        ],
      },
    ],
    ['worker', { type: 'tool', tool: 'echo', config: { text: 'base' } }],
  ])
  const graph = buildFromDefinitions(registry, defs, 'root')
  const result = await graph.run('x', { tools: registry })
  assert.equal(result.ok, true)
  assert.deepEqual(result.state['first'], { ok: true, value: 'x' })
  // Row config overrides the definition's config key by key.
  assert.deepEqual(result.state['second'], { ok: true, value: 'override' })
})

test('expansion: unknown references, cycles, and duplicate names are caught', async () => {
  const registry = await sharedRegistry()

  await assert.rejects(
    async () => buildFromDefinitions(registry, defsOf([['root', { type: 'sequence', children: ['ghost'] }]]), 'root'),
    /unknown node reference "ghost".*definitions: root.*scanned tools:.*echo/s,
  )

  await assert.rejects(
    async () =>
      buildFromDefinitions(
        registry,
        defsOf([
          ['root', { type: 'sequence', children: ['a'] }],
          ['a', { type: 'sequence', children: ['b'] }],
          ['b', { type: 'sequence', children: ['a'] }],
        ]),
        'root',
      ),
    /reference cycle detected: root -> a -> b -> a/,
  )

  await assert.rejects(
    async () =>
      buildFromDefinitions(
        registry,
        defsOf([['root', { type: 'sequence', children: ['echo', 'echo'] }]]),
        'root',
      ),
    /used twice in one graph/,
  )
})

// ------------------------------------------------------ Orchestrator

test('fromBusinessConfig: loads loan_approval; unknown names list what exists', async () => {
  const orchestrator = await Orchestrator.fromBusinessConfig('loan_approval', { llm: 'mock' })
  assert.equal(orchestrator.name, 'loan_approval')
  assert.equal(orchestrator.file, ORCHESTRATOR_FILE)
  assert.equal(orchestrator.graph.meta.name, 'loan_approval')
  // Four orchestration definitions — tool leaves need no YAML of their own.
  assert.deepEqual([...orchestrator.defs.defs.keys()].sort(), [
    'approval-pipeline',
    'credit-analyst',
    'evidence',
    'risk-gate',
  ])
  // Both tools folders were scanned: business tools plus the shared ones.
  const types = new Set(orchestrator.scanReports.flatMap((report) => report.entries.flatMap((e) => e.types)))
  for (const expected of ['load-application', 'risk-score', 'document-check', 'stamp-decision', 'write-decision', 'echo']) {
    assert.equal(types.has(expected), true, `missing scanned tool ${expected}`)
  }

  await assert.rejects(
    () => Orchestrator.fromBusinessConfig('no_such_business', { llm: 'mock' }),
    /no business config "no_such_business".*loan_approval/s,
  )
  await assert.rejects(
    () => Orchestrator.fromBusinessConfig('loan_approval', { llm: 'bogus' }),
    /unknown LLM provider kind "bogus"/,
  )
})

test('execute: the full approval flow writes artifacts and external logs (all four paths)', async () => {
  const orchestrator = await Orchestrator.fromBusinessConfig('loan_approval', {
    llm: 'mock',
    externalLogDir: join(tmpRoot, 'external-logs'),
  })

  // index 0: low band → approve-flow
  const out0 = join(tmpRoot, 'out-0')
  const r0 = await orchestrator.execute('loan_approval', payload(0, out0))
  assert.equal(r0.ok, true, `run failed: ${r0.error}`)
  assert.equal(r0.business, 'loan_approval')
  assert.equal(r0.orchestratorFile, ORCHESTRATOR_FILE)
  const leaf0 = (r0.value as { value: { decision: string; path: string } }).value
  assert.equal(leaf0.decision, 'approve')
  assert.equal(leaf0.path, join(out0, 'loan-approval-0.json'))
  const artifact0 = JSON.parse(await readFile(leaf0.path, 'utf8')) as Record<string, unknown>
  assert.equal(artifact0.decision, 'approve')
  assert.equal((artifact0.record as { company: string }).company, 'Acme Manufacturing')
  assert.equal((r0.state['risk-score'] as { value: { band: string } }).value.band, 'low')
  assert.equal((r0.state['risk-gate'] as { value: { executed: string } }).value.executed, 'approve-flow')

  // index 1: medium band → default branch (review-default, usedDefault)
  const r1 = await orchestrator.execute('loan_approval', payload(1, join(tmpRoot, 'out-1')))
  assert.equal(r1.ok, true)
  const gate1 = (r1.state['risk-gate'] as { value: { executed: string; usedDefault?: boolean } }).value
  assert.equal(gate1.executed, 'review-default')
  assert.equal(gate1.usedDefault, true)
  assert.equal((r1.value as { value: { decision: string } }).value.decision, 'review')

  // index 2: high band → reject-flow
  const r2 = await orchestrator.execute('loan_approval', payload(2, join(tmpRoot, 'out-2')))
  assert.equal(r2.ok, true)
  assert.equal((r2.state['risk-gate'] as { value: { executed: string } }).value.executed, 'reject-flow')
  assert.equal((r2.value as { value: { decision: string } }).value.decision, 'reject')

  // index 3: incomplete documents → review-flow (first branch wins over band)
  const r3 = await orchestrator.execute('loan_approval', payload(3, join(tmpRoot, 'out-3')))
  assert.equal(r3.ok, true)
  assert.equal((r3.state['risk-gate'] as { value: { executed: string } }).value.executed, 'review-flow')
  assert.equal((r3.value as { value: { decision: string } }).value.decision, 'review')

  // External log files: one per run, header + status footer.
  assert.equal(r0.logFile !== undefined, true)
  const logText = await readFile(r0.logFile as string, 'utf8')
  assert.match(logText, /# business: loan_approval/)
  assert.match(logText, new RegExp(`# runId: ${r0.runId}`))
  assert.match(logText, /sequence\/approval-pipeline → tool\/load-application/)
  assert.match(logText, /# status: ok/)

  // Name guard: the loaded orchestrator only executes its own business name.
  await assert.rejects(() => orchestrator.execute('other_business', {}), /cannot execute "other_business"/)
})

test('execute: a ready provider instance overrides the configured route', async () => {
  const orchestrator = await Orchestrator.fromBusinessConfig('loan_approval', { llm: 'mock' })
  const provider = new MockProvider({ responses: [{ content: 'scripted assessment' }] })
  const result = await orchestrator.execute('loan_approval', payload(0, join(tmpRoot, 'out-scripted')), {
    provider,
  })
  assert.equal(result.ok, true, `run failed: ${result.error}`)
  assert.equal(
    (result.state['credit-analyst'] as { value: { content: string; steps: number } }).value.content,
    'scripted assessment',
  )
})

test('listBusinesses: reports the loan_approval config with its entry', async () => {
  const infos = await listBusinesses()
  const entry = infos.find((info) => info.name === 'loan_approval')
  assert.equal(entry !== undefined, true)
  assert.equal(entry?.file, ORCHESTRATOR_FILE)
  assert.equal(entry?.entry, 'approval-pipeline')
  assert.equal(entry?.llm, 'auto')
  assert.equal(entry?.error, undefined)
})

test('fromFile: loads any orchestrator file directly', async () => {
  const orchestrator = await Orchestrator.fromFile(ORCHESTRATOR_FILE, { llm: 'mock' })
  assert.equal(orchestrator.name, 'loan_approval')
  assert.equal(orchestrator.graph.root.nodeType, 'sequence')
})