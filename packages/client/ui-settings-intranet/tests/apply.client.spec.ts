// @vitest-environment jsdom
/** The shipped Web composition exposes one diagnostics section without making a report request. */

import { expect } from 'vitest'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { IntranetSection } from '../src/client/IntranetSection.tsx'

const it = createClientTest({ roster: webApp })
const SELF = '@deepseek-ai/dsh-client-ui-settings-intranet'

it('registers, reloads and unloads the diagnostics page in the real Web roster', async ({ mock, start }) => {
  const client = await start()
  const entries = () => client.ctx.slots.entries('settings.section').filter(entry => entry.options.id === 'intranet')
  expect(entries()).toHaveLength(1)
  expect(entries()[0]?.component).toBe(IntranetSection)
  expect(resolveSlotLabel(entries()[0]?.options.label)).toMatch(/Intranet diagnostics|内网诊断/)
  expect(mock.remote.intranetDiagnostics.report).not.toHaveBeenCalled()
  await client.reload(SELF)
  expect(entries()).toHaveLength(1)
  expect(mock.remote.intranetDiagnostics.report).not.toHaveBeenCalled()
  await client.unload(SELF)
  expect(entries()).toEqual([])
}, 60_000)
