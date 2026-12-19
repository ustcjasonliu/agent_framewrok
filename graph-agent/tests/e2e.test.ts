/**
 * End-to-end test: the real demo.yaml, assembled and run offline against
 * the mock provider. This is the keyless regression the repo convention
 * asks for — every building block exercised in one run.
 *
 * @module graph-agent/tests/e2e
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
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