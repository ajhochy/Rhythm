import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { WorkspaceAccessBoundary } from './components/WorkspaceAccessBoundary';
import { FixtureProvider } from './store';
import { composeGateway } from './gateway';
import { ensureRhythmMcp } from './gateway/mcp';
import { refreshSessionUser } from './gateway/session-user';
import { GatewayProvider } from './gateway/context';
import { AuthUserProvider, GoogleSignIn, type AuthLoginResponse, type AuthUser, type DesktopAuthBridge } from './gateway/auth';
import './styles.css';

const root = ReactDOM.createRoot(document.getElementById('root')!);
const environment = (import.meta as ImportMeta & { env: Record<string, string | undefined> }).env;
type DayflowDesktopStatus =
  | { status: 'ready'; version: string; build: string; identifier: string }
  | { status: 'unavailable'; code: string }
  | { status: 'unsupported'; code: string };

interface DayflowDesktopBridge {
  getDayflowDesktopStatus(): Promise<DayflowDesktopStatus>;
  openDayflowDesktop(): Promise<DayflowDesktopStatus>;
}

declare global {
  interface Window {
    rhythmShell?: {
      gateway?: {
        apiBase?: string;
        engineBase?: string;
        productionApiBase?: string;
        qualificationLocalProductionApiBase?: string;
      };
      auth?: DesktopAuthBridge;
      dayflowDesktop?: DayflowDesktopBridge;
      agentServer?: {
        status(): Promise<{ status: string; ownership?: 'electron' | 'external' | 'none'; owned: boolean; errorMessage?: string | null }>;
        onStatusChange?(callback: (status: { status: string; ownership?: 'electron' | 'external' | 'none'; owned: boolean; errorMessage?: string | null }) => void): () => void;
        restart(): Promise<{ ok: boolean; reason?: string; code?: string; status?: { errorMessage?: string | null } }>;
      };
      selectDirectory?: () => Promise<string | null>;
      saveFile?: (suggestedName: string, contents: string) => Promise<string | null>;
      openExternal?: (url: string) => Promise<void>;
    };
  }
}
const runtimeGateway = window.rhythmShell;
const gatewayMode = environment.VITE_RHYTHM_GATEWAY_MODE;
const apiBase = runtimeGateway?.gateway?.apiBase ?? environment.VITE_RHYTHM_API_BASE;
const engineBase = runtimeGateway?.gateway?.engineBase ?? environment.VITE_RHYTHM_ENGINE_BASE;
const productionApiBase = runtimeGateway?.gateway?.productionApiBase ?? environment.VITE_RHYTHM_PRODUCTION_API_BASE;
// Electron owns and freezes runtimeGateway. Browser-only alternate ports require a separate,
// explicit test expectation so a configured URL can never declare itself trusted.
const expectedApiBase = runtimeGateway ? apiBase : environment.VITE_RHYTHM_EXPECTED_API_BASE;
const expectedEngineBase = runtimeGateway ? engineBase : environment.VITE_RHYTHM_EXPECTED_ENGINE_BASE;

const renderGateway = (taskToken?: string, user?: AuthUser, mcpReady?: () => Promise<void>) => {
  const gateway = composeGateway({
    mode: gatewayMode,
    apiBase,
    engineBase,
    productionApiBase,
    // This authority comes only from Electron's verified fixture actor; Vite env cannot grant it.
    qualificationLocalProductionApiBase: runtimeGateway?.gateway?.qualificationLocalProductionApiBase,
    expectedApiBase,
    expectedEngineBase,
    taskToken,
    mcpReady,
  });
  const app = <WorkspaceAccessBoundary><FixtureProvider><App /></FixtureProvider></WorkspaceAccessBoundary>;
  root.render(
    <React.StrictMode>
      <GatewayProvider gateway={gateway}>
        {user ? <AuthUserProvider user={user} auth={runtimeGateway?.auth}>{app}</AuthUserProvider> : app}
      </GatewayProvider>
    </React.StrictMode>,
  );
};

const renderStartupError = (error: unknown) => {
  const detail = error instanceof Error ? error.message : String(error);
  root.render(
    <main role="alert" style={{ maxWidth: 640, margin: '15vh auto', padding: 24 }}>
      <h1>Live gateway could not start</h1>
      <p>{detail}</p>
      <p>This live build is not configured. Set the Electron host runtime environment or explicit Vite development values, then restart.</p>
    </main>,
  );
};

try {
  // TEST-ONLY override: existing Vite/Playwright live harnesses inject this disposable bearer.
  // The packaged build neutralizes this value, and the Electron host never exposes a token.
  const testOnlyToken = environment.VITE_RHYTHM_LIVE_TOKEN;
  if (gatewayMode === 'live' && !testOnlyToken) {
    if (!apiBase || !engineBase || !productionApiBase) {
      // A missing ADDRESS and a missing TOKEN are different failures and must not share one state.
      // Signing in cannot supply an API address, so this is a fatal configuration error rather than
      // a signed-out state. slice-2-c5-ui requires exactly that: requested-live with invalid
      // configuration renders a fatal error and never silently mounts the fixture workspace.
      // Routing it through renderNotConfigured() conflated the two and regressed the M1 gate.
      renderStartupError(new Error(
        'Live configuration error: local API, engine, and production API addresses must come from the Electron host runtime or explicit Vite development values.',
      ));
    } else {
      let authGeneration = 0;
      const onAuthenticated = (login: AuthLoginResponse) => {
        const expected = ++authGeneration;
        // Share one installation per authenticated document. A failed attempt
        // remains retryable through the MCP inspector's existing Retry action.
        let pending: Promise<void> | null = null;
        let ready = false;
        const mcpReady = () => {
          if (ready) return Promise.resolve();
          if (!pending) pending = ensureRhythmMcp(apiBase, productionApiBase, login.sessionToken)
            .then(() => { ready = true; }, (error) => { pending = null; throw error; });
          return pending;
        };
        void mcpReady().catch((error) => console.warn('[rhythm-mcp] ensure failed', error));
        // A restored session carries the user frozen at sign-in; render with the server's current record
        // (e.g. artifact tabs saved since) so identity-bound preferences restore. Failure keeps the cached user.
        void refreshSessionUser(login, productionApiBase).then((user) => {
          if (expected !== authGeneration) return;
          try { renderGateway(login.sessionToken, user, mcpReady); } catch (error) { renderStartupError(error); }
        });
      };
      const renderSignIn = () => {
        authGeneration++;
        root.render(<React.StrictMode><GoogleSignIn auth={runtimeGateway?.auth} onAuthenticated={onAuthenticated} /></React.StrictMode>);
      };
      const restore = runtimeGateway?.auth?.currentSession;
      if (restore) {
        const expected = authGeneration;
        void restore().then((restored) => {
          if (expected !== authGeneration) return;
          if (restored) onAuthenticated(restored); else renderSignIn();
        }).catch(() => { if (expected === authGeneration) renderSignIn(); });
      }
      else renderSignIn();
    }
  } else if (gatewayMode === 'live' && testOnlyToken && apiBase) {
    // TEST-ONLY: name the token's user so user-scoped surfaces (the Rhythm
    // Coordinator entry) work in a browser against an isolated sandbox.
    void fetch(`${apiBase.replace(/\/$/, '')}/auth/me`, { headers: { authorization: `Bearer ${testOnlyToken}` } })
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { user?: AuthUser } | null) => renderGateway(testOnlyToken, body?.user))
      .catch(() => renderGateway(testOnlyToken))
      .catch(renderStartupError);
  } else {
    renderGateway(testOnlyToken);
  }
} catch (error) {
  renderStartupError(error);
}
