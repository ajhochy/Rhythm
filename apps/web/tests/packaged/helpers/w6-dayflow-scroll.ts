// Real scroll-wheel input for the native Dayflow view. Accessibility cannot reach the native scroller (Chromium's
// content view hides it from the AX tree, see w4-companions-dayflow-ax.ts), so this posts ordinary scroll-wheel
// CGEvents to the Rhythm process only (CGEventPostToPid: never the operator's other apps, the cursor never moves),
// addressed to Rhythm's one on-screen window at a point inside the native view. Posting input needs the same
// Accessibility grant the AX helper requires; an untrusted runner gets an UNVERIFIED failure.
// Addressing: AppKit routes a pid-posted scroll event only if its NSEvent has a window, and builds that from the raw
// window-number field 51 plus the event's window-local location, NOT from the documented
// kCGMouseEventWindowUnderMousePointer(ThatCanHandleThisEvent) fields (91/92). With only 91/92 (the 120ff97d53 helper)
// every event reached the app with window=nil/windowNumber=0 and was dropped, so nothing scrolled. Measured on a plain
// inactive AppKit NSScrollView: 91/92 only -> window nil, no scroll; 51 alone -> window set but locationInWindow (-1,233),
// hit-test nil; 51 + CGEventSetWindowLocation -> hit the document view and scrolled 800 pt, window inactive, cursor
// untouched. CGEventSetWindowLocation is a private CoreGraphics symbol resolved at run time; if a macOS release removes
// it the helper fails loudly rather than posting unroutable input.
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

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
guard args.count == 6, let pid = pid_t(args[1]), let x = Double(args[2]), let y = Double(args[3]),
      let delta = Int32(args[4]), let count = Int(args[5]), count > 0, count <= 50 else { out(["error": "usage"]) }
guard AXIsProcessTrusted() else { out(["trusted": false]) }
let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
let windows = list.filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) && ($0[kCGWindowLayer as String] as? Int) == 0 }
guard windows.count == 1, let number = windows[0][kCGWindowNumber as String] as? Int,
      let bounds = windows[0][kCGWindowBounds as String] as? [String: Double] else {
  out(["trusted": true, "error": "expected exactly one on-screen Rhythm window", "windows": windows.count])
}
let frame = ["x": bounds["X"] ?? 0, "y": bounds["Y"] ?? 0, "width": bounds["Width"] ?? 0, "height": bounds["Height"] ?? 0]
if args[4] == "0" { out(["trusted": true, "ok": true, "window": frame]) }
typealias SetWindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation") else {
  out(["trusted": true, "error": "CGEventSetWindowLocation is unavailable: a pid-posted scroll event cannot be addressed to a window"])
}
let setWindowLocation = unsafeBitCast(symbol, to: SetWindowLocation.self)
// Window-local point, top-left origin of the window frame (title bar included), in points.
let local = CGPoint(x: x - frame["x"]!, y: y - frame["y"]!)
guard local.x >= 0, local.y >= 0, local.x < frame["width"]!, local.y < frame["height"]! else {
  out(["trusted": true, "error": "scroll point is outside the Rhythm window"])
}
for _ in 0..<count {
  guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: delta, wheel2: 0, wheel3: 0) else {
    out(["trusted": true, "error": "could not create a scroll event"])
  }
  event.location = CGPoint(x: x, y: y)
  event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(number))
  event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(number))
  // The fields AppKit actually reads for NSEvent.window / locationInWindow (see the header).
  event.setIntegerValueField(CGEventField(rawValue: 51)!, value: Int64(number))
  setWindowLocation(event, local)
  event.postToPid(pid)
  usleep(16_000)
}
out(["trusted": true, "ok": true, "window": frame])
`;

export type ScreenRect = { x: number; y: number; width: number; height: number };

let compiled: Promise<string> | undefined;
async function binary() {
  compiled ??= (async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'rhythm-w6-dayflow-scroll-'));
    await writeFile(path.join(dir, 'scroll.swift'), SOURCE, { mode: 0o600 });
    await run('/usr/bin/swiftc', ['-O', '-o', path.join(dir, 'scroll'), path.join(dir, 'scroll.swift')], { timeout: 180_000 });
    return path.join(dir, 'scroll');
  })();
  return compiled;
}

async function scrollTool(pid: number, x: number, y: number, delta: number, count: number): Promise<{ window: ScreenRect }> {
  const { stdout } = await run(await binary(), [String(pid), String(Math.round(x)), String(Math.round(y)), String(delta), String(count)], { timeout: 30_000 });
  const result = JSON.parse(stdout) as Record<string, unknown>;
  if (result.trusted === false) {
    throw new Error('UNVERIFIED: real scroll-wheel input to the native Dayflow view can only be posted with macOS Accessibility — requires granting the packaged-test runner Accessibility in System Settings > Privacy & Security.');
  }
  if (typeof result.error === 'string') throw new Error(`Scroll input failed: ${result.error}${result.windows !== undefined ? ` (windows: ${String(result.windows)})` : ''}`);
  return result as unknown as { window: ScreenRect };
}

/** Rhythm's one on-screen window frame in global top-left screen points (title bar included). */
export const windowFrame = async (pid: number) => (await scrollTool(pid, 0, 0, 0, 1)).window;

/** Post `count` pixel scroll-wheel ticks of `delta` (negative = toward the document bottom) at a global point. */
export async function scrollAt(pid: number, point: { x: number; y: number }, delta: number, count: number) {
  await scrollTool(pid, point.x, point.y, delta, count);
}
