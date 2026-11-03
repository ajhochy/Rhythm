// Isolated regression for prompt orphan-owner recovery.
// Run only through the reviewed private-environment runner. Importing Global
// creates its standard directories; the lock filesystem below is entirely inert.
// No child processes, listeners, real PID probes, or package installs occur here.
import { describe, expect, spyOn, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { Cause, Effect, Exit, Layer, Option } from "effect"
import { AppFileSystem } from "../../src/filesystem"
import { Global } from "../../src/global"
import { EffectFlock } from "../../src/util/effect-flock"
import { Hash } from "../../src/util/hash"

const RETRY_BOUNDARY = "sealed lock acquisition reached a second occupied mkdir"
const OLD_PID = 50201
const NEW_PID = 50202
type Entry = { type: "Directory" | "File"; mtime: number; text?: string }
type Probe = "alive" | "ESRCH" | "EPERM" | "EACCES" | "unknown"

function orphanLockFixture(options: {
  owner?: Record<string, unknown>
  rawMeta?: string | null
  metaUnreadable?: boolean
  age?: number
  heartbeat?: boolean
  locked?: boolean
} = {}) {
  const root = "/sealed-effect-flock"
  const key = "npm-install:/sealed-effect-flock/config"
  const lockRoot = path.join(root, "locks")
  const lock = path.join(lockRoot, Hash.fast(key) + ".lock")
  const breaker = lock + ".breaker"
  const meta = path.join(lock, "meta.json")
  const heartbeat = path.join(lock, "heartbeat")
  const stamp = Date.now() - (options.age ?? 0)
  const owner = { token: "original-owner-token", pid: OLD_PID, hostname: os.hostname(), createdAt: new Date().toISOString(), ...options.owner }
  const entries = new Map<string, Entry>([[lockRoot, { type: "Directory", mtime: stamp }]])
  if (options.locked !== false) {
    entries.set(lock, { type: "Directory", mtime: stamp })
    if (options.heartbeat !== false) entries.set(heartbeat, { type: "File", mtime: stamp, text: "" })
    if (options.rawMeta !== null) entries.set(meta, { type: "File", mtime: stamp, text: options.rawMeta ?? JSON.stringify(owner) })
  }
  const original = new Map([...entries].map(([key, value]) => [key, { ...value }]))
  const events: Array<{ op: string; path: string }> = []
  const invalid: string[] = []
  const calls: Array<{ pid: number; signal: string | number | undefined }> = []
  const state = { attempts: 0, entered: 0, onBreaker: undefined as (() => void) | undefined }
  const allowed = new Set([lockRoot, lock, breaker, meta, heartbeat])
  const fs = {
    makeDirectory(file: string, options?: { recursive?: boolean }) {
      return Effect.suspend(() => {
        events.push({ op: "mkdir", path: file })
        if (!allowed.has(file)) { invalid.push(file); return Effect.die(new Error("unexpected mock path")) }
        if (file === lock && ++state.attempts > 1 && entries.has(lock)) {
          // Terminate only a retry of the same still-occupied lock. A successful
          // breaker removes it before recreating it, so recovery is unaffected.
          return Effect.die(new Error(RETRY_BOUNDARY))
        }
        if (entries.has(file)) return options?.recursive ? Effect.void : Effect.fail({ reason: { _tag: "AlreadyExists" } })
        entries.set(file, { type: "Directory", mtime: Date.now() })
        if (file === breaker) state.onBreaker?.()
        return Effect.void
      })
    },
    stat(file: string) {
      return Effect.suspend(() => {
        events.push({ op: "stat", path: file })
        if (!allowed.has(file)) { invalid.push(file); return Effect.die(new Error("unexpected mock path")) }
        const entry = entries.get(file)
        return entry ? Effect.succeed({ type: entry.type, mtime: Option.some(new Date(entry.mtime)) }) : Effect.fail({ reason: { _tag: "NotFound" } })
      })
    },
    readFileString(file: string) {
      return Effect.suspend(() => {
        events.push({ op: "read", path: file })
        if (file !== meta) { invalid.push(file); return Effect.die(new Error("unexpected mock read")) }
        if (options.metaUnreadable) return Effect.fail({ reason: { _tag: "PermissionDenied" } })
        const entry = entries.get(file)
        return entry ? Effect.succeed(entry.text ?? "") : Effect.fail({ reason: { _tag: "NotFound" } })
      })
    },
    writeFileString(file: string, text: string, options?: { flag?: string }) {
      return Effect.suspend(() => {
        events.push({ op: "write", path: file })
        if (file !== meta && file !== heartbeat) { invalid.push(file); return Effect.die(new Error("unexpected mock write")) }
        if (options?.flag === "wx" && entries.has(file)) return Effect.fail({ reason: { _tag: "AlreadyExists" } })
        entries.set(file, { type: "File", mtime: Date.now(), text })
        return Effect.void
      })
    },
    remove(file: string) {
      return Effect.sync(() => {
        events.push({ op: "remove", path: file })
        if (file !== lock && file !== breaker) { invalid.push(file); throw new Error("unexpected mock removal") }
        for (const name of entries.keys()) if (name === file || name.startsWith(file + path.sep)) entries.delete(name)
      })
    },
    utimes(file: string, _atime: Date, mtime: Date) {
      return Effect.suspend(() => {
        events.push({ op: "heartbeat", path: file })
        if (file !== heartbeat) { invalid.push(file); return Effect.die(new Error("unexpected heartbeat path")) }
        const entry = entries.get(file)
        if (!entry) return Effect.fail({ reason: { _tag: "NotFound" } })
        entry.mtime = mtime.getTime()
        return Effect.void
      })
    },
  }
  const layer = EffectFlock.layer.pipe(
    Layer.provide(Global.layerWith({ home: root, data: root, cache: root, config: root, state: root, tmp: root, bin: root, log: root, repos: root })),
    Layer.provide(Layer.succeed(AppFileSystem.Service, fs as unknown as AppFileSystem.Interface)),
  )
  return { key, lock, breaker, meta, heartbeat, owner, entries, original, events, invalid, calls, state, layer }
}

async function acquireOrphanLockFixture(
  fixture: ReturnType<typeof orphanLockFixture>,
  probe: Probe | ((pid: number, ordinal: number) => Probe),
  body?: () => void,
) {
  // Never forward to the operating system, including for malformed inputs.
  const kill = spyOn(process, "kill").mockImplementation((pid, signal) => {
    fixture.calls.push({ pid, signal })
    const outcome = typeof probe === "function" ? probe(pid, fixture.calls.length) : probe
    if (outcome === "alive") return true
    if (outcome === "unknown") throw new Error("inert probe outcome unknown")
    throw Object.assign(new Error("inert process probe"), { code: outcome })
  })
  try {
    const exit = await Effect.gen(function* () {
      const flock = yield* EffectFlock.Service
      yield* flock.withLock(Effect.sync(() => {
        fixture.events.push({ op: "body", path: fixture.lock })
        fixture.state.entered++
        body?.()
      }), fixture.key)
    }).pipe(Effect.scoped, Effect.provide(fixture.layer), Effect.exit, Effect.runPromise)
    expect(fixture.invalid).toEqual([])
    expect(fixture.calls.every((call) => call.signal === 0)).toBe(true)
    return exit
  } finally {
    kill.mockRestore()
  }
}

describe("EffectFlock orphan-owner recovery through actual acquire", () => {
  test("fresh local ESRCH owner is reclaimed before heartbeat expiry and released", async () => {
    // Regression: stopping an engine during a detached npm install left a fresh
    // lock; restart waited60s while Settings' unchanged30s assertion failed.
    const fixture = orphanLockFixture()
    let acquired: { token: string; pid: number; hostname: string } | undefined
    const exit = await acquireOrphanLockFixture(fixture, "ESRCH", () => {
      acquired = JSON.parse(fixture.entries.get(fixture.meta)!.text!)
      expect(fixture.entries.has(fixture.breaker)).toBe(false)
    })
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(fixture.state.entered).toBe(1)
    expect(fixture.calls).toEqual([{ pid: OLD_PID, signal: 0 }, { pid: OLD_PID, signal: 0 }])
    expect(acquired?.token).not.toBe(fixture.owner.token)
    expect(acquired?.pid).toBe(process.pid)
    expect(acquired?.hostname).toBe(os.hostname())
    expect(fixture.entries.has(fixture.lock)).toBe(false)
    expect(fixture.entries.has(fixture.breaker)).toBe(false)
    expect(fixture.entries.has(fixture.meta)).toBe(false)
    expect(fixture.events.filter((event) => event.op === "remove" && event.path === fixture.lock)).toHaveLength(2)
    const breakerIndex = fixture.events.findIndex((event) => event.op === "mkdir" && event.path === fixture.breaker)
    const removeIndex = fixture.events.findIndex((event) => event.op === "remove" && event.path === fixture.lock)
    const bodyIndex = fixture.events.findIndex((event) => event.op === "body")
    expect(breakerIndex).toBeLessThan(removeIndex)
    expect(removeIndex).toBeLessThan(bodyIndex)
    expect(fixture.events.findLastIndex((event) => event.op === "remove" && event.path === fixture.lock)).toBeGreaterThan(bodyIndex)
  })

  const held: Array<{ name: string; options?: Parameters<typeof orphanLockFixture>[0]; probe: Probe; probes: number }> = [
    { name: "live owner", probe: "alive", probes: 1 },
    { name: "EPERM uncertainty", probe: "EPERM", probes: 1 },
    { name: "other coded uncertainty", probe: "EACCES", probes: 1 },
    { name: "uncoded uncertainty", probe: "unknown", probes: 1 },
    { name: "foreign host", options: { owner: { hostname: "sealed-foreign-host" } }, probe: "ESRCH", probes: 0 },
    { name: "empty host", options: { owner: { hostname: "" } }, probe: "ESRCH", probes: 0 },
    { name: "malformed JSON", options: { rawMeta: "{" }, probe: "ESRCH", probes: 0 },
    { name: "partial metadata", options: { rawMeta: JSON.stringify({ pid: OLD_PID }) }, probe: "ESRCH", probes: 0 },
    { name: "missing metadata", options: { rawMeta: null }, probe: "ESRCH", probes: 0 },
    { name: "unreadable metadata (inert error)", options: { metaUnreadable: true }, probe: "ESRCH", probes: 0 },
    { name: "empty token", options: { owner: { token: "" } }, probe: "ESRCH", probes: 0 },
    { name: "invalid creation date", options: { owner: { createdAt: "invalid" } }, probe: "ESRCH", probes: 0 },
    { name: "negative PID", options: { owner: { pid: -2 } }, probe: "ESRCH", probes: 0 },
    { name: "zero PID", options: { owner: { pid: 0 } }, probe: "ESRCH", probes: 0 },
    { name: "PID1", options: { owner: { pid: 1 } }, probe: "ESRCH", probes: 0 },
    { name: "fractional PID", options: { owner: { pid: 2.5 } }, probe: "ESRCH", probes: 0 },
    { name: "string PID", options: { owner: { pid: String(OLD_PID) } }, probe: "ESRCH", probes: 0 },
    { name: "PID beyond signed platform range", options: { owner: { pid: 2 ** 32 + 2 } }, probe: "ESRCH", probes: 0 },
  ]
  for (const row of held) test(`fresh ${row.name} retains the occupied lock`, async () => {
    const fixture = orphanLockFixture(row.options)
    const exit = await acquireOrphanLockFixture(fixture, row.probe)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain(RETRY_BOUNDARY)
    expect(fixture.state.entered).toBe(0)
    expect(fixture.entries).toEqual(fixture.original)
    expect(fixture.events.filter((event) => event.op === "remove")).toEqual([])
    expect(fixture.calls).toHaveLength(row.probes)
  })

  test("a valid future creation date does not override exact ESRCH death evidence", async () => {
    const fixture = orphanLockFixture({ owner: { createdAt: new Date(Date.now() + 86_400_000).toISOString() } })
    const exit = await acquireOrphanLockFixture(fixture, "ESRCH")
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(fixture.state.entered).toBe(1)
    expect(fixture.calls).toHaveLength(2)
    expect(fixture.entries.has(fixture.lock)).toBe(false)
  })

  test("breaker recheck preserves a live replacement owner and its fresh heartbeat", async () => {
    const fixture = orphanLockFixture()
    const replacement = JSON.stringify({ ...fixture.owner, token: "replacement-token", pid: NEW_PID })
    fixture.state.onBreaker = () => {
      fixture.entries.set(fixture.meta, { type: "File", mtime: Date.now(), text: replacement })
      fixture.entries.set(fixture.heartbeat, { type: "File", mtime: Date.now(), text: "" })
    }
    const exit = await acquireOrphanLockFixture(fixture, (pid) => pid === OLD_PID ? "ESRCH" : "alive")
    expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain(RETRY_BOUNDARY)
    expect(fixture.calls).toEqual([{ pid: OLD_PID, signal: 0 }, { pid: NEW_PID, signal: 0 }])
    expect(fixture.state.entered).toBe(0)
    expect(fixture.entries.get(fixture.meta)?.text).toBe(replacement)
    expect(fixture.entries.has(fixture.heartbeat)).toBe(true)
    expect(fixture.entries.has(fixture.lock)).toBe(true)
    expect(fixture.entries.has(fixture.breaker)).toBe(false)
    expect(fixture.events.filter((event) => event.op === "remove")).toEqual([{ op: "remove", path: fixture.breaker }])
  })

  test("breaker recheck preserves a PID that becomes occupied after the first probe", async () => {
    const fixture = orphanLockFixture()
    const exit = await acquireOrphanLockFixture(fixture, (_pid, ordinal) => ordinal === 1 ? "ESRCH" : "alive")
    expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain(RETRY_BOUNDARY)
    expect(fixture.calls).toEqual([{ pid: OLD_PID, signal: 0 }, { pid: OLD_PID, signal: 0 }])
    expect(fixture.entries).toEqual(fixture.original)
    expect(fixture.state.entered).toBe(0)
    expect(fixture.events.filter((event) => event.op === "remove")).toEqual([{ op: "remove", path: fixture.breaker }])
  })

  for (const row of [
    { name: "live owner", options: {}, probe: "alive" as Probe },
    { name: "EPERM owner", options: {}, probe: "EPERM" as Probe },
    { name: "foreign owner", options: { owner: { hostname: "sealed-foreign-host" } }, probe: "ESRCH" as Probe },
    { name: "malformed metadata", options: { rawMeta: "{" }, probe: "ESRCH" as Probe },
    { name: "metadata mtime without heartbeat", options: { heartbeat: false, owner: { hostname: "sealed-foreign-host" } }, probe: "ESRCH" as Probe },
    { name: "directory mtime without metadata", options: { heartbeat: false, rawMeta: null }, probe: "ESRCH" as Probe },
  ]) test(`existing age recovery still handles ${row.name}`, async () => {
    const fixture = orphanLockFixture({ ...row.options, age: 120_000 })
    const exit = await acquireOrphanLockFixture(fixture, row.probe)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(fixture.state.entered).toBe(1)
    expect(fixture.entries.has(fixture.lock)).toBe(false)
    expect(fixture.entries.has(fixture.breaker)).toBe(false)
  })

  test("ordinary uncontended acquire releases without probing any PID", async () => {
    const fixture = orphanLockFixture({ locked: false })
    const exit = await acquireOrphanLockFixture(fixture, "ESRCH")
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(fixture.state.entered).toBe(1)
    expect(fixture.calls).toEqual([])
    expect(fixture.entries.has(fixture.lock)).toBe(false)
    expect(fixture.events.filter((event) => event.op === "remove")).toEqual([{ op: "remove", path: fixture.lock }])
  })

  test("ordinary body failure still releases its own lock", async () => {
    const fixture = orphanLockFixture({ locked: false })
    const exit = await acquireOrphanLockFixture(fixture, "ESRCH", () => { throw new Error("owned body failed") })
    expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain("owned body failed")
    expect(fixture.entries.has(fixture.lock)).toBe(false)
    expect(fixture.calls).toEqual([])
  })

  test("release refuses a different ownership token", async () => {
    const fixture = orphanLockFixture({ locked: false })
    const exit = await acquireOrphanLockFixture(fixture, "ESRCH", () => {
      const current = fixture.entries.get(fixture.meta)!
      current.text = JSON.stringify({ ...JSON.parse(current.text!), token: "replacement-token" })
    })
    expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain("token mismatch")
    expect(fixture.entries.has(fixture.lock)).toBe(true)
    expect(fixture.events.filter((event) => event.op === "remove")).toEqual([])
    expect(fixture.calls).toEqual([])
  })
})
