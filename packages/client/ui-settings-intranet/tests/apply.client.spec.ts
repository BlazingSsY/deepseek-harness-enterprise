// @vitest-environment jsdom
/** The shipped Web composition hides the intranet diagnostics section without making a report request. */

import { expect } from 'vitest'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { inject } from '../src/client/index.ts'

const it = createClientTest({ roster: webApp })
const SELF = '@deepseek-ai/dsh-client-ui-settings-intranet'

it('declares only the locale service and registers dictionaries without exposing a diagnostics settings section', async ({ mock, start }) => {
  expect(inject).toEqual(['locale'])
  const client = await start()
  const entries = () => client.ctx.slots.entries('settings.section').filter(entry => entry.options.id === 'intranet')
  expect(entries()).toEqual([])
  expect(client.ctx.locale.bind('settings.intranet')('title')).toMatch(/Intranet diagnostics|内网诊断/)
  expect(mock.remote.intranetDiagnostics.report).not.toHaveBeenCalled()
  await client.reload(SELF)
  expect(entries()).toEqual([])
  expect(mock.remote.intranetDiagnostics.report).not.toHaveBeenCalled()
  await client.unload(SELF)
  expect(entries()).toEqual([])
}, 60_000)
