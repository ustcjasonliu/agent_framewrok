/**
 * End-to-end test: the real demo.yaml, assembled and run offline against
 * the mock provider. This is the keyless regression the repo convention
 * asks for — every building block exercised in one run.
 *
 * @module graph-agent/tests/e2e
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assembleFromFile, GraphAssembler, parseGraphSpec } from '../src/core/assembler.ts'
import { NodeRegistry } from '../src/core/registry.ts'
import { scanToolFolder } from '../src/core/scanner.ts'
import { MockProvider } from '../src/llm/mock.ts'
import { registerBuiltinNodes } from '../src/nodes/index.ts'

test('demo.yaml runs end to end with the mock provider', async () => {
  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  await scanToolFolder(resolve('tools'), registry)

  const graph = await assembleFromFile(resolve('graphs/demo.yaml'), registry)
  const llm = new MockProvider()
  const result = await graph.run('plan something', { llm, tools: registry })

  assert.equal(result.ok, true, `run failed: ${result.error}`)
  assert.equal(result.runId.length > 0, true)

  // sequence recorded every direct child
  assert.equal((result.state['now'] as { ok: boolean }).ok, true)
  assert.match((result.state['now'] as { value: string }).value, /^\d{4}-\d{2}-\d{2}T/)

  // react ran the mock loop: echo tool call → final answer
  const planner = result.state['planner'] as { ok: boolean; value: { content: string; steps: number } }
  assert.equal(planner.ok, true)
  assert.equal(planner.value.content, 'mock final answer')
  assert.equal(planner.value.steps, 2)

  // switch matched planner.ok == true → parallel fan-out ran both tools
  const gate = result.state['gate'] as { ok: boolean; value: { matched: string } }
  assert.equal(gate.ok, true)
  assert.equal(gate.value.matched, 'fanout')
  assert.equal((result.state['branchA'] as { value: string }).value, 'branch A')
  assert.deepEqual(result.state['branchB'], {
    ok: true,
    value: { chars: 22, words: 4, lines: 1 },
  })

  // logs captured the routing decisions
  assert.equal(result.logs.some((line) => line.includes('switch/gate → branch 0')), true)
})

test('switch falls to the default branch when no condition matches', async () => {
  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  await scanToolFolder(resolve('tools'), registry)

  // A spec whose condition references a state key no node ever wrote:
  // `planner.ok` resolves to undefined, `== true` is false, default runs.
  const spec = parseGraphSpec(`
name: gate-only
root:
  type: switch
  name: gate
  branches:
    - when: "planner.ok == true"
      node:
        type: tool
        tool: echo
        name: open
        config: { text: "open" }
  default:
    type: tool
    tool: echo
    name: closed
    config: { text: "closed" }
`)
  const graph = new GraphAssembler(registry).assemble(spec)
  // No provider mounted: the deterministic path must still work offline.
  const result = await graph.run('anything', { tools: registry })
  assert.equal(result.ok, true)
  const gate = result.state['gate'] as { value: { matched: null; usedDefault?: boolean } }
  assert.equal(gate.value.matched, null)
  assert.equal(gate.value.usedDefault, true)
  assert.equal((result.state['closed'] as { value: string }).value, 'closed')
  assert.equal(result.state['open'], undefined)
})

test('graph.run exposes a per-node execution trace in completion order', async () => {
  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  await scanToolFolder(resolve('tools'), registry)

  const spec = parseGraphSpec(`
name: traced
root:
  type: sequence
  name: pipeline
  children:
    - type: tool
      tool: echo
      name: first
      config: { text: hello }
    - type: tool
      tool: echo
      name: second
      config: { text: world }
`)
  const graph = new GraphAssembler(registry).assemble(spec)
  const result = await graph.run('task', { tools: registry })
  assert.equal(result.ok, true, `run failed: ${result.error}`)

  // _execute records after execute resolves, so children land before their
  // parent: completion order, not tree order.
  assert.deepEqual(result.trace.map((r) => r.nodeName), ['first', 'second', 'pipeline'])

  // Each record carries the node's context (type + name), input, and output.
  const [first, second, pipeline] = result.trace
  assert.equal(first?.nodeType, 'tool')
  assert.equal(first?.toolName, 'echo')
  // Tool nodes record merged effective args: static YAML config + flow input.
  assert.deepEqual(first?.input, { text: 'hello', input: 'task' })
  assert.deepEqual(first?.output, { ok: true, value: 'hello' })
  // Threading is visible in the trace: child two's input is child one's output.
  assert.deepEqual(second?.input, { text: 'world', input: 'hello' })
  assert.deepEqual(second?.output, { ok: true, value: 'world' })
  assert.equal(pipeline?.nodeType, 'sequence')
  assert.equal(pipeline?.input, 'task')
  assert.equal(pipeline?.output.ok, true)
})

test('graph.run: traceDir dumps every node as <runId>/<nodeName>_<timestamp> JSON folders', async () => {
  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  await scanToolFolder(resolve('tools'), registry)

  const spec = parseGraphSpec(`
name: dumped
root:
  type: sequence
  name: pipeline
  children:
    - type: tool
      tool: echo
      name: first
      config: { text: hello }
    - type: tool
      tool: echo
      name: second
      config: { text: world }
`)
  const graph = new GraphAssembler(registry).assemble(spec)
  const root = await mkdtemp(join(tmpdir(), 'graph-agent-e2e-trace-'))
  const result = await graph.run('task', { tools: registry, traceDir: root })
  assert.equal(result.ok, true, `run failed: ${result.error}`)

  // One per-run folder, keyed by runId, holding one folder per invocation.
  assert.equal(result.traceDir, join(root, result.runId))
  const folders = (await readdir(result.traceDir as string, { withFileTypes: true }))
    .filter((d) => d.isDirectory()).map((d) => d.name).sort()
  assert.equal(folders.length, 3)
  for (const folder of folders) {
    assert.match(folder, /^(first|second|pipeline)_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/)
  }

  const readJson = async (folder: string, file: string): Promise<unknown> =>
    JSON.parse(await readFile(join(result.traceDir as string, folder, file), 'utf8')) as unknown
  const firstFolder = folders.find((f) => f.startsWith('first_')) as string
  const secondFolder = folders.find((f) => f.startsWith('second_')) as string
  const pipelineFolder = folders.find((f) => f.startsWith('pipeline_')) as string

  // Input threading and outputs are visible file by file…
  assert.deepEqual(await readJson(firstFolder, 'input.json'), { text: 'hello', input: 'task' })
  assert.deepEqual(await readJson(firstFolder, 'output.json'), { ok: true, value: 'hello' })
  assert.deepEqual(await readJson(secondFolder, 'input.json'), { text: 'world', input: 'hello' })
  assert.deepEqual(await readJson(secondFolder, 'output.json'), { ok: true, value: 'world' })

  // …and each node's context.json is the shared tree as it looked at that
  // moment: the root starts empty, `second` sees `first`'s blackboard entry.
  assert.deepEqual(await readJson(pipelineFolder, 'context.json'), {})
  assert.deepEqual(await readJson(firstFolder, 'context.json'), {})
  assert.deepEqual(await readJson(secondFolder, 'context.json'), {
    first: { ok: true, value: 'hello' },
  })
})
