import { workspaceProjectActorId } from '../security/workspace_project_access';
import { pipePrivateWorkspaceBytes } from '../security/workspace_artifact_access';
import type { NextFunction, Request, Response } from 'express';

import { env } from '../config/env';
import { AppError } from '../errors/app_error';
import {
  InvalidByteRangeError,
  type MediaArtifact,
  MediaArtifactStore,
  parseByteRange,
} from '../services/media_artifact_store';

/** A tokenless loopback caller (AGENT_LOCAL) is the desktop itself; everyone else is owner-checked. */
async function mayAccess(store: MediaArtifactStore, artifact: MediaArtifact, userId: number | undefined): Promise<boolean> {
  if(!store.canAccessWorkspaceArtifactNow(artifact,userId))return false;
  return userId === undefined ? env.agentLocal === true : store.canUserAccessArtifact(artifact, userId);
}

function requestedProject(req: Request): string {
  const project = req.mobileProject?.id ??
    req.header('X-Rhythm-Project') ?? req.header('X-Rhythm-Project-ID') ?? '';
  if (!project.trim()) throw AppError.badRequest('Project scope is required');
  return project.trim();
}

export class MediaArtifactsController {
  async listProjects(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.auth?.user.id;
      if (!Number.isSafeInteger(userId) || !userId || userId <= 0) throw AppError.unauthorized('Sign in to view project images');
      if (env.dbClient !== 'sqlite') throw new AppError(503, 'PROJECT_GALLERY_UNAVAILABLE', 'Project image galleries are unavailable on this server');
      res.json(new MediaArtifactStore().listImageProjects(userId));
    } catch (error) {
      next(error instanceof AppError ? error : AppError.internal());
    }
  }

  async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.auth?.user.id;
      if (!Number.isSafeInteger(userId) || !userId || userId <= 0) throw AppError.unauthorized('Sign in to view project images');
      if (env.dbClient !== 'sqlite') throw new AppError(503, 'PROJECT_GALLERY_UNAVAILABLE', 'Project image galleries are unavailable on this server');
      const artifacts = new MediaArtifactStore().listProjectImages(requestedProject(req), userId);
      // Explicit public metadata: never expose checksum-storage paths or infer a provider.
      res.json(artifacts.map(artifact => ({
        id: artifact.id, project: artifact.project, session: artifact.session, mime: artifact.mime,
        size: artifact.size, checksum: artifact.checksum, createdAt: artifact.createdAt,
        artifactUrl: `/artifacts/${encodeURIComponent(artifact.id)}`,
      })));
    } catch (error) {
      next(error instanceof AppError ? error : AppError.internal());
    }
  }

  async serve(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const store = new MediaArtifactStore();
      const artifact = await store.findProjectArtifact(req.params.id, requestedProject(req));
      if (!artifact) throw AppError.notFound('Media artifact');
      const userId = workspaceProjectActorId(req);
      if (!(await mayAccess(store, artifact, userId))||!store.canAccessWorkspaceArtifactNow(artifact,userId)) throw AppError.notFound('Media artifact');
      if (userId !== undefined) res.set('X-Rhythm-Artifact-Owner-ID', String(userId));
      res.set('X-Rhythm-Artifact-Project-ID', artifact.project);
      res.set('X-Rhythm-Artifact-Session-ID', artifact.session);
      let range;
      try {
        range = parseByteRange(req.header('Range') ?? undefined, artifact.size);
      } catch (error) {
        if (!(error instanceof InvalidByteRangeError)) throw error;
        res.set('Content-Range', `bytes */${artifact.size}`);
        res.status(416).end();
        return;
      }
      res.set('Accept-Ranges', 'bytes');
      res.type(artifact.mime);
      res.set('Content-Length', String(range ? range.end - range.start + 1 : artifact.size));
      if (range) {
        res.set('Content-Range', `bytes ${range.start}-${range.end}/${artifact.size}`);
        res.status(206);
      }
      if(!store.canAccessWorkspaceArtifactNow(artifact,userId))throw AppError.notFound('Media artifact');
      const stream = store.createByteStream(artifact, range);
      pipePrivateWorkspaceBytes(stream,res,()=>store.canAccessWorkspaceArtifactNow(artifact,userId),next);
    } catch (error) {
      next(error instanceof AppError ? error : AppError.internal());
    }
  }

  async pin(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (typeof req.body?.pinned !== 'boolean') {
        throw AppError.badRequest('pinned must be a boolean');
      }
      const store = new MediaArtifactStore();
      const project = requestedProject(req);
      const artifact = await store.findProjectArtifact(req.params.id, project);
      const userId = workspaceProjectActorId(req);
      if (!artifact || !(await mayAccess(store, artifact, userId))) {
        throw AppError.notFound('Media artifact');
      }
      if(!store.canAccessWorkspaceArtifactNow(artifact,userId))throw AppError.notFound('Media artifact');
      const updated = await store.setPinned(
        req.params.id,
        project,
        req.body.pinned,
      );
      if (!updated||!store.canAccessWorkspaceArtifactNow(artifact,userId)) throw AppError.notFound('Media artifact');
      res.json({ id: req.params.id, pinned: req.body.pinned });
    } catch (error) {
      next(error instanceof AppError ? error : AppError.internal());
    }
  }
}
