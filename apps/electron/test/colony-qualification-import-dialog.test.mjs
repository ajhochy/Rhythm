import assert from 'node:assert/strict'
import { chmod, lstat, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { registerColonyHost } from '../src/colony-host.mjs'

async function harness(t, { manifest = true, loadQualificationActor } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'rhythm-colony-qualification-dialog-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  assert.equal((await lstat(root)).mode & 0o777, 0o700, 'the fixture root must remain private')
  const handlers = new Map(), nativeDialogs = [], controls = []
  const userDataPath = path.join(root, 'electron-user-data')
  const actorCalls = []
  const host = registerColonyHost({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler), removeHandler: (name) => handlers.delete(name) },
    getWindow: () => ({ isDestroyed: () => false }), ownsHost: () => true,
    userDataPath, resourcesPath: path.join(root, 'Resources'), home: path.join(root, 'home'), isPackaged: false,
    environment: { RHYTHM_COLONY_ARTIFACT_DIR: '/fixtures/artifact', RHYTHM_COLONY_NODE: process.execPath,
      ...(manifest ? { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: path.join(root, 'manifest.json') } : {}) },
    fs: { lstat: async () => { throw new Error('missing') } },
    dialog: { showOpenDialog: async (...args) => { nativeDialogs.push(args); return { canceled: true, filePaths: [] } } },
    loadQualificationActor: loadQualificationActor ?? (async (options) => { actorCalls.push(options); return { fixtureRoot: root } }),
    createImportService: () => ({
      start: async () => ({ state: 'ready' }), dispose: async () => {},
      control: async (value) => { controls.push(value); return { archived: 1, viewed: 0, groups: 0, version: 3 } },
    }),
    registerView: () => ({ disposeCurrent: async () => {}, dispose: async () => {} }),
  })
  t.after(() => host.dispose())
  await host.activateProfile({ productionApiBase: 'https://api.example.test', userId: 'person' })
  await handlers.get('colony:host:set-enabled')({}, true)
  const write = async (name, body, mode = 0o600) => {
    const file = path.join(root, name)
    await writeFile(file, body, { mode, flag: 'wx' })
    // Exercise the requested fixture mode even when the runner uses umask 077.
    await chmod(file, mode)
    return file
  }
  return { root, handlers, nativeDialogs, controls, actorCalls, userDataPath, write, preview: () => handlers.get('colony:import:preview')({}) }
}

test('colony qualification import dialog answers from the fixture control in order and never opens the native dialog', async (t) => {
  // Bug: a headless qualification run cannot select a disposable state file, or the control leaks into ordinary launches.
  const h = await harness(t)
  assert.deepEqual(await h.preview(), { ok: false, cancelled: true }, 'an absent control is a cancel, never a native dialog')
  const valid = await h.write('state-v3.json', '{}')
  const malformed = await h.write('malformed.json', '{broken')
  const control = await h.write('colony-import-control.json', JSON.stringify({ v: 1, selections: [valid, malformed] }))
  assert.equal((await h.preview()).ok, true)
  assert.equal((await h.preview()).ok, true)
  assert.deepEqual(await h.preview(), { ok: false, cancelled: true }, 'consumed selections must not replay')
  assert.deepEqual(h.controls, [{ type: 'importPreview', path: valid }, { type: 'importPreview', path: malformed }])
  assert.deepEqual(JSON.parse(await readFile(control, 'utf8')), { v: 1, selections: [] })
  assert.deepEqual(h.nativeDialogs, [])
  assert.ok(h.actorCalls.every((options) => options.manifestPath === path.join(h.root, 'manifest.json') && options.userDataPath === h.userDataPath),
    'the fixture authority must be re-proven from the manifest and userData path')
})

test('colony qualification import dialog refuses selections outside the fixture and non-private control files', async (t) => {
  // Bug: a fixture control file becomes a path oracle for arbitrary operator files.
  const h = await harness(t)
  await h.write('colony-import-control.json', JSON.stringify({ v: 1, selections: [path.join(tmpdir(), 'operator-state.json')] }))
  await assert.rejects(() => h.preview(), /fixture/)
  const loose = await harness(t)
  const looseControl = await loose.write('colony-import-control.json', JSON.stringify({ v: 1, selections: [] }), 0o644)
  assert.equal((await lstat(looseControl)).mode & 0o777, 0o644, 'the refusal control must actually be non-private')
  await assert.rejects(() => loose.preview(), /private/)
  const linked = await harness(t)
  const target = await linked.write('target.json', JSON.stringify({ v: 1, selections: [] }))
  await symlink(target, path.join(linked.root, 'colony-import-control.json'))
  await assert.rejects(() => linked.preview(), /private/)
  const escaped = await harness(t)
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), 'rhythm-colony-outside-')))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await writeFile(path.join(outside, 'state.json'), '{}', { mode: 0o600 })
  await symlink(path.join(outside, 'state.json'), path.join(escaped.root, 'linked-state.json'))
  await escaped.write('colony-import-control.json', JSON.stringify({ v: 1, selections: [path.join(escaped.root, 'linked-state.json')] }))
  await assert.rejects(() => escaped.preview(), /private/)
  for (const run of [h, loose, linked, escaped]) assert.deepEqual(run.controls, [])
})

test('colony qualification import dialog fails closed without a proven actor and is absent from ordinary launches', async (t) => {
  // Bug: a stray RHYTHM_QUALIFICATION_FIXTURE_MANIFEST falls back to the native dialog, or ordinary launches read a control file.
  const unproven = await harness(t, { loadQualificationActor: async () => { throw new Error('qualification fixture ownership invalid') } })
  await assert.rejects(() => unproven.preview(), /qualification/)
  assert.deepEqual(unproven.nativeDialogs, [])
  const ordinary = await harness(t, { manifest: false })
  await ordinary.write('colony-import-control.json', JSON.stringify({ v: 1, selections: [await ordinary.write('state.json', '{}')] }))
  assert.deepEqual(await ordinary.preview(), { ok: false, cancelled: true })
  assert.equal(ordinary.nativeDialogs.length, 1)
  assert.deepEqual(ordinary.actorCalls, [])
})
