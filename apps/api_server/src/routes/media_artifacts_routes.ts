import { Router } from 'express';

import { MediaArtifactsController } from '../controllers/media_artifacts_controller';
import { env } from '../config/env';
import { authenticateIfPresent, requireAuth, requireLocalOrCloudAuth } from '../middleware/auth_middleware';

const controller = new MediaArtifactsController();
export const mediaArtifactsRouter = Router();
// Private Gallery discovery/listing requires an explicit identity even on the local desktop.
// Register before the existing media-serving trust boundary and before /:id.
const requireImageOwner = env.agentLocal ? requireLocalOrCloudAuth : requireAuth;
mediaArtifactsRouter.get('/projects', requireImageOwner, controller.listProjects.bind(controller));
mediaArtifactsRouter.get('/', requireImageOwner, controller.list.bind(controller));
// Same loopback trust as /agent-sessions: the local desktop sends no token (a stale cloud token
// would fail closed), and transcripts that reference these artifacts are already served there.
mediaArtifactsRouter.use(env.agentLocal ? authenticateIfPresent : requireAuth);
mediaArtifactsRouter.get('/:id', controller.serve.bind(controller));
mediaArtifactsRouter.patch('/:id/pin', controller.pin.bind(controller));
