import { getDb } from '../database/db';
import { env } from '../config/env';
import type { Request } from 'express';
import type { Project } from '../models/project';
import type { AgentSession } from '../models/agent_session';
import { ProjectsRepository } from '../repositories/projects_repository';
import { AppError } from '../errors/app_error';
import { canonicalWorkspaceDirectory, workspaceRootsOverlap } from './workspace_project_paths';
export { canonicalWorkspaceDirectory } from './workspace_project_paths';

/** Only verified explicit account/device identity admits a new private row. */
export function workspaceProjectActorId(req: Request): number | undefined {
  const id = req.mobileDevice?.userId ?? (/^Bearer\s+\S+$/i.test(req.header('Authorization') ?? '') ? req.auth?.user.id : undefined);
  return Number.isSafeInteger(id) && Number(id) > 0 ? id : undefined;
}
export function canUseWorkspaceProject(project: Project | null, userId: number | undefined, repo = new ProjectsRepository()): boolean {
  if (!project) return false;
  if (project.ownerUserId == null) return true;
  return userId !== undefined && (project.ownerUserId === userId || repo.isMember(project.id, userId));
}
export function requireWorkspaceProject(id: string, userId: number | undefined, manage = false, repo = new ProjectsRepository()): Project {
  if (env.dbClient !== 'sqlite') throw new AppError(503, 'WORKSPACE_PROJECTS_UNAVAILABLE', 'Local workspace projects are unavailable on this server');
  const project = repo.findById(id);
  if (!canUseWorkspaceProject(project, userId, repo) || manage && project!.ownerUserId != null && project!.ownerUserId !== userId) throw AppError.notFound('Project');
  return project!;
}
function privateWorkspaceRoots(repo: ProjectsRepository): Array<{ project: Project; root: string }> {
  if (env.dbClient !== 'sqlite') return [];
  const projects = repo.list({ includeArchived: true }).filter(project => project.ownerUserId != null);
  const byId = new Map(projects.map(project => [project.id, project]));
  const roots = projects.map(project => ({ project, root: canonicalWorkspaceDirectory(project.cwd) }));
  const worktrees = getDb().prepare('SELECT project_id,worktree_path FROM agent_sessions WHERE worktree_path IS NOT NULL').all() as Array<{project_id:string|null;worktree_path:string}>;
  for (const row of worktrees) {
    const project = row.project_id ? byId.get(row.project_id) : undefined;
    if (project) roots.push({ project, root: canonicalWorkspaceDirectory(row.worktree_path) });
  }
  return roots;
}
function overlappingPrivateProjects(directory: string, repo: ProjectsRepository): Project[] {
  const target = canonicalWorkspaceDirectory(directory);
  return privateWorkspaceRoots(repo).filter(row => workspaceRootsOverlap(row.root, target)).map(row => row.project);
}
/** Only a stored base root or actual engine-created worktree can supply this association. */
export function privateWorkspaceProjectForDirectory(directory: string, repo = new ProjectsRepository()): Project | null {
  const target = canonicalWorkspaceDirectory(directory);
  const matches = privateWorkspaceRoots(repo).filter(row => {
    const prefix = row.root.endsWith('/') ? row.root : `${row.root}/`;
    return target === row.root || target.startsWith(prefix);
  }).sort((a,b) => b.root.length - a.root.length);
  return matches[0]?.project ?? null;
}
/** An ancestor working root must not bypass a private descendant through file/VCS APIs. */
export function requireWorkspacePathUse(directory: string, userId: number | undefined, repo = new ProjectsRepository(), manage = false): void {
  for (const project of overlappingPrivateProjects(directory, repo)) {
    if (project.archivedAt !== null || !canUseWorkspaceProject(project, userId, repo) || manage && project.ownerUserId !== userId) throw AppError.notFound('Project');
  }
}
/** Workspace sharing never grants another person's conversation or artifact identity. */
export function canReadWorkspaceSession(session: Pick<AgentSession, 'projectId' | 'ownerUserId'> & Partial<Pick<AgentSession, 'cwd'>>, userId: number | undefined, repo = new ProjectsRepository()): boolean {
  if (env.dbClient !== 'sqlite') return true;
  try {
    const selected = session.projectId ? repo.findById(session.projectId) : null;
    const overlaps = session.cwd ? overlappingPrivateProjects(session.cwd, repo) : [];
    const privateScope = selected?.ownerUserId != null || overlaps.length > 0;
    if (!privateScope) return true; // Existing legacy session policy remains its caller's responsibility.
    if (userId === undefined || session.ownerUserId !== userId) return false;
    if (selected?.ownerUserId != null && (selected.archivedAt !== null || !canUseWorkspaceProject(selected, userId, repo))) return false;
    return overlaps.every(project => project.archivedAt === null && canUseWorkspaceProject(project, userId, repo));
  } catch { return false; }
}
