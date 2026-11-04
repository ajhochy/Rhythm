export type GatewayMode = 'fixture' | 'live';
import { createLivePendingTriggers } from './pending-triggers';
export type GatewayService = 'api' | 'engine';

export interface GatewayDomainContracts {
  pendingTriggers?: ReturnType<typeof createLivePendingTriggers>;
  inspector?: ReturnType<typeof createInspectorGateway>;
  pty?: ReturnType<typeof createLivePtyGateway>;
  tasks?: TaskGateway;
  sessions?: SessionGateway;
  dashboard?: ReturnType<typeof createLiveDashboardGateway>;
  planner?: ReturnType<typeof createLivePlannerGateway>;
  rhythms?: ReturnType<typeof createLiveRhythmsGateway>;
  projects?: ReturnType<typeof createLiveProjectsGateway>;
  messages?: ReturnType<typeof createLiveMessagesGateway>;
  facilities?: ReturnType<typeof createLiveFacilitiesGateway>;
  automations?: ReturnType<typeof createLiveAutomationsGateway>;
  integrations?: ReturnType<typeof createLiveIntegrationsGateway>;
  liveArtifacts?: ReturnType<typeof createLiveArtifactsGateway>;
  userPreferences?: ReturnType<typeof createLiveUserPreferencesGateway>;
  notifications?: ReturnType<typeof createLiveNotificationsGateway>;
  memory?: ReturnType<typeof createLiveMemoryGateway>;
  permissions?: PermissionGateway;
  approvals?: ApprovalGateway;
  delegation?: DelegationGateway;
  mcp?: McpGateway;
  skills?: SkillGateway;
  schedules?: ScheduleGateway;
  mobileAccess?: MobileAccessGateway;
  commands?: CommandGateway;
  runQuality?: RunQualityGateway;
  usageBudget?: UsageBudgetGateway;
  cookbook?: CookbookGateway;
  research?: ResearchGateway;
  designs?: DesignsGateway;
  orgProposals?: OrgProposalsGateway;
  runOutcomes?: RunOutcomesGateway;
  autoPromotion?: AutoPromotionGateway;
  workspaceMembers?: ReturnType<typeof createLiveWorkspaceMembersGateway>;
  settings?: ReturnType<typeof createLiveSettingsGateway>;
  runtime?: RuntimeGateway;
  dayflow?: DayflowGateway;
  sharedAgents?: SharedAgentsPort;
  remoteSessions?: RemoteSessionsGateway;
  workstreams?: WorkstreamGateway;
  coordinatorConversations?: CoordinatorConversationGateway;
  /** Authenticated, root-scoped Dayflow source management only. */
  dayflowSourceConsent?: DayflowSourceConsentGateway;
}

export interface GatewayHealth {
  service: GatewayService;
  state: 'fixture' | 'healthy';
}

export interface RendererGateway {
  readonly mode: GatewayMode;
  readonly environment: { apiPort: string; enginePort: string; apiBase: string } | null;
  readonly domains: GatewayDomainContracts;
  readonly health: {
    api(): Promise<GatewayHealth>;
    engine(): Promise<GatewayHealth>;
  };
  unsupported(operation: string): Promise<never>;
}

export interface LiveGatewayConfig {
  apiBase: string;
  engineBase: string;
  productionApiBase: string;
  qualificationLocalProductionApiBase?: string;
  expectedApiBase?: string;
  expectedEngineBase?: string;
  taskToken?: string;
  mcpReady?: () => Promise<void>;
}

export interface GatewayEnvironment {
  mode?: string;
  apiBase?: string;
  engineBase?: string;
  productionApiBase?: string;
  qualificationLocalProductionApiBase?: string;
  expectedApiBase?: string;
  expectedEngineBase?: string;
  taskToken?: string;
  mcpReady?: () => Promise<void>;
}

type Fetcher = typeof fetch;

// Shipping Electron and Flutter share the same local Rhythm runtime. Alternate loopback ports are
// allowed only when the trusted host supplies matching expectedApiBase/expectedEngineBase values
// (the hermetic test path); they must never become production defaults again.
const ports: Record<GatewayService, string> = { api: '4001', engine: '4096' };

export function validateLiveBase(value: string | undefined, service: GatewayService, expectedValue?: string): string {
  const fallback = `http://127.0.0.1:${ports[service]}`;
  let expected: string;
  try {
    const url = new URL(expectedValue ?? fallback);
    const port = Number(url.port);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || port < 1024 || port > 65535 || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
    expected = `http://127.0.0.1:${port}`;
  } catch {
    throw new Error(`Live configuration error: trusted ${service} expected base must be plain loopback HTTP on an unprivileged port`);
  }
  if (!value || (value !== expected && value !== `${expected}/`)) {
    throw new Error(`Live configuration error: ${service} base must be exactly ${expected}`);
  }
  return expected;
}

export function validateProductionApiBase(value: string | undefined): string {
  try {
    return normalizeRemoteProductionApiBase(value);
  } catch {
    throw new Error('Live configuration error: production API base must be a remote HTTPS URL without credentials, query, or fragment');
  }
}

const unsupported = (mode: GatewayMode, operation: string) =>
  Promise.reject(new Error(`${mode} gateway unsupported domain operation: ${operation}`));

export function createFixtureGateway(_fetcher?: Fetcher): RendererGateway {
  return {
    mode: 'fixture',
    environment: null,
    domains: {},
    health: {
      api: async () => ({ service: 'api', state: 'fixture' }),
      engine: async () => ({ service: 'engine', state: 'fixture' }),
    },
    unsupported: (operation) => unsupported('fixture', operation),
  };
}

export function createLiveGateway(config: LiveGatewayConfig, fetcher: Fetcher = fetch): RendererGateway {
  const apiBase = validateLiveBase(config.apiBase, 'api', config.expectedApiBase);
  const engineBase = validateLiveBase(config.engineBase, 'engine', config.expectedEngineBase);
  if (apiBase === engineBase) throw new Error('Live configuration error: API and engine expected bases must use distinct ports');
  // The native host grants a local origin only after validating a private, exact-build fixture.
  // Browser/Vite configuration has no path to supply the grant in main.tsx. Keep every other
  // production origin subject to the normal remote HTTPS validator.
  const fixtureLocalBase = 'http://127.0.0.1:4001';
  const sandboxApiBase = `http://127.0.0.1:${QUALIFICATION_SANDBOX_PORTS.api}`;
  const sandboxEngineBase = `http://127.0.0.1:${QUALIFICATION_SANDBOX_PORTS.engine}`;
  const qualificationLocalOrigin = config.qualificationLocalProductionApiBase === apiBase
    && config.productionApiBase === apiBase && (apiBase === fixtureLocalBase
      || (apiBase === sandboxApiBase && engineBase === sandboxEngineBase
        && config.expectedApiBase === sandboxApiBase && config.expectedEngineBase === sandboxEngineBase));
  const productionApiBase = qualificationLocalOrigin
    ? apiBase : validateProductionApiBase(config.productionApiBase);
  const localFetcher: Fetcher = (input, init) => {
    const headers = new Headers(init?.headers);
    // Only the validated private actor uses its seeded ordinary session for owner-scoped local
    // routes. Normal local calls still strip cloud Authorization for AGENT_LOCAL as before.
    if (!qualificationLocalOrigin) headers.delete('authorization');
    return fetcher(input, { ...init, headers });
  };

  const check = async (service: GatewayService, url: string): Promise<GatewayHealth> => {
    try {
      const response = await fetcher(url, { method: 'GET', signal: AbortSignal.timeout(4_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return { service, state: 'healthy' };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${service === 'api' ? 'API' : 'Engine'} health failed: ${detail}`, { cause: error });
    }
  };

  return {
    mode: 'live',
    environment: { apiPort: new URL(apiBase).port, enginePort: new URL(engineBase).port, apiBase },
    // The signed-in cloud bearer belongs only on production requests. The local API mirrors
    // Flutter's localHeaders() trust boundary: a present cloud bearer must be omitted because
    // AGENT_LOCAL fails closed on invalid Authorization instead of using the local bypass.
    domains: {
      inspector: createInspectorGateway(apiBase, productionApiBase, config.taskToken, fetcher, localFetcher),
      pty: createLivePtyGateway(apiBase, localFetcher),
      tasks: createLiveTasksGateway(productionApiBase, config.taskToken, fetcher),
      sessions: createLiveSessionsGateway(apiBase, config.taskToken, localFetcher),
      dashboard: createLiveDashboardGateway(productionApiBase, config.taskToken, fetcher),
      planner: createLivePlannerGateway(productionApiBase, config.taskToken, fetcher),
      rhythms: createLiveRhythmsGateway(productionApiBase, config.taskToken, fetcher),
      projects: createLiveProjectsGateway(productionApiBase, config.taskToken, fetcher),
      messages: createLiveMessagesGateway(productionApiBase, config.taskToken, fetcher),
      facilities: createLiveFacilitiesGateway(productionApiBase, config.taskToken, fetcher),
      automations: createLiveAutomationsGateway(productionApiBase, config.taskToken, fetcher),
      integrations: createLiveIntegrationsGateway(productionApiBase, config.taskToken, fetcher),
      liveArtifacts: createLiveArtifactsGateway(productionApiBase, config.taskToken, fetcher),
      userPreferences: createLiveUserPreferencesGateway(productionApiBase, config.taskToken, fetcher),
      notifications: createLiveNotificationsGateway(productionApiBase, config.taskToken, fetcher),
      memory: createLiveMemoryGateway(apiBase, config.taskToken, localFetcher),
      permissions: createLivePermissionGateway(apiBase, config.taskToken, localFetcher),
      // Human approval surfaces skip the AGENT_LOCAL bypass and require the cloud bearer (agent_approvals_routes.ts).
      approvals: createLiveApprovalGateway(apiBase, config.taskToken, fetcher),
      pendingTriggers: createLivePendingTriggers(apiBase, config.taskToken, fetcher),
      delegation: createLiveDelegationGateway(apiBase, config.taskToken, localFetcher),
      mcp: createLiveMcpGateway(apiBase, config.taskToken, localFetcher, config.mcpReady),
      skills: createLiveSkillGateway(apiBase, config.taskToken, localFetcher),
      schedules: createLiveScheduleGateway(apiBase, config.taskToken, localFetcher, config.mcpReady),
      mobileAccess: createLiveMobileAccessGateway(apiBase, config.taskToken, localFetcher),
      commands: createLiveCommandGateway(apiBase, config.taskToken, localFetcher),
      runQuality: createLiveRunQualityGateway(apiBase, config.taskToken, localFetcher),
      usageBudget: createLiveUsageBudgetGateway(apiBase, config.taskToken, localFetcher),
      cookbook: createLiveCookbookGateway(apiBase, config.taskToken, localFetcher),
      research: createLiveResearchGateway(apiBase, config.taskToken, localFetcher),
      designs: createLiveDesignsGateway(apiBase, config.taskToken, localFetcher),
      orgProposals: createLiveOrgProposalsGateway(apiBase, config.taskToken, localFetcher),
      runOutcomes: createLiveRunOutcomesGateway(apiBase, config.taskToken, localFetcher),
      autoPromotion: createLiveAutoPromotionGateway(productionApiBase, config.taskToken, fetcher),
      workspaceMembers: createLiveWorkspaceMembersGateway(productionApiBase, config.taskToken, fetcher),
      settings: createLiveSettingsGateway(productionApiBase, config.taskToken, fetcher),
      runtime: createLiveRuntimeGateway(apiBase, localFetcher),
      dayflow: createLiveDayflowGateway(apiBase, localFetcher),
      sharedAgents: createLiveSharedAgentsPort(apiBase, config.taskToken, createLiveSessionsGateway(apiBase, config.taskToken, localFetcher), fetcher),
      // #1374 — undefined outside the Electron shell (plain browser preview, or a build with the
      // RHYTHM_REMOTE_ATTACH kill switch off); the gateway itself reports `enabled: false` then.
      remoteSessions: createLiveRemoteSessionsGateway(
        typeof window === 'undefined' ? undefined
          : (window as unknown as { rhythmShell?: { remoteEnvironments?: RemoteEnvironmentsBridge } }).rhythmShell?.remoteEnvironments,
      ),
      workstreams: createLiveWorkstreamsGateway(apiBase, config.taskToken, fetcher),
      // Coordinator is the one protected local surface that requires the
      // signed-in bearer (requireLocalOrCloudAuth). Keep localFetcher for all
      // established local routes, where its credential stripping is required.
      coordinatorConversations: createLiveCoordinatorConversationGateway(apiBase, fetcher, undefined, config.taskToken),
      // This is another protected local route. It intentionally keeps the
      // signed-in bearer while established local routes continue to strip it.
      dayflowSourceConsent: createLiveDayflowSourceConsentGateway(apiBase, fetcher, config.taskToken),
    },
    health: {
      api: () => check('api', `${apiBase}/health`),
      engine: () => check('engine', `${engineBase}/global/health`),
    },
    unsupported: (operation) => unsupported('live', operation),
  };
}

export function composeGateway(environment: GatewayEnvironment): RendererGateway {
  if (!environment.mode || environment.mode === 'fixture') return createFixtureGateway();
  if (environment.mode !== 'live') {
    throw new Error('Live configuration error: gateway mode must be fixture or live');
  }
  return createLiveGateway({
    apiBase: environment.apiBase ?? '',
    engineBase: environment.engineBase ?? '',
    productionApiBase: environment.productionApiBase ?? '',
    qualificationLocalProductionApiBase: environment.qualificationLocalProductionApiBase,
    expectedApiBase: environment.expectedApiBase,
    expectedEngineBase: environment.expectedEngineBase,
    taskToken: environment.taskToken,
    mcpReady: environment.mcpReady,
  });
}
import { createLiveTasksGateway, type TaskGateway } from './tasks';
import { createInspectorGateway } from './inspector';
import { createLivePtyGateway } from './pty';
import { createLiveSessionsGateway, type SessionGateway } from './sessions';
import { createLiveDashboardGateway } from './dashboard';
import { createLivePlannerGateway } from './planner';
import { createLiveRhythmsGateway } from './rhythms';
import { createLiveProjectsGateway } from './projects';
import { createLiveMessagesGateway } from './messages';
import { createLiveFacilitiesGateway } from './facilities';
import { createLiveAutomationsGateway } from './automations';
import { createLiveIntegrationsGateway } from './integrations';
import { createLiveArtifactsGateway, type LiveArtifactsGateway } from './live-artifacts';
import { normalizeRemoteProductionApiBase } from '../../../shared/production-api-base.mjs';
import { QUALIFICATION_SANDBOX_PORTS } from '../../../shared/qualification-runtime-ports.mjs';
import { createLiveUserPreferencesGateway } from './user-preferences';
import { createLiveNotificationsGateway } from './notifications';
import { createLiveMemoryGateway } from './memory';
import { createLivePermissionGateway, type PermissionGateway } from './permissions';
import { createLiveApprovalGateway, type ApprovalGateway } from './approvals';
import { createLiveDelegationGateway, type DelegationGateway } from './delegation';
import { createLiveMcpGateway, type McpGateway } from './mcp';
import { createLiveSkillGateway, type SkillGateway } from './skills';
import { createLiveScheduleGateway, type ScheduleGateway } from './schedules';
import { createLiveMobileAccessGateway, type MobileAccessGateway } from './mobile-access';
import { createLiveCommandGateway, type CommandGateway } from './commands';
import { createLiveRunQualityGateway, type RunQualityGateway } from './run-quality';
import { createLiveUsageBudgetGateway, type UsageBudgetGateway } from './usage-budget';
import { createLiveCookbookGateway, type CookbookGateway } from './cookbook';
import { createLiveResearchGateway, type ResearchGateway } from './research';
import { createLiveDesignsGateway, type DesignsGateway } from './designs';
import { createLiveOrgProposalsGateway, type OrgProposalsGateway } from './org-proposals';
import { createLiveRunOutcomesGateway, type RunOutcomesGateway } from './run-outcomes';
import { createLiveAutoPromotionGateway, type AutoPromotionGateway } from './auto-promotion';
import { createLiveWorkspaceMembersGateway } from './workspace-members';
import { createLiveSettingsGateway } from './settings';
import { createLiveRuntimeGateway, type RuntimeGateway } from './runtime';
import { createLiveDayflowGateway, type DayflowGateway } from './dayflow';
import { createLiveWorkstreamsGateway, type WorkstreamGateway } from './workstreams';
import { createLiveCoordinatorConversationGateway, type CoordinatorConversationGateway } from './coordinator-conversations';
import { createLiveDayflowSourceConsentGateway, type DayflowSourceConsentGateway } from './dayflow-source-consent';
import { createLiveSharedAgentsPort } from './shared-agents';
import type { SharedAgentsPort } from '@ajhochy/rhythm-workspace-ui';
import { createLiveRemoteSessionsGateway, type RemoteEnvironmentsBridge, type RemoteSessionsGateway } from './remote-sessions';
