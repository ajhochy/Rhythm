// Two observers for the native Dayflow frame tests:
// - The APPLIED native frame and visibility come from the product's qualification-only readback
//   (rhythmShell.dayflowView.readAppliedFrame): main asks the native addon, which reads the live AppKit clip.
//   Accessibility cannot do this: Electron's content view (Chromium BridgedContentView, the parent Rhythm adds its
//   NSScrollView to) overrides accessibilityChildren/accessibilityHitTest: to expose only Chromium's views tree.
// - Real WINDOW state (frame, size, minimize, fullscreen, menu commands) is read and driven through macOS
//   Accessibility, because Electron serves no Browser.getWindowForTarget/setWindowBounds over CDP. Every AX call is
//   gated on AXIsProcessTrusted() (and kAXErrorAPIDisabled): an untrusted runner gets an UNVERIFIED failure.
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Page } from '@playwright/test';

const run = promisify(execFile);

const SOURCE = String.raw`
import AppKit
import ApplicationServices
import Foundation

func out(_ value: Any) -> Never {
  let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
  FileHandle.standardOutput.write(data)
  exit(0)
}
let args = CommandLine.arguments
guard args.count >= 3, let pid = pid_t(args[1]) else { out(["error": "usage"]) }
guard AXIsProcessTrusted() else { out(["trusted": false]) }
let app = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(app, 5)

func attr(_ e: AXUIElement, _ name: String) -> AnyObject? {
  var value: AnyObject?
  return AXUIElementCopyAttributeValue(e, name as CFString, &value) == .success ? value : nil
}
func kids(_ e: AXUIElement) -> [AXUIElement] { attr(e, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
func rect(_ e: AXUIElement) -> [String: Double]? {
  guard let p = attr(e, kAXPositionAttribute), let s = attr(e, kAXSizeAttribute) else { return nil }
  var point = CGPoint.zero
  var size = CGSize.zero
  guard AXValueGetValue(p as! AXValue, .cgPoint, &point), AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
  return ["x": Double(point.x), "y": Double(point.y), "width": Double(size.width), "height": Double(size.height)]
}
// Exactly Rhythm's one window, or a "window-count" error listing what AX reported. While a native-fullscreen Space
// transition runs, AppKit can report zero windows (the window is between Spaces); the caller retries that state. In
// fullscreen the window may also lose its standard subrole, so the single window that IS fullscreen is accepted then.
func window() -> AXUIElement {
  var value: AnyObject?
  let status = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value)
  // A runner whose trust was revoked after AXIsProcessTrusted() still reports the missing grant, not "no window".
  if status == .apiDisabled { out(["trusted": false]) }
  let all = (status == .success ? value : nil) as? [AXUIElement] ?? []
  let standard = all.filter { (attr($0, kAXSubroleAttribute) as? String) == (kAXStandardWindowSubrole as String) }
  let candidates = standard.isEmpty ? all.filter { (attr($0, "AXFullScreen") as? Bool) == true } : standard
  if candidates.count == 1 { return candidates[0] }
  out(["trusted": true, "error": "expected exactly one standard Rhythm window", "code": "window-count", "windows": all.map { [
    "role": attr($0, kAXRoleAttribute) as? String ?? "", "subrole": attr($0, kAXSubroleAttribute) as? String ?? "",
    "title": attr($0, kAXTitleAttribute) as? String ?? "", "minimized": (attr($0, kAXMinimizedAttribute) as? Bool) ?? false,
    "fullscreen": (attr($0, "AXFullScreen") as? Bool) ?? false,
  ] as [String: Any] }])
}
func set(_ e: AXUIElement, _ name: String, _ value: AnyObject) -> Bool {
  AXUIElementSetAttributeValue(e, name as CFString, value) == .success
}
func probe() -> Never {
  let w = window()
  out([
    "trusted": true,
    "window": rect(w) ?? [:],
    "minimized": (attr(w, kAXMinimizedAttribute) as? Bool) ?? false,
    "fullscreen": (attr(w, "AXFullScreen") as? Bool) ?? false,
  ])
}

switch args[2] {
case "probe": probe()
case "size", "position":
  guard args.count == 5, let a = Double(args[3]), let b = Double(args[4]) else { out(["trusted": true, "error": "bad window target"]) }
  let w = window()
  var point = CGPoint(x: a, y: b)
  var size = CGSize(width: a, height: b)
  let value = args[2] == "size" ? AXValueCreate(.cgSize, &size)! : AXValueCreate(.cgPoint, &point)!
  out(["trusted": true, "ok": set(w, args[2] == "size" ? kAXSizeAttribute : kAXPositionAttribute, value)])
case "minimized", "fullscreen":
  guard args.count == 4 else { out(["trusted": true, "error": "bad window target"]) }
  let w = window()
  out(["trusted": true, "ok": set(w, args[2] == "minimized" ? kAXMinimizedAttribute : "AXFullScreen", (args[3] == "1") as CFBoolean)])
case "menu":
  // A real menu-bar command (e.g. View > Zoom Out), pressed exactly as a user would.
  NSRunningApplication(processIdentifier: pid)?.activate()
  guard args.count == 5, let bar = attr(app, kAXMenuBarAttribute) else { out(["trusted": true, "error": "no menu bar"]) }
  let top = kids(bar as! AXUIElement).first { (attr($0, kAXTitleAttribute) as? String) == args[3] }
  let items = top.flatMap { kids($0).first }.map(kids) ?? []
  guard let item = items.first(where: { (attr($0, kAXTitleAttribute) as? String) == args[4] }) else { out(["trusted": true, "ok": false, "reason": "menu-item-missing"]) }
  out(["trusted": true, "ok": AXUIElementPerformAction(item, kAXPressAction as CFString) == .success])
default: out(["error": "unknown command"])
}
`;

export type AxRect = { x: number; y: number; width: number; height: number };
export type AxProbe = { window: AxRect; minimized: boolean; fullscreen: boolean };
/** The native readback (see the addon's NativeDayflowAppliedView): frame in AppKit points, top-left origin, relative to
 * the window content view (the web contents area). */
export type AppliedView = {
  frame: AxRect; parentSize: { width: number; height: number };
  inParent: boolean; inWindow: boolean; hidden: boolean; hiddenOrHasHiddenAncestor: boolean;
  viewportHeight: number; documentHeight: number;
};

let compiled: Promise<string> | undefined;
async function binary() {
  compiled ??= (async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rhythm-w4-dayflow-ax-'));
    await writeFile(path.join(dir, 'ax.swift'), SOURCE, { mode: 0o600 });
    await run('/usr/bin/swiftc', ['-O', '-o', path.join(dir, 'ax'), path.join(dir, 'ax.swift')], { timeout: 180_000 });
    return path.join(dir, 'ax');
  })();
  return compiled;
}

async function ax(pid: number, ...args: string[]): Promise<Record<string, unknown>> {
  // A native-fullscreen enter/exit moves the window between Spaces; for that animation AX can list no window at all
  // (412bb3f493: the probe right after `fullscreen 1` failed, then every restore step). Wait it out, but a window count
  // that never settles to one still fails, with what AX listed. expect.poll does not retry a throwing callback.
  const deadline = Date.now() + 10_000;
  let result: Record<string, unknown>;
  for (;;) {
    const { stdout } = await run(await binary(), [String(pid), ...args], { timeout: 30_000 });
    result = JSON.parse(stdout) as Record<string, unknown>;
    if (result.code !== 'window-count' || Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (result.trusted === false) {
    throw new Error('UNVERIFIED: the real window resize, minimize, fullscreen and menu edges are only drivable through macOS Accessibility (Electron serves no CDP window bounds) — requires granting the packaged-test runner Accessibility in System Settings > Privacy & Security.');
  }
  if (typeof result.error === 'string') throw new Error(`Accessibility probe failed: ${result.error}${result.windows ? ` (AX windows: ${JSON.stringify(result.windows)})` : ''}`);
  return result;
}

export const axProbe = async (pid: number) => await ax(pid, 'probe') as unknown as AxProbe;
export async function axCommand(pid: number, ...args: string[]) {
  const result = await ax(pid, ...args);
  if (result.reason === 'menu-item-missing') throw new Error(`UNVERIFIED: the packaged app exposes no "${args.slice(1).join(' > ')}" menu item to drive this edge.`);
  if (result.ok !== true) throw new Error(`Accessibility command ${args.join(' ')} was refused`);
}

/** Read the native view as AppKit holds it now. `view` is null when no native view exists (detached). */
export async function readAppliedFrame(page: Page): Promise<{ attached: boolean; view: AppliedView | null }> {
  const result = await page.evaluate(async () => {
    const view = (window as any).rhythmShell?.dayflowView;
    return typeof view?.readAppliedFrame === 'function' ? await view.readAppliedFrame() : 'absent';
  });
  // Not UNVERIFIED: every fixture launch is a qualification launch, so a missing or refused readback is a real failure.
  if (result === 'absent') throw new Error('rhythmShell.dayflowView.readAppliedFrame is missing: main did not recognise this fixture launch as a qualification launch (or the candidate predates the readback)');
  if (!result || typeof result !== 'object') throw new Error('main refused the native frame readback for the own signed-in document');
  return result as { attached: boolean; view: AppliedView | null };
}

/**
 * Where the native view must sit, in the readback's space (AppKit points, top-left origin of the content view): a CSS
 * rect (default: the live Dayflow host) times the window zoom, clamped to the content area exactly as main and the
 * native wrapper clamp it. The zoom is points per CSS px, measured as content-view width / innerWidth: it already folds
 * in the page zoom and excludes the backing scale (AppKit frames are points; devicePixelRatio = backing scale x zoom,
 * so it is never used here). No y flip is needed: the addon converts AppKit's bottom-left origin to top-left.
 * Returns null when the content view is not the web contents area (its height disagrees with innerHeight x zoom).
 */
export async function expectedNativeFrame(page: Page, parent: AppliedView['parentSize'], rect?: AxRect): Promise<AxRect | null> {
  const css = await page.evaluate(override => {
    const box = override ?? document.querySelector('[data-testid="dayflow-native-host"]')!.getBoundingClientRect();
    return { x: box.x, y: box.y, width: box.width, height: box.height, innerWidth: window.innerWidth, innerHeight: window.innerHeight };
  }, rect ?? null);
  const zoom = parent.width / css.innerWidth;
  if (Math.abs(parent.height - css.innerHeight * zoom) > 2) return null;
  const x0 = Math.max(0, css.x * zoom);
  const y0 = Math.max(0, css.y * zoom);
  const x1 = Math.min(parent.width, (css.x + css.width) * zoom);
  const y1 = Math.min(parent.height, (css.y + css.height) * zoom);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** NSIntegralRect rounds outward: allow 2 points on each edge. */
export function framesAgree(actual: AxRect | undefined, expected: AxRect | null) {
  return Boolean(actual && expected) && (['x', 'y', 'width', 'height'] as const).every(key => Math.abs(actual![key] - expected![key]) <= 2);
}
