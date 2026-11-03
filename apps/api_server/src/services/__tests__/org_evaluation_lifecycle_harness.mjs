import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import ts from 'typescript';

const require = createRequire(import.meta.url);
export function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
export async function flush() { for (let n = 0; n < 12; n++) await Promise.resolve(); }
export function fakeProcess() {
  return Object.assign(new EventEmitter(), { env: {}, pid: 12345, execPath: '/usr/local/bin/node',
    stdout: { write() {} }, stderr: { write() {} }, kill() { throw Error('Global signaling forbidden'); } });
}
export function fakeChild() {
  const child = Object.assign(new EventEmitter(), { pid: 54321, exitCode: null, signalCode: null,
    stdout: new EventEmitter(), stderr: new EventEmitter(), signals: [],
    stdin: { destroyed: false, writes: [], write(value) { this.writes.push(value); },
      end(value) { this.writes.push(value); this.destroyed = true; } },
    kill(signal) { this.signals.push(signal); return true; } });
  child.stdio = [child.stdin, child.stdout, child.stderr, new EventEmitter(), new EventEmitter()];
  child.close = (code = 0, signal = null) => { child.exitCode = code; child.signalCode = signal; child.emit('close', code, signal); };
  return child;
}
export function loadSource(name, { modules = {}, process = fakeProcess(), timers = {} } = {}) {
  const path = fileURLToPath(new URL(`../${name}.ts`, import.meta.url));
  const output = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  } }).outputText;
  const exports = {};
  runInNewContext(output, { exports, module: { exports }, __dirname: dirname(path),
    require(specifier) {
      if (Object.hasOwn(modules, specifier)) return modules[specifier];
      if (['node:path', 'node:crypto'].includes(specifier)) return require(specifier);
      if (specifier.startsWith('.')) return {};
      throw Error(`Unmocked import forbidden: ${specifier}`);
    }, process, Buffer, URL, AbortController, setTimeout, clearTimeout, ...timers,
  }, { filename: path });
  return exports;
}
