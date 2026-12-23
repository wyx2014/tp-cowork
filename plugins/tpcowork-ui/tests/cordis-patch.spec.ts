import { readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { applyEntryPatches, entryListSchema } from '../../../../deepseek-harness/vendor/include/src/index.ts'

const harnessRoot = resolve(import.meta.dirname, '../../../../deepseek-harness')
const pluginsRoot = resolve(import.meta.dirname, '../..')
const requireHarness = createRequire(join(harnessRoot, 'package.json'))
const { load } = requireHarness('js-yaml')

it('configures workspace-controller for tpcowork with deepseek-harness legacy migration without patch warnings', async () => {
  const base = load(await readFile(join(harnessRoot, 'packages/bundle/base/cordis.patch.yml'), 'utf8'), { schema: entryListSchema })
  const webApp = load(await readFile(join(harnessRoot, 'packages/bundle/web-app/cordis.patch.yml'), 'utf8'), { schema: entryListSchema })
  const uiPatch = load(await readFile(resolve(import.meta.dirname, '../cordis.patch.yml'), 'utf8'), { schema: entryListSchema })

  const warnings: string[] = []
  let rows = applyEntryPatches([], base, message => warnings.push(message))
  rows = applyEntryPatches(rows, webApp, message => warnings.push(message))
  const original = rows.find(row => row.id === 'workspace-controller')
  expect(original).toBeDefined()
  expect(original?.config).toBeUndefined()

  rows = applyEntryPatches(rows, uiPatch, message => warnings.push(message))
  expect(warnings).toEqual([])
  expect(rows.find(row => row.id === 'workspace-controller')?.config).toEqual({
    applicationDirectory: 'tpcowork',
    legacyApplicationDirectories: ['deepseek-harness'],
  })
})

it('declares workspace-controller in exactly one product plugin cordis.patch.yml', async () => {
  const owners: string[] = []
  for (const entry of await readdir(pluginsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const file = join(pluginsRoot, entry.name, 'cordis.patch.yml')
    let raw: string
    try { raw = await readFile(file, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const patches = load(raw, { schema: entryListSchema }) as { id?: string }[]
    if (patches.some(patch => patch?.id === 'workspace-controller')) owners.push(entry.name)
  }
  expect(owners).toEqual(['tpcowork-ui'])
})
