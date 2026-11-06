import { Router } from 'express';
import { requireAuth, requireLocalOrCloudAuth } from '../middleware/auth_middleware';
import { env } from '../config/env';
import { OrgProposalsController } from '../controllers/org_proposals_controller';
import { OrgReviewerController } from '../controllers/org_reviewer_controller';
import { OrgEvaluationsController } from '../controllers/org_evaluations_controller';
import { requireDesktopHumanCapability } from '../security/human_approval_security';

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

// Private candidate bodies and decisions never inherit the old tokenless
// loopback bypass. Signed reviewer/worker surfaces above authenticate separately.
router.use((req, res, next) => (env.agentLocal && !req.mobileDevice
  ? requireLocalOrCloudAuth : requireAuth)(req, res, next));

router.get('/', (req, res, next) => controller.list(req, res, next));
router.get('/evaluations/settings', (req, res, next) => evaluationsController.settings(req, res, next));
router.patch('/evaluations/settings', (req, res, next) => evaluationsController.saveSettings(req, res, next));
router.get('/evaluations', (req, res, next) => evaluationsController.list(req, res, next));
router.get('/evaluations/:id', (req, res, next) => evaluationsController.detail(req, res, next));
router.post('/tool-install', (req, res, next) => controller.createToolInstall(req, res, next));
router.post('/:id/revise', (req, res, next) => controller.revise(req, res, next));
// A reviewer can hold the ordinary account bearer. Applying its recommendation
// additionally requires the separate capability held by the signed desktop.
router.post('/:id/prepare-generated-skill', requireDesktopHumanCapability, (req, res, next) => controller.prepareGeneratedSkill(req, res, next));
router.post('/:id/prepare-created-skill-grant', requireDesktopHumanCapability, (req, res, next) => controller.prepareCreatedSkillGrant(req, res, next));
router.post('/:id/approve', env.agentLocal ? requireLocalOrCloudAuth : requireAuth,
  requireDesktopHumanCapability, (req, res, next) => controller.approve(req, res, next));
router.post('/:id/reject', (req, res, next) => controller.reject(req, res, next));
router.post('/:id/revert', requireDesktopHumanCapability, (req, res, next) => controller.revert(req, res, next));
// W6 — declare a controlled experiment over this proposal (operator-supplied
// evidence bundle). The only production path that opens an experiment.
router.post('/:id/experiment', requireDesktopHumanCapability, (req, res, next) => controller.declareExperiment(req, res, next));

export default router;
