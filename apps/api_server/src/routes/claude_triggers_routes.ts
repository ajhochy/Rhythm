import { Router } from 'express';
import { env } from '../config/env';
import { authenticateIfPresent, requireAuth, requireLocalOrCloudAuth } from '../middleware/auth_middleware';
import { ClaudeTriggersController } from '../controllers/claude_triggers_controller';

const router = Router();
const controller = new ClaudeTriggersController();

router.use((req, res, next) => {
  void (env.agentLocal
    ? authenticateIfPresent(req, res, next)
    : requireAuth(req, res, next));
});

router.get('/', (req, res, next) => controller.list(req, res, next));
router.post('/:id/open-draft', (req, res, next) => {
  void (env.agentLocal ? requireLocalOrCloudAuth(req, res, next) : requireAuth(req, res, next));
}, (req, res, next) => controller.openDraft(req, res, next));
router.delete('/:id', (req, res, next) => controller.remove(req, res, next));

export default router;
