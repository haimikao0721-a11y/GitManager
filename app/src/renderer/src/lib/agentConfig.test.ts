import { describe, expect, it } from 'vitest'
import {
  authMethodId,
  buildTaskConfig,
  configOptionValue,
  findConfigOption,
  findConfigOptionById,
  flattenOptionValues,
  formatModelLabel,
  isAgentAuthMethod,
  isTerminalAuthMethod,
  selectableConfigOptions,
  terminalAuthCommand
} from '@/lib/agentConfig'
import { tStatic } from '@/lib/i18n'
import { makeExtension } from '@/test/helpers'
import type { AgentAuthMethod, AgentConfigOption } from '@/types/api'

function option(overrides: Partial<AgentConfigOption>): AgentConfigOption {
  return {
    id: 'model',
    name: 'Model',
    type: 'select',
    ...overrides
  }
}

describe('agent config options', () => {
  it('classifies auth methods and builds terminal login commands', () => {
    const terminalMeta: AgentAuthMethod = {
      id: 'terms',
      _meta: { 'terminal-auth': { command: 'opencode', args: ['auth', 'login'] } }
    }
    expect(authMethodId(terminalMeta)).toBe('terms')
    expect(isTerminalAuthMethod(terminalMeta)).toBe(true)
    expect(isAgentAuthMethod(terminalMeta)).toBe(false)
    expect(isTerminalAuthMethod({ id: 'agent', type: 'agent' })).toBe(false)
    expect(isAgentAuthMethod({ id: 'agent', type: 'agent' })).toBe(true)
    expect(
      terminalAuthCommand({ command: 'cursor', acpArgs: ['acp'], loginCommand: 'cursor login' }, [
        terminalMeta
      ])
    ).toBe('opencode auth login')
    expect(
      terminalAuthCommand(
        { command: 'cursor', acpArgs: ['acp', '--x'], loginCommand: 'cursor login' },
        [{ id: 'login', type: 'terminal', args: ['with space'] }]
      )
    ).toBe('cursor acp --x "with space"')
    expect(
      terminalAuthCommand({ command: 'cursor', acpArgs: [], loginCommand: 'cursor login' }, [])
    ).toBe('cursor login')
  })

  it('flattens nested select options with inherited groups and source labels', () => {
    const values = flattenOptionValues([
      {
        value: 'parent',
        name: 'Parent',
        group: 'Provider',
        options: [
          {
            value: 'opencode-go/free-model',
            name: 'Free model'
          },
          {
            value: 'provider/child',
            name: 'Child'
          }
        ]
      },
      {
        value: 'opencode/custom',
        name: 'Custom'
      },
      {
        value: '',
        name: 'Empty'
      }
    ])
    expect(values.map((item) => item.value)).toEqual([
      'opencode-go/free-model',
      'provider/child',
      'opencode/custom'
    ])
    expect(values[0].group).toBe('Provider')
    expect(values[0].tag).toBe(tStatic('modelSourceGoPlan'))
    expect(values[2].group).toBe(tStatic('modelGroupOpenCodeZen'))
    expect(values[2].tag).toBe(tStatic('modelSourceZenApi'))
  })

  it('finds options by id/category and selects only usable selects', () => {
    const options: AgentConfigOption[] = [
      option({ id: 'model', category: 'model' }),
      option({ id: 'effort', category: 'thinking', options: [{ value: 'high', name: 'High' }] }),
      option({ id: 'empty', type: 'select', options: [] }),
      option({ id: 'toggle', type: 'boolean' })
    ]
    expect(findConfigOption(options, 'model')?.id).toBe('model')
    expect(findConfigOption(options, 'thinking')?.id).toBe('effort')
    expect(findConfigOptionById(options, 'toggle')?.type).toBe('boolean')
    expect(selectableConfigOptions(options).map((item) => item.id)).toEqual(['effort'])
  })

  it('resolves config values and merges task overrides', () => {
    const ext = makeExtension({
      configValues: { model: 'opencode-go/glm-5' }
    })
    const modelOption = option({
      id: 'model',
      currentValue: 'current/model',
      options: [{ value: 'first/model', name: 'First' }]
    })
    expect(configOptionValue(ext, modelOption)).toBe('opencode-go/glm-5')
    expect(configOptionValue(undefined, modelOption)).toBe('current/model')
    expect(
      configOptionValue(
        undefined,
        option({ id: 'x', options: [{ value: 'first/model', name: 'First' }] })
      )
    ).toBe('first/model')

    const options: AgentConfigOption[] = [
      option({ id: 'model', options: [{ value: 'first/model', name: 'First' }] }),
      option({ id: 'effort', options: [{ value: 'high', name: 'High' }] })
    ]
    expect(buildTaskConfig(ext, options, { effort: 'high', model: '' })).toEqual({
      model: 'opencode-go/glm-5',
      effort: 'high'
    })
  })

  it('formats plain and structured model labels', () => {
    expect(formatModelLabel('')).toBe('')
    expect(formatModelLabel('anthropic/claude-sonnet')).toBe('claude-sonnet')
    expect(formatModelLabel('C:\\models\\deepseek-chat')).toBe('deepseek-chat')
    expect(formatModelLabel('["opencode/glm-5","glm-5"]')).toBe('glm-5')
    expect(formatModelLabel('{"a":{"b":"nested/model"}}')).toBe('nested/model')
  })
})
