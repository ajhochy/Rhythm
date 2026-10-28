import { Router } from 'express';
import { authenticateIfPresent, requireAuth } from '../middleware/auth_middleware';
import { env } from '../config/env';
import { AgentCookbookController } from '../controllers/agentCookbookController';

const router = Router();
const controller = new AgentCookbookController();

// Tokenless loopback calls stay allowed, but resolve the desktop's bearer or its
// sole signed-in user (as research/sessions/schedules do) so a created recipe is
// owned by that actor instead of silently org-global.
router.use(env.agentLocal ? authenticateIfPresent : requireAuth);

router.get('/', (req, res, next) => controller.list(req, res, next));
router.get('/:id', (req, res, next) => controller.get(req, res, next));
router.post('/', (req, res, next) => controller.create(req, res, next));
router.post('/:id/run', (req, res, next) => controller.runRecipe(req, res, next));
router.patch('/:id', (req, res, next) => controller.update(req, res, next));
router.delete('/:id', (req, res, next) => controller.remove(req, res, next));

export default router;
