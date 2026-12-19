/**
 * Live test against the local oMLX server (OpenAI-compatible, port 8000,
 * Qwen4). Skipped unless RUN_LIVE=1 — it needs the local server running and
 * spends real model tokens.
 *
 * Run: RUN_LIVE=1 npm run test:live
 *
 * @module graph-agent/tests/live-omlx
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
import { GraphAssembler } from '../src/core/assembler.ts'
import { NodeRegistry } from '../src/core/registry.ts'
import { scanToolFolder } from '../src/core/scanner.ts'
import { createLLMProvider, readOmlxApiKey } from '../src/llm/index.ts'
import { parseGraphSpec } from '../src/core/assembler.ts'
import { registerBuiltinNodes } from '../src/nodes/index.ts'

const live = process.env.RUN_LIVE === '1'
const skip = live ? false : 'set RUN_LIVE=1 to run the oMLX live test'

test('react node reaches a final answer through local oMLX Qwen4', { skip }, async () => {
  assert.ok(readOmlxApiKey() !== undefined, 'oMLX api key not found in ~/.omlx/settings.json')

  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  await scanToolFolder(resolve('tools'), registry)

  const spec = parseGraphSpec(`
name: live-react
root:
  type: react
  name: assistant
  config:
    system: "You are terse. Answer the question directly."
    tools: [echo]
    maxSteps: 4
`)
  const graph = new GraphAssembler(registry).assemble(spec)
  const provider = createLLMProvider('omlx')
  const result = await graph.run('Reply with exactly the word: pong', {
    llm: provider,
    tools: registry,
  })

  assert.equal(result.ok, true, `live run failed: ${result.error}`)
  const shaped = result.value as { content: string; steps: number }
  assert.equal(shaped.content.trim().length > 0, true)
  assert.ok(shaped.steps >= 1)
})

test('a sequence + tool graph runs with zero model calls on oMLX', { skip }, async () => {
  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  await scanToolFolder(resolve('tools'), registry)

  const spec = parseGraphSpec(`
root:
  type: sequence
  children:
    - { type: tool, tool: current-time }
    - { type: tool, tool: text-stats, config: { text: "deterministic path" } }
`)
  const graph = new GraphAssembler(registry).assemble(spec)
  // No llm mounted: the deterministic parts must never touch the model.
  const result = await graph.run('', { tools: registry })
  assert.equal(result.ok, true)
  // tool rows record under the tool name (no auto type-index for leaves)
  const stats = result.state['text-stats'] as { value: { words: number } } | undefined
  assert.equal(stats?.value.words, 2)
})