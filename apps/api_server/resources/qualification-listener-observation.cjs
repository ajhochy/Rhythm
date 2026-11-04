'use strict';

// Qualification-only, read-only ownership observation. A failed observation
// never means vacancy and never selects a fallback backend or a signal target.
const { spawnSync } = require('node:child_process');
const { isIP } = require('node:net');

const MAX_BYTES = 1024 * 1024;
const HEADER = 'Proto Recv-Q Send-Q Local Address Foreign Address (state) rxbytes txbytes rhiwat shiwat process:pid state options gencnt flags flags1 usecnt rtncnt fltrs';
const STATES = new Set(['CLOSED', 'LISTEN', 'SYN_SENT', 'SYN_RCVD', 'ESTABLISHED',
  'CLOSE_WAIT', 'FIN_WAIT_1', 'CLOSING', 'LAST_ACK', 'FIN_WAIT_2', 'TIME_WAIT']);
const CODES = new Set(['EACCES', 'EPERM', 'ETIMEDOUT', 'ENOBUFS', 'ENOENT', 'EIO',
  'ENOMEM', 'EAGAIN', 'EINVAL', 'ENOSYS', 'E2BIG', 'ECANCELED']);
const SIGNALS = new Set(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGABRT', 'SIGHUP',
  'SIGSEGV', 'SIGBUS', 'SIGPIPE', 'SIGQUIT', 'SIGALRM', 'SIGXCPU', 'SIGXFSZ']);
const PARSE_REASONS = new Set(['input', 'table', 'header', 'row', 'numeric',
  'local-endpoint', 'foreign-endpoint', 'owner']);

function listenerObservationError(category, result = { status: 0, signal: null }, parseReason) {
  const code = CODES.has(result?.error?.code) ? result.error.code : undefined;
  const status = Number.isInteger(result?.status) && result.status >= 0 && result.status <= 255 ? result.status : null;
  const signal = SIGNALS.has(result?.signal) ? result.signal : null;
  const description = category === 'permission' ? 'permission denied' : category;
  const reason = category === 'parse' && PARSE_REASONS.has(parseReason) ? parseReason : undefined;
  const error = new Error(`Qualification listener observation ${description} (${code ?? 'no-code'}; status=${status}; signal=${signal ?? 'none'}${reason ? `; parseReason=${reason}` : ''})`);
  // Do not preserve the subprocess error/cause: it can carry raw output and paths.
  return Object.assign(error, { category, permissionDenied: category === 'permission',
    status, signal, ...(code ? { code } : {}), ...(reason ? { parseReason: reason } : {}) });
}

function parseDarwinEndpoint(value, proto, foreign = false) {
  if (foreign && value === '*.*') return null;
  const reason = foreign ? 'foreign-endpoint' : 'local-endpoint';
  const match = /^(.+)\.([0-9]+)$/.exec(value);
  if (!match || !/^[1-9][0-9]{0,4}$/.test(match[2]) || Number(match[2]) > 65535)
    throw listenerObservationError('parse', undefined, reason);
  const address = match[1];
  if (address === '*') return Number(match[2]);
  const scoped = address.split('%');
  if (scoped.length > 2 || (scoped.length === 2 && !/^[A-Za-z0-9_.-]+$/.test(scoped[1])))
    throw listenerObservationError('parse', undefined, reason);
  const family = isIP(scoped[0]);
  if (!family || (scoped.length === 2 && family !== 6) ||
      (proto === 'tcp4' && family !== 4) || (proto === 'tcp6' && family !== 6))
    throw listenerObservationError('parse', undefined, reason);
  return Number(match[2]);
}

function parseDarwinTcpTable(text, ports) {
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES || !text.endsWith('\n') ||
      /[\x00-\x08\x0b-\x1f\x7f\uFFFD]/.test(text)) throw listenerObservationError('parse', undefined, 'table');
  const lines = text.slice(0, -1).split('\n');
  if (lines.shift() !== 'Active Internet connections (including servers)' ||
      lines.shift()?.trim().replace(/\s+/g, ' ') !== HEADER) throw listenerObservationError('parse', undefined, 'header');
  const owners = new Map(ports.map(port => [port, new Set()]));
  for (const line of lines) {
    // Parse from both ends so a printable process name may contain spaces or
    // colons; the final colon before its decimal PID remains unambiguous.
    const match = /^(tcp4|tcp6|tcp46)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+([A-Z_0-9]+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*):(\d+)\s+([a-fA-F0-9]+)\s+([a-fA-F0-9]+)\s+([a-fA-F0-9]+)\s+([a-fA-F0-9]+)\s+([a-fA-F0-9]+)\s+(\d+)\s+(\d+)\s+([a-fA-F0-9]+)\s*$/.exec(line);
    if (!match || !STATES.has(match[6]) || (match[6] === 'LISTEN' && !match[11].trim()) || /[\x00-\x1f\x7f]/.test(match[11]))
      throw listenerObservationError('parse', undefined, 'row');
    for (const index of [2, 3, 7, 8, 9, 10, 18, 19]) {
      if (match[index].length > 20 || BigInt(match[index]) > 18446744073709551615n)
        throw listenerObservationError('parse', undefined, 'numeric');
    }
    for (const index of [13, 14, 15, 16, 17, 20])
      if (match[index].length > 16) throw listenerObservationError('parse', undefined, 'numeric');
    // Darwin lists allocated, never-bound sockets as CLOSED *.*/*.*. They
    // have no local port; validate every remaining field and later row.
    const localPort = match[6] === 'CLOSED' && match[4] === '*.*' && match[5] === '*.*'
      ? null : parseDarwinEndpoint(match[4], match[1]);
    parseDarwinEndpoint(match[5], match[1], true);
    const pid = Number(match[12]);
    if (!Number.isSafeInteger(pid) || pid < 0 || pid > 2147483647)
      throw listenerObservationError('parse', undefined, 'owner');
    if (match[6] === 'LISTEN' && owners.has(localPort)) {
      if (pid <= 1) throw listenerObservationError('parse', undefined, 'owner');
      owners.get(localPort).add(pid);
    }
  }
  return Object.fromEntries([...owners].map(([port, pids]) => [port, [...pids].sort((a, b) => a - b)]));
}

function readQualificationListenerPids(ports) {
  if (!Array.isArray(ports) || !ports.length || ports.length > 128 ||
      new Set(ports).size !== ports.length || ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535))
    throw listenerObservationError('parse', undefined, 'input');
  if (process.platform !== 'darwin') throw listenerObservationError('command', null);
  let result;
  try {
    result = spawnSync('/usr/sbin/netstat', ['-anv', '-l', '-p', 'tcp'], {
      encoding: 'utf8', timeout: 5000, maxBuffer: MAX_BYTES, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) { result = { error, status: null, signal: null }; }
  const code = result?.error?.code;
  const stderr = typeof result?.stderr === 'string' ? result.stderr : '';
  const message = typeof result?.error?.message === 'string' ? result.error.message : '';
  if (code === 'EACCES' || code === 'EPERM' || /\b(?:EACCES|EPERM)\b|permission denied|operation not permitted/i.test(stderr + '\n' + message))
    throw listenerObservationError('permission', result);
  if (code === 'ETIMEDOUT') throw listenerObservationError('timeout', result);
  if (!result || result.error || result.status !== 0 || result.signal !== null ||
      typeof result.stdout !== 'string' || typeof result.stderr !== 'string' || result.stderr !== '')
    throw listenerObservationError('command', result);
  return parseDarwinTcpTable(result.stdout, ports);
}

exports.readQualificationListenerPids = readQualificationListenerPids;
