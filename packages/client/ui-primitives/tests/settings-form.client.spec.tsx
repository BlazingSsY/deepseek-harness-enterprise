// @vitest-environment jsdom
/** The settings form frame: what it says in each state, and that leaving it discards. */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsValueField } from '../src/client/settings-form/fields.tsx'
import { SettingsForm } from '../src/client/settings-form/SettingsForm.tsx'
import {
  SettingsFormModel, settingsNumberField,
  type SettingsFormScope, type SettingsFormScopeSnapshot, type SettingsFormShell,
} from '../src/client/settings-form/form-model.ts'

afterEach(cleanup)

const labels = {
  unavailable: 'Not loaded.',
  readOnly: 'Read-only.',
  saveFailed: 'Not accepted.',
  policyLocked: 'Configured by administrator; this setting cannot be modified.',
  save: 'Save',
  saving: 'Saving…',
}

const fieldLabels = {
  overriddenLabel: 'Overridden',
  resetLabel: 'Reset to default',
  invalidLabel: 'Enter a number.',
  lockedLabel: 'Configured by administrator',
}

const settled: SettingsFormShell = { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false }

function renderForm(state: Partial<SettingsFormShell> = {}) {
  const onSave = vi.fn()
  const onDiscard = vi.fn()
  render(
    <SettingsForm labels={labels} state={{ ...settled, ...state }} onSave={onSave} onDiscard={onDiscard}>
      <input aria-label="Field" />
    </SettingsForm>,
  )
  return { onSave, onDiscard }
}

it('says the namespace is not served in place of the controls', () => {
  renderForm({ available: false })

  expect(screen.getByRole('status').textContent).toBe(labels.unavailable)
  expect(screen.queryByLabelText('Field')).toBeNull()
})

it('keeps the save inert until something is staged, then saves on click', () => {
  const { onSave } = renderForm()
  expect(screen.getByRole('button', { name: labels.save })).toHaveProperty('disabled', true)
  cleanup()

  const dirty = renderForm({ dirty: true })
  fireEvent.click(screen.getByRole('button', { name: labels.save }))
  expect(dirty.onSave).toHaveBeenCalledOnce()
  expect(onSave).not.toHaveBeenCalled()
})

it('blocks the save while a draft is invalid or one is in flight, and reports a refused save', () => {
  renderForm({ dirty: true, invalid: true })
  expect(screen.getByRole('button', { name: labels.save })).toHaveProperty('disabled', true)
  cleanup()

  renderForm({ dirty: true, saving: true })
  expect(screen.getByRole('button', { name: labels.saving })).toHaveProperty('disabled', true)
  cleanup()

  renderForm({ dirty: true, failed: true })
  expect(screen.getByRole('status').textContent).toBe(labels.saveFailed)
})

it('says the document is read-only over the controls', () => {
  renderForm({ writable: false })

  expect(screen.getByRole('status').textContent).toBe(labels.readOnly)
  expect(screen.getByLabelText('Field')).toBeTruthy()
})

it('discards when it leaves the page, calling the latest discard it was given', () => {
  const first = vi.fn()
  const second = vi.fn()
  const { rerender, unmount } = render(
    <SettingsForm labels={labels} state={settled} onSave={vi.fn()} onDiscard={first}><span /></SettingsForm>,
  )
  rerender(<SettingsForm labels={labels} state={settled} onSave={vi.fn()} onDiscard={second}><span /></SettingsForm>)

  unmount()

  expect(first).not.toHaveBeenCalled()
  expect(second).toHaveBeenCalledOnce()
})

it('falls back to policyLockedMessage or saveFailed when policyLocked is true without labels.policyLocked', () => {
  const { policyLocked: _omitted, ...minimalLabels } = labels
  render(
    <SettingsForm
      labels={minimalLabels}
      state={{ ...settled, dirty: true, failed: true, policyLocked: true, policyLockedMessage: 'Custom policy error' }}
      onSave={vi.fn()}
      onDiscard={vi.fn()}
    >
      <span />
    </SettingsForm>,
  )
  expect(screen.getByRole('status').textContent).toBe('Custom policy error')
  cleanup()

  render(
    <SettingsForm
      labels={minimalLabels}
      state={{ ...settled, dirty: true, failed: true, policyLocked: true }}
      onSave={vi.fn()}
      onDiscard={vi.fn()}
    >
      <span />
    </SettingsForm>,
  )
  expect(screen.getByRole('status').textContent).toBe(minimalLabels.saveFailed)
})

describe('SettingsForm policy locking (client-ui-T6 to T10)', () => {
  function createHarness(initial: Partial<SettingsFormScopeSnapshot<{ timeoutMs: number; maxOutputBytes: number }>> = {}) {
    let snapshot: SettingsFormScopeSnapshot<{ timeoutMs: number; maxOutputBytes: number }> = {
      status: 'ready',
      value: { timeoutMs: 60_000, maxOutputBytes: 64_000 },
      base: { timeoutMs: 60_000, maxOutputBytes: 64_000 },
      user: {},
      writable: true,
      revision: 1,
      ...initial,
    }
    const listeners = new Set<() => void>()
    const mutate = vi.fn<SettingsFormScope<{ timeoutMs: number; maxOutputBytes: number }>['mutate']>(async (ops) => {
      const nextValue = { ...(snapshot.value ?? { timeoutMs: 60_000, maxOutputBytes: 64_000 }) }
      const nextUser = { ...(snapshot.user as Record<string, unknown> | undefined) }
      for (const op of ops) {
        const key = op.path[0] as 'timeoutMs' | 'maxOutputBytes'
        if (op.op === 'set') {
          nextValue[key] = op.value as number
          nextUser[key] = op.value
        } else {
          Reflect.deleteProperty(nextUser, key)
          nextValue[key] = (snapshot.base as Record<string, number>)[key]!
        }
      }
      snapshot = { ...snapshot, value: nextValue, user: nextUser, revision: (snapshot.revision ?? 0) + 1 }
      for (const listener of [...listeners]) listener()
      return true
    })
    const scope: SettingsFormScope<{ timeoutMs: number; maxOutputBytes: number }> = {
      getSnapshot: () => snapshot,
      subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      mutate,
    }
    const model = new SettingsFormModel(scope, [settingsNumberField('timeoutMs'), settingsNumberField('maxOutputBytes')])
    const store = model.bind(() => ({
      ...model.shell(),
      timeoutMs: model.field('timeoutMs'),
      maxOutputBytes: model.field('maxOutputBytes'),
    }))
    const actions = model.actions()
    function Harness() {
      const state = useSyncExternalStore(
        (callback: () => void) => store.subscribe(callback),
        () => store.getSnapshot(),
        () => store.getSnapshot(),
      )
      return (
        <SettingsForm labels={labels} state={state} onSave={actions.save} onDiscard={actions.discard}>
          <SettingsValueField
            id="timeout"
            label="Command timeout"
            hint="Timeout hint"
            {...fieldLabels}
            numeric
            disabled={!state.writable}
            {...state.timeoutMs}
            onEdit={(text) => { actions.edit('timeoutMs', text) }}
            onReset={() => { actions.resetField('timeoutMs') }}
          />
          <SettingsValueField
            id="output"
            label="Output cap"
            hint="Output hint"
            {...fieldLabels}
            numeric
            disabled={!state.writable}
            {...state.maxOutputBytes}
            onEdit={(text) => { actions.edit('maxOutputBytes', text) }}
            onReset={() => { actions.resetField('maxOutputBytes') }}
          />
        </SettingsForm>
      )
    }
    const view = render(<Harness />)
    const publish = (next: Partial<SettingsFormScopeSnapshot<{ timeoutMs: number; maxOutputBytes: number }>>) => {
      act(() => {
        snapshot = { ...snapshot, ...next }
        for (const listener of [...listeners]) listener()
      })
    }
    return { view, mutate, publish, model, actions }
  }

  it('renders locked field read-only with AdminLockedBadge while leaving unlocked fields editable (client-ui-T6)', () => {
    createHarness({
      user: { timeoutMs: 60_000 },
      lockedFields: { timeoutMs: { value: 60_000, source: 'override' } },
    })

    const timeoutInput = screen.getByLabelText('Command timeout') as HTMLInputElement
    const outputInput = screen.getByLabelText('Output cap') as HTMLInputElement
    expect(timeoutInput.disabled).toBe(true)
    expect(timeoutInput.readOnly).toBe(true)
    expect(outputInput.disabled).toBe(false)
    expect(screen.getAllByText(fieldLabels.lockedLabel)).toHaveLength(1)
    expect(screen.queryByRole('button', { name: fieldLabels.resetLabel })).toBeNull()
  })

  it('disables all fields and save button when the entire section is policy-locked (client-ui-T7)', () => {
    const { mutate, actions } = createHarness({
      lockedFields: {
        timeoutMs: { value: 60_000, source: 'embedded' },
        maxOutputBytes: { value: 64_000, source: 'embedded' },
      },
    })

    expect(screen.getByLabelText('Command timeout').hasAttribute('disabled')).toBe(true)
    expect(screen.getByLabelText('Output cap').hasAttribute('disabled')).toBe(true)
    expect(screen.getAllByText(fieldLabels.lockedLabel)).toHaveLength(2)
    const saveButton = screen.getByRole('button', { name: labels.save }) as HTMLButtonElement
    expect(saveButton.disabled).toBe(true)
    fireEvent.click(saveButton)
    actions.save()
    expect(mutate).not.toHaveBeenCalled()
  })

  it('shows policyLocked error and reverts control value when save is refused by policy (client-ui-T8)', async () => {
    const { mutate, publish } = createHarness()
    mutate.mockImplementationOnce(async () => {
      publish({
        value: { timeoutMs: 30_000, maxOutputBytes: 64_000 },
        revision: 2,
        lockedFields: { timeoutMs: { value: 30_000, source: 'override' } },
        policyLockedError: labels.policyLocked,
      })
      return false
    })

    const timeoutInput = screen.getByLabelText('Command timeout') as HTMLInputElement
    fireEvent.change(timeoutInput, { target: { value: '9000' } })
    expect(timeoutInput.value).toBe('9000')
    fireEvent.click(screen.getByRole('button', { name: labels.save }))

    await vi.waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe(labels.policyLocked)
    })
    expect(timeoutInput.value).toBe('30000')
    expect(timeoutInput.disabled).toBe(true)
    expect(screen.getByText(fieldLabels.lockedLabel)).toBeTruthy()
  })

  it('sends no write requests when clicking a locked control repeatedly (client-ui-T9)', () => {
    const { mutate } = createHarness({
      lockedFields: { timeoutMs: { value: 60_000, source: 'override' } },
    })

    const timeoutInput = screen.getByLabelText('Command timeout') as HTMLInputElement
    for (let i = 0; i < 3; i += 1) {
      fireEvent.click(timeoutInput)
      fireEvent.change(timeoutInput, { target: { value: String(1000 * (i + 1)) } })
    }
    expect(timeoutInput.value).toBe('60000')
    expect(screen.getByRole('button', { name: labels.save }).hasAttribute('disabled')).toBe(true)
    expect(mutate).not.toHaveBeenCalled()
  })

  it('updates lock state on document refresh while preserving edits on unlocked fields (client-ui-T10)', async () => {
    const { mutate, publish } = createHarness()
    const timeoutInput = screen.getByLabelText('Command timeout') as HTMLInputElement
    const outputInput = screen.getByLabelText('Output cap') as HTMLInputElement

    fireEvent.change(outputInput, { target: { value: '1024' } })
    expect(outputInput.value).toBe('1024')

    publish({
      value: { timeoutMs: 30_000, maxOutputBytes: 64_000 },
      revision: 2,
      lockedFields: { timeoutMs: { value: 30_000, source: 'override' } },
    })

    expect(timeoutInput.value).toBe('30000')
    expect(timeoutInput.disabled).toBe(true)
    expect(outputInput.value).toBe('1024')
    expect(outputInput.disabled).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: labels.save }))
    await vi.waitFor(() => {
      expect(mutate).toHaveBeenCalledWith([{ op: 'set', path: ['maxOutputBytes'], value: 1024 }], 1)
    })
  })
})
