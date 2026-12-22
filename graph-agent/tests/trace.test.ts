import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Graph } from '../src/core/graph.ts'
import { GraphNode } from '../src/core/node.ts'
import { Orchestrator } from '../src/core/orchestrator.ts'
import { RUN_EVENTS_FILE, type TraceEvent } from '../src/core/trace.ts'
import { inspectTrace } from '../src/core/trace-reader.ts'
import { nodeTraceFolder, RUN_TRACE_FILE, type TraceJsonlLine } from '../src/core/trace-writer.ts'
import { throwIfAborted, type GraphContext } from '../src/core/types.ts'
import { MockProvider } from '../src/llm/mock.ts'
import { LLMNode, ParallelNode, SequenceNode } from '../src/nodes/index.ts'

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'graph-agent-events-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function lines<T>(dir: string, file: string): Promise<T[]> {
  return (await readFile(join(dir, file), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as T)
}

function assertClosed(events: TraceEvent[]): void {
  const open = new Set<number>()
  const seen = new Set<number>()
  for (const [i, event] of events.entries()) {
    assert.equal(event.seq, i + 1)
    assert.equal(event.runId, events[0].runId)
    if (event.parentStepId !== undefined) assert.ok(open.has(event.parentStepId))
    if (event.phase === 'start') {
      assert.ok(!seen.has(event.stepId))
      seen.add(event.stepId)
      open.add(event.stepId)
    } else {
      assert.ok(open.delete(event.stepId))
    }
  }
  assert.equal(open.size, 0)
  assert.equal(events.at(-1)?.kind, 'run')
}

class Echo extends GraphNode {
  override async execute(input: unknown) {
    return this.pass(input)
  }
}

test('parallel branches with identical names retain separate parents, folders and completion order', async (t) => {
  const root = await tempDir(t)
  const reserved = new Set<string>()
  const instant = new Date(0)
  const path = nodeTraceFolder(root, 'same', instant, reserved)
  assert.equal(nodeTraceFolder(root, 'same', instant, reserved), path + '-1')

  // Finish the second branch before the first regardless of machine speed.
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  class Leaf extends GraphNode {
    readonly label: string
    constructor(label: string) {
      super('test', 'repeated')
      this.label = label
    }
    override async execute() {
      if (this.label === 'left') await wait
      else setImmediate(release)
      return this.pass(this.label)
    }
  }
  const children = ['left', 'right'].map((name) => new SequenceNode({
    name, children: [new Leaf(name)], config: {}, branches: [],
  }))
  const graph = new Graph(new ParallelNode({ name: 'parent', children, config: {}, branches: [] }))
  const { events, trace, traceDir } = await graph.run('x', { traceDir: root })
  assert.ok(traceDir)
  assertClosed(events)
  assert.deepEqual(await lines(traceDir, RUN_EVENTS_FILE), events)
  const rows = await lines<TraceJsonlLine>(traceDir, RUN_TRACE_FILE)
  assert.deepEqual(rows.map((r) => r.stepId), trace.map((r) => r.stepId))
  assert.equal(new Set(rows.map((r) => r.folder)).size, 5)
  const leaves = rows.filter((r) => r.nodeName === 'repeated')
  assert.deepEqual(leaves.map((r) => r.output.value), ['right', 'left'])
  for (const leaf of leaves) {
    assert.equal(rows.find((r) => r.stepId === leaf.parentStepId)?.nodeName, leaf.output.value)
    const meta = JSON.parse(await readFile(join(traceDir, leaf.folder!, 'meta.json'), 'utf8'))
    assert.equal(meta.stepId, leaf.stepId)
    assert.equal(meta.finishedAt, leaf.finishedAt)
    assert.equal(meta.durationMs, leaf.durationMs)
    const detail = JSON.parse(inspectTrace(traceDir, leaf.stepId))
    assert.equal(detail.start.folder, leaf.folder)
    assert.deepEqual(detail.output, leaf.output)
  }
})

test('provider failure retains request, error and parent even with no API response', async (t) => {
  const llm = new MockProvider({ responses: [] })
  const node = new LLMNode({ name: 'judge', config: { model: 'demo', prompt: 'check {input}' }, children: [], branches: [] })
  const result = await new Graph(node).run('test', { traceDir: await tempDir(t), llm })
  assert.equal(result.ok, false)
  assertClosed(result.events)
  const [call] = result.llmTrace
  assert.equal(call.parentStepId, result.trace[0].stepId)
  assert.equal(call.model, 'demo')
  assert.ok(!('signal' in call.input.options!))
  assert.match(call.output.error!, /script exhausted/)
  const dir = result.traceDir!
  assert.match(inspectTrace(dir), /failed.*llm\/judge.*mock\/demo/)
  assert.deepEqual(JSON.parse(inspectTrace(dir, call.stepId)).input, call.input)
  assert.deepEqual(JSON.parse(inspectTrace(dir, undefined, true)), result.events)
  assert.throws(() => inspectTrace(dir, 99), /unknown step/)
})

test('cancellation closes the parallel run after all started children and rethrows', async (t) => {
  const controller = new AbortController()
  const root = await tempDir(t)
  class Abort extends GraphNode {
    override async execute(_input: unknown, ctx: GraphContext) {
      await Promise.resolve()
      controller.abort()
      throwIfAborted(ctx)
      return this.pass()
    }
  }
  class InFlight extends GraphNode {
    override async execute() {
      await new Promise<void>((resolve) => setImmediate(resolve))
      return this.pass('finished')
    }
  }
  const graph = new Graph(new ParallelNode({
    name: 'parallel', config: {}, branches: [], children: [new Abort('abort'), new InFlight('in-flight')],
  }))
  await assert.rejects(graph.run('x', { signal: controller.signal, runId: 'cancel', traceDir: root }), { code: 'ABORTED' })
  const events = await lines<TraceEvent>(join(root, 'cancel'), RUN_EVENTS_FILE)
  assertClosed(events)
  assert.equal(events.length, 8)
  const last = events.at(-1)
  assert.ok(last?.phase === 'end' && last.aborted && !last.ok)
  assert.match(inspectTrace(join(root, 'cancel')), /aborted.*run\/parallel/)
})

test('simultaneous runs sharing an external id cannot overwrite each other', async (t) => {
  const root = await tempDir(t)
  const graph = new Graph(new Echo('test'))
  const runs = await Promise.all(['a', 'b'].map((input) => graph.run(input, { runId: '../same', traceDir: root })))
  assert.notEqual(runs[0].traceDir, runs[1].traceDir)
  for (const result of runs) {
    assert.ok(result.traceDir?.startsWith(root + '/'))
    assert.deepEqual(await lines(result.traceDir!, RUN_EVENTS_FILE), result.events)
    assert.equal(JSON.parse(inspectTrace(result.traceDir!, 2)).input, result.value)
  }
})

test('JSONL survives circular payloads and an unwritable root falls back to memory', async (t) => {
  const root = await tempDir(t)
  const graph = new Graph(new Echo('test'))
  const input: Record<string, unknown> = { amount: 123n }
  input.self = input
  const run = await graph.run(input, { traceDir: root })
  const [row] = await lines<TraceJsonlLine>(run.traceDir!, RUN_TRACE_FILE)
  assert.deepEqual(row.input, { amount: '123', self: '[Circular]' })
  const path = join(root, 'file')
  await writeFile(path, 'blocked')
  const result = await graph.run('ok', { traceDir: path })
  assert.equal(result.ok, true)
  assertClosed(result.events)
  assert.equal(result.traceDir, undefined)
  assert.match(result.logs.join(' '), /could not create run directory/)
})

test('the offline reader can open old node-only runs and distinguish incomplete steps', async (t) => {
  const dir = await tempDir(t)
  const old = { nodeName: 'hello', nodeType: 'test', seq: 1, durationMs: 2, input: 'x', output: { ok: true }, context: {} }
  await writeFile(join(dir, RUN_TRACE_FILE), JSON.stringify(old) + '\n')
  assert.match(inspectTrace(dir), /test\/hello/)
  assert.deepEqual(JSON.parse(inspectTrace(dir, 1)), old)
  const start = { runId: 'partial', kind: 'node', phase: 'start', nodeType: 'tool', nodeName: 'slow', stepId: 1 }
  await writeFile(join(dir, RUN_EVENTS_FILE), JSON.stringify(start) + '\n')
  assert.match(inspectTrace(dir), /open.*tool\/slow/)
  assert.equal(JSON.parse(inspectTrace(dir, 1)).end, null)
})

test('an aborted business run leaves a correlated log and trace', async (t) => {
  const root = await tempDir(t)
  const orchestrator = await Orchestrator.fromBusinessConfig('loan_approval', {
    llm: 'mock', traceDir: root, externalLogDir: root,
  })
  await assert.rejects(orchestrator.execute('loan_approval', {}, { signal: AbortSignal.abort() }), { code: 'ABORTED' })
  const log = (await readdir(root)).find((f) => f.endsWith('.log'))!
  const id = log.slice('loan_approval-'.length, -4)
  const text = await readFile(join(root, log), 'utf8')
  assert.ok(text.includes(join(root, id)))
  assert.match(text, /# status: aborted/)
  const events = await lines<TraceEvent>(join(root, id), RUN_EVENTS_FILE)
  assertClosed(events)
  const [first] = events
  assert.ok(first.phase === 'start' && first.kind === 'run' && first.source === orchestrator.file)
})

test('a live observer sees the failed run before the original exception escapes', async () => {
  const events: TraceEvent[] = []
  const error = new Error('unexpected')
  class Throws extends GraphNode {
    override async execute(): Promise<never> {
      assert.deepEqual(events.map((e) => e.kind), ['run', 'node'])
      throw error
    }
  }
  const graph = new Graph(new Throws('boom'))
  await assert.rejects(graph.run('x', { onTraceEvent: (event) => events.push(event) }), (caught) => caught === error)
  assertClosed(events)
  const last = events.at(-1)
  assert.ok(last?.phase === 'end' && !last.ok && last.error === 'unexpected')
})

test('two writer modules on the same journal share the node sequence counter', async (t) => {
  // The installed JS host may load TS tools with an independent import graph.
  const other = await import(new URL('../src/core/trace-writer.ts?source', import.meta.url).href)
  const { appendTraceJsonl } = await import('../src/core/trace-writer.ts')
  const { createGraphContext } = await import('../src/core/types.ts')
  const traceDir = await tempDir(t)
  const ctx = createGraphContext({ traceDir })
  const node = new Echo('test')
  await node._execute('a', ctx)
  const record = ctx.trace![0]
  assert.notEqual(appendTraceJsonl, other.appendTraceJsonl)
  await other.appendTraceJsonl(ctx, record, new Date(record.startedAt))
  await appendTraceJsonl(ctx, record, new Date(record.startedAt))
  assert.deepEqual((await lines<TraceJsonlLine>(traceDir, RUN_TRACE_FILE)).map((line) => line.seq), [1, 2, 3])
})

test('a provider returning after cancellation cannot turn the whole run green', async () => {
  const controller = new AbortController()
  const llm = {
    name: 'late',
    async complete() {
      controller.abort()
      return { content: 'late response' }
    },
  }
  const events: TraceEvent[] = []
  const node = new LLMNode({ name: 'late', config: {}, children: [], branches: [] })
  await assert.rejects(new Graph(node).run('x', {
    signal: controller.signal, llm, onTraceEvent: (e) => events.push(e),
  }), { code: 'ABORTED' })
  assertClosed(events)
  const last = events.at(-1)
  assert.ok(last?.phase === 'end' && last.aborted)
})

test('interrupted writes preserve earlier events and readable snapshots', async (t) => {
  const dir = await tempDir(t)
  const result = await new Graph(new Echo('test')).run('x', { traceDir: dir })
  const runDir = result.traceDir!
  const file = join(runDir, RUN_EVENTS_FILE)
  const text = await readFile(file, 'utf8')
  await writeFile(file, text + '{"incomplete":')
  await writeFile(join(runDir, result.trace[0].folder!, 'output.json'), '{')
  const warnings: string[] = []
  const detail = JSON.parse(inspectTrace(runDir, 2, false, (warning) => warnings.push(warning)))
  assert.match(warnings[0], /incomplete final line/)
  assert.deepEqual(detail.unreadable, ['output'])
  assert.equal(detail.input, 'x')
  await writeFile(file, text + '{\n{}\n')
  assert.throws(() => inspectTrace(runDir), /invalid JSON/)
})

test('CLI runs a graph, reads its timeline offline and inspects a model step', async (t) => {
  const root = await tempDir(t)
  const cli = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    encoding: 'utf8',
  })
  const result = JSON.parse(cli('run', 'demo', '--llm', 'mock', '--trace-dir', root, '--json'))
  const summary = cli('trace', result.traceDir)
  assert.match(summary, /decision\/gate.*planner.ok == true → fanout/)
  assert.match(summary, /tool\/branchA \(echo\)/)
  assert.deepEqual(JSON.parse(cli('trace', result.traceDir, '--json')), result.events)
  const [first, second] = result.llmTrace
  const detail = JSON.parse(cli('trace', result.traceDir, '--step', String(first.stepId)))
  assert.deepEqual(detail.input, first.input)
  assert.deepEqual(detail.output, first.output)
  assert.equal(detail.input.messages.length, 2)
  assert.equal(second.input.messages.at(-1).toolCallId, detail.output.value.toolCalls[0].id)
})
