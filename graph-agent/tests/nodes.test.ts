/**
 * Node behavior tests: sequence threading, parallel bounds, switch routing,
 * and the react tool-calling loop against the mock provider.
 *
 * @module graph-agent/tests/nodes
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GraphNode } from '../src/core/node.ts'
import { createGraphContext, type GraphContext } from '../src/core/types.ts'
import { MockProvider } from '../src/llm/mock.ts'
import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LLMNode } from '../src/nodes/llm.ts'
import { ParallelNode } from '../src/nodes/parallel.ts'
import { ReactNode } from '../src/nodes/react.ts'
import { SequenceNode } from '../src/nodes/sequence.ts'
import { SwitchNode } from '../src/nodes/switch.ts'
import { ToolNode } from '../src/nodes/tool.ts'
import { NodeRegistry } from '../src/core/registry.ts'

/** A node that appends a tag to its input and records a delay. */
class TagNode extends GraphNode {
  private readonly tag: string
  private readonly delayMs: number
  private readonly shouldThrow: boolean

  constructor(tag: string, options: { delayMs?: number; shouldThrow?: boolean } = {}) {
    super('tag', tag)
    this.tag = tag
    this.delayMs = options.delayMs ?? 0
    this.shouldThrow = options.shouldThrow ?? false
  }

  override async execute(input: unknown, ctx: GraphContext): Promise<{ ok: boolean; value?: unknown; error?: string }> {
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs))
    if (this.shouldThrow) throw new Error(`${this.tag} exploded`)
    return { ok: true, value: `${String(input ?? '')}${this.tag}` }
  }
}

/** A tool that doubles a number arg. */
class DoubleTool extends ToolNode {
  static override toolName = 'double'
  static override toolSchema = {
    description: 'Double the number arg.',
    parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
  }

  override async execute(input: unknown): Promise<{ ok: boolean; value?: unknown; error?: string }> {
    const args = this.mergedArgs(input)
    const n = typeof args.n === 'number' ? args.n : Number.NaN
    if (Number.isNaN(n)) return this.fail('double requires a number "n"')
    return this.pass(n * 2)
  }
}

function ctxFor(input?: unknown): GraphContext {
  return createGraphContext({ input })
}

/** Register a ToolNode subclass the way the scanner does: factory + schema meta. */
function registerToolClass(
  registry: NodeRegistry,
  cls: { new (args?: Record<string, unknown>, name?: string): ToolNode; toolName?: string; toolSchema?: { description: string; parameters: Record<string, unknown>; name?: string } },
): void {
  const type = cls.toolName ?? 'tool'
  registry.register(
    type,
    (options) => new cls(options.config, options.name),
    cls.toolSchema ? { tool: { name: cls.toolSchema.name ?? type, ...cls.toolSchema } } : undefined,
  )
}

test('sequence: threads output into next child and records state', async () => {
  const node = new SequenceNode({
    config: {}, children: [new TagNode('-a'), new TagNode('-b')], branches: [], name: 'seq',
  })
  const ctx = ctxFor('start')
  const result = await node.execute('start', ctx)
  assert.equal(result.ok, true)
  const shaped = result.value as { value: string; outputs: unknown[] }
  assert.equal(shaped.value, 'start-a-b')
  assert.deepEqual(shaped.outputs, ['start-a', 'start-a-b'])
  assert.equal((ctx.state['-a'] as { value?: unknown })?.value, 'start-a')
})

test('sequence: fail-fast contains child throws', async () => {
  const node = new SequenceNode({
    config: {},
    children: [new TagNode('-ok'), new TagNode('-boom', { shouldThrow: true }), new TagNode('-never')],
    branches: [],
    name: 'seq',
  })
  const result = await node.execute('x', ctxFor())
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /child "-boom" failed: threw: -boom exploded/)
})

test('sequence: empty children fail loud', async () => {
  const node = new SequenceNode({ config: {}, children: [], branches: [], name: 'seq' })
  const result = await node.execute('x', ctxFor())
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /no children/)
})

test('parallel: bounded concurrency, child-order results, shared input', async () => {
  const node = new ParallelNode({
    config: { maxConcurrency: 2 },
    children: [
      new TagNode('-1', { delayMs: 20 }),
      new TagNode('-2', { delayMs: 5 }),
      new TagNode('-3', { delayMs: 5 }),
      new TagNode('-4', { delayMs: 5 }),
    ],
    branches: [],
    name: 'par',
  })
  const started = Date.now()
  const result = await node.execute('in', ctxFor())
  const elapsed = Date.now() - started
  assert.equal(result.ok, true)
  const shaped = result.value as { results: Array<{ name: string; ok: boolean; value?: string }> }
  assert.deepEqual(shaped.results.map((r) => r.value), ['in-1', 'in-2', 'in-3', 'in-4'])
  // 4 children, limit 2 → at least two waves; total >= slowest wave (~25ms+)
  assert.ok(elapsed >= 20, `expected bounded waves, elapsed=${elapsed}ms`)
})

test('parallel: failure fails the node but settles all children', async () => {
  const node = new ParallelNode({
    config: {},
    children: [new TagNode('-a'), new TagNode('-bad', { shouldThrow: true }), new TagNode('-c', { delayMs: 10 })],
    branches: [],
    name: 'par',
  })
  const ctx = ctxFor('x')
  const result = await node.execute('x', ctx)
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /child "-bad" failed/)
  // every child still recorded its outcome
  assert.equal(ctx.state['-a'] !== undefined, true)
  assert.equal(ctx.state['-c'] !== undefined, true)
})

test('parallel: failFast=false collects partial results', async () => {
  const node = new ParallelNode({
    config: { failFast: false },
    children: [new TagNode('-a'), new TagNode('-bad', { shouldThrow: true })],
    branches: [],
    name: 'par',
  })
  const result = await node.execute('x', ctxFor())
  assert.equal(result.ok, true)
  const shaped = result.value as { results: Array<{ ok: boolean }> }
  assert.deepEqual(shaped.results.map((r) => r.ok), [true, false])
})

test('switch: deterministic when routes to first match', async () => {
  const node = new SwitchNode({
    config: {},
    children: [],
    branches: [
      { when: 'missing', node: new TagNode('-nope') },
      { when: 'flag == true', node: new TagNode('-yes') },
    ],
    name: 'sw',
  })
  const ctx = ctxFor('in')
  ctx.state.flag = true
  const result = await node.execute('in', ctx)
  assert.equal(result.ok, true)
  assert.equal((result.value as { matched: string }).matched, '-yes')
  assert.equal((result.value as { value: string }).value, 'in-yes')
})

test('switch: fallback runs when nothing matches', async () => {
  const node = new SwitchNode({
    config: {},
    children: [],
    branches: [{ when: 'never == true', node: new TagNode('-no') }],
    fallback: new TagNode('-default'),
    name: 'sw',
  })
  const result = await node.execute('in', ctxFor())
  assert.equal((result.value as { usedDefault?: boolean }).usedDefault, true)
  assert.equal((result.value as { value: string }).value, 'in-default')
})

test('switch: whenLlm asks the mock provider', async () => {
  const llm = new MockProvider({ responses: [{ content: 'Yes' }, { content: 'no' }] })
  const node = new SwitchNode({
    config: {},
    children: [],
    branches: [{ whenLlm: 'Is the input positive?', node: new TagNode('-pos') }],
    name: 'sw',
  })
  const ctx = createGraphContext({ input: 'great', llm })
  const result = await node.execute('great', ctx)
  assert.equal((result.value as { matched: string }).matched, '-pos')
  assert.equal(llm.calls.length, 1)
})

test('switch: whenLlm without a provider fails the branch loudly', async () => {
  const node = new SwitchNode({
    config: {},
    children: [],
    branches: [{ whenLlm: 'q?', node: new TagNode('-x') }],
    name: 'sw',
  })
  const result = await node.execute('in', ctxFor())
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /LLM provider/)
})

test('react: runs the mock tool-calling loop to a final answer', async () => {
  const registry = new NodeRegistry()
  const llm = new MockProvider() // default script: echo tool call → final text
  // default script calls "echo"; register a matching tool so the loop completes
  registerToolClass(registry, EchoTextTool)
  const node = new ReactNode({ config: { system: 'be brief', maxSteps: 4 }, children: [], branches: [], name: 'react1' })
  const ctx = createGraphContext({ input: 'do the thing', llm, tools: registry })
  const result = await node.execute('do the thing', ctx)
  assert.equal(result.ok, true)
  const shaped = result.value as { content: string; steps: number; traces: unknown[] }
  assert.equal(shaped.content, 'mock final answer')
  assert.equal(shaped.steps, 2)
  assert.equal(shaped.traces.length, 1)
  assert.equal(shaped.traces[0] !== undefined && (shaped.traces[0] as { toolCalls: Array<{ name: string; ok: boolean }> }).toolCalls[0]?.name, 'echo')
  // the tool result message must be in the second conversation
  const secondCall = llm.calls[1]
  assert.equal(secondCall?.some((m) => m.role === 'tool' && m.content.includes('hello from mock')), true)
})

test('react: unknown tool call becomes a recoverable error message', async () => {
  const registry = new NodeRegistry()
  const llm = new MockProvider({
    responses: [
      { toolCalls: [{ id: 'c1', name: 'ghost', arguments: '{}' }] },
      { content: 'recovered' },
    ],
  })
  const node = new ReactNode({ config: { maxSteps: 4 }, children: [], branches: [], name: 'react1' })
  const ctx = createGraphContext({ input: 'x', llm, tools: registry })
  const result = await node.execute('x', ctx)
  assert.equal(result.ok, true)
  assert.equal((result.value as { content: string }).content, 'recovered')
  const secondCall = llm.calls[1]
  assert.equal(secondCall?.some((m) => m.role === 'tool' && m.content.startsWith('Error: unknown tool')), true)
})

test('react: exceeding maxSteps fails with a clear message', async () => {
  const registry = new NodeRegistry()
  registerToolClass(registry, EchoTextTool)
  const looping = new MockProvider({
    responses: Array.from({ length: 5 }, (_, i) => ({
      toolCalls: [{ id: `c${i}`, name: 'echo', arguments: '{"text":"again"}' }],
    })),
  })
  const node = new ReactNode({ config: { maxSteps: 3 }, children: [], branches: [], name: 'react1' })
  const ctx = createGraphContext({ input: 'x', llm: looping, tools: registry })
  const result = await node.execute('x', ctx)
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /exceeded maxSteps=3/)
})

test('react: no provider fails fast', async () => {
  const node = new ReactNode({ config: {}, children: [], branches: [], name: 'react1' })
  const result = await node.execute('x', ctxFor())
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /requires an LLM provider/)
})

test('react: tools allowlist filters offered schemas', async () => {
  const registry = new NodeRegistry()
  registerToolClass(registry, EchoTextTool)
  registerToolClass(registry, DoubleTool)
  const llm = new MockProvider({ responses: [{ content: 'done' }] })
  const node = new ReactNode({
    config: { tools: ['double'] },
    children: [],
    branches: [],
    name: 'react1',
  })
  const ctx = createGraphContext({ input: 'x', llm, tools: registry })
  await node.execute('x', ctx)
  const offered = llm.receivedTools[0]
  assert.equal(offered?.length, 1)
  assert.equal(offered?.[0]?.name, 'double')
})

/** Minimal echo tool for react-loop tests. */
class EchoTextTool extends ToolNode {
  static override toolName = 'echo'
  static override toolSchema = {
    description: 'Echo text.',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
  }

  override async execute(input: unknown): Promise<{ ok: boolean; value?: unknown }> {
    const args = this.mergedArgs(input)
    return { ok: true, value: typeof args.text === 'string' ? args.text : '' }
  }
}

test('llm: every call writes context/input/output/meta folder under traceDir', async () => {
  const traceDir = await mkdtemp(join(tmpdir(), 'graph-agent-llm-trace-'))
  const llm = new MockProvider({ responses: [{ content: '{"ok": true}' }] })
  const node = new LLMNode({ config: { prompt: 'judge {input}', json: true }, children: [], branches: [], name: 'judge1' })
  const ctx = createGraphContext({ input: 'payload', llm, traceDir })
  const result = await node._execute('payload', ctx)
  assert.equal(result.ok, true)
  assert.equal(ctx.llmTrace?.length, 1)
  assert.equal(ctx.llmTrace?.[0]?.kind, 'llm')
  const folders = (await readdir(traceDir)).filter((f) => f.startsWith('judge1_llm-llm-1_'))
  assert.equal(folders.length, 1)
  const folder = join(traceDir, folders[0] as string)
  assert.deepEqual((await readdir(folder)).sort(), ['context.json', 'input.json', 'meta.json', 'output.json'])
  const input = JSON.parse(await readFile(join(folder, 'input.json'), 'utf8')) as { messages: { content: string }[] }
  assert.equal(input.messages[0]?.content, 'judge payload')
  const output = JSON.parse(await readFile(join(folder, 'output.json'), 'utf8')) as { ok: boolean; value: { content: string } }
  assert.equal(output.ok, true)
  assert.equal(output.value.content, '{"ok": true}')
  assert.deepEqual(JSON.parse(await readFile(join(folder, 'context.json'), 'utf8')), {})
  const meta = JSON.parse(await readFile(join(folder, 'meta.json'), 'utf8')) as { kind: string; provider: string }
  assert.deepEqual([meta.kind, meta.provider], ['llm', 'mock'])
})
