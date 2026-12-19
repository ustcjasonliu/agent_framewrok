/**
 * A deliberately tiny, eval-free condition language for SwitchNode branches.
 * Supported forms:
 *
 * - `path` — resolve a dot path and test truthiness.
 * - `path == value` / `path != value` — compare against a JSON literal
 *   (`true`, `false`, `null`, number, `"string"`).
 *
 * Paths resolve against `{ state, input }`: the first segment may be
 * `state` or `input` explicitly, otherwise it resolves inside `state`.
 * Anything more expressive belongs in a ReactNode (ask the model) or a
 * dedicated tool, not in this language.
 *
 * @module graph-agent/core/expr
 */

/** The scope a condition resolves against. */
export interface ConditionScope {
  state: Record<string, unknown>
  input: unknown
}

/** Outcome of one condition evaluation. */
export interface ConditionResult {
  matched: boolean
  /** Why the condition did not match, when it did not (diagnostics). */
  reason?: string
}

/**
 * Resolve a dot path. The leading `state.` / `input.` segment selects the
 * root; a bare path resolves inside `state`.
 * @param path - dot-separated path, e.g. `planner.value` or `input.text`.
 * @param scope - the run scope to resolve against.
 * @returns the resolved value, or undefined when any segment is missing.
 */
export function resolvePath(path: string, scope: ConditionScope): unknown {
  const segments = path.split('.').filter((s) => s.length > 0)
  if (segments.length === 0) return undefined
  let current: unknown
  if (segments[0] === 'state') {
    current = scope.state
    segments.shift()
  } else if (segments[0] === 'input') {
    current = scope.input
    segments.shift()
  } else {
    current = scope.state
  }
  for (const segment of segments) {
    if (current === null || current === undefined) return undefined
    if (typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

/**
 * Parse and evaluate one condition.
 * @param when - the condition source text from the YAML branch.
 * @param scope - the run scope to resolve against.
 * @returns matched plus a diagnostic reason when unmatched.
 * @throws Error on a malformed comparison (no operand resolvable as JSON).
 */
export function evaluateCondition(when: string, scope: ConditionScope): ConditionResult {
  const trimmed = when.trim()
  const operator = trimmed.includes('!=') ? '!=' : trimmed.includes('==') ? '==' : null
  if (operator === null) {
    const value = resolvePath(trimmed, scope)
    return value
      ? { matched: true }
      : { matched: false, reason: `path "${trimmed}" is empty or falsy` }
  }
  const [rawLeft, rawRight] = trimmed.split(operator).map((part) => part.trim())
  if (!rawLeft || !rawRight) {
    throw new Error(`graph-agent: malformed condition "${when}"`)
  }
  const left = resolvePath(rawLeft, scope)
  let right: unknown
  try {
    right = JSON.parse(rawRight)
  } catch {
    // Not JSON: compare against the raw string literal instead.
    right = rawRight.replace(/^['"]|['"]$/g, '')
  }
  const equal = left === right
  const matched = operator === '==' ? equal : !equal
  return matched
    ? { matched: true }
    : { matched: false, reason: `"${rawLeft}" (${JSON.stringify(left)}) ${operator} ${JSON.stringify(right)} is false` }
}