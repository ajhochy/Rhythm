import { Router } from 'express';
import { authenticateIfPresent, requireAuth } from '../middleware/auth_middleware';
import { env } from '../config/env';
import { OrgProposalsController } from '../controllers/org_proposals_controller';
import { OrgReviewerController } from '../controllers/org_reviewer_controller';
import { OrgEvaluationsController } from '../controllers/org_evaluations_controller';

const router = Router();
const controller = new OrgProposalsController();
const reviewerController = new OrgReviewerController();
const evaluationsController = new OrgEvaluationsController();

// Engine children use an ephemeral loopback lease, not operator auth. The
// handler validates peer, bearer, job, stage, and model independently.
router.post('/evaluations/provider/:leaseId/v1/responses', (req, res, next) => evaluationsController.provider(req, res, next));
router.post('/evaluations/provider/:leaseId/v1/messages', (req, res, next) => evaluationsController.provider(req, res, next));
// Signed reviewer endpoints authenticate independently of desktop Bearer
// state. They accept only the engine-signed trustedCall envelope.
router.post('/reviewer/context', (req, res, next) => reviewerController.context(req, res, next));
router.post('/reviewer/session', (req, res, next) => reviewerController.session(req, res, next));
router.post('/reviewer/catalog', (req, res, next) => reviewerController.catalog(req, res, next));
router.post('/reviewer', (req, res, next) => reviewerController.submit(req, res, next));

/**
 * Local agent-server auth posture — same as agent-webhooks/agent-cookbook:
 * the AGENT_LOCAL bypass is scoped to localhost-only traffic (the embedded
 * api_server process for the desktop app) and is never exposed externally.
 */
if (env.agentLocal) {
  router.use((req, res, next) => {
    // The paired mobile gateway has already verified Device identity. Keep it
    // on requireAuth rather than parsing its Device token as a desktop Bearer.
    if (req.mobileDevice) return requireAuth(req, res, next);
    return authenticateIfPresent(req, res, next);
  });
} else {
  router.use(requireAuth);
}

router.get('/', (req, res, next) => controller.list(req, res, next));
router.get('/evaluations/settings', (req, res, next) => evaluationsController.settings(req, res, next));
router.patch('/evaluations/settings', (req, res, next) => evaluationsController.saveSettings(req, res, next));
router.get('/evaluations', (req, res, next) => evaluationsController.list(req, res, next));
router.get('/evaluations/:id', (req, res, next) => evaluationsController.detail(req, res, next));
router.post('/tool-install', (req, res, next) => controller.createToolInstall(req, res, next));
router.post('/:id/revise', (req, res, next) => controller.revise(req, res, next));
router.post('/:id/approve', (req, res, next) => controller.approve(req, res, next));
router.post('/:id/reject', (req, res, next) => controller.reject(req, res, next));
router.post('/:id/revert', (req, res, next) => controller.revert(req, res, next));
// W6 — declare a controlled experiment over this proposal (operator-supplied
// evidence bundle). The only production path that opens an experiment.
router.post('/:id/experiment', (req, res, next) => controller.declareExperiment(req, res, next));

export default router;
