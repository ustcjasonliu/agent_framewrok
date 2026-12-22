import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Graph } from '../src/core/graph.ts'
import { GraphNode } from '../src/core/node.ts'
import { NodeRegistry } from '../src/core/registry.ts'
import type { StepEnd, TraceEvent } from '../src/core/trace.ts'
import { createGraphContext, type NodeResult } from '../src/core/types.ts'
import { MockProvider } from '../src/llm/mock.ts'
import { ReactNode } from '../src/nodes/react.ts'
import { SwitchNode } from '../src/nodes/switch.ts'

class Echo extends GraphNode {
  override async execute(input: unknown): Promise<NodeResult> {
    if ((input as { fail?: boolean }).fail) throw new Error('echo failed')
    return this.pass(input)
  }
}

function endOf(events: TraceEvent[], stepId: number) {
  const ends = events.filter((e): e is StepEnd => e.phase === 'end' && e.stepId === stepId)
  assert.equal(ends.length, 1)
  return ends[0]
}

const options = { name: 'gate', config: {}, children: [], branches: [] }

test('switch links each decision to the switch, and its judge to the decision', async () => {
  const gate = new SwitchNode({
    ...options,
    branches: [
      { when: 'input.skip', node: new Echo('tool', 'skipped') },
      { whenLlm: 'Accept?', node: new Echo('tool', 'chosen') },
      { when: 'input.next', node: new Echo('tool', 'unreached') },
    ],
  })
  const llm = new MockProvider({ responses: [{ content: 'yes' }] })
  const { events, trace, llmTrace } = await new Graph(gate).run({ skip: false }, { llm })
  const decisions = events.filter((e) => e.phase === 'start' && e.kind === 'decision')
  assert.deepEqual(decisions.map((d) => [d.branchIndex, d.mode, d.condition, d.target]), [
    [1, 'when', 'input.skip', 'skipped'],
    [2, 'whenLlm', 'Accept?', 'chosen'],
  ])
  const [miss, hit] = decisions
  assert.deepEqual(endOf(events, miss.stepId).value, { matched: false, reason: 'path "input.skip" is empty or falsy' })
  assert.deepEqual(endOf(events, hit.stepId).value, { matched: true })
  assert.deepEqual(trace.map((node) => node.nodeName), ['chosen', 'gate'])
  const gateId = trace[1].stepId
  assert.deepEqual([miss.parentStepId, hit.parentStepId, trace[0].parentStepId], [gateId, gateId, gateId])
  assert.equal(llmTrace[0].parentStepId, hit.stepId)
  assert.equal(llmTrace[0].callIndex, 2)
})

test('switch distinguishes default, pass-through, and a failed evaluation', async () => {
  for (const fallback of [new Echo('tool', 'other'), undefined]) {
    const gate = new SwitchNode({ ...options, branches: [{ when: 'missing', node: new Echo('tool') }], fallback })
    const { events } = await new Graph(gate).run('task')
    const decisions = events.filter((e) => e.phase === 'start' && e.kind === 'decision')
    assert.deepEqual(decisions.map((d) => d.mode), ['when', fallback ? 'default' : 'none'])
    assert.equal(decisions[1].target, fallback?.nodeName ?? null)
    assert.deepEqual(endOf(events, decisions[1].stepId).value, { matched: !!fallback })
  }
  const gate = new SwitchNode({ ...options, branches: [{ whenLlm: 'Accept?', node: new Echo('tool') }] })
  const { events, ok } = await new Graph(gate).run('task')
  assert.equal(ok, false)
  const decision = events.find((e) => e.phase === 'start' && e.kind === 'decision')
  assert.ok(decision)
  const failure = endOf(events, decision.stepId)
  assert.equal(failure.ok, false)
  assert.match(failure.error ?? '', /requires an LLM provider/)
})

test('ReAct records rejected, thrown and successful tool requests even when the model recovers', async () => {
  const tools = new NodeRegistry()
  tools.register('echo', () => new Echo('tool', 'echo'))
  const llm = new MockProvider({
    responses: [
      { toolCalls: [
        { id: 'a', name: 'missing', arguments: '{}' },
        { id: 'b', name: 'echo', arguments: '{' },
        { id: 'c', name: 'echo', arguments: '{"fail":true}' },
        { id: 'd', name: 'echo', arguments: '{"text":"ok"}' },
      ] },
      { content: 'recovered' },
    ],
  })
  const agent = new ReactNode({ ...options, name: 'agent' })
  const { events, trace, ok } = await new Graph(agent).run('task', { tools, llm })
  assert.equal(ok, true)
  const calls = events.filter((e) => e.phase === 'start' && e.kind === 'tool-call')
  assert.deepEqual(calls.map((c) => c.toolCallId), ['a', 'b', 'c', 'd'])
  assert.ok(calls.every((c) => c.parentStepId === trace[2].stepId && c.callIndex === 1))
  const outcomes = calls.map((c) => endOf(events, c.stepId))
  assert.deepEqual(outcomes.map((o) => o.ok), [false, false, false, true])
  assert.match(outcomes[0].error ?? '', /unknown tool/)
  assert.match(outcomes[1].error ?? '', /invalid JSON/)
  assert.match(outcomes[2].error ?? '', /echo failed/)
  // Only the last two requests reached the tool. They have identical names.
  assert.deepEqual(trace.map((node) => node.nodeName), ['echo', 'echo', 'agent'])
  assert.equal(trace[0].parentStepId, calls[2].stepId)
  assert.equal(trace[1].parentStepId, calls[3].stepId)
})

test('ReAct closes a cancelled tool request and propagates cancellation', async () => {
  const controller = new AbortController()
  const tools = new NodeRegistry()
  tools.register('echo', () => {
    controller.abort()
    throw new Error('cancelled')
  })
  const ctx = createGraphContext({ signal: controller.signal, tools, llm: new MockProvider() })
  const agent = new ReactNode({ ...options, name: 'agent' })
  await assert.rejects(agent._execute('task', ctx), { code: 'ABORTED' })
  const events = ctx.journal?.events ?? []
  const request = events.find((e) => e.kind === 'tool-call' && e.phase === 'start')
  assert.ok(request)
  const end = endOf(events, request.stepId)
  assert.equal(end.ok, false)
  assert.equal(end.aborted, true)
})
