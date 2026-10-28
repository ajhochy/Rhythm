import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { readFileSync } from "node:fs"
import { EffectBridge } from "../../src/effect/bridge"
import { InstanceRef } from "../../src/effect/instance-ref"
import { InstanceState } from "../../src/effect/instance-state"

// Regression caught: the MCP App resource/proof/execution handlers re-entered Effect from promise callbacks with a bare
// Effect.runPromise. The HttpApi instance middleware supplies the request directory only as InstanceRef (no ALS), so
// MCP.readAppResource could never resolve its instance and every bound view read 404'd in readonly and interactive
// mode (packaged w4 readonly matrix). Test fixtures set ALS too (provideInstance), which is why no test saw it; these
// run with InstanceRef only, exactly like a real HttpApi request.
const requestInstance = { directory: "/mcp-app-request-dir" } as never

describe("MCP App handlers keep the request instance across promise callbacks", () => {
  test("a bare Effect.runPromise loses the request instance; the request bridge keeps it", async () => {
    const run = (reenter: (effect: Effect.Effect<string>) => Promise<string>) =>
      Effect.runPromise(
        Effect.tryPromise(() => reenter(InstanceState.directory)).pipe(
          Effect.provideService(InstanceRef, requestInstance),
          Effect.exit,
        ),
      )
    expect(Exit.isFailure(await run((effect) => Effect.runPromise(effect)))).toBe(true)

    const bridged = await Effect.runPromise(
      Effect.gen(function* () {
        const bridge = yield* EffectBridge.make()
        return yield* Effect.promise(() => bridge.promise(InstanceState.directory))
      }).pipe(Effect.provideService(InstanceRef, requestInstance)),
    )
    expect(bridged).toBe("/mcp-app-request-dir")
  })

  test("the MCP App handlers never re-enter Effect without the request bridge", () => {
    const source = readFileSync(
      new URL("../../src/server/routes/instance/httpapi/handlers/session.ts", import.meta.url),
      "utf8",
    )
    const start = source.indexOf("const mcpAppResource = Effect.fn(")
    const end = source.indexOf('const create = Effect.fn("SessionHttpApi.create")')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const handlers = source.slice(start, end)
    expect(handlers).toContain("readAppResource")
    expect(handlers).not.toContain("Effect.runPromise(")
  })
})
