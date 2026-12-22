/**
 * Built-in composite node registration. The scanner adds user tool classes
 * on top of these four types; the assembler sees one flat namespace.
 *
 * @module graph-agent/nodes
 */

import type { NodeRegistry } from '../core/registry.ts'
import { LLMNode } from './llm.ts'
import { ParallelNode } from './parallel.ts'
import { ReactNode } from './react.ts'
import { SequenceNode } from './sequence.ts'
import { SwitchNode } from './switch.ts'
import { ToolNode } from './tool.ts'

/**
 * Register the built-in node types on a registry.
 * @param registry - the registry to fill; duplicates throw.
 * @returns disposers removing exactly these registrations.
 */
export function registerBuiltinNodes(registry: NodeRegistry): Array<() => void> {
  return [
    registry.register('sequence', (options) => new SequenceNode(options)),
    registry.register('parallel', (options) => new ParallelNode(options)),
    registry.register('switch', (options) => new SwitchNode(options)),
    registry.register('react', (options) => new ReactNode(options)),
    registry.register('llm', (options) => new LLMNode(options)),
  ]
}

export { LLMNode, parseJsonObject } from './llm.ts'
export type { LLMConfig, LLMResultValue } from './llm.ts'
export { ParallelNode } from './parallel.ts'
export { ReactNode, DEFAULT_MAX_STEPS } from './react.ts'
export { SequenceNode } from './sequence.ts'
export { SwitchNode } from './switch.ts'
export { ToolNode, mergeToolArgs } from './tool.ts'
export type { ToolLike, ToolSchemaDeclaration } from './tool.ts'