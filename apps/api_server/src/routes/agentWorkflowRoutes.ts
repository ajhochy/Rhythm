import { Router } from 'express';
import { authenticateIfPresent, requireAuth } from '../middleware/auth_middleware';
import { env } from '../config/env';
import { AgentWorkflowController } from '../controllers/agentWorkflowController';

const router = Router();
const controller = new AgentWorkflowController();

// #1485 S3a-1 — Flutter start/get/cancel send no bearer for local-agent
// routes, so AGENT_LOCAL must not REQUIRE one (mirrors agentCookbookRoutes.ts).
// It must still resolve one: with no middleware a bearer-authenticated start
// persisted an ownerless run, whose agent stages became ownerless chats that
// the Dayflow provider guard holds as history_ambiguous.
router.use(env.agentLocal ? authenticateIfPresent : requireAuth);

router.post('/', (req, res, next) => controller.start(req, res, next));
router.get('/:id', (req, res, next) => controller.get(req, res, next));
router.post('/:id/cancel', (req, res, next) => controller.cancel(req, res, next));

export default router;
