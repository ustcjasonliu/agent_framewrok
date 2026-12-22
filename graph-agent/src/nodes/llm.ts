/**
 * The llm node: the single-judgment model leaf. One prompt in, one model
 * call out — no tool loop. Where ReactNode runs a bounded tool-calling loop
 * for agentic work, LLMNode answers one well-posed question ("is the office
 * location fixed?") and optionally parses the answer as a JSON object.
 *
 * This is the crystallization counterpart of switch's `whenLlm`: `whenLlm`
 * embeds a yes/no judgment into routing; the llm node lifts the judgment
 * into a first-class node with its own prompt, its own state record, and
 * its own failure semantics — then code maps the verdict to a rule.
 *
 * @module graph-agent/nodes/llm
 */

import { GraphNode } from '../core/node.ts'
import type { NodeBuildOptions } from '../core/registry.ts'
import { throwIfAborted, type GraphContext, type NodeResult } from '../core/types.ts'
import { traceLlmCall } from '../core/trace-writer.ts'
import type { LLMMessage } from '../llm/provider.ts'

/** Resolved llm-node configuration. */
export interface LLMConfig {
  /** System prompt, when present. */
  system?: string
  /**
   * User-message template. `{input}` is replaced with the node's input as
   * text; a template without `{input}` gets the input appended after a
   * blank line so data is never silently dropped.
   */
  prompt?: string
  /** Model route override passed to the provider. */
  model?: string
  temperature?: number
  maxTokens?: number
  /** When true, the final content must parse as a JSON object → `value.parsed`. */
  json: boolean
}

/** Outcome of one llm-node execution. */
export interface LLMResultValue {
  /** The model's final text, always present. */
  content: string
  /** The parsed JSON object, present exactly when `config.json` is true. */
  parsed?: Record<string, unknown>
}

/**
 * A single model call over the LLM seam.
 */
export class LLMNode extends GraphNode {
  readonly config: LLMConfig

  /**
   * @param options - assembler options; `config` holds system/prompt/model/temperature/maxTokens/json.
   */
  constructor(options: NodeBuildOptions) {
    super('llm', options.name)
    const config = options.config
    this.config = {
      ...(typeof config.system === 'string' ? { system: config.system } : {}),
      ...(typeof config.prompt === 'string' ? { prompt: config.prompt } : {}),
      ...(typeof config.model === 'string' ? { model: config.model } : {}),
      ...(typeof config.temperature === 'number' ? { temperature: config.temperature } : {}),
      ...(typeof config.maxTokens === 'number' ? { maxTokens: config.maxTokens } : {}),
      json: config.json === true,
    }
  }

  /**
   * Run one completion. Tool calls are NOT executed here — a model that
   * answers with tool calls produces no content, which fails the JSON
   * contract loudly instead of being silently ignored.
   * @param input - the value (or JSON-serializable payload) the prompt judges.
   * @param ctx - the run context; requires `ctx.llm`.
   * @returns `{ content, parsed? }`; fails when no provider is mounted, the
   *   call throws, or `json` mode receives unparseable content.
   */
  override async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    if (!ctx.llm) {
      return this.fail('llm node requires an LLM provider in the run context')
    }
    throwIfAborted(ctx)
    const text = toText(input)
    const messages: LLMMessage[] = []
    if (this.config.system) {
      messages.push({ role: 'system', content: this.config.system })
    }
    messages.push({ role: 'user', content: renderPrompt(this.config.prompt, text) })

    ctx.log(`llm/${this.nodeName} single call${this.config.json ? ' (json)' : ''}`)
    let response
    try {
      response = await traceLlmCall(ctx, {
        nodeType: this.nodeType, nodeName: this.nodeName, kind: 'llm', callIndex: 1,
        provider: ctx.llm, messages,
        options: {
          ...(this.config.model ? { model: this.config.model } : {}),
          ...(this.config.temperature !== undefined ? { temperature: this.config.temperature } : {}),
          ...(this.config.maxTokens !== undefined ? { maxTokens: this.config.maxTokens } : {}),
          signal: ctx.signal,
        },
      })
    } catch (error) {
      throwIfAborted(ctx)
      if ((error as { code?: string })?.code === 'ABORTED') throw error
      const message = error instanceof Error ? error.message : String(error)
      return this.fail(`llm call failed: ${message}`)
    }

    throwIfAborted(ctx)
    const content = response.content ?? ''
    if (!this.config.json) {
      return this.pass({ content } satisfies LLMResultValue)
    }
    const parsed = parseJsonObject(content)
    if (parsed === undefined) {
      return this.fail(
        `llm node "${this.nodeName}" expected a JSON object, got: ${truncate(content, 200) || '(empty)'}`,
      )
    }
    return this.pass({ content, parsed } satisfies LLMResultValue)
  }
}

/** Render the user message from an optional template and the input text. */
function renderPrompt(prompt: string | undefined, text: string): string {
  if (prompt === undefined) return text
  if (prompt.includes('{input}')) return prompt.split('{input}').join(text)
  return `${prompt}\n\n${text}`
}

/**
 * Parse a JSON object out of model output: direct parse first, then a
 * fenced/interleaved fallback (```json blocks, leading prose). Returns
 * undefined when no JSON object can be recovered.
 */
export function parseJsonObject(content: string): Record<string, unknown> | undefined {
  const trimmed = content.trim()
  if (trimmed === '') return undefined
  const direct = tryParseObject(trimmed)
  if (direct !== undefined) return direct
  // Fenced block: ```json … ``` or plain fences.
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) {
    const fromFence = tryParseObject(fenced[1] as string)
    if (fromFence !== undefined) return fromFence
  }
  // Interleaved: first `{` through the last `}`.
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start !== -1 && end > start) {
    return tryParseObject(trimmed.slice(start, end + 1))
  }
  return undefined
}

function tryParseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return undefined
  } catch {
    return undefined
  }
}

/** Render arbitrary input as prompt text. */
function toText(input: unknown): string {
  if (typeof input === 'string') return input
  if (input === undefined || input === null) return ''
  return JSON.stringify(input)
}

/** Clamp text for failure messages. */
function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}
