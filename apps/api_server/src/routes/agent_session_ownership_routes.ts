import { Router } from 'express';

import { getOwnedAgentSessionMetadata } from '../controllers/agent_session_ownership_controller';
import { requireLocalOrCloudAuth } from '../middleware/auth_middleware';

/** Main-process-only ownership proof for a local Rhythm session. */
export const agentSessionOwnershipRouter = Router();

agentSessionOwnershipRouter.get(
  '/:id/ownership',
  requireLocalOrCloudAuth,
  getOwnedAgentSessionMetadata,
);
