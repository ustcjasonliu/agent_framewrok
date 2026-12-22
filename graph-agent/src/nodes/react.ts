/**
 * The react node: the model-driven leaf. It runs a bounded tool-calling loop
 * (ReAct style) against the LLM seam — offer scanned tool schemas, execute
 * requested calls through the same registry the YAML uses, feed results back,
 * and stop on a final text answer or the step budget.
 *
 * This is the "uncertain part" of a graph by design: everything around it
 * (ordering, branching, fan-out, tool execution) is deterministic code.
 *
 * @module graph-agent/nodes/react
 */

import { GraphNode } from '../core/node.ts'
import type { NodeBuildOptions } from '../core/registry.ts'
import { finishStep, startStep } from '../core/trace.ts'
import { throwIfAborted, type GraphContext, type NodeResult } from '../core/types.ts'
import type { LLMMessage, LLMToolCall, LLMToolSpec } from '../llm/provider.ts'
import { traceLlmCall } from '../core/trace-writer.ts'

/** Default step budget when config omits `maxSteps`. */
export const DEFAULT_MAX_STEPS = 8

/** Resolved react-node configuration. */
export interface ReactConfig {
  system?: string
  /** Model route override passed to the provider per call. */
  model?: string
  /** Maximum model round-trips before the node fails. */
  maxSteps: number
  /** Restrict offered tools to these names; an explicit empty array offers none. */
  tools: string[]
  /** True when `config.tools` was absent — the default of offering every scanned tool. */
  offerAllTools: boolean
  temperature?: number
  maxTokens?: number
}

/** One tool round-trip recorded for diagnostics. */
export interface ReactStepTrace {
  step: number
  toolCalls: Array<{ id: string; name: string; ok: boolean; error?: string }>
}

/**
 * A bounded ReAct loop over the LLM seam.
 */
export class ReactNode extends GraphNode {
  readonly config: ReactConfig

  /**
   * @param options - assembler options; `config` holds system/model/maxSteps/tools.
   */
  constructor(options: NodeBuildOptions) {
    super('react', options.name)
    const config = options.config
    const rawMaxSteps = config.maxSteps
    const maxSteps =
      typeof rawMaxSteps === 'number' && Number.isInteger(rawMaxSteps) && rawMaxSteps > 0
        ? rawMaxSteps
        : DEFAULT_MAX_STEPS
    const rawTools = config.tools
    this.config = {
      ...(typeof config.system === 'string' ? { system: config.system } : {}),
      ...(typeof config.model === 'string' ? { model: config.model } : {}),
      maxSteps,
      tools: Array.isArray(rawTools) ? rawTools.filter((t): t is string => typeof t === 'string') : [],
      // Absent `tools:` offers every scanned tool; an explicit `tools: []`
      // offers none — the writing-only leaf (audit report) uses the latter.
      offerAllTools: !Array.isArray(rawTools),
      ...(typeof config.temperature === 'number' ? { temperature: config.temperature } : {}),
      ...(typeof config.maxTokens === 'number' ? { maxTokens: config.maxTokens } : {}),
    }
  }

  /**
   * Run the tool-calling loop.
   * @param input - the task text (or JSON-serializable value) for the model.
   * @param ctx - the run context; requires `ctx.llm`, uses `ctx.tools`.
   * @returns `{ content, steps, traces }` of the final answer; fails when no
   *   provider is mounted or the step budget runs out.
   */
  override async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    if (!ctx.llm) {
      return this.fail('react node requires an LLM provider in the run context')
    }
    const llm = ctx.llm
    const offered = this.offeredTools(ctx)
    const messages: LLMMessage[] = []
    if (this.config.system) {
      messages.push({ role: 'system', content: this.config.system })
    }
    messages.push({ role: 'user', content: toText(input) })

    const traces: ReactStepTrace[] = []
    for (let step = 1; step <= this.config.maxSteps; step++) {
      throwIfAborted(ctx)
      ctx.log(`react/${this.nodeName} step ${step}/${this.config.maxSteps}`)
      let response
      try {
        response = await traceLlmCall(ctx, {
          nodeType: this.nodeType, nodeName: this.nodeName, kind: 'react', callIndex: step,
          provider: llm, messages, tools: offered.length > 0 ? offered : undefined,
          options: {
            ...(this.config.model ? { model: this.config.model } : {}),
            ...(this.config.temperature !== undefined ? { temperature: this.config.temperature } : {}),
            ...(this.config.maxTokens !== undefined ? { maxTokens: this.config.maxTokens } : {}),
            signal: ctx.signal,
          },
        })
      } catch (error) {
        if ((error as { code?: string } | null)?.code === 'ABORTED') throw error
        throwIfAborted(ctx)
        const message = error instanceof Error ? error.message : String(error)
        return this.fail(`llm call failed at step ${step}: ${message}`)
      }
      throwIfAborted(ctx)

      const calls = response.toolCalls ?? []
      if (calls.length === 0) {
        const content = response.content ?? ''
        return this.pass({ content, steps: step, traces })
      }

      messages.push({
        role: 'assistant',
        content: response.content ?? '',
        toolCalls: calls,
      })
      const trace: ReactStepTrace = { step, toolCalls: [] }
      for (const call of calls) {
        // Record the request before lookup and parsing, even when no node can run.
        const request = startStep(ctx, {
          kind: 'tool-call',
          nodeName: this.nodeName,
          callIndex: step,
          toolCallId: call.id,
          toolName: call.name,
        })
        let outcome
        try {
          throwIfAborted(ctx)
          outcome = await this.runToolCall(call, request)
        } catch (error) {
          finishStep(request, this.fail(error instanceof Error ? error.message : String(error)))
          throw error
        }
        finishStep(request, outcome)
        trace.toolCalls.push({
          id: call.id,
          name: call.name,
          ok: outcome.ok,
          ...(outcome.ok ? {} : { error: outcome.error }),
        })
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          content: outcome.ok ? (outcome.text ?? '') : `Error: ${outcome.error}`,
        })
      }
      traces.push(trace)
    }
    return this.fail(`react exceeded maxSteps=${this.config.maxSteps} without a final answer`)
  }

  /**
   * Project the registry's tool schemas, filtered by the config allowlist.
   * @param ctx - the run context holding the scanned registry.
   * @returns model-facing tool declarations (possibly empty).
   */
  private offeredTools(ctx: GraphContext): LLMToolSpec[] {
    const all = ctx.tools?.toolSchemas() ?? []
    if (this.config.offerAllTools) return all
    const allowed = new Set(this.config.tools)
    return all.filter((tool) => allowed.has(tool.name))
  }

  /**
   * Execute one model-requested tool call through the shared registry.
   * @param call - the requested call with raw JSON arguments.
   * @param ctx - the run context.
   * @returns ok with result text, or a failed outcome the model can recover from.
   */
  private async runToolCall(
    call: LLMToolCall,
    ctx: GraphContext,
  ): Promise<{ ok: boolean; text?: string; error?: string }> {
    const entry = ctx.tools?.get(call.name)
    if (!entry) {
      return { ok: false, error: `unknown tool "${call.name}"` }
    }
    let args: Record<string, unknown> = {}
    try {
      const parsed: unknown = call.arguments && call.arguments.trim() !== '' ? JSON.parse(call.arguments) : {}
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>
      } else if (parsed !== null && parsed !== undefined) {
        return { ok: false, error: 'tool arguments must be a JSON object' }
      }
    } catch {
      return { ok: false, error: `invalid JSON arguments: ${call.arguments}` }
    }
    try {
      const instance = entry.factory({ config: args, children: [], branches: [], name: call.name })
      const result = await instance._execute(args, ctx)
      if (!result.ok) {
        return { ok: false, error: result.error ?? 'tool failed' }
      }
      const value = result.value
      return { ok: true, text: value === undefined ? '' : JSON.stringify(value) }
    } catch (error) {
      if ((error as { code?: string } | null)?.code === 'ABORTED') throw error
      throwIfAborted(ctx)
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, error: `tool threw: ${message}` }
    }
  }
}

/** Render arbitrary input as prompt text. */
function toText(input: unknown): string {
  if (typeof input === 'string') return input
  if (input === undefined || input === null) return ''
  return JSON.stringify(input)
}
