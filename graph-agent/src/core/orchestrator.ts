/**
 * The orchestrator: the file-based composition layer on top of the graph
 * engine. One `orchestrator.yaml` declares the scan locations (tool classes,
 * node definition YAMLs), the entry node, and the default LLM route.
 *
 * Division of labor:
 * - **ToolNode leaves are code.** A tool is a class in the tools folder;
 *   the scanner makes it addressable by name. It never needs a YAML wrapper.
 * - **YAML orchestrates nodes.** Node definition files compose — sequence /
 *   parallel / switch / react — and reference children either by definition
 *   name or directly by scanned tool name. A reference row may rename the
 *   instance and override its config.
 *
 * Expansion resolves references into a plain spec tree (with cycle and
 * duplicate-name detection) that the existing assembler builds unchanged.
 *
 * On top of that sits the {@link Orchestrator} class — the programmatic
 * entry used by business code:
 *
 * ```ts
 * const orchestrator = await Orchestrator.fromBusinessConfig('loan_approval', {
 *   externalLogDir: outputDir,
 * })
 * const result = await orchestrator.execute('loan_approval', {
 *   data_file: '/abs/applications.json',
 *   company_index: 0,
 *   output_dir: '/abs/results',
 * })
 * ```
 *
 * @module graph-agent/core/orchestrator
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { GraphAssembler } from './assembler.ts'
import type { NodeSpec } from './assembler.ts'
import { Graph, type GraphMeta, type GraphRunOptions, type GraphRunResult } from './graph.ts'
import { NodeRegistry } from './registry.ts'
import { scanToolFolder, toTypeName, type ScanReport } from './scanner.ts'
import { registerBuiltinNodes } from '../nodes/index.ts'
import { createLLMProvider, type LLMProvider, type ProviderKind } from '../llm/index.ts'

/** The package root, derived from this module's location (src/core or lib/core). */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The default folder holding business configs (`<root>/business/<name>/orchestrator.yaml`). */
export const DEFAULT_BUSINESS_DIR = join(PACKAGE_ROOT, 'business')

/** Env var that overrides {@link DEFAULT_BUSINESS_DIR} when set. */
export const BUSINESS_DIR_ENV = 'GRAPH_AGENT_BUSINESS_DIR'

/** The `orchestrator.yaml` document shape. */
export interface OrchestratorSpec {
  /** Agent name; defaults to the orchestrator file name. */
  name?: string
  /** Tool class folders; relative paths resolve against the orchestrator file. */
  toolsDir: string | string[]
  /** Node definition YAML folder; relative paths resolve against the orchestrator file. */
  nodesDir: string
  /** Entry node definition name — the graph root. */
  entry: string
  /** Default LLM provider kind (mock | deepseek | omlx | openai | auto). */
  llm?: string
  /** Default model route override. */
  model?: string
  /** Graph-level config merged into every run's ctx.config. */
  config?: Record<string, unknown>
}

/**
 * Parse and minimally validate an orchestrator document.
 * @param text - the raw YAML source.
 * @param sourcePath - path recorded in errors (the file being parsed).
 * @returns the validated spec with directory defaults applied.
 * @throws Error when the document is not a mapping or lacks `entry`/`nodesDir`.
 */
export function parseOrchestrator(text: string, sourcePath = '<orchestrator>'): OrchestratorSpec {
  const doc = parseYaml(text) as unknown
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new Error(`graph-agent: orchestrator spec ${sourcePath} must be a YAML mapping`)
  }
  const spec = doc as Partial<OrchestratorSpec>
  if (typeof spec.entry !== 'string' || spec.entry === '') {
    throw new Error(`graph-agent: orchestrator spec ${sourcePath} requires "entry" (the root node name)`)
  }
  if (typeof spec.nodesDir !== 'string' || spec.nodesDir === '') {
    throw new Error(`graph-agent: orchestrator spec ${sourcePath} requires "nodesDir"`)
  }
  if (typeof spec.toolsDir !== 'undefined') {
    const ok =
      typeof spec.toolsDir === 'string'
        ? spec.toolsDir !== ''
        : Array.isArray(spec.toolsDir) &&
          spec.toolsDir.length > 0 &&
          spec.toolsDir.every((d) => typeof d === 'string' && d !== '')
    if (!ok) {
      throw new Error(
        `graph-agent: orchestrator spec ${sourcePath} "toolsDir" must be a non-empty string or array of strings`,
      )
    }
  }
  return {
    ...(spec.name ? { name: spec.name } : {}),
    toolsDir: spec.toolsDir ?? './tools',
    nodesDir: spec.nodesDir,
    entry: spec.entry,
    ...(spec.llm ? { llm: spec.llm } : {}),
    ...(spec.model ? { model: spec.model } : {}),
    config: spec.config ?? {},
  }
}

/** One loaded node definition: its name, spec, and source file. */
export interface NodeDefinition {
  name: string
  spec: NodeSpec
  source: string
}

/** All node definitions of one orchestrator, keyed by definition name. */
export interface NodeDefinitions {
  defs: Map<string, NodeDefinition>
}

/**
 * Scan a nodes directory: every YAML file defines exactly one node.
 * The definition name is its `name:` field, else the kebab-case file name.
 * Only orchestration nodes live here — leaf ToolNodes are classes and never
 * need a definition file.
 * @param nodesDir - the folder to scan (already resolved).
 * @returns the definition map.
 * @throws Error on a malformed file, a missing `type:`, or duplicate names.
 */
export async function loadNodeDefinitions(nodesDir: string): Promise<NodeDefinitions> {
  const defs = new Map<string, NodeDefinition>()
  const dirents = await readdir(nodesDir, { withFileTypes: true })
  const files = dirents
    .filter((d) => d.isFile() && /\.(ya?ml)$/i.test(d.name))
    .map((d) => d.name)
    .sort()
  for (const file of files) {
    const source = resolve(nodesDir, file)
    const text = await readFile(source, 'utf8')
    const spec = parseYaml(text) as unknown
    if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) {
      throw new Error(`graph-agent: node definition ${file} must be a YAML mapping`)
    }
    const row = spec as Partial<NodeSpec>
    if (typeof row.type !== 'string' || row.type === '') {
      throw new Error(`graph-agent: node definition ${file} requires a "type:"`)
    }
    // toTypeName strips code extensions only; YAML files carry their own.
    const name = row.name ?? toTypeName(file.replace(/\.(ya?ml)$/i, ''))
    if (defs.has(name)) {
      throw new Error(
        `graph-agent: duplicate node definition "${name}" (${defs.get(name)?.source} and ${source})`,
      )
    }
    defs.set(name, { name, spec: row as NodeSpec, source })
  }
  return { defs }
}

/**
 * A reference row: a bare name (definition or scanned tool), or
 * `{ ref, name?, config? }` with an instance rename and/or config override.
 */
export type RefRow = string | { ref: string; name?: string; config?: Record<string, unknown> }

/** Composite node kinds whose children/branches are reference rows. */
const COMPOSITE_TYPES = new Set(['sequence', 'parallel', 'switch'])

/** Built-in types registered by the engine — never valid tool-leaf references. */
const BUILTIN_TYPES = new Set(['sequence', 'parallel', 'switch', 'react', 'llm'])

/**
 * Resolve one reference row: node definitions first, then scanned tool
 * classes (a tool leaf needs no YAML — the class in the tools folder is the
 * definition). Built-in composite types are excluded from the tool fallback
 * so a reference can never silently inline an engine type.
 * @param row - the bare name or `{ ref, name?, config? }` row.
 * @param defs - the loaded node definitions.
 * @param registry - the registry holding built-ins plus scanned tools.
 * @returns the resolved reference: definition kind or tool-leaf kind.
 * @throws Error when the reference is empty or unknown (listing both namespaces).
 */
function resolveRef(
  row: RefRow,
  defs: NodeDefinitions,
  registry: NodeRegistry,
): { name: string; rename?: string; config?: Record<string, unknown>; tool?: string } {
  const ref = typeof row === 'string' ? row : row.ref
  const rename = typeof row === 'string' ? undefined : row.name
  const config = typeof row === 'string' ? undefined : row.config
  if (typeof ref !== 'string' || ref === '') {
    throw new Error('graph-agent: reference row requires a name or "ref:"')
  }
  const extras = {
    ...(rename ? { rename } : {}),
    ...(config ? { config } : {}),
  }
  if (defs.defs.has(ref)) return { name: ref, ...extras }
  if (registry.has(ref) && !BUILTIN_TYPES.has(ref)) {
    return { name: ref, ...extras, tool: ref }
  }
  throw new Error(
    `graph-agent: unknown node reference "${ref}" (definitions: ${[...defs.defs.keys()].join(', ') || 'none'}; ` +
      `scanned tools: ${registry.list().filter((t) => !BUILTIN_TYPES.has(t)).join(', ') || 'none'})`,
  )
}

/** Read the `ref:` field of one switch branch / default row, when present. */
function branchRef(row: unknown): string | undefined {
  if (typeof row === 'string') return row
  if (typeof row === 'object' && row !== null) {
    const ref = (row as { ref?: unknown }).ref
    if (typeof ref === 'string') return ref
  }
  return undefined
}

/**
 * Expand one definition into a fully inlined spec tree.
 * @param spec - the definition's spec (possibly with reference rows).
 * @param defs - the definition map.
 * @param registry - the registry used to resolve tool-leaf references.
 * @param stack - the reference chain currently being expanded (cycle detection).
 * @param usedNames - instance names consumed so far (duplicate detection).
 * @returns the expanded spec with only concrete rows (no references).
 * @throws Error on a reference cycle or a duplicate instance name.
 */
function expandSpec(
  spec: NodeSpec,
  defs: NodeDefinitions,
  registry: NodeRegistry,
  stack: string[],
  usedNames: Set<string>,
): NodeSpec {
  const nodeName = spec.name ?? ''
  if (nodeName !== '' && usedNames.has(nodeName)) {
    throw new Error(
      `graph-agent: node instance name "${nodeName}" is used twice in one graph; ` +
        'give the second reference a distinct "name:"',
    )
  }
  if (nodeName !== '') usedNames.add(nodeName)

  if (!COMPOSITE_TYPES.has(spec.type)) {
    // Leaf rows (tool/react) carry no references.
    return { ...spec }
  }

  const expandRow = (row: RefRow, field: string): NodeSpec => {
    const resolved = resolveRef(row, defs, registry)
    const { name, rename, config, tool } = resolved
    if (tool !== undefined) {
      // Scanned tool leaf: the class is the definition — inline it as a
      // concrete `type: tool` row. Config on the reference row is the
      // tool's static args.
      const leaf: NodeSpec = {
        type: 'tool',
        tool,
        name: rename ?? tool,
        ...(config ? { config } : {}),
      }
      return expandSpec(leaf, defs, registry, stack, usedNames)
    }
    if (stack.includes(name)) {
      throw new Error(
        `graph-agent: reference cycle detected: ${[...stack, name].join(' -> ')} (field "${field}")`,
      )
    }
    const def = defs.defs.get(name) as NodeDefinition
    // Reference-row config overrides the definition's config key by key.
    const mergedConfig = config
      ? { ...(def.spec.config ?? {}), ...config }
      : def.spec.config
    return expandSpec(
      { ...def.spec, ...(mergedConfig ? { config: mergedConfig } : {}), name: rename ?? def.name },
      defs,
      registry,
      [...stack, name],
      usedNames,
    )
  }

  const expanded: NodeSpec = { ...spec }
  if (spec.type === 'switch') {
    const branches = (spec.branches ?? []) as unknown as Array<Record<string, unknown>>
    expanded.branches = branches.map((branch, index) => {
      const ref = branchRef(branch)
      if (ref !== undefined) {
        return {
          when: branch.when as string | undefined,
          whenLlm: branch.whenLlm as string | undefined,
          node: expandRow(branch as RefRow, `branches[${index}]`),
        }
      }
      const inline = branch.node
      if (typeof inline !== 'object' || inline === null) {
        throw new Error(`graph-agent: switch branch ${index} requires "ref:" (one node per YAML)`)
      }
      // Inline rows stay allowed for programmatic specs; expand them the
      // same way so nested references cannot hide inside one branch.
      return {
        when: branch.when as string | undefined,
        whenLlm: branch.whenLlm as string | undefined,
        node: expandSpec(inline as NodeSpec, defs, registry, stack, usedNames),
      }
    })
    if (spec.default !== undefined) {
      const defaultRef = branchRef(spec.default)
      if (defaultRef !== undefined) {
        expanded.default = expandRow(spec.default as unknown as RefRow, 'default')
      } else if (typeof spec.default === 'object' && spec.default !== null) {
        expanded.default = expandSpec(spec.default as NodeSpec, defs, registry, stack, usedNames)
      } else {
        throw new Error('graph-agent: switch "default" must be a reference row or an inline node')
      }
    }
    return expanded
  }

  // sequence / parallel
  const rows = (spec.children ?? []) as unknown as RefRow[]
  const malformed = rows.some(
    (row) =>
      row !== null &&
      typeof row === 'object' &&
      !Array.isArray(row) &&
      typeof (row as { ref?: unknown }).ref !== 'string',
  )
  if (malformed) {
    throw new Error(
      `graph-agent: "${spec.type}" children must reference node definitions or tools by name (one node per YAML)`,
    )
  }
  expanded.children = rows.map((row, index) => expandRow(row, `children[${index}]`))
  return expanded
}

/**
 * Build the entry graph from a registry and definitions.
 * @param registry - the registry holding built-ins and scanned tools.
 * @param defs - the loaded definitions.
 * @param entry - the entry definition name.
 * @param meta - graph metadata.
 * @returns the assembled graph.
 * @throws Error when the entry is unknown, a reference is missing, or a cycle exists.
 */
export function buildFromDefinitions(
  registry: NodeRegistry,
  defs: NodeDefinitions,
  entry: string,
  meta: GraphMeta = {},
): Graph {
  const root = defs.defs.get(entry)
  if (!root) {
    throw new Error(
      `graph-agent: entry "${entry}" is not a node definition (available: ${[...defs.defs.keys()].join(', ') || 'none'})`,
    )
  }
  // The stack seeds the cycle chain with the root; usedNames starts empty —
  // expandSpec claims the root's own name as it descends into it. Forcing
  // the definition name as the instance name keeps the blackboard key stable
  // even when the YAML row omits `name:`.
  const expanded = expandSpec({ ...root.spec, name: root.name }, defs, registry, [root.name], new Set())
  const assembler = new GraphAssembler(registry)
  const graph = assembler.assemble({ ...meta, root: expanded })
  if (meta.source) graph.meta.source = meta.source
  return graph
}

/** Everything {@link loadOrchestrator} produces. */
export interface LoadedOrchestrator {
  graph: Graph
  spec: OrchestratorSpec
  registry: NodeRegistry
  defs: NodeDefinitions
  scanReports: ScanReport[]
  /** The resolved orchestrator file path. */
  file: string
}

/**
 * Load one orchestrator end to end: parse, scan tool folders, load node
 * definitions, expand references, and assemble the graph.
 * @param file - path to the orchestrator YAML (relative dirs resolve against its folder).
 * @returns the loaded orchestrator bundle.
 * @throws Error on any malformed input, unknown reference, cycle, or duplicate.
 */
export async function loadOrchestrator(file: string): Promise<LoadedOrchestrator> {
  const abs = resolve(file)
  const baseDir = dirname(abs)
  const text = await readFile(abs, 'utf8')
  const spec = parseOrchestrator(text, abs)

  const registry = new NodeRegistry()
  registerBuiltinNodes(registry)
  const toolDirs = (Array.isArray(spec.toolsDir) ? spec.toolsDir : [spec.toolsDir]).map((dir) =>
    resolve(baseDir, dir),
  )
  const scanReports: ScanReport[] = []
  for (const dir of toolDirs) scanReports.push(await scanToolFolder(dir, registry))

  const defs = await loadNodeDefinitions(resolve(baseDir, spec.nodesDir))
  const meta: GraphMeta = {
    name: spec.name ?? basename(abs, extname(abs)),
    config: spec.config ?? {},
    source: abs,
  }
  const graph = buildFromDefinitions(registry, defs, spec.entry, meta)
  return { graph, spec, registry, defs, scanReports, file: abs }
}

/** Sync list of business config names available under one business dir. */
function availableBusinesses(businessDir: string): string[] {
  if (!existsSync(businessDir)) return []
  const names: string[] = []
  for (const dirent of readdirSync(businessDir, { withFileTypes: true })) {
    if (dirent.isDirectory() && existsSync(join(businessDir, dirent.name, 'orchestrator.yaml'))) {
      names.push(dirent.name)
    }
  }
  return names.sort()
}

/**
 * Resolve a business config name (or an explicit YAML path) to its
 * orchestrator file.
 * @param businessDir - the folder holding `<name>/orchestrator.yaml` entries.
 * @param name - the business config name, or a path to an orchestrator YAML.
 * @returns the resolved orchestrator file path.
 * @throws Error when the name is invalid or no such business config exists
 *   (the message lists the available names).
 */
export function resolveBusinessFile(businessDir: string, name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') {
    throw new Error('graph-agent: business config name must not be empty')
  }
  if (/\.(ya?ml)$/i.test(trimmed)) {
    return resolve(trimmed)
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)) {
    throw new Error(`graph-agent: invalid business config name "${name}"`)
  }
  const file = join(businessDir, name, 'orchestrator.yaml')
  if (!existsSync(file)) {
    const available = availableBusinesses(businessDir)
    throw new Error(
      `graph-agent: no business config "${name}" under ${businessDir} (available: ${available.join(', ') || 'none'})`,
    )
  }
  return file
}

/** One entry of {@link listBusinesses}. */
export interface BusinessInfo {
  name: string
  file: string
  /** Entry node definition name, when the file parses. */
  entry?: string
  /** Default LLM provider kind, when declared. */
  llm?: string
  /** Parse failure, when the orchestrator file is malformed. */
  error?: string
}

/**
 * List the business configs under one business dir.
 * @param businessDir - defaults to `$GRAPH_AGENT_BUSINESS_DIR` or the package `business/`.
 * @returns one info row per business config (malformed files carry `error`).
 */
export async function listBusinesses(businessDir?: string): Promise<BusinessInfo[]> {
  const dir = businessDir ? resolve(businessDir) : defaultBusinessDir()
  const infos: BusinessInfo[] = []
  for (const name of availableBusinesses(dir)) {
    const file = join(dir, name, 'orchestrator.yaml')
    try {
      const spec = parseOrchestrator(await readFile(file, 'utf8'), file)
      infos.push({ name, file, entry: spec.entry, ...(spec.llm ? { llm: spec.llm } : {}) })
    } catch (error) {
      infos.push({ name, file, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return infos
}

/** The business dir in effect: explicit option, then env, then the package default. */
function defaultBusinessDir(): string {
  const fromEnv = process.env[BUSINESS_DIR_ENV]
  return fromEnv !== undefined && fromEnv !== '' ? resolve(fromEnv) : DEFAULT_BUSINESS_DIR
}

/** Options accepted by {@link Orchestrator.fromBusinessConfig} and {@link Orchestrator.fromFile}. */
export interface OrchestratorOptions {
  /** Folder holding business configs; defaults to `$GRAPH_AGENT_BUSINESS_DIR` or `<package>/business`. */
  businessDir?: string
  /** External folder for per-run log files; created on demand when a run starts. */
  externalLogDir?: string
  /**
   * Root folder for per-node JSON trace dumps: every node invocation lands in
   * `<traceDir>/<runId>/<nodeName>_<timestamp>/` (input / output / context /
   * meta). Created on demand; write failures are contained into the run logs.
   */
  traceDir?: string
  /** LLM provider: a kind string (mock | deepseek | omlx | openai | auto) or a ready instance. */
  llm?: string | LLMProvider
  /** Default model route override. */
  model?: string
  /** Base URL override for the openai kind. */
  baseUrl?: string
  /** API key override for the openai kind. */
  apiKey?: string
}

/** Options accepted by {@link Orchestrator.execute}. */
export interface OrchestratorRunOptions {
  /** Caller cancellation, threaded through nodes. */
  signal?: AbortSignal
  /** Config overrides merged over the orchestrator's graph-level config. */
  config?: Record<string, unknown>
  /** Ready provider instance for this run only (e.g. a scripted MockProvider). */
  provider?: LLMProvider
  /** Synchronous start/end notifications for this run. */
  onTraceEvent?: GraphRunOptions['onTraceEvent']
  /** Extra log sink invoked alongside the captured/external logs. */
  log?: (message: string) => void
}

/** Result of one {@link Orchestrator.execute} run. */
export interface OrchestratorRunResult extends GraphRunResult {
  /** The business config name this orchestrator was loaded for. */
  business: string
  /** The orchestrator file the graph was assembled from. */
  orchestratorFile: string
  /** Per-run log file path, when `externalLogDir` is set and writable. */
  logFile?: string
}

const PROVIDER_KINDS: ReadonlySet<string> = new Set(['mock', 'deepseek', 'omlx', 'openai', 'auto'])

/**
 * A loaded business orchestrator: the programmatic entry business code calls.
 *
 * Lifecycle: `fromBusinessConfig(name)` (or `fromFile`) loads and assembles
 * once — scan, definitions, expansion — then `execute(name, input)` may run
 * the graph any number of times. Failures are values: `execute` resolves with
 * `{ ok: false, error }` rather than throwing for graph-level failures.
 */
export class Orchestrator {
  /** The business config name (or graph name for `fromFile`). */
  readonly name: string
  /** The resolved orchestrator file. */
  readonly file: string
  /** The parsed orchestrator spec. */
  readonly spec: OrchestratorSpec
  /** The assembled, runnable graph. */
  readonly graph: Graph
  /** The registry holding built-ins plus every scanned tool. */
  readonly registry: NodeRegistry
  /** The loaded node definitions, keyed by name. */
  readonly defs: NodeDefinitions
  /** One scan report per configured tools folder. */
  readonly scanReports: ScanReport[]
  private readonly externalLogDir?: string
  private readonly traceDir?: string
  private readonly providerInstance?: LLMProvider
  private readonly providerKind?: string
  private readonly model?: string
  private readonly baseUrl?: string
  private readonly apiKey?: string

  private constructor(name: string, loaded: LoadedOrchestrator, options: OrchestratorOptions) {
    this.name = name
    this.file = loaded.file
    this.spec = loaded.spec
    this.graph = loaded.graph
    this.registry = loaded.registry
    this.defs = loaded.defs
    this.scanReports = loaded.scanReports
    this.externalLogDir = options.externalLogDir ? resolve(options.externalLogDir) : undefined
    this.traceDir = options.traceDir ? resolve(options.traceDir) : undefined
    if (typeof options.llm === 'object' && options.llm !== null) {
      this.providerInstance = options.llm
    } else if (typeof options.llm === 'string') {
      if (!PROVIDER_KINDS.has(options.llm)) {
        throw new Error(
          `graph-agent: unknown LLM provider kind "${options.llm}" (expected mock | deepseek | omlx | openai | auto)`,
        )
      }
      this.providerKind = options.llm
    }
    this.model = options.model
    this.baseUrl = options.baseUrl
    this.apiKey = options.apiKey
  }

  /**
   * Load the business config `<businessDir>/<name>/orchestrator.yaml`.
   * @param name - the business config name (e.g. `loan_approval`).
   * @param options - business dir, external log dir, and LLM route overrides.
   * @returns the loaded orchestrator.
   * @throws Error on an unknown name (listing available ones) or a malformed config.
   */
  static async fromBusinessConfig(
    name: string,
    options: OrchestratorOptions = {},
  ): Promise<Orchestrator> {
    const file = resolveBusinessFile(defaultBusinessDir(), name)
    return new Orchestrator(name, await loadOrchestrator(file), options)
  }

  /**
   * Load any orchestrator file directly, bypassing the business dir layout.
   * @param file - path to an orchestrator YAML.
   * @param options - external log dir, LLM route, and business dir overrides.
   * @returns the loaded orchestrator.
   * @throws Error on a malformed file or unknown references.
   */
  static async fromFile(file: string, options: OrchestratorOptions = {}): Promise<Orchestrator> {
    const loaded = await loadOrchestrator(file)
    const name = loaded.spec.name ?? basename(loaded.file, extname(loaded.file))
    return new Orchestrator(name, loaded, options)
  }

  /**
   * Run the assembled graph once.
   * @param name - must match the business config name this orchestrator was
   *   loaded for (guards against running the wrong graph by accident).
   * @param input - the run payload handed to the graph root (e.g.
   *   `{ data_file, company_index, output_dir }`).
   * @param runOptions - cancellation, config overrides, a ready provider,
   *   and an extra log sink.
   * @returns the graph result plus the business name, orchestrator file,
   *   captured logs, and the external log file path when configured.
   * @throws Error when `name` does not match; graph-level failures resolve
   *   as `{ ok: false, error }` instead of throwing.
   */
  async execute(
    name: string,
    input: unknown,
    runOptions: OrchestratorRunOptions = {},
  ): Promise<OrchestratorRunResult> {
    if (name !== this.name) {
      throw new Error(
        `graph-agent: orchestrator loaded for "${this.name}" cannot execute "${name}"`,
      )
    }
    const runId = randomUUID()
    const logs: string[] = []
    const provider =
      runOptions.provider ??
      this.providerInstance ??
      createLLMProvider((this.providerKind ?? this.spec.llm ?? 'auto') as ProviderKind, {
        ...(this.model ? { model: this.model } : {}),
        ...(this.baseUrl ? { baseUrl: this.baseUrl } : {}),
        ...(this.apiKey ? { apiKey: this.apiKey } : {}),
      })

    // External per-run log file: incremental appends, contained failures —
    // an unwritable log dir must never sink a run that otherwise works.
    let logFile: string | undefined
    let tail: Promise<void> = Promise.resolve()
    const append = (line: string): void => {
      if (logFile === undefined) return
      tail = tail.then(() => appendFile(logFile as string, line)).catch(() => undefined)
    }
    const sink = (message: string): void => {
      const line = `[${new Date().toISOString()}] ${message}`
      logs.push(line)
      append(`${line}\n`)
      runOptions.log?.(message)
    }
    if (this.externalLogDir !== undefined) {
      try {
        await mkdir(this.externalLogDir, { recursive: true })
        logFile = join(this.externalLogDir, `${this.name}-${runId}.log`)
        await writeFile(
          logFile,
          [
            '# graph-agent business run',
            `# business: ${this.name}`,
            `# runId: ${runId}`,
            `# orchestrator: ${this.file}`,
            `# started: ${new Date().toISOString()}`,
            '',
          ].join('\n'),
        )
      } catch (error) {
        logFile = undefined
        logs.push(
          `external-log: could not write log file under ${this.externalLogDir}: ${String(error)}`,
        )
      }
    }

    let result: GraphRunResult
    let status: string
    try {
      result = await this.graph.run(input, {
        llm: provider,
        tools: this.registry,
        runId,
        signal: runOptions.signal,
        onTraceEvent: runOptions.onTraceEvent,
        config: runOptions.config,
        traceDir: this.traceDir,
        log: sink,
      })
      if (result.traceDir) append(`# trace: ${result.traceDir}\n`)
      status = result.ok ? 'ok' : `failed: ${result.error ?? 'unknown'}`
    } catch (error) {
      status = runOptions.signal?.aborted ? 'aborted' : `failed: ${String(error)}`
      throw error
    } finally {
      append(`# finished: ${new Date().toISOString()}\n# status: ${status!}\n`)
      await tail
    }

    return {
      ...result,
      logs,
      business: this.name,
      orchestratorFile: this.file,
      ...(logFile !== undefined ? { logFile } : {}),
    }
  }
}