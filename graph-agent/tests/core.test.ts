/**
 * Core unit tests: registry lifecycle, condition language, folder scanner.
 *
 * @module graph-agent/tests/core
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import { GraphNode } from '../src/core/node.ts'
import { NodeRegistry } from '../src/core/registry.ts'
import { evaluateCondition, resolvePath } from '../src/core/expr.ts'
import { scanToolFolder, toTypeName } from '../src/core/scanner.ts'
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