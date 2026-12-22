/**
 * The OpenAI-compatible provider: one `/v1/chat/completions` client serving
 * every OpenAI-protocol backend — the DeepSeek API, local oMLX, vLLM, LM
 * Studio. Base URL, key, and model come from constructor options, then
 * environment (`LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL`), then presets.
 *
 * @module graph-agent/llm/openai
 */

import type {
  CompleteOptions,
  LLMMessage,
  LLMProvider,
  LLMResponse,
  LLMToolCall,
  LLMToolSpec,
} from './provider.ts'

/** Constructor options for the compatible provider. */
export interface OpenAICompatibleOptions {
  /** API key; falls back to LLM_API_KEY / DEEPSEEK_API_KEY, then "not-needed". */
  apiKey?: string
  /** Base URL including /v1; falls back to LLM_BASE_URL. */
  baseUrl?: string
  /** Default model route; falls back to LLM_MODEL. */
  model?: string
  /** Provider name for diagnostics. */
  name?: string
}

/**
 * Chat-completions client implementing the {@link LLMProvider} seam.
 */
export class OpenAICompatibleProvider implements LLMProvider {
  readonly name: string
  private readonly options: OpenAICompatibleOptions

  /**
   * @param options - base URL, key, and default model.
   */
  constructor(options: OpenAICompatibleOptions = {}) {
    this.options = options
    this.name = options.name ?? 'openai-compatible'
  }

  get model(): string {
    return this.options.model ?? process.env.LLM_MODEL ?? 'deepseek-chat'
  }

  /**
   * Send one conversation and return the assistant response.
   * @param messages - full conversation including system prompt.
   * @param tools - model-facing tool declarations; omitted for plain text.
   * @param options - per-call model/temperature/cancellation overrides.
   * @returns content, parsed tool calls, and usage when reported.
   * @throws Error naming the provider and status on HTTP/protocol failure.
   */
  async complete(
    messages: LLMMessage[],
    tools?: LLMToolSpec[],
    options?: CompleteOptions,
  ): Promise<LLMResponse> {
    const baseUrl = (this.options.baseUrl ?? process.env.LLM_BASE_URL ?? 'https://api.deepseek.com/v1').replace(/\/$/, '')
    const apiKey =
      this.options.apiKey ?? process.env.LLM_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? 'not-needed'
    const model = options?.model ?? this.model

    const body: Record<string, unknown> = {
      model,
      messages: messages.map(toWireMessage),
      stream: false,
    }
    if (tools && tools.length > 0) {
      body.tools = tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }))
    }
    if (options?.temperature !== undefined) body.temperature = options.temperature
    if (options?.maxTokens !== undefined) body.max_tokens = options.maxTokens

    let response: Response
    try {
      response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: options?.signal,
      })
    } catch (error) {
      if ((error as { name?: string }).name === 'AbortError') throw error
      throw new Error(`${this.name}: transport failure: ${error instanceof Error ? error.message : String(error)}`)
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(`${this.name}: API ${response.status} ${response.statusText}: ${truncate(text, 500)}`)
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: WireAssistantMessage }>
      usage?: { prompt_tokens?: number; completion_tokens?: number }
    }
    const message = data.choices?.[0]?.message
    if (!message) {
      throw new Error(`${this.name}: response contained no choices[0].message`)
    }
    const toolCalls: LLMToolCall[] = (message.tool_calls ?? []).map((call) => ({
      id: call.id ?? '',
      name: call.function?.name ?? '',
      arguments: call.function?.arguments ?? '',
    }))
    return {
      ...(message.content ? { content: message.content } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(data.usage
        ? {
            usage: {
              ...(data.usage.prompt_tokens !== undefined ? { promptTokens: data.usage.prompt_tokens } : {}),
              ...(data.usage.completion_tokens !== undefined
                ? { completionTokens: data.usage.completion_tokens }
                : {}),
            },
          }
        : {}),
    }
  }
}

/** Wire shape of one assistant message with tool calls. */
interface WireAssistantMessage {
  role?: string
  content?: string | null
  tool_calls?: Array<{
    id?: string
    type?: string
    function?: { name?: string; arguments?: string }
  }>
}

/**
 * Convert a provider-neutral message to the wire shape.
 * @param message - the neutral message.
 * @returns the chat-completions message object.
 */
function toWireMessage(message: LLMMessage): Record<string, unknown> {
  if (message.role === 'assistant' && message.toolCalls && message.toolCalls.length > 0) {
    return {
      role: 'assistant',
      content: message.content || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      })),
    }
  }
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.toolCallId ?? '', content: message.content }
  }
  return { role: message.role, content: message.content }
}

/** Clamp error text for readable failures. */
function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}