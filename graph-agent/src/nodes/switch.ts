/**
 * The switch node: routes the flow by branch conditions. Two condition kinds
 * live side by side — deterministic `when` (the tiny eval-free path language)
 * and model-judged `whenLlm` (ask the LLM a yes/no question). That pairing is
 * the crystallization seam in miniature: today's `whenLlm` judgment is
 * tomorrow's `when` once the decision pattern stabilizes.
 *
 * @module graph-agent/nodes/switch
 */

import { evaluateCondition } from '../core/expr.ts'
import { GraphNode } from '../core/node.ts'
import type { NodeBuildOptions } from '../core/registry.ts'
import { finishStep, startStep } from '../core/trace.ts'
import { summarizeResult, throwIfAborted, type GraphContext, type NodeResult } from '../core/types.ts'
import type { LLMMessage, LLMProvider } from '../llm/provider.ts'
import { traceLlmCall } from '../core/trace-writer.ts'

/** One resolved switch branch. */
export interface SwitchBranch {
  /** Deterministic condition source text. */
  when?: string
  /** Yes/no question answered by the LLM seam. */
  whenLlm?: string
  /** The node run when this branch matches. */
  node: GraphNode
}

/**
 * Conditional routing over pre-built branches.
 */
export class SwitchNode extends GraphNode {
  /** Branches evaluated in order; first match wins. */
  readonly branches: readonly SwitchBranch[]
  /** Node run when no branch matches; absent → pass-through with `matched: null`. */
  readonly fallback?: GraphNode

  /**
   * @param options - assembler options; every branch needs `when` or `whenLlm`.
   * @throws Error when a branch carries neither condition kind.
   */
  constructor(options: NodeBuildOptions) {
    super('switch', options.name)
    this.branches = options.branches
    this.fallback = options.fallback
    for (const [index, branch] of options.branches.entries()) {
      if (!branch.when && !branch.whenLlm) {
        throw new Error(`switch "${options.name}" branch ${index} needs "when" or "whenLlm"`)
      }
    }
  }

  /**
   * Evaluate branches in order and run the first match (or the fallback).
   * @param input - the value flowing into the chosen branch node.
   * @param ctx - the run context; conditions resolve against `ctx.state`/`ctx.input`.
   * @returns `{ matched, executed, value }`: `matched` is the matched branch
   *   node's name (null for the default or no match), `executed` is the node
   *   that actually ran (null only when nothing did), `value` its output;
   *   `usedDefault: true` marks the fallback path.
   */
  override async execute(input: unknown, ctx: GraphContext): Promise<NodeResult> {
    for (const [index, branch] of this.branches.entries()) {
      throwIfAborted(ctx)
      const evaluation = startStep(ctx, {
        kind: 'decision',
        nodeName: this.nodeName,
        mode: branch.when ? 'when' : 'whenLlm',
        branchIndex: index + 1,
        condition: branch.when || branch.whenLlm,
        target: branch.node.nodeName,
      })
      let decision: { matched: boolean; reason?: string }
      try {
        decision = branch.when
          ? evaluateCondition(branch.when, { state: ctx.state, input: ctx.input })
          : await judgeWithLlm(this, ctx.llm, branch.whenLlm as string, input, evaluation, index + 1)
        throwIfAborted(ctx)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        finishStep(evaluation, this.fail(message))
        if ((error as { code?: string } | null)?.code === 'ABORTED') throw error
        throwIfAborted(ctx)
        return this.fail(`branch ${index} condition failed: ${message}`)
      }
      finishStep(evaluation, this.pass(decision))
      if (!decision.matched) {
        if (decision.reason) ctx.log(`switch/${this.nodeName} branch ${index}: ${decision.reason}`)
        continue
      }
      ctx.log(`switch/${this.nodeName} → branch ${index} (${branch.when ?? `llm: ${branch.whenLlm}`})`)
      const result = await runBranch(branch.node, input, ctx)
      ctx.state[branch.node.nodeName] = summarizeResult(result)
      return this.pass({
        matched: branch.node.nodeName,
        executed: branch.node.nodeName,
        value: result.value,
      })
    }
    const resolution = startStep(ctx, {
      kind: 'decision',
      nodeName: this.nodeName,
      mode: this.fallback ? 'default' : 'none',
      target: this.fallback?.nodeName ?? null,
    })
    finishStep(resolution, this.pass({ matched: !!this.fallback }))
    if (this.fallback) {
      ctx.log(`switch/${this.nodeName} → default`)
      const result = await runBranch(this.fallback, input, ctx)
      ctx.state[this.fallback.nodeName] = summarizeResult(result)
      // `matched` stays null (no condition fired); `executed` names the node
      // that actually ran, so downstream aggregators can find its state
      // record without hardcoding the default's name.
      return this.pass({
        matched: null,
        executed: this.fallback.nodeName,
        value: result.value,
        usedDefault: true,
      })
    }
    ctx.log(`switch/${this.nodeName} → no branch matched`)
    return this.pass({ matched: null, executed: null, value: input })
  }
}

/** Run a branch node, containing throws into failed results. */
async function runBranch(node: GraphNode, input: unknown, ctx: GraphContext): Promise<NodeResult> {
  try {
    return await node._execute(input, ctx)
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'ABORTED') throw error
    throwIfAborted(ctx)
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `threw: ${message}` }
  }
}

/**
 * Ask the LLM seam one yes/no question about the current flow.
 * @param llm - the provider, when the run has one.
 * @param prompt - the question; answered strictly yes/no.
 * @param input - the value flowing through the switch, as context.
 * @param ctx - the run context (cancellation).
 * @returns matched plus a reason; a missing provider or unreadable answer
 *   fails the branch decision loudly rather than guessing false.
 */
async function judgeWithLlm(
  node: GraphNode,
  llm: LLMProvider | undefined,
  prompt: string,
  input: unknown,
  ctx: GraphContext,
  callIndex: number,
): Promise<{ matched: boolean; reason?: string }> {
  if (!llm) {
    throw new Error('whenLlm branch requires an LLM provider in the run context')
  }
  const messages: LLMMessage[] = [
    {
      role: 'system',
      content: 'You are a strict routing judge. Answer with exactly one word: yes or no.',
    },
    {
      role: 'user',
      content: `${prompt}\n\nCurrent input:\n${truncate(JSON.stringify(input ?? null), 2000)}`,
    },
  ]
  const response = await traceLlmCall(ctx, {
    nodeType: node.nodeType, nodeName: node.nodeName, kind: 'switch', callIndex,
    provider: llm, messages, options: { signal: ctx.signal },
  })
  const answer = (response.content ?? '').trim().toLowerCase()
  const matched = answer.startsWith('y')
  return matched
    ? { matched }
    : { matched, reason: `LLM judge answered "${answer || '(empty)'}"` }
}

/** Clamp text for prompt safety. */
function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}
