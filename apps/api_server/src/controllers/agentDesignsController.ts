import { createReadStream, statSync } from 'node:fs';
import { env } from '../config/env';
import { getDb } from '../database/db';
import { workspaceProjectActorId } from '../security/workspace_project_access';
import { workspaceArtifactAccess, canAccessWorkspaceDesign, canCreateWorkspaceDesign, captureWorkspaceDesignFolderCheck, pipePrivateWorkspaceBytes } from '../security/workspace_artifact_access';
import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../errors/app_error';
import { AgentDesignsRepository, publicAgentDesign, type AgentDesign } from '../repositories/agent_designs_repository';
import {
  generateLocalVideoPoster,
  resolveLocalArtifact,
  validateAgentDesignInput,
} from '../services/agent_design_artifacts';
import {
  mediaMimeForPath,
  parseByteRange,
  InvalidByteRangeError,
  registerGeneratedMediaFile,
} from '../services/media_artifact_store';
import { AgentSessionsRepository } from '../repositories/agent_sessions_repository';

const repo = new AgentDesignsRepository();

function canRead(design: AgentDesign, req: Request): boolean {
  return env.dbClient!=='sqlite'||canAccessWorkspaceDesign(getDb(),design,workspaceProjectActorId(req));
}
function assertCurrent(design: AgentDesign | null, req: Request): asserts design is AgentDesign {
  if(!design||!canRead(design,req))throw AppError.notFound('AgentDesign');
}
function assertCreate(input: {sessionId?:string;localPath?:string}, req: Request): void {
  if(env.dbClient==='sqlite'&&!canCreateWorkspaceDesign(getDb(),{sessionId:input.sessionId,filePath:input.localPath},workspaceProjectActorId(req)))throw AppError.notFound('AgentDesign');
}
function folderCheck(id: string, req: Request): () => void {
  const current=env.dbClient==='sqlite'?captureWorkspaceDesignFolderCheck(getDb(),id,workspaceProjectActorId(req)):()=>true;
  return ()=>{if(!current())throw AppError.notFound('AgentDesignFolder');};
}
function serveBytes(file: string, type: string, design: AgentDesign, req: Request, res: Response, next: NextFunction): void {
  assertCurrent(design,req);
  const size=statSync(file).size;
  let range;
  try{range=parseByteRange(req.header('Range')??undefined,size);}catch(error){if(!(error instanceof InvalidByteRangeError))throw error;res.set('Content-Range',`bytes */${size}`);res.status(416).end();return;}
  res.type(type);res.set('Accept-Ranges','bytes');res.set('Content-Length',String(range?range.end-range.start+1:size));
  if(range){res.set('Content-Range',`bytes ${range.start}-${range.end}/${size}`);res.status(206);}
  // All byte streams repeat current policy, including a formerly legacy path
  // that becomes private while its file read is awaiting filesystem delivery.
  pipePrivateWorkspaceBytes(createReadStream(file,range??undefined),res,()=>canRead(design,req),next);
}


/** A trimmed, non-empty display name of at most 200 characters. */
function requiredName(value: unknown, field: string): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 200) throw AppError.badRequest(`${field} must be 1-200 characters`);
  return name;
}

export class AgentDesignsController {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const designs = await repo.listAllAsync();
      res.json(designs.filter(design => canRead(design, req)).map(publicAgentDesign));
    } catch (err) {
      next(err);
    }
  }

  async get(req: Request, res: Response, next: NextFunction) {
    try {
      const design = await repo.findByIdAsync(req.params.id);
      assertCurrent(design, req);
      res.json(publicAgentDesign(design));
    } catch (err) {
      next(err);
    }
  }

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const submitted = (req.body ?? {}) as Record<string, unknown>;
      // Scope admission precedes filesystem/URL validation so a forbidden
      // private path cannot disclose whether its deliverable exists.
      assertCreate({
        sessionId: typeof submitted.sessionId === 'string' ? submitted.sessionId : undefined,
        localPath: typeof submitted.localPath === 'string' ? submitted.localPath : undefined,
      }, req);
      let input;
      try { input = validateAgentDesignInput(req.body as Record<string, unknown>); }
      catch (error) { throw AppError.badRequest(error instanceof Error ? error.message : 'Invalid artifact'); }

      assertCreate(input, req);
      if (input.sessionId && env.dbClient === 'sqlite' && workspaceArtifactAccess(getDb(), { sessionId: input.sessionId, filePath: input.localPath }, workspaceProjectActorId(req)).privateScope) {
        const sessions = new AgentSessionsRepository();
        const origin = sessions.findById(input.sessionId) ?? sessions.findBySdkSessionId(input.sessionId);
        if (!origin) throw AppError.notFound('AgentDesign');
        input = { ...input, sessionId: origin.id };
      }
      assertCreate(input, req);
      const design = await repo.createAsync({
        title: input.title,
        provider: input.provider,
        artifactUrl: input.artifactUrl,
        projectUrl: input.projectUrl,
        canvaUrl: input.provider === 'canva' ? input.projectUrl : undefined,
        artifactType: input.artifactType,
        filePath: input.localPath,
        sessionId: input.sessionId,
      });

      assertCurrent(design, req);
      // Finished local image/video designs join the durable media store when
      // their originating session supplies the project scope.
      if (input.localPath && input.sessionId) {
        const sessions = new AgentSessionsRepository();
        const session = sessions.findById(input.sessionId) ?? sessions.findBySdkSessionId(input.sessionId);
        const mime = mediaMimeForPath(input.localPath);
        if (session?.projectId && mime) {
          assertCurrent(design, req);
          await registerGeneratedMediaFile({
            filePath: input.localPath,
            project: session.projectId,
            session: session.id,
            mime,
          });
        }
      }

      assertCurrent(design, req);
      res.status(201).json(publicAgentDesign(design));
    } catch (err) {
      next(err);
    }
  }

  async artifact(req: Request, res: Response, next: NextFunction) {
    try {
      const design = await repo.findByIdAsync(req.params.id);
      assertCurrent(design, req);
      if (!design.filePath) throw AppError.notFound('AgentDesign artifact');
      let artifact: { path: string; artifactType: string };
      try {
        artifact = resolveLocalArtifact(design.filePath);
      } catch {
        throw AppError.notFound('AgentDesign artifact');
      }
      assertCurrent(design, req);
      serveBytes(artifact.path, artifact.artifactType === 'jpg' ? 'jpeg' : artifact.artifactType, design, req, res, next);
    } catch (err) {
      next(err);
    }
  }

  async thumbnail(req: Request, res: Response, next: NextFunction) {
    try {
      const design = await repo.findByIdAsync(req.params.id);
      assertCurrent(design, req);
      if (!design.filePath || design.artifactType !== 'mp4') {
        throw AppError.notFound('AgentDesign thumbnail');
      }
      try {
        const posterPath = await generateLocalVideoPoster(design.filePath);
        assertCurrent(design, req);
        serveBytes(posterPath, 'png', design, req, res, next);
      } catch {
        throw AppError.notFound('AgentDesign thumbnail');
      }
    } catch (err) {
      next(err);
    }
  }

  async remove(req: Request, res: Response, next: NextFunction) {
    try {
      const design = await repo.findByIdAsync(req.params.id);
      assertCurrent(design, req);
      const deleted = await repo.deleteAsync(req.params.id);
      if (!deleted) throw AppError.notFound('AgentDesign');
      if (env.dbClient === 'sqlite' && !workspaceArtifactAccess(getDb(), { sessionId: design.sessionId, filePath: design.filePath }, workspaceProjectActorId(req)).allowed) throw AppError.notFound('AgentDesign');
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  }

  async update(req: Request, res: Response, next: NextFunction) {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch: { title?: string; folderId?: string | null } = {};
      if (body.title !== undefined) patch.title = requiredName(body.title, 'title');
      if (body.folderId !== undefined) {
        if (body.folderId !== null && typeof body.folderId !== 'string') throw AppError.badRequest('folderId must be a string or null');
        if (body.folderId !== null && !(await repo.findFolderAsync(body.folderId))) throw AppError.badRequest('Unknown folderId');
        patch.folderId = body.folderId;
      }
      const design = await repo.findByIdAsync(req.params.id);
      assertCurrent(design, req);
      const updated = await repo.updateAsync(req.params.id, patch);
      assertCurrent(updated, req);
      res.json(publicAgentDesign(updated));
    } catch (err) {
      next(err);
    }
  }

  async listFolders(_req: Request, res: Response, next: NextFunction) {
    try {
      res.json(await repo.listFoldersAsync());
    } catch (err) {
      next(err);
    }
  }

  async createFolder(req: Request, res: Response, next: NextFunction) {
    try {
      const name = requiredName((req.body as Record<string, unknown> | undefined)?.name, 'name');
      res.status(201).json(await repo.createFolderAsync(name));
    } catch (err) {
      next(err);
    }
  }

  async renameFolder(req: Request, res: Response, next: NextFunction) {
    try {
      const name = requiredName((req.body as Record<string, unknown> | undefined)?.name, 'name');
      const current = folderCheck(req.params.id, req);
      current();
      const folder = await repo.renameFolderAsync(req.params.id, name);
      if (!folder) throw AppError.notFound('AgentDesignFolder');
      current();
      res.json(folder);
    } catch (err) {
      next(err);
    }
  }

  async removeFolder(req: Request, res: Response, next: NextFunction) {
    try {
      const current = folderCheck(req.params.id, req);
      current();
      if (!(await repo.deleteFolderAsync(req.params.id))) throw AppError.notFound('AgentDesignFolder');
      current();
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  }
}
