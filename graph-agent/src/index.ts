/**
 * Package entry. Two audiences share it:
 * - the dsh Loader, which imports the package root and expects the Cordis
 *   function-plugin exports (`name` / `inject` / `Config` / `apply`);
 * - programmatic users, who get the graph engine API (nodes, registry,
 *   scanner, assembler, providers) from the same entry.
 *
 * @module graph-agent
 */

export { name, inject, Config, apply } from './plugin/cordis-plugin.ts'
export type { Config as PluginConfig } from './plugin/cordis-plugin.ts'

export { GraphNode } from './core/node.ts'
export { NodeRegistry } from './core/registry.ts'
export type { NodeBuildOptions, NodeFactory, RegistryEntry, ToolSchemaInfo } from './core/registry.ts'
export { Graph, type GraphMeta, type GraphRunOptions, type GraphRunResult } from './core/graph.ts'
export {
  GraphAssembler,
  assembleFromFile,
  parseGraphSpec,
  type GraphSpec,
  type NodeSpec,
} from './core/assembler.ts'
export { scanToolFolder, toTypeName, type ScanReport, type ScanReportEntry } from './core/scanner.ts'
export {
  Orchestrator,
  loadOrchestrator,
  buildFromDefinitions,
  parseOrchestrator,
  loadNodeDefinitions,
  listBusinesses,
  resolveBusinessFile,
  PACKAGE_ROOT,
  DEFAULT_BUSINESS_DIR,
  BUSINESS_DIR_ENV,
  type BusinessInfo,
  type LoadedOrchestrator,
  type NodeDefinition,
  type NodeDefinitions,
  type OrchestratorOptions,
  type OrchestratorRunOptions,
  type OrchestratorRunResult,
  type OrchestratorSpec,
  type RefRow,
} from './core/orchestrator.ts'
export { evaluateCondition, resolvePath, type ConditionScope, type ConditionResult } from './core/expr.ts'
export {
  createGraphContext,
  snapshotResult,
  snapshotState,
  snapshotValue,
  summarizeResult,
  throwIfAborted,
  type GraphContext,
  type GraphContextOptions,
  type LlmCallRecord,
  type NodeExecutionRecord,
  type NodeResult,
  type StateRecord,
} from './core/types.ts'
export {
  NODE_TRACE_FILES,
  RUN_TRACE_FILE,
  appendTraceJsonl,
  formatTimestamp,
  nodeTraceFolder,
  sanitizeFolderName,
  writeNodeTrace,
  traceLlmCall,
  type TraceLlmCallArgs,
  type NodeTraceMeta,
  type TraceJsonlLine,
} from './core/trace-writer.ts'
export {
  RUN_EVENTS_FILE, type TraceEvent, type StepStart, type StepEnd, type StepDetail, type StepIdentity,
} from './core/trace.ts'
export { formatEventSummary, formatTraceSummary, type TraceSummaryOptions } from './core/trace-summary.ts'

export {
  registerBuiltinNodes,
  SequenceNode,
  ParallelNode,
  SwitchNode,
  ReactNode,
  LLMNode,
  ToolNode,
  mergeToolArgs,
  parseJsonObject,
} from './nodes/index.ts'
export { DEFAULT_MAX_CONCURRENCY } from './nodes/parallel.ts'
export { DEFAULT_MAX_STEPS } from './nodes/react.ts'
export type { LLMConfig, LLMResultValue } from './nodes/index.ts'
export type { ToolLike, ToolSchemaDeclaration } from './nodes/tool.ts'

export {
  createLLMProvider,
  readOmlxApiKey,
  MockProvider,
  OpenAICompatibleProvider,
  defaultMockScript,
  type CreateProviderOptions,
  type LLMMessage,
  type LLMProvider,
  type LLMResponse,
  type LLMToolCall,
  type LLMToolSpec,
  type ProviderKind,
} from './llm/index.ts'