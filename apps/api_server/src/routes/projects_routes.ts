import { Router } from 'express';
import { AppError } from '../errors/app_error';
import { env } from '../config/env';
import { authenticateIfPresent, requireLocalOrCloudAuth } from '../middleware/auth_middleware';
import { ProjectsController } from '../controllers/projects_controller';

const controller = new ProjectsController();
export const projectsRouter = Router();

projectsRouter.use((_req, _res, next) => env.dbClient === 'sqlite' ? next() : next(new AppError(503, 'WORKSPACE_PROJECTS_UNAVAILABLE', 'Local workspace projects are unavailable on this server')));
projectsRouter.use(env.agentLocal ? authenticateIfPresent : requireLocalOrCloudAuth);

projectsRouter.get('/', controller.list.bind(controller));
projectsRouter.get('/:id/share-options', requireLocalOrCloudAuth, controller.shareOptions.bind(controller));
projectsRouter.get('/:id/members', requireLocalOrCloudAuth, controller.members.bind(controller));
projectsRouter.post('/:id/members', requireLocalOrCloudAuth, controller.grantMember.bind(controller));
projectsRouter.delete('/:id/members/:userId', requireLocalOrCloudAuth, controller.revokeMember.bind(controller));
projectsRouter.get('/:id', controller.getOne.bind(controller));
projectsRouter.post('/', requireLocalOrCloudAuth, controller.create.bind(controller));
projectsRouter.patch('/:id', controller.update.bind(controller));
projectsRouter.delete('/:id', controller.remove.bind(controller));
projectsRouter.post('/:id/refresh-vcs', controller.refreshVcs.bind(controller));
projectsRouter.get('/:id/branches', controller.getBranches.bind(controller));
projectsRouter.post('/:id/checkout', controller.checkout.bind(controller));
