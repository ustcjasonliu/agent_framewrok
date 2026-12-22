/**
 * Core unit tests: registry lifecycle, condition language, folder scanner.
 *
 * @module graph-agent/tests/core
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { GraphNode } from '../src/core/node.ts'
import { NodeRegistry } from '../src/core/registry.ts'
import { evaluateCondition, resolvePath } from '../src/core/expr.ts'
import { scanToolFolder, toTypeName } from '../src/core/scanner.ts'
import { formatTraceSummary } from '../src/core/trace-summary.ts'
import { RUN_TRACE_FILE } from '../src/core/trace-writer.ts'
import { createGraphContext, type GraphContext, type NodeResult } from '../src/core/types.ts'
import { registerBuiltinNodes } from '../src/nodes/index.ts'

/** A minimal node for registry tests. */
class StubNode extends GraphNode {
  override async execute(): Promise<{ ok: boolean }> {
    return { ok: true }
  }
}

test('registry: register, resolve, dispose, duplicate fails loud', () => {
  const registry = new NodeRegistry()
  const dispose = registry.register('stub', (options) => new StubNode('stub', options.name))
  assert.equal(registry.has('stub'), true)
  assert.equal(registry.get('stub')?.factory({ config: {}, children: [], branches: [], name: 'x' }).nodeName, 'x')
  dispose()
  assert.equal(registry.has('stub'), false)
  registry.register('dup', () => new StubNode('dup'))
  assert.throws(() => registry.register('dup', () => new StubNode('dup')), /duplicate/)
})

test('registry: toolSchemas projects only tool entries, sorted', () => {
  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  registry.register(
    'zeta',
    () => new StubNode('tool', 'zeta'),
    { tool: { name: 'zeta', description: 'z', parameters: {} } },
  )
  registry.register(
    'alpha',
    () => new StubNode('tool', 'alpha'),
    { tool: { name: 'alpha', description: 'a', parameters: {} } },
  )
  const schemas = registry.toolSchemas()
  assert.deepEqual(schemas.map((s) => s.name), ['alpha', 'zeta'])
})

test('expr: resolves dot paths against state and input', () => {
  const scope = { state: { a: { b: 7 }, flag: true, empty: '' }, input: { text: 'hi' } }
  assert.equal(resolvePath('a.b', scope), 7)
  assert.equal(resolvePath('input.text', scope), 'hi')
  assert.equal(resolvePath('missing.deep', scope), undefined)
})

test('expr: truthiness, == and != against JSON literals', () => {
  const scope = { state: { ok: true, count: 3, name: 'demo' }, input: null }
  assert.equal(evaluateCondition('ok', scope).matched, true)
  assert.equal(evaluateCondition('missing', scope).matched, false)
  assert.equal(evaluateCondition('ok == true', scope).matched, true)
  assert.equal(evaluateCondition('count == 3', scope).matched, true)
  assert.equal(evaluateCondition('count != 3', scope).matched, false)
  assert.equal(evaluateCondition(`name == "demo"`, scope).matched, true)
  assert.equal(evaluateCondition('ok == false', scope).matched, false)
})

test('scanner: discovers the fixed tools folder into the registry', async () => {
  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  const report = await scanToolFolder(resolve('tools'), registry)
  assert.deepEqual(report.entries.flatMap((e) => e.types).sort(), ['current-time', 'echo', 'text-stats'])
  assert.equal(report.entries.every((e) => e.error === undefined), true)
  const schemas = registry.toolSchemas()
  assert.equal(schemas.length, 3)
  assert.equal(schemas.every((s) => s.description.length > 0), true)
})

test('scanner: a broken file is contained, others still load', async () => {
  const registry = new NodeRegistry()
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'graph-agent-scan-'))
  await writeFile(join(dir, 'broken.ts'), 'export const x = 1\n')
  await writeFile(join(dir, 'syntax-error.ts'), 'this is not ( valid typescript\n')
  const report = await scanToolFolder(dir, registry)
  assert.equal(report.entries.length, 2)
  assert.equal(report.entries.every((e) => e.error !== undefined), true)
  assert.equal(registry.list().length, 0)
})

test('toTypeName: kebab-cases files and class names', () => {
  assert.equal(toTypeName('current-time.ts'), 'current-time')
  assert.equal(toTypeName('WordCount'), 'word-count')
  assert.equal(toTypeName('my_tool.js'), 'my-tool')
})

test('scanner: duck-typed tools register without extending ToolNode', async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'graph-agent-duck-'))
  // A plain class: execute only, no engine base class, constructed (config, name).
  await writeFile(
    join(dir, 'duck-tool.ts'),
    `export class DuckTool {
  static toolName = 'duck'
  static toolSchema = { description: 'Duck tool.', parameters: { type: 'object', properties: {} } }
  async execute(input: unknown): Promise<{ ok: boolean; value?: unknown }> {
    return { ok: true, value: \`duck:\${String(input ?? '')}\` }
  }
}
`,
  )
  // A stateless object literal: execute method only, filename-derived name.
  await writeFile(
    join(dir, 'stateless-tool.ts'),
    `export const statelessTool = {
  async execute(input: unknown): Promise<{ ok: boolean; value?: unknown }> {
    return { ok: true, value: \`obj:\${String(input ?? '')}\` }
  },
}
`,
  )

  const registry = new NodeRegistry()
  const report = await scanToolFolder(dir, registry)
  assert.equal(report.entries.every((e) => e.error === undefined), true, JSON.stringify(report.entries))
  assert.deepEqual(report.entries[0]?.types, ['duck'])
  assert.deepEqual(report.entries[1]?.types, ['stateless-tool'])

  // The class tool adapts to the engine contract: nodeType/name plus execute.
  const duckNode = registry
    .get('duck')
    ?.factory({ config: {}, children: [], branches: [], name: 'd1' })
  assert.equal(duckNode?.nodeType, 'tool')
  assert.equal(duckNode?.nodeName, 'd1')
  assert.deepEqual(await duckNode?.execute('x', createGraphContext()), { ok: true, value: 'duck:x' })

  // The object tool works as a stateless singleton.
  const objNode = registry
    .get('stateless-tool')
    ?.factory({ config: {}, children: [], branches: [], name: 'o1' })
  assert.deepEqual(await objNode?.execute('y', createGraphContext()), { ok: true, value: 'obj:y' })

  // Duck-typed schemas still surface for the model.
  assert.equal(registry.toolSchemas().some((s) => s.name === 'duck'), true)
  assert.equal(registry.toolSchemas().some((s) => s.name === 'stateless-tool'), false)
})

test('scanner: a GraphNode subclass without toolName still registers', async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'graph-agent-sub-'))
  await writeFile(
    join(dir, 'fixed-note.ts'),
    `import { ToolNode } from ${JSON.stringify(resolve('src/nodes/tool.ts'))}
export class FixedNote extends ToolNode {
  override async execute(): Promise<{ ok: boolean; value?: unknown }> {
    return { ok: true, value: 'note' }
  }
}
`,
  )
  const registry = new NodeRegistry()
  const report = await scanToolFolder(dir, registry)
  assert.equal(report.entries[0]?.error, undefined)
  assert.deepEqual(report.entries[0]?.types, ['fixed-note'])
  const node = registry.get('fixed-note')?.factory({ config: {}, children: [], branches: [], name: 'n1' })
  assert.deepEqual(await node?.execute('x', createGraphContext()), { ok: true, value: 'note' })
})

// ------------------------------------------------- _execute recording funnel

/** A node that echoes its input, for _execute trace tests. */
class TraceEchoNode extends GraphNode {
  override async execute(input: unknown): Promise<{ ok: boolean; value?: unknown }> {
    return { ok: true, value: `echo:${String(input)}` }
  }
}

test('GraphNode._execute: records context, input, and output into ctx.trace', async () => {
  const node = new TraceEchoNode('echo', 'e1')
  const ctx = createGraphContext({ input: 'graph-input' })
  const result = await node._execute('node-input', ctx)
  // Delegates to execute unchanged…
  assert.deepEqual(result, { ok: true, value: 'echo:node-input' })
  // …and records one entry: node identity, the input, the output, a snapshot
  // of the shared state tree as it looked at invocation, plus run id and timing.
  assert.equal(ctx.trace?.length, 1)
  const [record] = ctx.trace ?? []
  assert.equal(record?.nodeType, 'echo')
  assert.equal(record?.nodeName, 'e1')
  assert.equal(record?.input, 'node-input')
  assert.deepEqual(record?.output, { ok: true, value: 'echo:node-input' })
  assert.deepEqual(record?.context, {})
  assert.equal(record?.runId, ctx.runId)
  assert.match(record?.startedAt ?? '', /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(typeof record?.durationMs, 'number')
})

test('GraphNode._execute: freezes input — in-place mutation cannot rewrite the record', async () => {
  class MutatingNode extends GraphNode {
    override async execute(input: unknown): Promise<NodeResult> {
      // The classic trace-fidelity trap: mutate the input object in place.
      if (input !== null && typeof input === 'object') {
        ;(input as { mutated?: boolean }).mutated = true
      }
      return { ok: true, value: input }
    }
  }
  const ctx = createGraphContext()
  const original = { company: 'acme' }
  await new MutatingNode('mut', 'm1')._execute(original, ctx)
  // The record keeps what the input looked like *at invocation*…
  assert.deepEqual(ctx.trace?.[0]?.input, { company: 'acme' })
  // …even though the live object (and the record's own output value, which
  // threads the same frozen copy) was mutated afterwards.
  assert.equal((original as { mutated?: boolean }).mutated, true)
})

test('GraphNode._execute: records a throw as a failed output, then re-throws', async () => {
  class Boom extends GraphNode {
    override async execute(): Promise<{ ok: boolean }> {
      throw new Error('boom')
    }
  }
  const node = new Boom('boom', 'b1')
  const ctx = createGraphContext()
  // The throw propagates (composite nodes still contain it) but is recorded.
  await assert.rejects(() => node._execute('x', ctx), /boom/)
  assert.equal(ctx.trace?.length, 1)
  assert.equal(ctx.trace?.[0]?.input, 'x')
  assert.equal(ctx.trace?.[0]?.output.ok, false)
  assert.match(ctx.trace?.[0]?.output.error ?? '', /threw: boom/)
})

test('GraphNode._execute: recording is a no-op on a context built without a trace', async () => {
  const node = new TraceEchoNode('echo', 'e1')
  // A hand-built context with no trace must not break execution.
  const ctx = { ...createGraphContext(), trace: undefined }
  const result = await node._execute('x', ctx)
  assert.equal(result.ok, true)
})

// ------------------------------------------------- per-node JSON trace dumps

/** A node that writes a marker onto the shared blackboard, then echoes. */
class MarkerNode extends GraphNode {
  override async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    ctx.state[this.nodeName] = { ok: true, value: input }
    return { ok: true, value: `done:${String(input)}` }
  }
}

/** Read one JSON file from a trace folder. */
async function readTraceJson(traceDir: string, folder: string, file: string): Promise<unknown> {
  return JSON.parse(await readFile(join(traceDir, folder, file), 'utf8')) as unknown
}

test('_execute: traceDir materializes input/output/context/meta JSON per node', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-agent-trace-'))
  const traceDir = join(root, 'run-1')
  const logs: string[] = []
  const ctx = createGraphContext({ traceDir, log: (m) => logs.push(m) })

  await new MarkerNode('marker', 'a')._execute('in-a', ctx)
  await new MarkerNode('marker', 'b')._execute('in-b', ctx)

  // A writable trace dir produces no containment noise.
  assert.deepEqual(logs, [])
  const entries = await readdir(traceDir, { withFileTypes: true })
  const folders = entries.filter((d) => d.isDirectory()).map((d) => d.name).sort()
  assert.equal(folders.length, 2)
  for (const folder of folders) {
    assert.match(folder, /^[ab]_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/)
  }

  // The run-level JSONL timeline: one whole line per invocation, in completion
  // order, carrying the full record (identity, timing, input/output/context).
  const jsonlLines = (await readFile(join(traceDir, RUN_TRACE_FILE), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  assert.equal(jsonlLines.length, 2)
  assert.deepEqual(
    jsonlLines.map((line) => [line['seq'], line['nodeName'], line['nodeType']]),
    [
      [1, 'a', 'marker'],
      [2, 'b', 'marker'],
    ],
  )
  assert.equal(jsonlLines[0]?.['runId'], ctx.runId)
  assert.equal(jsonlLines[0]?.['input'], 'in-a')
  assert.deepEqual(jsonlLines[1]?.['context'], { a: { ok: true, value: 'in-a' } })
  assert.equal(typeof jsonlLines[0]?.['startedAt'], 'string')
  assert.equal(typeof jsonlLines[0]?.['durationMs'], 'number')
  const aFolder = folders.find((f) => f.startsWith('a_')) as string
  const bFolder = folders.find((f) => f.startsWith('b_')) as string

  assert.equal(await readTraceJson(traceDir, aFolder, 'input.json'), 'in-a')
  assert.deepEqual(await readTraceJson(traceDir, aFolder, 'output.json'), { ok: true, value: 'done:in-a' })
  // `a` started from an empty tree…
  assert.deepEqual(await readTraceJson(traceDir, aFolder, 'context.json'), {})
  const aMeta = (await readTraceJson(traceDir, aFolder, 'meta.json')) as {
    nodeType: string
    nodeName: string
    runId: string
    startedAt: string
    durationMs: number
  }
  assert.equal(aMeta.nodeType, 'marker')
  assert.equal(aMeta.nodeName, 'a')
  assert.equal(aMeta.runId, ctx.runId)
  assert.match(aMeta.startedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(typeof aMeta.durationMs, 'number')

  // …the same shared context tree: `b`'s snapshot carries `a`'s write.
  assert.deepEqual(await readTraceJson(traceDir, bFolder, 'context.json'), { a: { ok: true, value: 'in-a' } })
  assert.equal(await readTraceJson(traceDir, bFolder, 'input.json'), 'in-b')
  assert.deepEqual(await readTraceJson(traceDir, bFolder, 'output.json'), { ok: true, value: 'done:in-b' })

  // The in-memory trace mirrors the snapshot too.
  assert.deepEqual(ctx.trace?.[1]?.context, { a: { ok: true, value: 'in-a' } })
})

test('_execute: trace write failures are contained — the run survives', async () => {
  const root = await mkdtemp(join(tmpdir(), 'graph-agent-trace-'))
  // A regular file where the trace dir should be: mkdir fails with ENOTDIR.
  const blocker = join(root, 'not-a-dir')
  await writeFile(blocker, 'x')
  const logs: string[] = []
  const ctx = createGraphContext({ traceDir: blocker, log: (m) => logs.push(m) })

  const result = await new TraceEchoNode('echo', 'e1')._execute('x', ctx)
  // The node still ran, the in-memory trace still recorded, and the failure
  // degraded into a single log line instead of sinking the run.
  assert.equal(result.ok, true)
  assert.equal(ctx.trace?.length, 1)
  assert.equal(logs.length, 1)
  assert.match(logs[0] as string, /trace: could not write node trace for "e1"/)
})