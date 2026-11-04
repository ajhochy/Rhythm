import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../errors/app_error';
import { ClaudeTriggersRepository } from '../repositories/claude_triggers_repository';
import { PendingTriggerDraftsService } from '../services/pending_trigger_drafts';

const repo = new ClaudeTriggersRepository();
const drafts = new PendingTriggerDraftsService();

export class ClaudeTriggersController {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      res.json(
        req.auth
          ? (await repo.listForUser(req.auth.user.id)).map(row => drafts.describe(row))
          : await repo.listLocalUnowned(),
      );
    } catch (err) { next(err); }
  }

  async openDraft(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.auth) throw AppError.unauthorized();
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id <= 0) throw AppError.badRequest('id must be a positive integer');
      res.json(await drafts.open(req.auth.user.id, id, req.body));
    } catch (err) { next(err); }
  }

  async remove(req: Request, res: Response, next: NextFunction) {
    try {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw AppError.badRequest('id must be a number');
      if (req.auth) {
        const trigger = await repo.findByIdAndUser(id, req.auth.user.id);
        if (!trigger) throw AppError.notFound('Trigger');
        await repo.deleteAsync(id);
      } else if (!(await repo.deleteLocalUnowned(id))) {
        throw AppError.notFound('Trigger');
      }
      res.status(204).end();
    } catch (err) { next(err); }
  }
}
