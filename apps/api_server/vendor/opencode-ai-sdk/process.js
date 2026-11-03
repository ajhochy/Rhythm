import { spawnSync } from "node:child_process";
// Evaluation-only ownership: retain the exact ChildProcess, never discover a
// signal target by port, and never acknowledge shutdown before its close event.
export function createOwnedProcessShutdown(proc) {
    let closed = false;
    let requested = false;
    let signalled = false;
    let pending;
    let timer;
    let settled = false;
    let resolveClose;
    let rejectClose;
    // An error after spawn is not proof of closure. Readiness has its own
    // error handler; keep this custody handle alive until close even if setup
    // fails before that handler is installed.
    proc.on("error", () => {});
    const finish = (cause) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (cause) {
            const error = new Error("Evaluation engine close is unconfirmed", { cause });
            error.code = "EVALUATION_ENGINE_CLOSE_UNCONFIRMED";
            rejectClose(error);
        } else resolveClose();
    };
    const send = () => {
        if (!requested || closed || signalled || !proc.pid || proc.exitCode !== null || proc.signalCode !== null)
            return;
        signalled = true;
        try { proc.kill("SIGINT"); }
        catch { /* Only close proves termination; the bounded wait fails closed. */ }
    };
    proc.once("spawn", send);
    proc.once("close", () => {
        closed = true;
        proc.off("spawn", send);
        if (pending) finish();
    });
    return () => {
        if (pending)
            return pending;
        requested = true;
        pending = new Promise((resolve, reject) => {
            resolveClose = resolve;
            rejectClose = reject;
            timer = setTimeout(() => finish(new Error("Owned engine did not close within 10 seconds")), 10_000);
            if (closed) void Promise.resolve().then(() => finish());
            else send();
        });
        return pending;
    };
}
// Duplicated from `packages/opencode/src/util/process.ts` because the SDK cannot
// import `opencode` without creating a cycle (`opencode` depends on `@opencode-ai/sdk`).
//
// `group: true` is passed only by callers that spawned `proc` with
// `detached: true` (i.e. `proc.pid` is also its own process-group id). A
// negative-pid signal then reaps the whole tree in one syscall — the spawned
// engine plus every MCP server it started (e.g. `engraph`) — instead of just
// the immediate child, which would otherwise be orphaned. Non-detached
// callers (e.g. the interactive TUI) must not pass `group`: their pgid is
// shared with whatever spawned them, so a negative-pid signal there would
// target an unrelated group.
export function stop(proc, opts = {}) {
    if (proc.exitCode !== null || proc.signalCode !== null)
        return;
    if (process.platform === "win32" && proc.pid) {
        const out = spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { windowsHide: true });
        if (!out.error && out.status === 0)
            return;
    }
    if (opts.group && proc.pid && process.platform !== "win32") {
        try {
            process.kill(-proc.pid, "SIGTERM");
            return;
        }
        catch {
            // Fall through to a plain single-process kill (e.g. the group is
            // already gone, or this process was never actually its own leader).
        }
    }
    proc.kill();
}
export function bindAbort(proc, signal, onAbort, stopOpts) {
    if (!signal)
        return () => { };
    const abort = () => {
        clear();
        stop(proc, stopOpts);
        onAbort?.();
    };
    const clear = () => {
        signal.removeEventListener("abort", abort);
        proc.off("exit", clear);
        proc.off("error", clear);
    };
    signal.addEventListener("abort", abort, { once: true });
    proc.on("exit", clear);
    proc.on("error", clear);
    if (signal.aborted)
        abort();
    return clear;
}
