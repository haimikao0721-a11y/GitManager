import { describe, expect, it } from 'vitest'
import {
  extractFusionMentions,
  isMentionOnlyFusionGoal,
  mergeFusionMentions,
  planFusion,
  resolveFusionWorkers,
  stripFusionMentions
} from '@/lib/agentFusion'
import type { AgentExtension } from '@/types/api'

function extension(alias: string, enabled = true): AgentExtension {
  return {
    id: alias,
    alias,
    name: alias,
    protocol: 'acp',
    command: 'agent',
    acpArgs: [],
    installCommand: '',
    loginCommand: '',
    versionArgs: '',
    description: '',
    enabled,
    acpConfigured: true,
    autoListen: false,
    permissionMode: 'ask',
    builtin: false,
    allowAutoTest: false,
    configValues: {}
  }
}

describe('fusion goal validation', () => {
  it('rejects goals that only mention worker aliases', () => {
    expect(isMentionOnlyFusionGoal('@cursor')).toBe(true)
    expect(isMentionOnlyFusionGoal('  @cursor, @opencode  ')).toBe(true)
    expect(isMentionOnlyFusionGoal('@cursor:')).toBe(true)
  })

  it('accepts goals with a concrete task even when workers are mentioned', () => {
    expect(isMentionOnlyFusionGoal('@cursor fix the login tests')).toBe(false)
    expect(isMentionOnlyFusionGoal('修复 @cursor 的登录测试')).toBe(false)
    expect(isMentionOnlyFusionGoal('')).toBe(false)
    expect(isMentionOnlyFusionGoal('fix the login tests')).toBe(false)
  })

  it('strips mentions and punctuation for the task remainder', () => {
    expect(stripFusionMentions('@cursor fix the tests')).toBe('fix the tests')
    expect(stripFusionMentions('@cursor, @opencode')).toBe('')
  })

  it('returns a goal_required error from planFusion instead of dispatching', () => {
    const planned = planFusion({
      level: 'standard',
      extensions: [extension('opencode'), extension('cursor')],
      models: {},
      goal: '@cursor'
    })
    expect('error' in planned).toBe(true)
    if ('error' in planned) expect(planned.error).toBe('goal_required')
  })

  it('preselects workers from mention-only input for the next goal', () => {
    expect(extractFusionMentions('@Cursor @codex fix @cursor')).toEqual(['cursor', 'codex'])
    expect(mergeFusionMentions(['cursor'], 'fix the tests')).toBe('@cursor fix the tests')
    expect(mergeFusionMentions(['cursor'], '@cursor fix the tests')).toBe('@cursor fix the tests')
    expect(mergeFusionMentions(['cursor', 'codex'], 'fix @base')).toBe(
      '@cursor @codex fix @base'
    )
    expect(mergeFusionMentions([], 'fix the tests')).toBe('fix the tests')
  })

  it('uses preselected mentions to narrow the planned workers', () => {
    const planned = planFusion({
      level: 'standard',
      extensions: [extension('opencode'), extension('cursor'), extension('codex')],
      models: {},
      goal: mergeFusionMentions(['cursor'], 'fix the tests')
    })
    expect('plan' in planned).toBe(true)
    if ('plan' in planned) {
      expect(planned.plan.workers.map((worker) => worker.alias)).toEqual(['cursor'])
    }
  })
})

describe('fusion worker resolution', () => {
  it('uses mentioned aliases to narrow workers and keeps explicit exclusions', () => {
    const extensions = [
      extension('opencode'),
      extension('cursor'),
      extension('codex'),
      extension('disabled', false)
    ]
    expect(
      resolveFusionWorkers({
        goal: '@cursor fix the tests',
        extensions,
        brainAlias: 'opencode'
      })
    ).toEqual({ workers: ['cursor'], fromGoal: true })
    expect(
      resolveFusionWorkers({
        goal: '不要用 @cursor 修复测试',
        extensions,
        brainAlias: 'opencode'
      })
    ).toEqual({ workers: ['codex'], fromGoal: true })
  })
})
