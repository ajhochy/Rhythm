import { lstat, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'

const CANCEL = Object.freeze({ canceled: true, filePaths: [] })

/** @param {string} file */
async function privateOwnedFile(file) {
  const info = await lstat(file)
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o077) !== 0 || await realpath(file) !== file)
    throw new Error('qualification Bot Crossing import files must be private owned files')
}

/**
 * Headless stand-in for the native open dialog, used only when a qualification
 * fixture manifest is in the launch environment. Each call re-proves the fixture
 * actor, then consumes the next path from `<fixtureRoot>/colony-import-control.json`.
 * The renderer never supplies a path; an absent control is a cancel, never a native dialog.
 * @param {{manifestPath: string, userDataPath: string, loadActor?: (options: {manifestPath: string, userDataPath: string}) => Promise<{fixtureRoot?: string} | null> | {fixtureRoot?: string} | null}} options
 */
export function createColonyQualificationImportDialog({ manifestPath, userDataPath, loadActor }) {
  const load = loadActor ?? (async (/** @type {any} */ value) => (await import('./agent-server.mjs')).loadQualificationSyntheticActor(value))
  return Object.freeze({
    async showOpenDialog() {
      const actor = await load({ manifestPath, userDataPath })
      const root = actor?.fixtureRoot
      if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('qualification Bot Crossing import requires the fixture actor')
      const control = path.join(root, 'colony-import-control.json')
      try { await privateOwnedFile(control) }
      catch (error) { if (/** @type {any} */ (error)?.code === 'ENOENT') return CANCEL; throw error }
      const value = JSON.parse(await readFile(control, 'utf8'))
      if (!value || value.v !== 1 || !Array.isArray(value.selections) || Object.keys(value).length !== 2)
        throw new Error('qualification Bot Crossing import control is invalid')
      if (!value.selections.length) return CANCEL
      const [next, ...rest] = value.selections
      if (typeof next !== 'string' || path.resolve(next) !== next || !next.startsWith(root + path.sep))
        throw new Error('qualification Bot Crossing import selection escaped the fixture')
      await privateOwnedFile(next)
      await writeFile(control, JSON.stringify({ v: 1, selections: rest }))
      return { canceled: false, filePaths: [next] }
    },
  })
}
