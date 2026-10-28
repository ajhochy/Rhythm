import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { registerColonyHost } from '../src/colony-host.mjs'
import { dataDirFor, profileKeyFor } from '../src/colony-preferences.mjs'

async function hostWith(t, records) {
  const root = await mkdtemp(path.join(tmpdir(), 'rhythm-colony-archive-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const handlers = new Map()
  const ipcMain = { handle(name, fn) { handlers.set(name, fn) }, removeHandler(name) { handlers.delete(name) } }
  let generation = 0
  const view = {
    currentAttachment: () => 'attachment-1',
    async disposeCurrent() {},
    async dispose() {},
    async requestHost(value) {
      return { v: 1, documentId: 'd', id: value.id, ok: true,
        result: { generation: `generation-${++generation}`, collection: 'threads', scannedAt: 1, records, nextCursor: null } }
    },
  }
  const userDataPath = path.join(root, 'user-data')
  const host = registerColonyHost({
    ipcMain, getWindow: () => null, userDataPath, resourcesPath: path.join(root, 'Resources'), home: path.join(root, 'home'),
    isPackaged: false, environment: { RHYTHM_COLONY_ARTIFACT_DIR: '/fixtures/artifact', RHYTHM_COLONY_NODE: process.execPath },
    fs: { lstat: async () => { throw new Error('missing') } }, ownsHost: () => true, registerView() { return view },
  })
  t.after(() => host.dispose())
  await host.activateProfile({ productionApiBase: 'https://api.example.test', userId: 'person-1' })
  await handlers.get('colony:host:set-enabled')({}, true)
  const stateFile = path.join(dataDirFor(userDataPath, profileKeyFor('https://api.example.test', 'person-1')), 'colony.json')
  const page = () => handlers.get('colony:inventory:page')({}, { attachment: 'attachment-1', page: { collection: 'threads', limit: 25 } })
  return { stateFile, page }
}

test('list inventory carries the owned Colony archive mark so Archive/Restore survive a reload', async (t) => {
  // Regression caught: list-only rows took `archived` from the harness row only, so after a reload a
  // Colony-archived Rhythm task showed Archive enabled and Restore disabled and could not be restored.
  const { stateFile, page } = await hostWith(t, [
    { id: 'rhythm:archived', ref: { sessionId: 'archived' }, archived: false },
    { id: 'hermes:main:harness-archived', ref: { sessionId: 'h' }, archived: true },
  ])
  await mkdir(path.dirname(stateFile), { recursive: true })
  await writeFile(stateFile, JSON.stringify({ version: 3, archived: ['rhythm:archived'], viewedAt: {}, updatedAt: 1 }))
  const result = await page()
  assert.deepEqual(result.records.map(({ id, archived, colonyArchived }) => ({ id, archived, colonyArchived })), [
    { id: 'rhythm:archived', archived: false, colonyArchived: true },
    { id: 'hermes:main:harness-archived', archived: true, colonyArchived: false },
  ])

  // A later generation reads the restored state again rather than reusing a stale mark.
  await writeFile(stateFile, JSON.stringify({ version: 3, archived: [], viewedAt: {}, updatedAt: 2 }))
  assert.equal((await page()).records[0].colonyArchived, false)
})

test('an absent or malformed Colony state leaves inventory rows unannotated', async (t) => {
  const { stateFile, page } = await hostWith(t, [{ id: 'rhythm:a', ref: { sessionId: 'a' }, archived: false }])
  assert.equal(Object.hasOwn((await page()).records[0], 'colonyArchived'), false)
  await mkdir(path.dirname(stateFile), { recursive: true })
  await writeFile(stateFile, '{broken')
  assert.equal(Object.hasOwn((await page()).records[0], 'colonyArchived'), false)
})
