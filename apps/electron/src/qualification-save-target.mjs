import { lstat, realpath, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

/** @param {string} fixtureRoot @param {string} suggestedName */
export async function createQualificationSaveTarget(fixtureRoot, suggestedName) {
  if (!/^\/private\/tmp\/rhythm-ai-fixture-[A-Za-z0-9]{6}$/.test(fixtureRoot) ||
      typeof suggestedName !== 'string' || basename(suggestedName) !== suggestedName ||
      !/\.(html|md)$/i.test(suggestedName) || suggestedName.startsWith('.') || /[\\/:\0-\x1f]/.test(suggestedName)) {
    throw new Error('Invalid qualification save target');
  }
  const directory = join(fixtureRoot, 'qualification-native-saves');
  const validateDirectory = async () => {
    const info = await lstat(directory).catch(error => {
      if (error.code === 'ENOENT') throw new Error('Qualification save directory is unavailable');
      throw error;
    });
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() ||
        (info.mode & 0o777) !== 0o700 || await realpath(directory) !== directory) {
      throw new Error('Qualification save directory is unavailable');
    }
    return info;
  };
  const admitted = await validateDirectory();
  const defaultPath = join(directory, suggestedName);
  try {
    await lstat(defaultPath);
    throw new Error('Qualification save target already exists');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
  }
  return {
    defaultPath,
    /** @param {string} filePath @param {string} contents @param {() => void} requireOwner */
    async save(filePath, contents, requireOwner) {
      if (filePath !== defaultPath) throw new Error('Qualification save path differs from the admitted target');
      const current = await validateDirectory();
      if (current.dev !== admitted.dev || current.ino !== admitted.ino) {
        throw new Error('Qualification save directory identity changed');
      }
      requireOwner();
      await writeFile(filePath, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    },
  };
}
