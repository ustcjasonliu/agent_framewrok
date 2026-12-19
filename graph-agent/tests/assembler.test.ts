/**
 * Assembler tests: YAML parsing, recursive building, auto-naming, and loud
 * failures on unknown types / missing tool references.
 *
 * @module graph-agent/tests/assembler
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
import { GraphAssembler, assembleFromFile, parseGraphSpec } from '../src/core/assembler.ts'
import { NodeRegistry } from '../src/core/registry.ts'
import { scanToolFolder } from '../src/core/scanner.ts'
import { registerBuiltinNodes } from '../src/nodes/index.ts'

/** Built-ins + the real tools folder, the way the CLI and plugin both build. */
async function fullRegistry(): Promise<NodeRegistry> {
  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  await scanToolFolder(resolve('tools'), registry)
  return registry
}

test('parseGraphSpec: validates shape', () => {
  const spec = parseGraphSpec('name: g\nconfig:\n  a: 1\nroot:\n  type: sequence\n  children: []\n')
  assert.equal(spec.name, 'g')
  assert.equal(spec.root.type, 'sequence')
  assert.throws(() => parseGraphSpec('- just\n- a list\n'), /mapping/)
  assert.throws(() => parseGraphSpec('name: g\n'), /requires "root"/)
})

test('assembler: builds the nested demo structure with auto names', async () => {
  const registry = await fullRegistry()
  const graph = await assembleFromFile(resolve('graphs/demo.yaml'), registry)
  assert.equal(graph.root.nodeType, 'sequence')
  assert.equal(graph.root.nodeName, 'pipeline')
  assert.equal(graph.meta.name, 'demo')
  assert.equal(graph.meta.source, resolve('graphs/demo.yaml'))
})

test('assembler: unknown node type fails loud with the registered list', async () => {
  const registry = await fullRegistry()
  const assembler = new GraphAssembler(registry)
  assert.throws(
    () => assembler.build({ type: 'teleport', config: {}, children: [], branches: [] }),
    /unknown node type "teleport"/,
  )
})

test('assembler: tool reference must exist in the scanned registry', async () => {
  const registry = await fullRegistry()
  const assembler = new GraphAssembler(registry)
  assert.throws(() => assembler.build({ type: 'tool', tool: 'ghost' }), /unknown tool "ghost"/)
  assert.throws(() => assembler.build({ type: 'tool' }), /requires a "tool:" name/)
})

test('assembler: switch branches and default build recursively', () => {
  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  const assembler = new GraphAssembler(registry)
  const node = assembler.build({
    type: 'switch',
    name: 'gate',
    branches: [{ when: 'x == true', node: { type: 'react', config: { maxSteps: 1 } } }],
    default: { type: 'react', config: {} },
  })
  assert.equal(node.nodeName, 'gate')
})

test('assembler: auto names are type-indexed and unique', () => {
  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  const assembler = new GraphAssembler(registry)
  const first = assembler.build({ type: 'react', config: {} })
  const second = assembler.build({ type: 'react', config: {} })
  assert.notEqual(first.nodeName, second.nodeName)
  assert.match(first.nodeName, /^react\d+$/)
})