import { describe, expect, it } from 'vitest'
import {
  FALLBACK_CONTEXT_WINDOW,
  computeTaskMetrics,
  formatAgentTag,
  formatPercent,
  formatTokens,
  isTaskRunning,
  latestTaskOfThread,
  lookupModelContextWindow,
  resolveAgentModelInfo
} from '@/lib/terminalMetrics'
import { makeExtension, makeTask } from '@/test/helpers'
import type { AgentConfigOption, AgentTask } from '@/types/api'

describe('terminal metrics helpers', () => {
  it('looks up model context windows with fallbacks', () => {
    expect(lookupModelContextWindow('gpt-4o')).toBe(128000)
    expect(lookupModelContextWindow('anthropic/claude-sonnet')).toBe(200000)
    expect(lookupModelContextWindow('deepseek-chat')).toBe(65536)
    expect(lookupModelContextWindow('my-1m-model')).toBe(1000000)
    expect(lookupModelContextWindow('unknown-model')).toBeNull()
    expect(lookupModelContextWindow(undefined)).toBeNull()
  })

  it('formats agent tags, token counts and percentages', () => {
    expect(formatAgentTag('@cursor', 'claude', 'high')).toBe('@cursor(claude · high)')
    expect(formatAgentTag('mock', '', '')).toBe('@mock')
    expect(formatTokens(999)).toBe('999')
    expect(formatTokens(1000)).toBe('1.00k')
    expect(formatTokens(10000)).toBe('10.0k')
    expect(formatTokens(100000)).toBe('100k')
    expect(formatTokens(1000000)).toBe('1.00M')
    expect(formatPercent(0)).toBe('0%')
    expect(formatPercent(0.055)).toBe('5.5%')
    expect(formatPercent(0.5)).toBe('50%')
    expect(formatPercent(2)).toBe('100%')
    expect(formatPercent(-1)).toBe('0%')
  })

  it('resolves model and effort info from config options', () => {
    const ext = makeExtension({
      configValues: { model: 'opencode-go/glm-5', effort: 'high' }
    })
    const options: AgentConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        options: [{ value: 'other/model', name: 'Other' }]
      },
      {
        id: 'effort',
        name: 'Reasoning effort',
        type: 'select',
        options: [{ value: 'high', name: 'High reasoning effort' }]
      }
    ]
    expect(resolveAgentModelInfo(ext, options)).toEqual({
      modelRaw: 'opencode-go/glm-5',
      modelLabel: 'glm-5',
      effortRaw: 'high',
      effortLabel: 'high'
    })
    const fallback = resolveAgentModelInfo(undefined, [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        options: [{ value: 'openai/gpt-4o', name: 'GPT-4o' }]
      }
    ])
    expect(fallback.modelRaw).toBe('openai/gpt-4o')
    expect(fallback.modelLabel).toBe('gpt-4o')
    expect(fallback.effortLabel).toBe('')
  })

  it('computes context, output and speed metrics from ACP usage', () => {
    const createdAt = '2026-01-01T00:00:00.000Z'
    const task = makeTask({
      id: 'm1',
      threadId: 'thread-m',
      status: 'running',
      createdAt,
      updatedAt: createdAt,
      durationMs: 0,
      outputText: 'abcd',
      thoughtText: '你好',
      configValues: { model: 'gpt-4o' },
      usage: { used: 5000, size: 10000, cost: { amount: 0.12, currency: 'USD' } }
    })
    const now = Date.parse(createdAt) + 2000
    const metrics = computeTaskMetrics(task, '', now)
    expect(metrics).not.toBeNull()
    expect(metrics?.contextUsed).toBe(5000)
    expect(metrics?.contextEstimated).toBe(false)
    expect(metrics?.contextWindow).toBe(10000)
    expect(metrics?.windowSource).toBe('reported')
    expect(metrics?.contextRatio).toBe(0.5)
    expect(metrics?.outputTokens).toBe(3)
    expect(metrics?.durationMs).toBe(2000)
    expect(metrics?.speedTokensPerSec).toBe(1.5)
    expect(metrics?.running).toBe(true)
    expect(metrics?.costAmount).toBe(0.12)
    expect(metrics?.costCurrency).toBe('USD')
  })

  it('falls back to estimates and model/fallback windows without ACP usage', () => {
    const known = makeTask({
      prompt: 'abcd',
      outputText: '',
      thoughtText: '',
      configValues: { model: 'gpt-4o' }
    })
    const knownMetrics = computeTaskMetrics(known, '')
    expect(knownMetrics?.contextEstimated).toBe(true)
    expect(knownMetrics?.contextUsed).toBe(1)
    expect(knownMetrics?.contextWindow).toBe(128000)
    expect(knownMetrics?.windowSource).toBe('model')
    const unknown = makeTask({
      prompt: 'abcd',
      outputText: '',
      thoughtText: '',
      configValues: { model: 'mystery-model' }
    })
    const unknownMetrics = computeTaskMetrics(unknown, '')
    expect(unknownMetrics?.contextWindow).toBe(FALLBACK_CONTEXT_WINDOW)
    expect(unknownMetrics?.windowSource).toBe('fallback')
    expect(computeTaskMetrics(null, '')).toBeNull()
  })

  it('recognizes running statuses and latest thread task', () => {
    for (const status of ['queued', 'starting', 'running', 'waiting_permission'] as const) {
      expect(isTaskRunning(makeTask({ status }))).toBe(true)
    }
    expect(isTaskRunning(makeTask({ status: 'completed' }))).toBe(false)
    const tasks: AgentTask[] = [
      makeTask({ id: 'a', threadId: 'th', updatedAt: '2026-01-01T00:00:01.000Z' }),
      makeTask({ id: 'b', threadId: 'th', updatedAt: '2026-01-01T00:00:03.000Z' }),
      makeTask({ id: 'c', threadId: 'other', updatedAt: '2026-01-01T00:00:05.000Z' })
    ]
    expect(latestTaskOfThread(tasks, tasks[0])?.id).toBe('b')
    expect(latestTaskOfThread(tasks, undefined)).toBeUndefined()
  })
})
