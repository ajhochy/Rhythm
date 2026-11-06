import type Database from 'better-sqlite3';
import type { AgentDesign } from '../repositories/agent_designs_repository';
import type { NextFunction, Response } from 'express';
import { Readable, Transform, pipeline } from 'node:stream';
import path from 'node:path';
import { AppError } from '../errors/app_error';
import { appEvents } from '../utils/app_events';
import { canonicalWorkspaceDirectory, workspaceRootsOverlap } from './workspace_project_paths';

type Session = { id: string; sdk_session_id: string | null; project_id: string | null; owner_user_id: number | null; cwd: string };
type Project = { id: string; owner_user_id: number; cwd: string; archived_at: string | null };
export interface WorkspaceArtifactContext { projectId?: string | null; sessionId?: string | null; filePath?: string | null }
export interface WorkspaceArtifactDecision { privateScope: boolean; allowed: boolean }

/** Exact bound database only; no guessed active account or default connection. */
function sessionsFor(db: Database.Database, id: string | null | undefined): Session[] {
  return id ? db.prepare('SELECT id,sdk_session_id,project_id,owner_user_id,cwd FROM agent_sessions WHERE id=? OR sdk_session_id=? LIMIT 2').all(id,id) as Session[] : [];
}
function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

/**
 * SQLite workspace privacy is additive. Known ordinary legacy context returns
 * allowed here so its existing controller/store policy remains authoritative.
 */
export function workspaceArtifactAccess(db: Database.Database, input: WorkspaceArtifactContext, userId: number | undefined): WorkspaceArtifactDecision {
  try {
    const projects = db.prepare('SELECT id,owner_user_id,cwd,archived_at FROM projects WHERE owner_user_id IS NOT NULL').all() as Project[];
    if (projects.length === 0) return { privateScope: false, allowed: true };
    const byId = new Map(projects.map(project => [project.id, project]));
    const roots = projects.map(project => ({ project, root: canonicalWorkspaceDirectory(project.cwd) }));
    const worktrees = db.prepare('SELECT project_id,worktree_path FROM agent_sessions WHERE worktree_path IS NOT NULL').all() as Array<{project_id:string|null;worktree_path:string}>;
    for (const row of worktrees) { const project=row.project_id?byId.get(row.project_id):undefined;if(project)roots.push({project,root:canonicalWorkspaceDirectory(row.worktree_path)}); }
    const matches = sessionsFor(db,input.sessionId);
    if (matches.length > 1) return { privateScope: true, allowed: false };
    const session = matches[0];
    const sessionProject = session?.project_id ? byId.get(session.project_id) : undefined;
    const selected = input.projectId ? byId.get(input.projectId) : sessionProject;
    const paths = [session?.cwd,input.filePath].filter((value):value is string=>typeof value==='string'&&value.length>0).map(canonicalWorkspaceDirectory);
    const overlapping = roots.filter(row=>paths.some(value=>workspaceRootsOverlap(row.root,value)));
    const privateScope = !!selected || !!sessionProject || overlapping.length > 0;
    if (!privateScope) return { privateScope: false, allowed: true };
    if (!session || !Number.isSafeInteger(userId) || Number(userId)<=0 || session.owner_user_id !== userId || session.owner_user_id === null || !session.project_id) return { privateScope: true, allowed: false };
    if (input.projectId && session.project_id !== input.projectId) return { privateScope: true, allowed: false };
    // A contained private source path supplies a real project origin, not a
    // caller's selected label. Do not let a legacy/null project forge it.
    if (roots.some(row=>paths.some(value=>contains(row.root,value)) && row.project.id!==session.project_id)) return { privateScope: true, allowed: false };
    const affected = new Map(overlapping.map(row=>[row.project.id,row.project]));
    if(selected)affected.set(selected.id,selected);
    if(sessionProject)affected.set(sessionProject.id,sessionProject);
    const allowed=[...affected.values()].every(project=>Number.isSafeInteger(project.owner_user_id)&&project.owner_user_id>0&&project.archived_at===null&&(project.owner_user_id===userId||!!db.prepare('SELECT 1 FROM workspace_project_members WHERE project_id=? AND user_id=?').get(project.id,userId)));
    return { privateScope: true, allowed };
  } catch { return { privateScope: true, allowed: false }; }
}

/** Internal producer provenance, derived from its actual durable originating session. */
export function workspaceArtifactProducerSession(db: Database.Database, input: WorkspaceArtifactContext): string | null {
  const matches=sessionsFor(db,input.sessionId);
  const decision=workspaceArtifactAccess(db,input,matches.length===1?matches[0].owner_user_id??undefined:undefined);
  if(!decision.allowed)return null;
  // SDK identity rotates. New private artifacts retain the actual durable local row.
  return decision.privateScope ? matches[0]?.id ?? null : input.sessionId ?? null;
}

export function canAccessWorkspaceDesign(db: Database.Database, design: Pick<AgentDesign,'id'|'sessionId'|'filePath'>, userId: number | undefined): boolean {
  const current=db.prepare('SELECT session_id,file_path FROM agent_designs WHERE id=?').get(design.id) as {session_id:string|null;file_path:string|null}|undefined;
  if(!current||current.session_id!==design.sessionId||current.file_path!==design.filePath)return false;
  return workspaceArtifactAccess(db,{sessionId:design.sessionId,filePath:design.filePath},userId).allowed;
}

export function canCreateWorkspaceDesign(db: Database.Database, input: WorkspaceArtifactContext, userId: number | undefined): boolean {
  // A supplied session claim must actually resolve; ordinary manual designs
  // without a session and outside private roots retain their legacy policy.
  if(input.sessionId&&sessionsFor(db,input.sessionId).length!==1)return false;
  return workspaceArtifactAccess(db,input,userId).allowed;
}

/** Unowned folders stay global, but their cascade cannot mutate private foreign designs. */
export function canMutateWorkspaceDesignFolder(db: Database.Database, folderId: string, userId: number | undefined): boolean {
  const rows=db.prepare('SELECT id,session_id,file_path FROM agent_designs WHERE folder_id=?').all(folderId) as Array<{id:string;session_id:string|null;file_path:string|null}>;
  return rows.every(row=>canAccessWorkspaceDesign(db,{id:row.id,sessionId:row.session_id,filePath:row.file_path},userId));
}

/** A code-owned read/check closure, not an authority token or serialized grant. */
export function captureWorkspaceDesignFolderCheck(db: Database.Database, folderId: string, userId: number | undefined): () => boolean {
  const affected=db.prepare('SELECT id,session_id,file_path FROM agent_designs WHERE folder_id=?').all(folderId) as Array<{id:string;session_id:string|null;file_path:string|null}>;
  return ()=>canMutateWorkspaceDesignFolder(db,folderId,userId)&&affected.every(row=>canAccessWorkspaceDesign(db,{id:row.id,sessionId:row.session_id,filePath:row.file_path},userId));
}

/**
 * Private byte custody: every emitted chunk crosses a Transform recheck.
 * Revocation also destroys buffered bytes and the response immediately; an
 * on-data destroy listener alone can still let a later pipe listener write.
 */
export function pipePrivateWorkspaceBytes(source: Readable, res: Response, current: () => boolean, next: NextFunction): void {
  const permitted=()=>{try{return current();}catch{return false;}};
  if(!permitted()){source.destroy();throw AppError.notFound('Artifact');}
  const guard=new Transform({transform(chunk,encoding,callback){
    if(!permitted()){callback(AppError.notFound('Artifact'));return;}
    callback(null,chunk);
  }});
  let cleaned=false;
  const cleanup=()=>{if(cleaned)return;cleaned=true;appEvents.off('workspace.project_access_revoked',revoked);res.off('close',cleanup);res.off('finish',cleanup);};
  const revoked=()=>{if(!permitted()){source.destroy();guard.destroy(AppError.notFound('Artifact'));res.destroy();}};
  appEvents.on('workspace.project_access_revoked',revoked);res.once('close',cleanup);res.once('finish',cleanup);
  pipeline(source,guard,res,error=>{cleanup();if(error&&!res.destroyed&&!res.headersSent)next(AppError.notFound('Artifact'));});
}
