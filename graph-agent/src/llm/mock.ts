/**
 * The deterministic mock provider: scripted responses for tests and offline
 * demos. Records every conversation it receives so tests can assert on the
 * exact tool-calling loop behavior without a network.
 *
 * @module graph-agent/llm/mock
 */

import type {
  CompleteOptions,
  LLMMessage,
  LLMProvider,
  LLMResponse,
  LLMToolSpec,
} from './provider.ts'

/** Constructor options for the mock provider. */
export interface MockOptions {
  /** Scripted responses, consumed in order; falls back to the default script. */
  responses?: LLMResponse[]
}

/** The default script: one `echo` tool call, then a final answer. */
export function defaultMockScript(): LLMResponse[] {
  return [
    {
      toolCalls: [
        {
          id: 'call_mock_1',
          name: 'echo',
          arguments: JSON.stringify({ text: 'hello from mock' }),
        },
      ],
    },
    { content: 'mock final answer' },
  ]
}

/**
 * A scripted, network-free {@link LLMProvider}.
 */
export class MockProvider implements LLMProvider {
  readonly name = 'mock'
  /** Every conversation received, in call order (deep-clamped). */
  readonly calls: LLMMessage[][] = []
  /** The tool specs offered on each call, in call order (undefined = none). */
  readonly receivedTools: Array<LLMToolSpec[] | undefined> = []
  private readonly queue: LLMResponse[]

  /**
   * @param options - scripted responses; defaults to {@link defaultMockScript}.
   */
  constructor(options: MockOptions = {}) {
    this.queue = [...(options.responses ?? defaultMockScript())]
  }

  /**
   * Return the next scripted response.
   * @param messages - the conversation (recorded for assertions).
   * @param tools - offered tool specs (recorded count only).
   * @param options - ignored; kept for interface parity.
   * @returns the next scripted response.
   * @throws Error when the script is exhausted — a test bug, not a silent default.
   */
  async complete(
    messages: LLMMessage[],
    tools?: LLMToolSpec[],
    _options?: CompleteOptions,
  ): Promise<LLMResponse> {
    this.calls.push(structuredClone(messages))
    this.receivedTools.push(tools ? structuredClone(tools) : undefined)
    const next = this.queue.shift()
    if (!next) {
      throw new Error('mock provider: script exhausted (add more responses or assert earlier)')
    }
    return structuredClone(next)
  }
}