import { chmod, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { resolveDesktopLocale } from '../src/locale.ts'
import { confirmPortableStorageNotice } from '../src/portable-storage-notice.ts'

const directories: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(directories.splice(0).map(async (path) => {
    await chmod(path, 0o700)
    await rm(path, { recursive: true, force: true })
  }))
})

async function fixture(language = 'en') {
  const userData = await mkdtemp(join(tmpdir(), 'dsh-portable-notice-'))
  directories.push(userData)
  const show = vi.fn<(options: MessageBoxOptions) => Promise<MessageBoxReturnValue>>()
    .mockResolvedValue({ response: 0, checkboxChecked: false })
  return { root: '/portable/data', userData, previousDshHome: '/old/account/.dsh', locale: resolveDesktopLocale(language), show }
}

it.each(['en', 'zh-CN'])('explains the selected data folder and retained old location in %s', async (language) => {
  const options = await fixture(language)
  await expect(confirmPortableStorageNotice(options)).resolves.toBe(true)
  await expect(JSON.stringify(options.show.mock.calls[0]?.[0], null, 2) + '\n')
    .toMatchFileSnapshot(`./expected/portable-storage-notice-${language}.json`)
  await expect(confirmPortableStorageNotice(options)).resolves.toBe(true)
  expect(options.show).toHaveBeenCalledOnce()
  await expect(confirmPortableStorageNotice({ ...options, root: '/another/data' })).resolves.toBe(true)
  expect(options.show).toHaveBeenCalledTimes(2)
})

it('leaves a cancelled location unacknowledged for the next launch', async () => {
  const options = await fixture()
  options.show.mockResolvedValueOnce({ response: -1, checkboxChecked: false })
  await expect(confirmPortableStorageNotice(options)).resolves.toBe(false)
  expect(await readdir(options.userData)).toEqual([])
  await expect(confirmPortableStorageNotice(options)).resolves.toBe(true)
  expect(options.show).toHaveBeenCalledTimes(2)
})

it.skipIf(process.platform === 'win32' || userInfo().uid === 0)('reports an acknowledgement write failure and prompts again without discarding data', async () => {
  const options = await fixture()
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  options.show.mockImplementation(async () => {
    await chmod(options.userData, 0o500)
    return { response: 0, checkboxChecked: false }
  })
  await expect(confirmPortableStorageNotice(options)).resolves.toBe(true)
  expect(warning).toHaveBeenCalledOnce()
  expect(await readdir(options.userData)).toEqual([])
  await chmod(options.userData, 0o700)
  options.show.mockResolvedValue({ response: 0, checkboxChecked: false })
  await expect(confirmPortableStorageNotice(options)).resolves.toBe(true)
  expect(options.show).toHaveBeenCalledTimes(2)
})
