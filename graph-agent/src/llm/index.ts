/**
 * Provider factory and presets. Selection order for `auto`:
 * `LLM_PROVIDER` env → `deepseek` when DEEPSEEK_API_KEY is set → `omlx` when
 * the local oMLX settings file exists → `mock` otherwise (offline-safe).
 *
 * @module graph-agent/llm
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MockProvider } from './mock.ts'
import { OpenAICompatibleProvider } from './openai.ts'
import type { LLMProvider } from './provider.ts'

/** Known provider kinds selectable by name, plus the `auto` default. */
export type ProviderKind = 'mock' | 'deepseek' | 'omlx' | 'openai' | 'auto'

/** Options accepted by {@link createLLMProvider}. */
export interface CreateProviderOptions {
  apiKey?: string
  baseUrl?: string
  model?: string
}

/** The DeepSeek API preset. */
const DEEPSEEK_PRESET = {
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
}

/** The local oMLX preset (OpenAI-compatible server on port 8000). */
const OMLX_PRESET = {
  baseUrl: 'http://127.0.0.1:8000/v1',
  model: 'Qwen4-35B-A3B-oQ4e-mtp',
}

/**
 * Read the oMLX API key from its local settings file, when present.
 * @returns the key, or undefined when oMLX is not configured locally.
 */
export function readOmlxApiKey(): string | undefined {
  const file = join(homedir(), '.omlx', 'settings.json')
  try {
    if (!existsSync(file)) return undefined
    const settings = JSON.parse(readFileSync(file, 'utf8')) as {
      auth?: { api_key?: string }
    }
    const key = settings.auth?.api_key
    return typeof key === 'string' && key !== '' ? key : undefined
  } catch {
    return undefined
  }
}

/**
 * Build one provider by kind.
 * @param kind - `mock`, `deepseek`, `omlx`, or `openai` (fully explicit via options/env).
 * @param options - per-instance overrides for baseUrl/apiKey/model.
 * @returns the provider instance.
 * @throws Error on an unknown kind.
 */
export function createLLMProvider(kind: ProviderKind = 'auto', options: CreateProviderOptions = {}): LLMProvider {
  if (kind === 'mock') return new MockProvider()
  if (kind === 'deepseek') {
    return new OpenAICompatibleProvider({
      name: 'deepseek',
      baseUrl: options.baseUrl ?? DEEPSEEK_PRESET.baseUrl,
      apiKey: options.apiKey,
      model: options.model ?? DEEPSEEK_PRESET.model,
    })
  }
  if (kind === 'omlx') {
    return new OpenAICompatibleProvider({
      name: 'omlx',
      baseUrl: options.baseUrl ?? OMLX_PRESET.baseUrl,
      apiKey: options.apiKey ?? readOmlxApiKey() ?? 'not-needed',
      model: options.model ?? OMLX_PRESET.model,
    })
  }
  if (kind === 'openai') {
    return new OpenAICompatibleProvider({
      name: 'openai',
      ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      ...(options.model ? { model: options.model } : {}),
    })
  }
  if (kind === 'auto') {
    const env = process.env.LLM_PROVIDER
    if (env === 'mock' || env === 'deepseek' || env === 'omlx' || env === 'openai') {
      return createLLMProvider(env, options)
    }
    if (process.env.DEEPSEEK_API_KEY) return createLLMProvider('deepseek', options)
    if (readOmlxApiKey() !== undefined) return createLLMProvider('omlx', options)
    return new MockProvider()
  }
  throw new Error(`graph-agent: unknown LLM provider kind "${kind}"`)
}

export { MockProvider, defaultMockScript } from './mock.ts'
export type { MockOptions } from './mock.ts'
export { OpenAICompatibleProvider } from './openai.ts'
export type { OpenAICompatibleOptions } from './openai.ts'
export type {
  CompleteOptions,
  LLMMessage,
  LLMProvider,
  LLMResponse,
  LLMRole,
  LLMToolCall,
  LLMToolSpec,
  LLMUsage,
} from './provider.ts'