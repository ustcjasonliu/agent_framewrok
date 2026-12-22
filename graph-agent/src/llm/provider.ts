/**
 * LLM provider seam for graph-agent.
 *
 * One interface, many implementations: an OpenAI-compatible HTTP provider
 * (DeepSeek API, local oMLX, any /v1/chat/completions server) and a
 * deterministic mock for offline tests. The ReactNode only talks to this
 * interface, so switching providers is configuration, not code.
 *
 * @module graph-agent/llm/provider
 */

/** Wire role of one conversation message. */
export type LLMRole = 'system' | 'user' | 'assistant' | 'tool'

/** One tool call requested by the model. `arguments` is a raw JSON string. */
export interface LLMToolCall {
  /** Provider-assigned call id, echoed back on the tool result message. */
  id: string
  /** Tool name to invoke. */
  name: string
  /** Raw JSON arguments string, parsed defensively by the caller. */
  arguments: string
}

/** One conversation message in the provider-neutral shape. */
export interface LLMMessage {
  role: LLMRole
  content: string
  /** Required when `role` is `tool`: the call id this result answers. */
  toolCallId?: string
  /** Set when `role` is `assistant` and the model requested tool calls. */
  toolCalls?: LLMToolCall[]
}

/** Model-facing tool declaration passed to `complete()`. */
export interface LLMToolSpec {
  name: string
  description: string
  /** JSON Schema object for the tool arguments. */
  parameters: Record<string, unknown>
}

/** Token accounting reported by the provider, when available. */
export interface LLMUsage {
  promptTokens?: number
  completionTokens?: number
}

/** One completed (non-streaming) model response. */
export interface LLMResponse {
  /** Final text content, absent when the response is pure tool calls. */
  content?: string
  /** Tool calls the model wants executed; empty/absent means a final answer. */
  toolCalls?: LLMToolCall[]
  usage?: LLMUsage
}

/** Per-call overrides. */
export interface CompleteOptions {
  /** Model route override; falls back to the provider's configured model. */
  model?: string
  /** Cancellation signal forwarded to the HTTP request. */
  signal?: AbortSignal
  temperature?: number
  maxTokens?: number
}

/**
 * A switchable LLM backend. Implementations must be single-attempt:
 * retries and policy belong above this seam, not inside a provider.
 */
export interface LLMProvider {
  /** Stable provider name for diagnostics and selection. */
  readonly name: string
  /** Default model for diagnostics when a call has no model override. */
  readonly model?: string
  /**
   * Send one conversation and return the assistant response.
   * @param messages - full conversation including system prompt.
   * @param tools - model-facing tool declarations; omit for plain text.
   * @param options - per-call overrides and cancellation.
   * @throws on transport/protocol failure with a message naming the provider.
   */
  complete(
    messages: LLMMessage[],
    tools?: LLMToolSpec[],
    options?: CompleteOptions,
  ): Promise<LLMResponse>
}