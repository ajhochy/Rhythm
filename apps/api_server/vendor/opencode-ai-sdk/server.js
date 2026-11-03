import launch from "cross-spawn";
import { writeSync } from "node:fs";
import { stop, bindAbort, createOwnedProcessShutdown } from "./process.js";
export async function createOpencodeServer(options) {
    options = Object.assign({
        hostname: "127.0.0.1",
        port: 4096,
        timeout: 5000,
    }, options ?? {});
    if (options.evaluationOwnedShutdown === true)
        return createEvaluationOpencodeServer(options);
    const args = [`serve`, `--hostname=${options.hostname}`, `--port=${options.port}`];
    if (options.config?.logLevel)
        args.push(`--log-level=${options.config.logLevel}`);
    for (const origin of options.cors ?? [])
        args.push(`--cors=${origin}`);
    const proc = launch(`opencode`, args, {
        env: {
            ...process.env,
            OPENCODE_CONFIG_CONTENT: JSON.stringify(options.config ?? {}),
        },
        // Rhythm process-lifecycle fix: make this engine the leader of its own
        // process group (pgid === pid) instead of inheriting the spawning
        // process's group. Every MCP server the engine spawns (e.g. `engraph`)
        // inherits this group, so `stop()` below can reap the whole tree with a
        // single signal to the group — including crash/force-quit paths, where
        // nothing else ever gets a chance to individually close those children.
        detached: true,
    });
    let clear = () => { };
    const url = await new Promise((resolve, reject) => {
        const id = setTimeout(() => {
            clear();
            stop(proc, { group: true });
            reject(new Error(`Timeout waiting for server to start after ${options.timeout}ms`));
        }, options.timeout);
        let output = "";
        let resolved = false;
        proc.stdout?.on("data", (chunk) => {
            if (resolved)
                return;
            output += chunk.toString();
            const lines = output.split("\n");
            for (const line of lines) {
                if (line.startsWith("opencode server listening")) {
                    const match = line.match(/on\s+(https?:\/\/[^\s]+)/);
                    if (!match) {
                        clear();
                        stop(proc, { group: true });
                        clearTimeout(id);
                        reject(new Error(`Failed to parse server url from output: ${line}`));
                        return;
                    }
                    clearTimeout(id);
                    resolved = true;
                    resolve(match[1]);
                    return;
                }
            }
        });
        proc.stderr?.on("data", (chunk) => {
            output += chunk.toString();
        });
        proc.on("exit", (code) => {
            clearTimeout(id);
            let msg = `Server exited with code ${code}`;
            if (output.trim()) {
                msg += `\nServer output: ${output}`;
            }
            reject(new Error(msg));
        });
        proc.on("error", (error) => {
            clearTimeout(id);
            reject(error);
        });
        clear = bindAbort(proc, options.signal, () => {
            clearTimeout(id);
            reject(options.signal?.reason);
        }, { group: true });
    });
    return {
        url,
        close() {
            clear();
            stop(proc, { group: true });
        },
    };
}
// Keep the ordinary SDK lifecycle unchanged. Disposable evaluation workers
// require a direct-child, awaited shutdown even when startup fails or aborts.
async function createEvaluationOpencodeServer(options) {
    if (process.env.RHYTHM_EVALUATION_WORKER !== "1" || !Number.isInteger(options.port) ||
        options.port < 1024 || options.port > 65535 || [4000, 4001, 4002, 4096, 4098].includes(options.port))
        throw new Error("Owned engine shutdown requires a private evaluation worker");
    if (options.signal?.aborted)
        throw options.signal.reason ?? new Error("Evaluation engine startup cancelled");
    const args = [`serve`, `--hostname=${options.hostname}`, `--port=${options.port}`];
    if (options.config?.logLevel) args.push(`--log-level=${options.config.logLevel}`);
    for (const origin of options.cors ?? []) args.push(`--cors=${origin}`);
    const proc = launch("opencode", args, {
        env: { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(options.config ?? {}) },
        detached: true,
    });
    const shutdown = createOwnedProcessShutdown(proc);
    try {
        if (!Number.isSafeInteger(proc.pid) || proc.pid <= 1) throw new Error("Owned engine PID unavailable");
        // Parent-only pipe; the engine's default stdio does not inherit fd4.
        // Its detached PID is the fresh group the trusted parent must observe
        // vacant after this worker closes. Sandbox process listings cannot
        // establish that proof after grandchildren have been reparented.
        writeSync(4, JSON.stringify({ engineProcessGroup: proc.pid }) + "\n");
    } catch (cause) {
        await shutdown();
        throw Object.assign(new Error("Evaluation engine close is unconfirmed: group custody unavailable", { cause }),
            { code: "EVALUATION_ENGINE_CLOSE_UNCONFIRMED" });
    }
    let abort;
    const url = await new Promise((resolve, reject) => {
        let failed = false;
        let ready = false;
        let output = "";
        const fail = (error) => {
            if (failed) return;
            failed = true;
            clearTimeout(timer);
            // Rejection also waits for close. A missing close is a distinct
            // unconfirmed-cleanup error, never an ordinary startup failure.
            void shutdown().then(() => reject(error), reject);
        };
        const timer = setTimeout(() => fail(new Error("Evaluation engine startup timed out")), options.timeout);
        // Once ready, the service first disposes MCP instances over its owned
        // HTTP endpoint. Only a still-pending launch may be stopped immediately.
        abort = () => { if (!ready) fail(options.signal?.reason ?? new Error("Evaluation engine startup cancelled")); };
        options.signal?.addEventListener("abort", abort, { once: true });
        proc.stdout?.on("data", (chunk) => {
            if (failed || ready) return;
            output += chunk.toString();
            if (output.length > 256_000) { fail(new Error("Evaluation engine startup output exceeded limit")); return; }
            const line = output.split("\n").find(value => value.startsWith("opencode server listening"));
            if (!line) return;
            const match = line.match(/on\s+(https?:\/\/[^\s]+)/);
            if (!match) { fail(new Error("Evaluation engine startup URL was malformed")); return; }
            clearTimeout(timer);
            ready = true;
            resolve(match[1]);
        });
        // Consume stderr without retaining provider-shaped diagnostic output.
        proc.stderr?.on("data", () => {});
        proc.once("error", fail);
        proc.once("close", (code, signal) => {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", abort);
            if (!ready) fail(new Error(`Evaluation engine exited before readiness (${code}, ${signal ?? "no-signal"})`));
        });
        if (options.signal?.aborted) abort();
    });
    return {
        url,
        close() { void shutdown().catch(() => {}); },
        closeAsync() { return shutdown(); },
        isAlive() { return proc.exitCode === null && proc.signalCode === null && !proc.killed; },
    };
}
export function createOpencodeTui(options) {
    const args = [];
    if (options?.project) {
        args.push(`--project=${options.project}`);
    }
    if (options?.model) {
        args.push(`--model=${options.model}`);
    }
    if (options?.session) {
        args.push(`--session=${options.session}`);
    }
    if (options?.agent) {
        args.push(`--agent=${options.agent}`);
    }
    const proc = launch(`opencode`, args, {
        stdio: "inherit",
        env: {
            ...process.env,
            OPENCODE_CONFIG_CONTENT: JSON.stringify(options?.config ?? {}),
        },
    });
    const clear = bindAbort(proc, options?.signal);
    return {
        close() {
            clear();
            // Not detached (inherits stdio for the interactive TUI) — plain kill.
            stop(proc);
        },
    };
}
