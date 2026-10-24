import type { NextFunction, Request, Response } from 'express';

import { getDb } from '../database/db';
import { AppError } from '../errors/app_error';

/**
 * Returns only the ownership proof needed by a main-process local-session
 * verifier. The owner predicate remains in SQL so a foreign request never
 * hydrates an AgentSession or its transcript.
 */
export function getOwnedAgentSessionMetadata(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  try {
    const ownerUserId = req.auth?.user.id;
    if (typeof ownerUserId !== 'number' || !Number.isSafeInteger(ownerUserId) || ownerUserId <= 0) {
      throw AppError.notFound('AgentSession');
    }

    const owned = getDb()
      .prepare(
        `SELECT id FROM agent_sessions
         WHERE id = ? AND owner_user_id = ?
         LIMIT 1`,
      )
      .get(req.params.id, ownerUserId) as { id: string } | undefined;
    if (!owned) throw AppError.notFound('AgentSession');

    res.json({ sessionId: owned.id, owned: true });
  } catch (err) {
    next(err);
  }
}
