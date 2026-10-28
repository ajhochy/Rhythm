// Read the ACTUAL applied native Dayflow frame and drive real window state through macOS Accessibility.
// The production bridge deliberately exposes no frame receipt to the renderer, and Electron serves no
// Browser.getWindowForTarget/setWindowBounds over CDP, so the only external observer of the native NSScrollView
// Rhythm adds to its own window is the AX tree (hidden NSViews are not exposed). Every call is gated on
// AXIsProcessTrusted(): an untrusted runner gets an UNVERIFIED failure naming the missing grant, never a pass.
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
func role(_ e: AXUIElement) -> String { attr(e, kAXRoleAttribute) as? String ?? "" }
func kids(_ e: AXUIElement) -> [AXUIElement] { attr(e, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
func rect(_ e: AXUIElement) -> [String: Double]? {
  guard let p = attr(e, kAXPositionAttribute), let s = attr(e, kAXSizeAttribute) else { return nil }
  var point = CGPoint.zero
  var size = CGSize.zero
  guard AXValueGetValue(p as! AXValue, .cgPoint, &point), AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
  return ["x": Double(point.x), "y": Double(point.y), "width": Double(size.width), "height": Double(size.height)]
}
func holdsWebArea(_ e: AXUIElement, _ depth: Int) -> Bool {
  if role(e) == "AXWebArea" { return true }
  return depth > 0 && kids(e).contains { holdsWebArea($0, depth - 1) }
}
func verticalScroller(_ e: AXUIElement) -> AXUIElement? {
  kids(e).first { role($0) == "AXScrollBar" && (attr($0, kAXOrientationAttribute) as? String) == (kAXVerticalOrientationValue as String) }
}
// Outermost AXScrollArea outside every Chromium web area: the native clip Rhythm adds to its own content view.
func nativeAreas(_ e: AXUIElement, _ depth: Int, _ found: inout [AXUIElement]) {
  let r = role(e)
  if r == "AXWebArea" || depth > 14 { return }
  if r == "AXScrollArea" && !holdsWebArea(e, 3) { found.append(e); return }
  for child in kids(e) { nativeAreas(child, depth + 1, &found) }
}
func window() -> AXUIElement? {
  let windows = (attr(app, kAXWindowsAttribute) as? [AXUIElement] ?? [])
    .filter { (attr($0, kAXSubroleAttribute) as? String) == (kAXStandardWindowSubrole as String) }
  return windows.count == 1 ? windows[0] : nil
}
func set(_ e: AXUIElement, _ name: String, _ value: AnyObject) -> Bool {
  AXUIElementSetAttributeValue(e, name as CFString, value) == .success
}
func probe() -> Never {
  guard let w = window() else { out(["trusted": true, "error": "expected exactly one standard Rhythm window"]) }
  var areas: [AXUIElement] = []
  nativeAreas(w, 0, &areas)
  let frames: [[String: Any]] = areas.compactMap { area in
    guard let r = rect(area) else { return nil }
    var entry: [String: Any] = r
    if let bar = verticalScroller(area), let value = attr(bar, kAXValueAttribute) as? Double { entry["scroll"] = value }
    return entry
  }
  out([
    "trusted": true,
    "window": rect(w) ?? [:],
    "minimized": (attr(w, kAXMinimizedAttribute) as? Bool) ?? false,
    "fullscreen": (attr(w, "AXFullScreen") as? Bool) ?? false,
    "frames": frames,
  ])
}

switch args[2] {
case "probe": probe()
case "size", "position":
  guard args.count == 5, let a = Double(args[3]), let b = Double(args[4]), let w = window() else { out(["trusted": true, "error": "bad window target"]) }
  var point = CGPoint(x: a, y: b)
  var size = CGSize(width: a, height: b)
  let value = args[2] == "size" ? AXValueCreate(.cgSize, &size)! : AXValueCreate(.cgPoint, &point)!
  out(["trusted": true, "ok": set(w, args[2] == "size" ? kAXSizeAttribute : kAXPositionAttribute, value)])
case "minimized", "fullscreen":
  guard args.count == 4, let w = window() else { out(["trusted": true, "error": "bad window target"]) }
  out(["trusted": true, "ok": set(w, args[2] == "minimized" ? kAXMinimizedAttribute : "AXFullScreen", (args[3] == "1") as CFBoolean)])
case "scroll":
  guard args.count == 4, let value = Double(args[3]), let w = window() else { out(["trusted": true, "error": "bad window target"]) }
  var areas: [AXUIElement] = []
  nativeAreas(w, 0, &areas)
  guard areas.count == 1, let bar = verticalScroller(areas[0]) else { out(["trusted": true, "ok": false, "reason": "no-vertical-scroller"]) }
  out(["trusted": true, "ok": set(bar, kAXValueAttribute, value as CFNumber)])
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
export type AxProbe = { window: AxRect; minimized: boolean; fullscreen: boolean; frames: Array<AxRect & { scroll?: number }> };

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
  const { stdout } = await run(await binary(), [String(pid), ...args], { timeout: 30_000 });
  const result = JSON.parse(stdout) as Record<string, unknown>;
  if (result.trusted === false) {
    throw new Error('UNVERIFIED: the applied native Dayflow frame is only observable through macOS Accessibility (the production bridge has no frame receipt and Electron serves no CDP window bounds) — requires granting the packaged-test runner Accessibility in System Settings > Privacy & Security.');
  }
  if (typeof result.error === 'string') throw new Error(`Accessibility probe failed: ${result.error}`);
  return result;
}

export const axProbe = async (pid: number) => await ax(pid, 'probe') as unknown as AxProbe;
export async function axCommand(pid: number, ...args: string[]) {
  const result = await ax(pid, ...args);
  if (result.reason === 'menu-item-missing') throw new Error(`UNVERIFIED: the packaged app exposes no "${args.slice(1).join(' > ')}" menu item to drive this edge.`);
  if (result.reason === 'no-vertical-scroller') throw new Error('UNVERIFIED: the native Dayflow scroll area exposes no Accessibility vertical scroller, so its document scroll is not observable.');
  if (result.ok !== true) throw new Error(`Accessibility command ${args.join(' ')} was refused`);
}

/**
 * The screen rectangle (points, top-left origin) where the native view must sit: a CSS rect (default: the live
 * Dayflow host) scaled by the window's zoom and offset by the content area's origin inside the AX window frame,
 * clamped to that content area exactly as main and the native wrapper clamp it.
 */
export async function expectedNativeFrame(page: Page, frame: AxRect, rect?: AxRect): Promise<AxRect> {
  const css = await page.evaluate(override => {
    const box = override ?? document.querySelector('[data-testid="dayflow-native-host"]')!.getBoundingClientRect();
    return { x: box.x, y: box.y, width: box.width, height: box.height, innerWidth: window.innerWidth, innerHeight: window.innerHeight };
  }, rect ?? null);
  const zoom = frame.width / css.innerWidth;
  const left = frame.x + frame.width - css.innerWidth * zoom;
  const top = frame.y + frame.height - css.innerHeight * zoom;
  const x0 = Math.max(left, left + css.x * zoom);
  const y0 = Math.max(top, top + css.y * zoom);
  const x1 = Math.min(frame.x + frame.width, left + (css.x + css.width) * zoom);
  const y1 = Math.min(frame.y + frame.height, top + (css.y + css.height) * zoom);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** NSIntegralRect rounds outward: allow 2 points on each edge. */
export function framesAgree(actual: AxRect | undefined, expected: AxRect) {
  return Boolean(actual) && (['x', 'y', 'width', 'height'] as const).every(key => Math.abs(actual![key] - expected[key]) <= 2);
}
