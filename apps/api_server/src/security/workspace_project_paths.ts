import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '../errors/app_error';

/** Resolve existing aliases and the nearest existing ancestor; broken links fail closed. */
export function canonicalWorkspaceDirectory(directory: string): string {
  if (typeof directory !== 'string' || directory.includes('\0') || !path.isAbsolute(directory)) throw AppError.badRequest('Workspace folder must be an absolute path');
  let current = path.resolve(directory); const suffix: string[] = [];
  while (true) {
    let exists = false;
    try { const stat = lstatSync(current); if (suffix.length && !stat.isDirectory() && !stat.isSymbolicLink()) throw AppError.badRequest('Workspace folder could not be verified'); exists = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw AppError.badRequest('Workspace folder could not be verified'); }
    if (exists) {
      try { const canonical = realpathSync.native(current); if (suffix.length && !lstatSync(canonical).isDirectory()) throw AppError.badRequest('Workspace folder could not be verified'); return path.join(canonical, ...suffix); }
      catch { throw AppError.badRequest('Workspace folder could not be verified'); }
    }
    if (path.dirname(current) === current) throw AppError.badRequest('Workspace folder could not be verified');
    suffix.unshift(path.basename(current)); current = path.dirname(current);
  }
}

export function workspaceRootsOverlap(a: string, b: string): boolean {
  const contains = (parent: string, child: string) => {
    const rel = path.relative(parent, child);
    return rel === '' || !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
  };
  return contains(a, b) || contains(b, a);
}
