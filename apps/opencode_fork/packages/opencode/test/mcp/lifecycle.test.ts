import { expect, mock, beforeEach } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import type { MCP as MCPNS } from "../../src/mcp/index"
import { testEffect } from "../lib/effect"
import { provideInstance, tmpdir } from "../fixture/fixture"

// --- Mock infrastructure ---

// Per-client state for controlling mock behavior
interface MockClientState {
  tools: Array<{ name: string; description?: string; inputSchema: object; outputSchema?: object; _meta?: object }>
  listToolsCalls: number
  requestCalls: number
  toolCalls: number
  resourceReads: number
  listToolsShouldFail: boolean
  listToolsError: string
  listPromptsShouldFail: boolean
  listResourcesShouldFail: boolean
  listPromptsShouldHang: boolean
  capabilities: Record<string, object>
  prompts: Array<{ name: string; description?: string }>
  resources: Array<{ name: string; uri: string; description?: string }>
  closed: boolean
  notificationHandlers: Map<unknown, (...args: any[]) => any>
}

const clientStates = new Map<string, MockClientState>()
let lastCreatedClientName: string | undefined
let connectShouldFail = false
let connectShouldHang = false
let connectError = "Mock transport cannot connect"
let holdToolCalls = false
let releaseToolCall: (() => void) | undefined
let holdClientClose = false
let clientCloseStarted: (() => void) | undefined
let releaseClientClose: (() => void) | undefined
// Tracks how many Client instances were created (detects leaks)
let clientCreateCount = 0
// Tracks how many times transport.close() is called across all mock transports
let transportCloseCount = 0

function getOrCreateClientState(name?: string): MockClientState {
  const key = name ?? "default"
  let state = clientStates.get(key)
  if (!state) {
    state = {
      tools: [{ name: "test_tool", description: "A test tool", inputSchema: { type: "object", properties: {} } }],
      listToolsCalls: 0,
      requestCalls: 0,
      toolCalls: 0,
      resourceReads: 0,
      listToolsShouldFail: false,
      listToolsError: "listTools failed",
      listPromptsShouldFail: false,
      listResourcesShouldFail: false,
      listPromptsShouldHang: false,
      capabilities: { tools: {}, prompts: {}, resources: {} },
      prompts: [],
      resources: [],
      closed: false,
      notificationHandlers: new Map(),
    }
    clientStates.set(key, state)
  }
  return state
}

// Mock transport that succeeds or fails based on connectShouldFail / connectShouldHang
class MockStdioTransport {
  stderr: null = null
  pid = 12345
  // oxlint-disable-next-line no-useless-constructor
  constructor(_opts: any) {}
  async start() {
    if (connectShouldHang) return new Promise<void>(() => {}) // never resolves
    if (connectShouldFail) throw new Error(connectError)
  }
  async close() {
    transportCloseCount++
  }
}

class MockStreamableHTTP {
  // oxlint-disable-next-line no-useless-constructor
  constructor(_url: URL, _opts?: any) {}
  async start() {
    if (connectShouldHang) return new Promise<void>(() => {}) // never resolves
    if (connectShouldFail) throw new Error(connectError)
  }
  async close() {
    transportCloseCount++
  }
  async finishAuth() {}
}

class MockSSE {
  // oxlint-disable-next-line no-useless-constructor
  constructor(_url: URL, _opts?: any) {}
  async start() {
    if (connectShouldHang) return new Promise<void>(() => {}) // never resolves
    if (connectShouldFail) throw new Error(connectError)
  }
  async close() {
    transportCloseCount++
  }
}

void mock.module("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: MockStdioTransport,
}))

void mock.module("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: MockStreamableHTTP,
}))

void mock.module("@modelcontextprotocol/sdk/client/sse.js", () => ({
  SSEClientTransport: MockSSE,
}))

void mock.module("@modelcontextprotocol/sdk/client/auth.js", () => ({
  UnauthorizedError: class extends Error {
    constructor() {
      super("Unauthorized")
    }
  },
}))

// Mock Client that delegates to per-name MockClientState
void mock.module("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class MockClient {
    _state!: MockClientState
    transport: any

    constructor(_opts: any) {
      clientCreateCount++
    }

    async connect(transport: { start: () => Promise<void> }) {
      this.transport = transport
      await transport.start()
      // After successful connect, bind to the last-created client name
      this._state = getOrCreateClientState(lastCreatedClientName)
    }

    getServerCapabilities() {
      return this._state?.capabilities ?? {}
    }

    setNotificationHandler(schema: unknown, handler: (...args: any[]) => any) {
      this._state?.notificationHandlers.set(schema, handler)
    }

    async listTools() {
      if (this._state) this._state.listToolsCalls++
      if (this._state?.listToolsShouldFail) {
        throw new Error(this._state.listToolsError)
      }
      return { tools: this._state?.tools ?? [] }
    }

    async request(request: { method: string }, schema: { parse: (value: unknown) => unknown }) {
      if (this._state) this._state.requestCalls++
      if (request.method === "tools/list") return schema.parse({ tools: this._state?.tools ?? [] })
      throw new Error(`unsupported request: ${request.method}`)
    }

    async listPrompts() {
      if (this._state?.listPromptsShouldHang) return new Promise(() => {}) // never answers, like openmontage
      if (this._state?.listPromptsShouldFail) {
        throw new Error("listPrompts failed")
      }
      return { prompts: this._state?.prompts ?? [] }
    }

    async listResources() {
      if (this._state?.listResourcesShouldFail) {
        throw new Error("listResources failed")
      }
      return { resources: this._state?.resources ?? [] }
    }

    async callTool() {
      if (this._state) this._state.toolCalls++
      if (holdToolCalls) await new Promise<void>((resolve) => (releaseToolCall = resolve))
      return { content: [{ type: "text", text: "ok" }] }
    }

    async readResource({ uri }: { uri: string }) {
      this._state.resourceReads++
      return { contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: "<main>fixture</main>" }] }
    }

    async close() {
      if (holdClientClose) {
        clientCloseStarted?.()
        await new Promise<void>((resolve) => (releaseClientClose = resolve))
      }
      if (this._state) this._state.closed = true
    }
  },
}))

beforeEach(() => {
  clientStates.clear()
  lastCreatedClientName = undefined
  connectShouldFail = false
  connectShouldHang = false
  connectError = "Mock transport cannot connect"
  holdToolCalls = false
  releaseToolCall = undefined
  holdClientClose = false
  clientCloseStarted = undefined
  releaseClientClose = undefined
  clientCreateCount = 0
  transportCloseCount = 0
})

// Import after mocks
const { MCP, withRhythmSecurityContext } = await import("../../src/mcp/index")
const { McpOAuthCallback } = await import("../../src/mcp/oauth-callback")

const it = testEffect(MCP.defaultLayer)

function statusName(status: Record<string, MCPNS.Status> | MCPNS.Status, server: string) {
  if ("status" in status) return status.status
  return status[server]?.status
}

function appToolState(name: string) {
  lastCreatedClientName = name
  const state = getOrCreateClientState(name)
  state.capabilities = {
    tools: {},
    extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
  }
  state.tools = [
    {
      name: "test_tool",
      inputSchema: { type: "object", properties: {} },
      _meta: { ui: { resourceUri: "ui://app", visibility: ["model", "app"] } },
    },
  ]
  return state
}

function appOptions(sessionID: string, callID: string) {
  return withRhythmSecurityContext(
    { toolCallId: callID, messages: [] },
    { sdkSessionId: sessionID, turnId: "message", agentName: "agent", toolCallId: callID },
  )
}

function appOrigin(sessionID: string, callID: string, expiresAt: string, partID = `part-${callID}`, cwd = "/tmp/a") {
  return {
    sessionID,
    callID,
    serverName: "app-server",
    cwd,
    resourceUri: "ui://app",
    expiresAt,
    part: { sessionID, messageID: "message", partID },
  }
}

// ========================================================================
// Test: tools() are cached after connect
// ========================================================================

it.instance(
  "status, catalog, and an explicit empty allowlist never acquire configured MCP transports",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        expect((yield* mcp.status()).allowed.status).toBe("configured")
        const catalog = mcp.catalog ? yield* mcp.catalog() : []
        expect(catalog).toEqual([])
        expect(clientCreateCount).toBe(0)

        expect(Object.keys(yield* mcp.tools({ servers: [], tools: [] }))).toEqual([])
        expect(clientCreateCount).toBe(0)
      }),
    ),
  {
    config: {
      mcp: {
        allowed: { type: "local", command: ["echo", "allowed"] },
        denied: { type: "local", command: ["echo", "denied"] },
      },
    },
  },
)

it.instance(
  "an allowlisted server acquires only its own transport",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const tools = yield* mcp.tools({ servers: ["allowed"], tools: [] })
        expect(Object.keys(tools)).toEqual(["allowed_test_tool"])
        expect(clientCreateCount).toBe(1)

        expect(Object.keys(yield* mcp.tools({ servers: [], tools: [] }))).toEqual([])
        expect(clientCreateCount).toBe(1)
      }),
    ),
  {
    config: {
      mcp: {
        allowed: { type: "local", command: ["echo", "allowed"] },
        denied: { type: "local", command: ["echo", "denied"] },
      },
    },
  },
)

it.instance(
  "an explicit composed tool key acquires only its configured server",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const tools = yield* mcp.tools({ servers: [], tools: ["allowed_test_tool"] })
        expect(Object.keys(tools)).toEqual(["allowed_test_tool"])
        expect(clientCreateCount).toBe(1)
      }),
    ),
  {
    config: {
      mcp: {
        allowed: { type: "local", command: ["echo", "allowed"] },
        denied: { type: "local", command: ["echo", "denied"] },
      },
    },
  },
)

it.instance(
  "an advertised tool re-acquires its configured transport after idle grace",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const prior = process.env.RHYTHM_MCP_IDLE_GRACE_MS
        process.env.RHYTHM_MCP_IDLE_GRACE_MS = "0"
        try {
          const tool = (yield* mcp.tools({ servers: ["leased"], tools: [] }))["leased_test_tool"]
          expect(tool?.execute).toBeDefined()
          yield* Effect.promise(() => tool?.execute?.({}, { toolCallId: "lease", messages: [] }) ?? Promise.resolve())
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)))
          expect((yield* mcp.status()).leased.status).toBe("configured")
          expect(clientStates.get("default")?.toolCalls).toBe(1)
          expect(clientStates.get("default")?.closed).toBe(true)
          expect(mcp.catalog ? yield* mcp.catalog() : []).toEqual(["leased_test_tool"])

          yield* Effect.promise(() => tool?.execute?.({}, { toolCallId: "after-grace", messages: [] }) ?? Promise.resolve())
          expect(clientCreateCount).toBe(2)
          expect(clientStates.get("default")?.toolCalls).toBe(2)
        } finally {
          if (prior === undefined) delete process.env.RHYTHM_MCP_IDLE_GRACE_MS
          else process.env.RHYTHM_MCP_IDLE_GRACE_MS = prior
        }
      }),
    ),
  { config: { mcp: { leased: { type: "local", command: ["echo", "leased"] } } } },
)

it.instance(
  "concurrent discovery owners share one transport acquisition",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        yield* Effect.all(Array.from({ length: 12 }, () => mcp.tools({ servers: ["leased"], tools: [] })), {
          concurrency: "unbounded",
        })
        expect(clientCreateCount).toBe(1)
      }),
    ),
  { config: { mcp: { leased: { type: "local", command: ["echo", "leased"] } } } },
)

it.instance(
  "replacement waits for an active leased tool call before closing its transport",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "replace-active"
        const firstState = getOrCreateClientState("replace-active")
        yield* mcp.add("replace-active", { type: "local", command: ["echo", "first"] })
        const tool = (yield* mcp.tools({ servers: ["replace-active"], tools: [] }))["replace-active_test_tool"]
        expect(tool?.execute).toBeDefined()

        holdToolCalls = true
        const active = tool!.execute!({}, { toolCallId: "active", messages: [] })
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)))

        clientStates.delete("replace-active")
        const secondState = getOrCreateClientState("replace-active")
        const replacement = yield* mcp
          .add("replace-active", { type: "local", command: ["echo", "second"] })
          .pipe(Effect.forkScoped)
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)))
        expect(firstState.closed).toBe(false)

        releaseToolCall?.()
        yield* Effect.promise(() => active)
        yield* Fiber.join(replacement)
        expect(firstState.closed).toBe(true)
        expect(secondState.closed).toBe(false)
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "replacement never reports connected while its catalog is empty",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "replace-catalog"
        yield* mcp.add("replace-catalog", { type: "local", command: ["echo", "first"] })
        expect((yield* mcp.status())["replace-catalog"].status).toBe("connected")
        expect(mcp.catalog ? yield* mcp.catalog() : []).toEqual(["replace-catalog_test_tool"])

        holdClientClose = true
        const closeEntered = new Promise<void>((resolve) => (clientCloseStarted = resolve))
        const replacement = yield* mcp
          .add("replace-catalog", { type: "local", command: ["echo", "second"] })
          .pipe(Effect.forkScoped)
        try {
          yield* Effect.promise(() => closeEntered)
          const status = (yield* mcp.status())["replace-catalog"].status
          const catalog = mcp.catalog ? yield* mcp.catalog() : []
          if (status === "connected") expect(catalog).toContain("replace-catalog_test_tool")
        } finally {
          releaseClientClose?.()
          holdClientClose = false
        }
        yield* Fiber.join(replacement)
        expect((yield* mcp.status())["replace-catalog"].status).toBe("connected")
        expect(mcp.catalog ? yield* mcp.catalog() : []).toEqual(["replace-catalog_test_tool"])
      }),
    ),
  { config: { mcp: { "replace-catalog": { type: "local", command: ["echo", "first"] } } } },
)

it.instance(
  "App origins keep a stateful client through grace until the last sibling releases",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const prior = process.env.RHYTHM_MCP_IDLE_GRACE_MS
        const priorMode = process.env.RHYTHM_MCP_APPS_MODE
        process.env.RHYTHM_MCP_IDLE_GRACE_MS = "0"
        process.env.RHYTHM_MCP_APPS_MODE = "readonly"
        try {
          appToolState("app-server")
          yield* mcp.add("app-server", { type: "local", command: ["echo", "app"] })
          const expiresAt = new Date(Date.now() + 1_000).toISOString()
          const tool = (yield* mcp.tools({ servers: ["app-server"], tools: [] }))["app-server_test_tool"]
          if (mcp.retainAppOrigin && tool?.execute) {
            for (const [callID, partID] of [
              ["one", "part-one"],
              ["two", "part-two"],
            ]) {
              yield* Effect.promise(() =>
                tool.execute!(
                  {},
                  appOptions("s", callID),
                ),
              )
              yield* mcp.retainAppOrigin(appOrigin("s", callID, expiresAt, partID))
            }
          }
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)))
          expect((yield* mcp.clients())["app-server"]).toBeDefined()
          if (mcp.releaseAppOrigin) yield* mcp.releaseAppOrigin("s", "one")
          expect((yield* mcp.clients())["app-server"]).toBeDefined()
          if (mcp.releaseAppOrigin) yield* mcp.releaseAppOrigin("s", "two")
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)))
          expect((yield* mcp.clients())["app-server"]).toBeUndefined()
        } finally {
          if (prior === undefined) delete process.env.RHYTHM_MCP_IDLE_GRACE_MS
          else process.env.RHYTHM_MCP_IDLE_GRACE_MS = prior
          if (priorMode === undefined) delete process.env.RHYTHM_MCP_APPS_MODE
          else process.env.RHYTHM_MCP_APPS_MODE = priorMode
        }
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "an App origin transfers the producing client before delayed output processing releases its call lease",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const priorGrace = process.env.RHYTHM_MCP_IDLE_GRACE_MS
        const priorMode = process.env.RHYTHM_MCP_APPS_MODE
        process.env.RHYTHM_MCP_IDLE_GRACE_MS = "0"
        process.env.RHYTHM_MCP_APPS_MODE = "readonly"
        try {
          appToolState("app-server")
          yield* mcp.add("app-server", { type: "local", command: ["echo", "app"] })
          const tool = (yield* mcp.tools({ servers: ["app-server"], tools: [] }))["app-server_test_tool"]
          yield* Effect.promise(() => tool!.execute!({}, appOptions("session", "origin")))
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
          yield* mcp.retainAppOrigin!(appOrigin("session", "origin", new Date(Date.now() + 1_000).toISOString()))
          expect((yield* mcp.clients())["app-server"]).toBeDefined()
        } finally {
          if (priorGrace === undefined) delete process.env.RHYTHM_MCP_IDLE_GRACE_MS
          else process.env.RHYTHM_MCP_IDLE_GRACE_MS = priorGrace
          if (priorMode === undefined) delete process.env.RHYTHM_MCP_APPS_MODE
          else process.env.RHYTHM_MCP_APPS_MODE = priorMode
        }
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "an old App origin cannot pin a replacement generation",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const priorGrace = process.env.RHYTHM_MCP_IDLE_GRACE_MS
        const priorMode = process.env.RHYTHM_MCP_APPS_MODE
        process.env.RHYTHM_MCP_IDLE_GRACE_MS = "0"
        process.env.RHYTHM_MCP_APPS_MODE = "readonly"
        try {
          appToolState("app-server")
          yield* mcp.add("app-server", { type: "local", command: ["echo", "old"] })
          const oldTool = (yield* mcp.tools({ servers: ["app-server"], tools: [] }))["app-server_test_tool"]
          yield* Effect.promise(() => oldTool!.execute!({}, appOptions("session", "old-origin")))

          appToolState("app-server")
          yield* mcp.add("app-server", { type: "local", command: ["echo", "new"] })
          yield* mcp.retainAppOrigin!(appOrigin("session", "old-origin", new Date(Date.now() + 1_000).toISOString()))
          const newTool = (yield* mcp.tools({ servers: ["app-server"], tools: [] }))["app-server_test_tool"]
          yield* Effect.promise(() => newTool!.execute!({}, { toolCallId: "ordinary-new", messages: [] }))
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
          expect((yield* mcp.clients())["app-server"]).toBeUndefined()
        } finally {
          if (priorGrace === undefined) delete process.env.RHYTHM_MCP_IDLE_GRACE_MS
          else process.env.RHYTHM_MCP_IDLE_GRACE_MS = priorGrace
          if (priorMode === undefined) delete process.env.RHYTHM_MCP_APPS_MODE
          else process.env.RHYTHM_MCP_APPS_MODE = priorMode
        }
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "App resource and actions fail closed after the producing generation is replaced",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const priorMode = process.env.RHYTHM_MCP_APPS_MODE
        process.env.RHYTHM_MCP_APPS_MODE = "interactive"
        try {
          const origin = appOrigin("session", "origin", new Date(Date.now() + 1_000).toISOString())
          const persisted = { sessionID: origin.sessionID, messageID: origin.part.messageID, partID: origin.part.partID }
          const { part: _part, ...provenance } = origin

          appToolState("app-server")
          yield* mcp.add("app-server", { type: "local", command: ["echo", "first"] })
          const tool = (yield* mcp.tools({ servers: ["app-server"], tools: [] }))["app-server_test_tool"]
          yield* Effect.promise(() => tool!.execute!({}, appOptions("session", "origin")))
          expect(yield* mcp.retainAppOrigin!(origin)).toBe(true)

          clientStates.delete("app-server")
          const second = appToolState("app-server")
          yield* mcp.add("app-server", { type: "local", command: ["echo", "second"] })
          expect(Exit.isFailure(yield* mcp.readAppResource!(provenance, persisted).pipe(Effect.exit))).toBe(true)
          expect(
            Exit.isFailure(
              yield* mcp
                .executeAppToolForOrigin!(provenance, persisted, "app-server_test_tool", {}, appOptions("session", "action"))
                .pipe(Effect.exit),
            ),
          ).toBe(true)
          expect(clientCreateCount).toBe(2)
          expect(second.resourceReads).toBe(0)
          expect(second.toolCalls).toBe(0)
        } finally {
          if (priorMode === undefined) delete process.env.RHYTHM_MCP_APPS_MODE
          else process.env.RHYTHM_MCP_APPS_MODE = priorMode
        }
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "removing credentials without an owned OAuth flow cannot cancel another flow's callback",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const name = "other-directory-flow"
        const state = "other-directory-state"
        let outcome = "pending"
        const callback = McpOAuthCallback.waitForCallback(state, name).then(
          () => (outcome = "resolved"),
          () => (outcome = "cancelled"),
        )
        try {
          yield* mcp.removeAuth(name)
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)))
          expect(outcome).toBe("pending")
        } finally {
          McpOAuthCallback.cancelState(state)
          yield* Effect.promise(() => callback)
          yield* Effect.promise(() => McpOAuthCallback.stop())
        }
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "an aborted App call cannot create a provisional owner after its late result",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const priorGrace = process.env.RHYTHM_MCP_IDLE_GRACE_MS
        const priorMode = process.env.RHYTHM_MCP_APPS_MODE
        process.env.RHYTHM_MCP_IDLE_GRACE_MS = "0"
        process.env.RHYTHM_MCP_APPS_MODE = "readonly"
        try {
          appToolState("app-server")
          yield* mcp.add("app-server", { type: "local", command: ["echo", "app"] })
          const tool = (yield* mcp.tools({ servers: ["app-server"], tools: [] }))["app-server_test_tool"]
          const controller = new AbortController()
          holdToolCalls = true
          const call = tool!.execute!({}, { ...appOptions("cancelled-session", "late"), abortSignal: controller.signal })
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)))
          controller.abort()
          releaseToolCall?.()
          yield* Effect.promise(() => call)
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
          expect((yield* mcp.clients())["app-server"]).toBeUndefined()
        } finally {
          if (priorGrace === undefined) delete process.env.RHYTHM_MCP_IDLE_GRACE_MS
          else process.env.RHYTHM_MCP_IDLE_GRACE_MS = priorGrace
          if (priorMode === undefined) delete process.env.RHYTHM_MCP_APPS_MODE
          else process.env.RHYTHM_MCP_APPS_MODE = priorMode
        }
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "tools() reuses cached tool definitions after connect",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "my-server"
        const serverState = getOrCreateClientState("my-server")
        serverState.tools = [
          { name: "do_thing", description: "does a thing", inputSchema: { type: "object", properties: {} } },
        ]

        // First: add the server successfully
        const addResult = yield* mcp.add("my-server", {
          type: "local",
          command: ["echo", "test"],
        })
        expect((addResult.status as any)["my-server"]?.status ?? (addResult.status as any).status).toBe("connected")

        expect(serverState.listToolsCalls).toBe(1)

        const toolsA = yield* mcp.tools()
        const toolsB = yield* mcp.tools()
        expect(Object.keys(toolsA).length).toBeGreaterThan(0)
        expect(Object.keys(toolsB).length).toBeGreaterThan(0)
        expect(serverState.listToolsCalls).toBe(1)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: tool change notifications refresh the cache
// ========================================================================

it.instance(
  "tool change notifications refresh cached tool definitions",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "status-server"
        const serverState = getOrCreateClientState("status-server")

        yield* mcp.add("status-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const before = yield* mcp.tools()
        expect(Object.keys(before).some((key) => key.includes("test_tool"))).toBe(true)
        expect(serverState.listToolsCalls).toBe(1)

        serverState.tools = [
          { name: "next_tool", description: "next", inputSchema: { type: "object", properties: {} } },
        ]

        const handler = Array.from(serverState.notificationHandlers.values())[0]
        expect(handler).toBeDefined()
        yield* Effect.promise(() => handler?.())

        const after = yield* mcp.tools()
        expect(Object.keys(after).some((key) => key.includes("next_tool"))).toBe(true)
        expect(Object.keys(after).some((key) => key.includes("test_tool"))).toBe(false)
        expect(serverState.listToolsCalls).toBe(2)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: connect() / disconnect() lifecycle
// ========================================================================

it.instance(
  "disconnect sets status to disabled and removes client",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "disc-server"
        getOrCreateClientState("disc-server")

        yield* mcp.add("disc-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const statusBefore = yield* mcp.status()
        expect(statusBefore["disc-server"]?.status).toBe("connected")

        yield* mcp.disconnect("disc-server")

        const statusAfter = yield* mcp.status()
        expect(statusAfter["disc-server"]?.status).toBe("disabled")

        const tools = yield* mcp.tools()
        const serverTools = Object.keys(tools).filter((k) => k.startsWith("disc-server"))
        expect(serverTools.length).toBe(0)
      }),
    ),
  {
    config: {
      mcp: {
        "disc-server": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

it.instance(
  "connect() after disconnect() re-establishes the server",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "reconn-server"
        const serverState = getOrCreateClientState("reconn-server")
        serverState.tools = [
          { name: "my_tool", description: "a tool", inputSchema: { type: "object", properties: {} } },
        ]

        yield* mcp.add("reconn-server", {
          type: "local",
          command: ["echo", "test"],
        })

        yield* mcp.disconnect("reconn-server")
        expect((yield* mcp.status())["reconn-server"]?.status).toBe("disabled")

        yield* mcp.connect("reconn-server")
        expect((yield* mcp.status())["reconn-server"]?.status).toBe("connected")

        const tools = yield* mcp.tools()
        expect(Object.keys(tools).some((k) => k.includes("my_tool"))).toBe(true)
      }),
    ),
  {
    config: {
      mcp: {
        "reconn-server": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

// ========================================================================
// Test: add() closes existing client before replacing
// ========================================================================

it.instance(
  "add() closes the old client when replacing a server",
  // Don't put the server in config — add it dynamically so we control
  // exactly which client instance is "first" vs "second".
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "replace-server"
        const firstState = getOrCreateClientState("replace-server")

        yield* mcp.add("replace-server", {
          type: "local",
          command: ["echo", "test"],
        })

        expect(firstState.closed).toBe(false)

        // Create new state for second client
        clientStates.delete("replace-server")
        const secondState = getOrCreateClientState("replace-server")

        // Re-add should close the first client
        yield* mcp.add("replace-server", {
          type: "local",
          command: ["echo", "test"],
        })

        expect(firstState.closed).toBe(true)
        expect(secondState.closed).toBe(false)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: state init with mixed success/failure
// ========================================================================

it.instance(
  "init connects available servers even when one fails",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        // Set up good server
        const goodState = getOrCreateClientState("good-server")
        goodState.tools = [{ name: "good_tool", description: "works", inputSchema: { type: "object", properties: {} } }]

        // Set up bad server - will fail on listTools during create()
        const badState = getOrCreateClientState("bad-server")
        badState.listToolsShouldFail = true

        // Add good server first
        lastCreatedClientName = "good-server"
        yield* mcp.add("good-server", {
          type: "local",
          command: ["echo", "good"],
        })

        // Add bad server - should fail but not affect good server
        lastCreatedClientName = "bad-server"
        yield* mcp.add("bad-server", {
          type: "local",
          command: ["echo", "bad"],
        })

        const status = yield* mcp.status()
        expect(status["good-server"]?.status).toBe("connected")
        expect(status["bad-server"]?.status).toBe("failed")

        // Good server's tools should still be available
        const tools = yield* mcp.tools()
        expect(Object.keys(tools).some((k) => k.includes("good_tool"))).toBe(true)
      }),
    ),
  {
    config: {
      mcp: {
        "good-server": {
          type: "local",
          command: ["echo", "good"],
        },
        "bad-server": {
          type: "local",
          command: ["echo", "bad"],
        },
      },
    },
  },
)

it.instance(
  "falls back when MCP output schema refs fail SDK tool discovery",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "stitch-like-server"
        const serverState = getOrCreateClientState("stitch-like-server")
        serverState.listToolsShouldFail = true
        serverState.listToolsError = "can't resolve reference #/$defs/ScreenInstance from id #"
        serverState.tools = [
          {
            name: "render_screen",
            description: "renders a screen",
            inputSchema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
            outputSchema: { type: "object", properties: { screen: { $ref: "#/$defs/ScreenInstance" } } },
          },
        ]

        const addResult = yield* mcp.add("stitch-like-server", {
          type: "local",
          command: ["echo", "test"],
        })

        expect(statusName(addResult.status, "stitch-like-server")).toBe("connected")

        const tools = yield* mcp.tools()
        expect(Object.keys(tools).some((key) => key.includes("render_screen"))).toBe(true)
        expect(serverState.listToolsCalls).toBe(1)
        expect(serverState.requestCalls).toBe(1)
      }),
    ),
  { config: { mcp: {} } },
)

it.instance(
  "does not fall back for non-schema MCP tool discovery errors",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "broken-server"
        const serverState = getOrCreateClientState("broken-server")
        serverState.listToolsShouldFail = true
        serverState.listToolsError = "transport closed"

        const addResult = yield* mcp.add("broken-server", {
          type: "local",
          command: ["echo", "test"],
        })

        expect(statusName(addResult.status, "broken-server")).toBe("failed")
        expect(serverState.listToolsCalls).toBe(1)
        expect(serverState.requestCalls).toBe(0)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: disabled server via config
// ========================================================================

it.instance(
  "disabled server is marked as disabled without attempting connection",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const countBefore = clientCreateCount

        yield* mcp.add("disabled-server", {
          type: "local",
          command: ["echo", "test"],
          enabled: false,
        } as any)

        // No client should have been created
        expect(clientCreateCount).toBe(countBefore)

        const status = yield* mcp.status()
        expect(status["disabled-server"]?.status).toBe("disabled")
      }),
    ),
  {
    config: {
      mcp: {
        "disabled-server": {
          type: "local",
          command: ["echo", "test"],
          enabled: false,
        },
      },
    },
  },
)

// ========================================================================
// Test: prompts() and resources()
// ========================================================================

it.instance(
  "prompts() returns prompts from connected servers",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "prompt-server"
        const serverState = getOrCreateClientState("prompt-server")
        serverState.prompts = [{ name: "my-prompt", description: "A test prompt" }]

        yield* mcp.add("prompt-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const prompts = yield* mcp.prompts()
        expect(Object.keys(prompts).length).toBe(1)
        const key = Object.keys(prompts)[0]
        expect(key).toContain("prompt-server")
        expect(key).toContain("my-prompt")
      }),
    ),
  {
    config: {
      mcp: {
        "prompt-server": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

it.instance(
  "resources() returns resources from connected servers",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "resource-server"
        const serverState = getOrCreateClientState("resource-server")
        serverState.resources = [{ name: "my-resource", uri: "file:///test.txt", description: "A test resource" }]

        yield* mcp.add("resource-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const resources = yield* mcp.resources()
        expect(Object.keys(resources).length).toBe(1)
        const key = Object.keys(resources)[0]
        expect(key).toContain("resource-server")
        expect(key).toContain("my-resource")
      }),
    ),
  {
    config: {
      mcp: {
        "resource-server": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

it.instance(
  "prompts() skips disconnected servers",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "prompt-disc-server"
        const serverState = getOrCreateClientState("prompt-disc-server")
        serverState.prompts = [{ name: "hidden-prompt", description: "Should not appear" }]

        yield* mcp.add("prompt-disc-server", {
          type: "local",
          command: ["echo", "test"],
        })

        yield* mcp.disconnect("prompt-disc-server")

        const prompts = yield* mcp.prompts()
        expect(Object.keys(prompts).length).toBe(0)
      }),
    ),
  {
    config: {
      mcp: {
        "prompt-disc-server": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

it.instance(
  "prompts() never asks a server that did not advertise prompts",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "tools-only-server"
        const silent = getOrCreateClientState("tools-only-server")
        silent.capabilities = { tools: {} }
        silent.listPromptsShouldHang = true
        yield* mcp.add("tools-only-server", { type: "local", command: ["echo", "test"] })

        lastCreatedClientName = "prompt-ok-server"
        getOrCreateClientState("prompt-ok-server").prompts = [{ name: "ok-prompt" }]
        yield* mcp.add("prompt-ok-server", { type: "local", command: ["echo", "test"] })

        const started = Date.now()
        const prompts = yield* mcp.prompts()
        expect(Date.now() - started).toBeLessThan(1_000)
        expect(Object.keys(prompts)).toEqual(["prompt-ok-server:ok-prompt"])
      }),
    ),
  {
    config: {
      mcp: {
        "tools-only-server": { type: "local", command: ["echo", "test"] },
        "prompt-ok-server": { type: "local", command: ["echo", "test"] },
      },
    },
  },
)

it.instance(
  "prompts() bounds a server that advertises prompts but never answers",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "hanging-server"
        getOrCreateClientState("hanging-server").listPromptsShouldHang = true
        yield* mcp.add("hanging-server", { type: "local", command: ["echo", "test"], timeout: 50 })

        lastCreatedClientName = "prompt-ok-server"
        getOrCreateClientState("prompt-ok-server").prompts = [{ name: "ok-prompt" }]
        yield* mcp.add("prompt-ok-server", { type: "local", command: ["echo", "test"] })

        const started = Date.now()
        const prompts = yield* mcp.prompts()
        expect(Date.now() - started).toBeLessThan(1_000)
        expect(Object.keys(prompts)).toEqual(["prompt-ok-server:ok-prompt"])
      }),
    ),
  {
    config: {
      mcp: {
        "hanging-server": { type: "local", command: ["echo", "test"], timeout: 50 },
        "prompt-ok-server": { type: "local", command: ["echo", "test"] },
      },
    },
  },
)

// ========================================================================
// Test: connect() on nonexistent server
// ========================================================================

it.instance(
  "connect() on nonexistent server does not throw",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        // Should not throw
        yield* mcp.connect("nonexistent")
        const status = yield* mcp.status()
        expect(status["nonexistent"]).toBeUndefined()
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: disconnect() on nonexistent server
// ========================================================================

it.instance(
  "disconnect() on nonexistent server does not throw",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        yield* mcp.disconnect("nonexistent")
        // Should complete without error
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: tools() with no MCP servers configured
// ========================================================================

it.instance(
  "tools() returns empty when no MCP servers are configured",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        const tools = yield* mcp.tools()
        expect(Object.keys(tools).length).toBe(0)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: connect failure during create()
// ========================================================================

it.instance(
  "server that fails to connect is marked as failed",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "fail-connect"
        getOrCreateClientState("fail-connect")
        connectShouldFail = true
        connectError = "Connection refused"

        yield* mcp.add("fail-connect", {
          type: "local",
          command: ["echo", "test"],
        })

        const status = yield* mcp.status()
        expect(status["fail-connect"]?.status).toBe("failed")
        if (status["fail-connect"]?.status === "failed") {
          expect(status["fail-connect"].error).toContain("Connection refused")
        }

        // No tools should be available
        const tools = yield* mcp.tools()
        expect(Object.keys(tools).length).toBe(0)
      }),
    ),
  {
    config: {
      mcp: {
        "fail-connect": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

// ========================================================================
// Bug #5: McpOAuthCallback.cancelPending uses wrong key
// ========================================================================

it.live("McpOAuthCallback.cancelPending is keyed by mcpName but pendingAuths uses oauthState", () =>
  Effect.acquireUseRelease(
    Effect.sync(() => McpOAuthCallback.waitForCallback("abc123hexstate", "my-mcp-server")),
    (callback) =>
      Effect.gen(function* () {
        McpOAuthCallback.cancelPending("my-mcp-server")

        const exit = yield* Effect.tryPromise({
          try: () => callback,
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }).pipe(
          Effect.timeoutOrElse({
            duration: "1 second",
            orElse: () => Effect.fail(new Error("timed out waiting for OAuth cancellation")),
          }),
          Effect.exit,
        )

        expect(Exit.isFailure(exit)).toBe(true)
      }),
    () => Effect.promise(() => McpOAuthCallback.stop()).pipe(Effect.ignore),
  ),
)

// ========================================================================
// Test: multiple tools from same server get correct name prefixes
// ========================================================================

it.instance(
  "tools() prefixes tool names with sanitized server name",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "my.special-server"
        const serverState = getOrCreateClientState("my.special-server")
        serverState.tools = [
          { name: "tool-a", description: "Tool A", inputSchema: { type: "object", properties: {} } },
          { name: "tool.b", description: "Tool B", inputSchema: { type: "object", properties: {} } },
        ]

        yield* mcp.add("my.special-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const tools = yield* mcp.tools()
        const keys = Object.keys(tools)

        // Server name dots should be replaced with underscores
        expect(keys.some((k) => k.startsWith("my_special-server_"))).toBe(true)
        // Tool name dots should be replaced with underscores
        expect(keys.some((k) => k.endsWith("tool_b"))).toBe(true)
        expect(keys.length).toBe(2)
      }),
    ),
  {
    config: {
      mcp: {
        "my.special-server": {
          type: "local",
          command: ["echo", "test"],
        },
      },
    },
  },
)

// ========================================================================
// Test: transport leak — local stdio timeout (#19168)
// ========================================================================

it.instance(
  "local stdio transport is closed when connect times out (no process leak)",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "hanging-server"
        getOrCreateClientState("hanging-server")
        connectShouldHang = true

        const addResult = yield* mcp.add("hanging-server", {
          type: "local",
          command: ["node", "fake.js"],
          timeout: 100,
        })

        const serverStatus = (addResult.status as any)["hanging-server"] ?? addResult.status
        expect(serverStatus.status).toBe("failed")
        expect(serverStatus.error).toContain("timed out")
        // Transport must be closed to avoid orphaned child process
        expect(transportCloseCount).toBeGreaterThanOrEqual(1)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: transport leak — remote timeout (#19168)
// ========================================================================

it.instance(
  "remote transport is closed when connect times out",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "hanging-remote"
        getOrCreateClientState("hanging-remote")
        connectShouldHang = true

        const addResult = yield* mcp.add("hanging-remote", {
          type: "remote",
          url: "http://localhost:9999/mcp",
          timeout: 100,
          oauth: false,
        })

        const serverStatus = (addResult.status as any)["hanging-remote"] ?? addResult.status
        expect(serverStatus.status).toBe("failed")
        // Transport must be closed to avoid leaked HTTP connections
        expect(transportCloseCount).toBeGreaterThanOrEqual(1)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: transport leak — failed remote transports not closed (#19168)
// ========================================================================

it.instance(
  "failed remote transport is closed before trying next transport",
  () =>
    MCP.Service.use((mcp: MCPNS.Interface) =>
      Effect.gen(function* () {
        lastCreatedClientName = "fail-remote"
        getOrCreateClientState("fail-remote")
        connectShouldFail = true
        connectError = "Connection refused"

        const addResult = yield* mcp.add("fail-remote", {
          type: "remote",
          url: "http://localhost:9999/mcp",
          timeout: 5000,
          oauth: false,
        })

        const serverStatus = (addResult.status as any)["fail-remote"] ?? addResult.status
        expect(serverStatus.status).toBe("failed")
        // Both StreamableHTTP and SSE transports should be closed
        expect(transportCloseCount).toBeGreaterThanOrEqual(2)
      }),
    ),
  { config: { mcp: {} } },
)

// ========================================================================
// Test: disconnect reaches every open directory (Rhythm packaged mcp-profile-scope)
// ========================================================================

// Regression caught: Settings removal disconnected the server only in the engine's default directory;
// a session running in its own directory kept the connected client (and its cached config), so the
// removed server's granted tool still executed through mcp_dispatch.
it.live("a disconnect closes the server in every open directory and connect lets them reacquire it", () =>
  Effect.gen(function* () {
    const config = { mcp: { shared: { type: "local" as const, command: ["echo", "shared"] } } }
    const open = () =>
      Effect.acquireRelease(
        Effect.promise(() => tmpdir({ config })),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
    const first = (yield* open()).path
    const second = (yield* open()).path
    const inDir = <A, E>(dir: string, body: (mcp: MCPNS.Interface) => Effect.Effect<A, E>) =>
      MCP.Service.use(body).pipe(provideInstance(dir))
    const select = { servers: ["shared"], tools: [] }
    lastCreatedClientName = "shared"
    const server = getOrCreateClientState("shared")

    expect(Object.keys(yield* inDir(first, (mcp) => mcp.tools(select)))).toEqual(["shared_test_tool"])
    const stale = yield* inDir(second, (mcp) => mcp.tools(select))
    expect(Object.keys(stale)).toEqual(["shared_test_tool"])
    expect(clientCreateCount).toBe(2)

    yield* inDir(first, (mcp) => mcp.disconnect("shared"))
    expect(Object.keys(yield* inDir(second, (mcp) => mcp.tools(select)))).toEqual([])
    expect((yield* inDir(second, (mcp) => mcp.status())).shared?.status).toBe("disabled")
    // A wrapper the other directory built before the disconnect fails closed instead of reconnecting.
    const calls = server.toolCalls
    const exit = yield* inDir(second, () =>
      Effect.tryPromise(() => stale.shared_test_tool!.execute!({}, { toolCallId: "stale", messages: [] })),
    ).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(server.toolCalls).toBe(calls)
    expect(clientCreateCount).toBe(2)

    yield* inDir(first, (mcp) => mcp.connect("shared"))
    expect(Object.keys(yield* inDir(second, (mcp) => mcp.tools(select)))).toEqual(["shared_test_tool"])
  }),
)
