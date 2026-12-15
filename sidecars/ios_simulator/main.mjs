import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  DEFAULT_AUTO_SHUTDOWN_IDLE_MS,
  MAX_ACTIVE_SIMULATORS,
  acquireLease,
  enforceSingleBooted,
  getGateStatus,
  heartbeatLease,
  releaseLease,
  setGateConfig,
  shutdownAllAndClear,
} from './sim-gate.mjs';

let SidecarApp;
let Response;
let IS_STANDALONE_MODE = false;

class StandaloneResponse {
  constructor(body, opts = {}) {
    this.body = body;
    this.status = opts.status || 200;
    this.contentType = opts.contentType || 'application/octet-stream';
    this.headers = opts.headers || {};
  }
}

class StandaloneSidecarApp {
  constructor() {
    this.routes = new Map();
    this.server = null;
  }
  page(path, handler) {
    this.routes.set(`GET ${path}`, handler);
  }
  api(path, handler, method = 'GET') {
    this.routes.set(`${String(method || 'GET').toUpperCase()} ${path}`, handler);
  }
  run() {
    const port = Number(process.env.IOS_SIM_PORT || process.env.PORT || 0) || 0;
    const host = process.env.IOS_SIM_HOST || '127.0.0.1';
    this.server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
        const method = (req.method || 'GET').toUpperCase();
        req.socket?.setNoDelay?.(true);
        if (method === 'GET' && url.pathname === '/preload.js') {
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(`(function(){
  var resolveRel = function(p){
    if (typeof p === 'string' && p.startsWith('/')) return '.' + p;
    return p;
  };
  var origFetch = window.fetch.bind(window);
  window.fetch = function(input, init){
    if (typeof input === 'string' && input.startsWith('/api/')) {
      return origFetch(resolveRel(input), init);
    }
    return origFetch(input, init);
  };
  window.sidecar = {
    fetch: function(path, opts){
      var next = Object.assign({}, opts || {});
      next.headers = Object.assign({ 'Content-Type': 'application/json' }, next.headers || {});
      return origFetch(resolveRel(path), next);
    }
  };
})();\n`);
          return;
        }
        const handler = this.routes.get(`${method} ${url.pathname}`);
        if (!handler) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Not found' }));
          return;
        }
        let data = {};
        if (method === 'GET') {
          data = Object.fromEntries(url.searchParams.entries());
        } else {
          const chunks = [];
          for await (const ch of req) chunks.push(ch);
          const raw = Buffer.concat(chunks).toString('utf8').trim();
          if (raw) {
            try { data = JSON.parse(raw); } catch { data = {}; }
          }
        }
        const out = await handler(data, req, res);
        if (res.headersSent || res.writableEnded) {
          return;
        }
        if (out instanceof Response || out instanceof StandaloneResponse) {
          const headers = { 'Content-Type': out.contentType || 'application/octet-stream', ...(out.headers || {}) };
          res.writeHead(out.status || 200, headers);
          if (out.status === 204) {
            res.end();
          } else {
            res.end(out.body ?? '');
          }
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(out ?? { ok: true }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      }
    });
    this.server.listen(port, host, () => {
      const addr = this.server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      process.stdout.write(`IOS_SIM_READY ${JSON.stringify({ port: boundPort, host, pid: process.pid })}\n`);
    });
  }
}

if (process.env.IOS_SIM_STANDALONE === '1') {
  SidecarApp = StandaloneSidecarApp;
  Response = StandaloneResponse;
  IS_STANDALONE_MODE = true;
} else {
  try {
    const sdk = await import('sidecar_sdk');
    SidecarApp = sdk.SidecarApp;
    Response = sdk.Response;
  } catch {
    SidecarApp = StandaloneSidecarApp;
    Response = StandaloneResponse;
    IS_STANDALONE_MODE = true;
  }
}

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const HELPERS_DIR = join(__dirname, 'helpers');
const DUO_CACHE_DIR = join(HELPERS_DIR, '.cache');
const CAPTURE_BIN = join(HELPERS_DIR, 'sim-capture');
const INPUT_BIN = join(HELPERS_DIR, 'sim-input');
const MUTE_BIN = join(HELPERS_DIR, 'sim-mute');
const DUO_HELPER_SRC = join(HELPERS_DIR, 'sim-duo-helper.m');

const UDID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
const VALID_TOUCH_PHASES = new Set(['down', 'move', 'up']);
const VALID_BUTTON_NAMES = new Set(['home', 'lock', 'side', 'siri']);
const VALID_BUTTON_PHASES = new Set(['down', 'up']);
const VALID_ORIENTATIONS = new Set(['portrait', 'landscapeLeft', 'landscapeRight', 'portraitUpsideDown']);
const VALID_DISPLAY_ROTATIONS = new Set(['rot0', 'rot90', 'rot180', 'rot270']);
const DUO_CANDIDATE_ORIENTATIONS = ['portrait', 'landscape-left', 'landscape-right', 'pud'];
const DUO_POSTURE_DEGREES = { closed: 0, close: 0, half: 90, open: 180, flat: 180 };
const UI_VERSION = '2026-12-15-mjpeg-v9';

// Lifecycle & throttling constants (Tuned for Apple M1 16GB)
const IDLE_SLEEP_MS = 20000;          // Stop helpers after 20s with no active viewer
const DEVICE_CACHE_TTL_MS = 4000;     // Coalesce/cache simctl list devices calls
const DISPLAY_SYNC_TTL_MS = 60000;    // Only re-query devicectl displays on change or every 60s
const MAX_CAPTURE_FAILURES = 4;       // Circuit breaker: stop respawning if system IOSurface/CoreSim fails
const CAPTURE_HEARTBEAT_TIMEOUT_MS = 25000;
const SIDECAR_LEASE_TTL_MS = 300000;  // 5 min lease TTL for manual sidecar usage

// ───────────────────────────────────────────────────────────────────────────
// State
// ───────────────────────────────────────────────────────────────────────────

let lastClientActivityAt = 0;
let lastSimulatorUsageAt = Date.now();
let viewerSleeping = true;
let viewerSleepSetAt = 0;
let preferredMaxFps = 60;             // Event-driven capture: 60fps when active, 0fps when static
let preferredMaxEdge = 640;           // M1 optimal default (30% less GPU/bandwidth than 760)
let sidecarLeaseId = '';
let autoShutdownInFlight = false;
let lastAutoShutdownAt = 0;
let lastAutoShutdownReason = '';
let cachedAutoShutdownIdleMs = DEFAULT_AUTO_SHUTDOWN_IDLE_MS;

// Capture helper slot
let captureProc = null;
let captureGen = 0;
let captureRestartTimer = null;
let captureFailureCount = 0;
let captureCircuitOpen = false;
let captureLastHeartbeatAt = 0;
let captureStoppingPromise = null;
let captureChunks = [];
let captureChunksBytes = 0;

// Input helper slot
let inputProc = null;
let inputGen = 0;
let inputReady = false;
let inputStoppingPromise = null;

// Frame state
let latestFrame = null;
let latestFrameAt = 0;
let frameSeq = 0;
const frameTimestamps = [];
const frameWaiters = new Set();
const mjpegClients = new Set();
const MJPEG_BOUNDARY = 'simframe';

let captureMeta = {
  deviceUDID: '',
  deviceName: '',
  pixelWidth: 0,
  pixelHeight: 0,
};
let lastCaptureStatus = 'idle';
let lastKnownBootedUdid = '';

// Device list singleflight + TTL cache
let devicesCache = [];
let devicesCacheAt = 0;
let devicesInFlight = null;

// Mute helper state
let muteProc = null;
let audioMuted = false;
let muteUdid = '';
let muteTappedCount = 0;

// Orientation & display state
let deviceOrientation = 'portrait';
let orientationUdid = '';
let orientationSyncInFlight = false;

let activeDisplayId = null;
let activeDisplayUUID = '';
let activeScreen = 'main';
let displayRotation = 'rot0';
let nativePixelWidth = 0;
let nativePixelHeight = 0;
let pointScale = 3;
let duoHingeAngle = null;
let displaySyncInFlight = false;
let displaySyncUdid = '';
let displaySyncAt = 0;
let lastSentCaptureTargetKey = '';
let activeDeviceObj = null;

// Duo persistent in-simulator daemon
let duoBinaryPromise = null;
let duoDaemonProc = null;
let duoDaemonUdid = '';
let duoDaemonReady = false;
let duoNextReqId = 1;
const duoPending = new Map();

let helperLifecycleChain = Promise.resolve();
let shuttingDownSidecar = false;

// ───────────────────────────────────────────────────────────────────────────
// Utilities
// ───────────────────────────────────────────────────────────────────────────

function serializeLifecycle(fn) {
  const next = helperLifecycleChain.then(fn, fn);
  helperLifecycleChain = next.catch(() => {});
  return next;
}

function touchViewerActivity({ countsAsUsage = true } = {}) {
  const now = Date.now();
  lastClientActivityAt = now;
  if (countsAsUsage) {
    lastSimulatorUsageAt = now;
  }
  viewerSleeping = false;
  viewerSleepSetAt = 0;
}

function isViewerActive(now = Date.now()) {
  if (shuttingDownSidecar || viewerSleeping) return false;
  if (mjpegClients.size > 0) return true;
  return lastClientActivityAt > 0 && now - lastClientActivityAt < IDLE_SLEEP_MS;
}

function writeMjpegFrameToClient(res, frameBuf) {
  if (!res || res.writableEnded || res.destroyed || !frameBuf || frameBuf.length === 0) return;
  // Drop frame if this client's socket buffer is backed up (prevents latency buildup)
  if (res.writableLength > 256 * 1024) return;
  try {
    const header = `--${MJPEG_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frameBuf.length}\r\n\r\n`;
    res.write(header);
    res.write(frameBuf);
    res.write('\r\n');
  } catch {
    mjpegClients.delete(res);
  }
}

function broadcastMjpegFrame(frameBuf) {
  if (mjpegClients.size === 0 || !frameBuf) return;
  for (const res of Array.from(mjpegClients)) {
    if (res.writableEnded || res.destroyed) {
      mjpegClients.delete(res);
      continue;
    }
    writeMjpegFrameToClient(res, frameBuf);
  }
}

function closeAllMjpegClients() {
  if (mjpegClients.size === 0) return;
  for (const res of Array.from(mjpegClients)) {
    mjpegClients.delete(res);
    try {
      if (!res.writableEnded && !res.destroyed) res.end();
    } catch {}
  }
}

function getCurrentFps(now = Date.now()) {
  const cutoff = now - 1000;
  while (frameTimestamps.length > 0 && frameTimestamps[0] < cutoff) {
    frameTimestamps.shift();
  }
  return frameTimestamps.length;
}

function notifyFrameWaiters() {
  if (frameWaiters.size === 0) return;
  const waiters = Array.from(frameWaiters);
  frameWaiters.clear();
  for (const resolve of waiters) {
    try { resolve(); } catch {}
  }
}

function waitForNextFrame(timeoutMs = 1200) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      frameWaiters.delete(done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    frameWaiters.add(done);
  });
}

function normalizeOrientation(raw) {
  return VALID_ORIENTATIONS.has(raw) ? raw : 'portrait';
}

function isFoldableDevice(dev) {
  const dt = String(dev?.deviceTypeIdentifier || '');
  const name = String(dev?.name || '');
  return /iPhone-Duo/i.test(dt) || /iPhone\s*Duo/i.test(name);
}

function clamp01(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(0, Math.min(1, n));
}

function gracefulStopChild(proc, { sendQuitJson = false, termWaitMs = 700, killWaitMs = 1200 } = {}) {
  if (!proc) return Promise.resolve();
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();

  return new Promise((resolve) => {
    let done = false;
    let termTimer = null;
    let killTimer = null;
    let finalTimer = null;

    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      clearTimeout(finalTimer);
      resolve();
    };

    proc.once('exit', finish);
    proc.once('error', finish);

    if (sendQuitJson && proc.stdin && proc.stdin.writable) {
      try { proc.stdin.write('{"type":"quit"}\n'); } catch {}
    }
    try { proc.stdin?.end(); } catch {}

    termTimer = setTimeout(() => {
      if (done) return;
      try { proc.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        if (done) return;
        try { proc.kill('SIGKILL'); } catch {}
        finalTimer = setTimeout(finish, 400);
      }, killWaitMs);
    }, termWaitMs);
  });
}

// ───────────────────────────────────────────────────────────────────────────
// Device Discovery (Singleflight + TTL Cache)
// ───────────────────────────────────────────────────────────────────────────

function invalidateDeviceCache() {
  devicesCacheAt = 0;
}

async function listDevices(force = false) {
  const now = Date.now();
  if (!force && devicesCacheAt > 0 && now - devicesCacheAt < DEVICE_CACHE_TTL_MS) {
    return devicesCache;
  }
  if (devicesInFlight) {
    return devicesInFlight;
  }
  devicesInFlight = (async () => {
    try {
      const { stdout } = await execFileAsync('xcrun', ['simctl', 'list', 'devices', 'available', '--json'], {
        timeout: 15000,
      });
      const parsed = JSON.parse(stdout || '{}');
      const out = [];
      for (const [runtime, list] of Object.entries(parsed.devices || {})) {
        if (!runtime.includes('iOS')) continue;
        const osLabel = runtime.replace(/^.*SimRuntime\.iOS-/, 'iOS ').replace(/-/g, '.');
        for (const dev of list) {
          if (dev.isAvailable === false) continue;
          const foldable = isFoldableDevice(dev);
          out.push({
            udid: dev.udid,
            name: dev.name,
            state: dev.state,
            runtime: osLabel,
            deviceTypeIdentifier: dev.deviceTypeIdentifier || '',
            isFoldable: foldable,
            booted: dev.state === 'Booted',
          });
        }
      }
      out.sort((a, b) => {
        if (a.booted !== b.booted) return a.booted ? -1 : 1;
        if (a.isFoldable !== b.isFoldable) return a.isFoldable ? -1 : 1;
        return `${a.runtime} ${a.name}`.localeCompare(`${b.runtime} ${b.name}`);
      });
      devicesCache = out;
      devicesCacheAt = Date.now();
      return out;
    } catch {
      return devicesCache;
    } finally {
      devicesInFlight = null;
    }
  })();
  return devicesInFlight;
}

// ───────────────────────────────────────────────────────────────────────────
// Orientation & Display Sync (On-demand, NOT every poll!)
// ───────────────────────────────────────────────────────────────────────────

function sendCaptureCommand(cmd) {
  if (!captureProc || !captureProc.stdin || !captureProc.stdin.writable) return false;
  try {
    captureProc.stdin.write(JSON.stringify(cmd) + '\n');
    return true;
  } catch {
    return false;
  }
}

function pushCaptureConfig() {
  sendCaptureCommand({
    type: 'config',
    maxFps: preferredMaxFps,
    maxEdge: preferredMaxEdge,
    quality: preferredMaxFps >= 60 ? 0.54 : 0.64,
  });
}

function maybePushCaptureTarget(udid) {
  if (!udid || !nativePixelWidth || !nativePixelHeight) return;
  const key = `${udid}:${nativePixelWidth}x${nativePixelHeight}:${activeDisplayUUID}`;
  if (key === lastSentCaptureTargetKey) return;
  if (sendCaptureCommand({
    type: 'select-display',
    udid,
    pixelWidth: nativePixelWidth,
    pixelHeight: nativePixelHeight,
    displayUUID: activeDisplayUUID,
  })) {
    lastSentCaptureTargetKey = key;
  }
}

async function syncOrientationFromDevice(udid) {
  if (!udid || orientationSyncInFlight) return;
  orientationSyncInFlight = true;
  try {
    const { stdout } = await execFileAsync(
      'xcrun',
      ['devicectl', 'device', 'orientation', 'get', '--device', udid, '--json-output', '-'],
      { timeout: 6000 }
    );
    const parsed = JSON.parse(stdout || '{}');
    const raw = parsed?.result?.deviceOrientationNonFlat || parsed?.result?.deviceOrientation;
    deviceOrientation = normalizeOrientation(raw);
    orientationUdid = udid;
  } catch {
    // ignore transient query failure
  } finally {
    orientationSyncInFlight = false;
  }
}

async function syncDisplayState(udid, isFoldable, force = false) {
  if (!udid || displaySyncInFlight) return;
  const now = Date.now();
  if (!force && displaySyncUdid === udid && now - displaySyncAt < DISPLAY_SYNC_TTL_MS) {
    return;
  }
  displaySyncInFlight = true;
  try {
    const { stdout } = await execFileAsync(
      'xcrun',
      ['devicectl', 'device', 'info', 'displays', '-d', udid, '--json-output', '-'],
      { timeout: 5000 }
    );
    const parsed = JSON.parse(stdout || '{}');
    const allDisplays = Array.isArray(parsed?.result?.displays) ? parsed.result.displays : [];
    const integrated = allDisplays.filter(
      (d) => d?.type === 'integrated' || d?.type?.integrated !== undefined || String(d?.name || '').startsWith('LCD')
    );
    const pool = integrated.length > 0 ? integrated : allDisplays;
    const active = pool.find((d) => d?.active === true) || pool.find((d) => d?.primary === true) || pool[0];
    if (active) {
      activeDisplayId = active.displayId ?? null;
      activeDisplayUUID = String(active.uniqueId || '');
      activeScreen = isFoldable ? (active.primary ? 'cover' : 'inner') : 'main';
      displayRotation = VALID_DISPLAY_ROTATIONS.has(active.currentOrientation)
        ? active.currentOrientation
        : 'rot0';
      pointScale = Number(active.pointScale) || 3;
      const ns = Array.isArray(active.nativeSize) ? active.nativeSize : active.bounds?.[1];
      if (Array.isArray(ns) && ns.length >= 2) {
        nativePixelWidth = Math.round(Number(ns[0]) || 0);
        nativePixelHeight = Math.round(Number(ns[1]) || 0);
      }
      displaySyncUdid = udid;
      displaySyncAt = Date.now();
      maybePushCaptureTarget(udid);
    }
  } catch {
    // ignore transient devicectl failure during boot
  } finally {
    displaySyncInFlight = false;
  }
}

function resetDisplayState() {
  activeDisplayId = null;
  activeDisplayUUID = '';
  activeScreen = 'main';
  displayRotation = 'rot0';
  nativePixelWidth = 0;
  nativePixelHeight = 0;
  pointScale = 3;
  duoHingeAngle = null;
  displaySyncUdid = '';
  displaySyncAt = 0;
  lastSentCaptureTargetKey = '';
}

// ───────────────────────────────────────────────────────────────────────────
// Persistent Duo Helper Compilation & Daemon Management
// ───────────────────────────────────────────────────────────────────────────

async function ensureDuoBinary() {
  if (!existsSync(DUO_HELPER_SRC)) {
    throw new Error('sim-duo-helper.m missing');
  }
  if (duoBinaryPromise) return duoBinaryPromise;
  duoBinaryPromise = (async () => {
    let devDir = '/Applications/Xcode.app/Contents/Developer';
    try {
      const { stdout } = await execFileAsync('/usr/bin/xcode-select', ['-p'], { timeout: 3000 });
      if (stdout.trim()) devDir = stdout.trim();
    } catch {}
    const srcBytes = readFileSync(DUO_HELPER_SRC);
    const key = createHash('sha256').update(srcBytes).update('\0').update(devDir).digest('hex').slice(0, 12);
    const outBin = join(DUO_CACHE_DIR, `sim-duo-helper-${key}`);
    if (existsSync(outBin)) return outBin;

    mkdirSync(DUO_CACHE_DIR, { recursive: true });
    const tmpBin = `${outBin}.tmp.${process.pid}`;
    await execFileAsync('xcrun', [
      '-sdk', 'iphonesimulator', 'clang',
      '-fobjc-arc', '-O2', '-arch', 'arm64', '-mios-simulator-version-min=17.0',
      '-framework', 'Foundation', '-framework', 'IOKit', '-framework', 'CoreMotion',
      DUO_HELPER_SRC, '-o', tmpBin,
    ], { timeout: 30000 });
    await execFileAsync('codesign', ['-f', '-s', '-', tmpBin], { timeout: 10000 });
    renameSync(tmpBin, outBin);
    return outBin;
  })().catch((err) => {
    duoBinaryPromise = null;
    throw err;
  });
  return duoBinaryPromise;
}

function rejectAllDuoPending(reason) {
  for (const [id, entry] of duoPending.entries()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    duoPending.delete(id);
  }
}

async function stopDuoDaemon() {
  const proc = duoDaemonProc;
  duoDaemonProc = null;
  duoDaemonUdid = '';
  duoDaemonReady = false;
  rejectAllDuoPending('duo daemon stopped');
  if (proc) {
    await gracefulStopChild(proc, { sendQuitJson: false, termWaitMs: 300, killWaitMs: 900 });
  }
}

async function ensureDuoDaemon(udid) {
  if (!udid) throw new Error('No device UDID for Duo daemon');
  if (duoDaemonProc && duoDaemonUdid === udid && !duoDaemonProc.killed && duoDaemonProc.stdin?.writable) {
    return duoDaemonProc;
  }
  await stopDuoDaemon();
  const binPath = await ensureDuoBinary();
  if (duoDaemonProc && duoDaemonUdid === udid) return duoDaemonProc;

  const proc = spawn('xcrun', ['simctl', 'spawn', udid, binPath, 'daemon'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  duoDaemonProc = proc;
  duoDaemonUdid = udid;
  duoDaemonReady = false;

  let outCarry = '';
  proc.stdout.on('data', (chunk) => {
    if (duoDaemonProc !== proc) return;
    outCarry += chunk.toString('utf8');
    const lines = outCarry.split('\n');
    outCarry = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.event === 'ready') {
          duoDaemonReady = true;
          sendDuoRpc({ type: 'hinge-angle' }, 1500)
            .then((r) => { if (r?.ok && Number.isFinite(r.degrees)) duoHingeAngle = Number(r.degrees); })
            .catch(() => {});
          continue;
        }
        if (msg.reqId !== undefined && duoPending.has(msg.reqId)) {
          const entry = duoPending.get(msg.reqId);
          duoPending.delete(msg.reqId);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      } catch {}
    }
  });

  proc.on('exit', () => {
    if (duoDaemonProc === proc) {
      duoDaemonProc = null;
      duoDaemonUdid = '';
      duoDaemonReady = false;
      rejectAllDuoPending('duo daemon exited');
    }
  });

  return proc;
}

function sendDuoTouch(payload) {
  if (!duoDaemonProc || !duoDaemonProc.stdin || !duoDaemonProc.stdin.writable) {
    return false;
  }
  try {
    duoDaemonProc.stdin.write(JSON.stringify(payload) + '\n');
    return true;
  } catch {
    return false;
  }
}

function sendDuoRpc(payload, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    if (!duoDaemonProc || !duoDaemonProc.stdin || !duoDaemonProc.stdin.writable) {
      reject(new Error('Duo daemon not running'));
      return;
    }
    const reqId = duoNextReqId++;
    const timer = setTimeout(() => {
      duoPending.delete(reqId);
      reject(new Error(`Duo RPC timeout (${payload.type})`));
    }, timeoutMs);
    duoPending.set(reqId, { resolve, reject, timer });
    try {
      duoDaemonProc.stdin.write(JSON.stringify({ ...payload, reqId }) + '\n');
    } catch (err) {
      clearTimeout(timer);
      duoPending.delete(reqId);
      reject(err);
    }
  });
}

// ───────────────────────────────────────────────────────────────────────────
// Capture / Input / Mute Helpers (Strict Single-Instance + Zero Idle Leak)
// ───────────────────────────────────────────────────────────────────────────

function consumeCaptureChunks() {
  if (captureChunksBytes < 4) return;
  let buf = captureChunks.length === 1 ? captureChunks[0] : Buffer.concat(captureChunks, captureChunksBytes);
  let offset = 0;
  let gotFrame = false;

  while (buf.length - offset >= 4) {
    const len = buf.readUInt32BE(offset);
    if (len === 0 || len > 32 * 1024 * 1024) {
      offset = buf.length;
      break;
    }
    if (buf.length - offset < 4 + len) break;
    // Copy exact frame slice so parent chunk buffer can be GC'd cleanly
    latestFrame = Buffer.from(buf.subarray(offset + 4, offset + 4 + len));
    offset += 4 + len;
    const now = Date.now();
    latestFrameAt = now;
    captureLastHeartbeatAt = now;
    captureFailureCount = 0;
    frameSeq += 1;
    frameTimestamps.push(now);
    getCurrentFps(now);
    gotFrame = true;
  }

  if (offset >= buf.length) {
    captureChunks = [];
    captureChunksBytes = 0;
  } else {
    const rem = buf.subarray(offset);
    captureChunks = [rem];
    captureChunksBytes = rem.length;
  }

  if (gotFrame) {
    if (mjpegClients.size > 0 && !viewerSleeping) {
      lastClientActivityAt = Date.now();
      broadcastMjpegFrame(latestFrame);
    }
    notifyFrameWaiters();
  }
}

async function stopCapture() {
  clearTimeout(captureRestartTimer);
  captureRestartTimer = null;
  captureGen += 1;
  const proc = captureProc;
  captureProc = null;
  lastSentCaptureTargetKey = '';
  captureChunks = [];
  captureChunksBytes = 0;
  if (!proc) {
    if (captureStoppingPromise) await captureStoppingPromise;
    return;
  }
  const p = gracefulStopChild(proc, { sendQuitJson: true, termWaitMs: 700, killWaitMs: 1200 });
  captureStoppingPromise = p;
  try {
    await p;
  } finally {
    if (captureStoppingPromise === p) captureStoppingPromise = null;
  }
}

async function startCapture() {
  if (shuttingDownSidecar || captureCircuitOpen) return;
  if (!activeDeviceObj?.booted || !isViewerActive()) return;
  if (captureStoppingPromise) await captureStoppingPromise;
  if (captureProc || !existsSync(CAPTURE_BIN)) return;

  clearTimeout(captureRestartTimer);
  captureRestartTimer = null;

  const myGen = ++captureGen;
  captureChunks = [];
  captureChunksBytes = 0;
  lastSentCaptureTargetKey = '';
  captureLastHeartbeatAt = Date.now();
  lastCaptureStatus = 'starting';

  const proc = spawn(CAPTURE_BIN, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  captureProc = proc;

  // Apply initial fps/resolution budget immediately
  pushCaptureConfig();
  if (activeDeviceObj?.udid && nativePixelWidth && nativePixelHeight) {
    maybePushCaptureTarget(activeDeviceObj.udid);
  }

  proc.stdout.on('data', (chunk) => {
    if (captureProc !== proc || captureGen !== myGen) return;
    captureChunks.push(chunk);
    captureChunksBytes += chunk.length;
    consumeCaptureChunks();
  });

  let errCarry = '';
  proc.stderr.on('data', (chunk) => {
    if (captureProc !== proc || captureGen !== myGen) return;
    errCarry += chunk.toString('utf8');
    const lines = errCarry.split('\n');
    errCarry = lines.pop() || '';
    for (const line of lines) {
      const match = line.match(/^\[sim-capture\]\s+(\{.*\})\s*$/);
      if (!match) continue;
      try {
        const msg = JSON.parse(match[1]);
        captureLastHeartbeatAt = Date.now();
        if (msg.type === 'stream-started') {
          captureMeta = {
            deviceUDID: msg.deviceUDID || '',
            deviceName: msg.deviceName || '',
            pixelWidth: Number(msg.pixelWidth) || 0,
            pixelHeight: Number(msg.pixelHeight) || 0,
          };
          captureFailureCount = 0;
          lastCaptureStatus = 'streaming';
        } else if (msg.type === 'no-booted-device') {
          captureMeta = { deviceUDID: '', deviceName: '', pixelWidth: 0, pixelHeight: 0 };
          latestFrame = null;
          lastCaptureStatus = 'no-booted-device';
        } else if (msg.type === 'heartbeat') {
          if (msg.streaming) {
            captureFailureCount = 0;
            lastCaptureStatus = 'streaming';
          }
        }
      } catch {}
    }
  });

  proc.on('exit', (code, signal) => {
    if (captureProc === proc) {
      captureProc = null;
      lastSentCaptureTargetKey = '';
    }
    // Intentional stop or superseded generation -> never respawn
    if (shuttingDownSidecar || captureGen !== myGen) return;
    if (!activeDeviceObj?.booted || !isViewerActive()) {
      lastCaptureStatus = 'idle';
      return;
    }

    // Unexpected crash -> exponential backoff with circuit breaker
    captureFailureCount += 1;
    if (captureFailureCount >= MAX_CAPTURE_FAILURES) {
      captureCircuitOpen = true;
      lastCaptureStatus = 'error-paused';
      return;
    }
    lastCaptureStatus = 'reconnecting';
    const delayMs = Math.min(15000, 2000 * Math.pow(2, captureFailureCount - 1));
    clearTimeout(captureRestartTimer);
    captureRestartTimer = setTimeout(() => {
      if (captureGen !== myGen) return;
      serializeLifecycle(() => startCapture());
    }, delayMs);
  });
}

async function stopInput() {
  inputGen += 1;
  const proc = inputProc;
  inputProc = null;
  inputReady = false;
  if (!proc) {
    if (inputStoppingPromise) await inputStoppingPromise;
    return;
  }
  const p = gracefulStopChild(proc, { sendQuitJson: true, termWaitMs: 500, killWaitMs: 900 });
  inputStoppingPromise = p;
  try {
    await p;
  } finally {
    if (inputStoppingPromise === p) inputStoppingPromise = null;
  }
}

async function startInput() {
  if (shuttingDownSidecar) return;
  if (!activeDeviceObj?.booted || !isViewerActive()) return;
  if (inputStoppingPromise) await inputStoppingPromise;
  if (inputProc || !existsSync(INPUT_BIN)) return;

  const myGen = ++inputGen;
  inputReady = false;
  const proc = spawn(INPUT_BIN, [], { stdio: ['pipe', 'ignore', 'pipe'] });
  inputProc = proc;

  let errCarry = '';
  proc.stderr.on('data', (chunk) => {
    if (inputProc !== proc || inputGen !== myGen) return;
    errCarry += chunk.toString('utf8');
    const lines = errCarry.split('\n');
    errCarry = lines.pop() || '';
    for (const line of lines) {
      if (line.includes('HID client ready')) {
        inputReady = true;
      }
    }
  });

  proc.on('exit', () => {
    if (inputProc === proc) {
      inputProc = null;
      inputReady = false;
    }
  });
}

async function stopAllHelpers({ clearFrame = false } = {}) {
  await Promise.all([
    stopCapture(),
    stopInput(),
    stopDuoDaemon(),
  ]);
  if (clearFrame) {
    latestFrame = null;
    latestFrameAt = 0;
  }
  lastCaptureStatus = 'idle';
}

function ensureActiveHelpers(booted) {
  return serializeLifecycle(async () => {
    if (!booted || !isViewerActive()) {
      await stopAllHelpers({ clearFrame: !booted });
      return;
    }
    const now = Date.now();
    // Only restart capture if it truly stopped emitting heartbeats for 25s (NOT static screen!)
    if (captureProc && captureLastHeartbeatAt > 0 && now - captureLastHeartbeatAt > CAPTURE_HEARTBEAT_TIMEOUT_MS) {
      await stopCapture();
    }
    await startCapture();
    if (booted.isFoldable) {
      await stopInput();
      ensureDuoDaemon(booted.udid).catch(() => {});
    } else {
      await stopDuoDaemon();
      await startInput();
    }
  });
}

function restartHelpersForBootedDevice() {
  captureFailureCount = 0;
  captureCircuitOpen = false;
  return serializeLifecycle(async () => {
    await stopAllHelpers({ clearFrame: true });
    if (activeDeviceObj?.booted && isViewerActive()) {
      await startCapture();
      if (activeDeviceObj.isFoldable) {
        ensureDuoDaemon(activeDeviceObj.udid).catch(() => {});
      } else {
        await startInput();
      }
    }
  });
}

async function sendInputEvent(evt) {
  touchViewerActivity();
  if (!inputProc || !inputProc.stdin || !inputProc.stdin.writable) {
    await serializeLifecycle(() => startInput());
    if (!inputProc || !inputProc.stdin || !inputProc.stdin.writable) {
      return false;
    }
  }
  try {
    inputProc.stdin.write(JSON.stringify(evt) + '\n');
    return true;
  } catch {
    return false;
  }
}

function stopMute() {
  const proc = muteProc;
  muteProc = null;
  audioMuted = false;
  muteUdid = '';
  muteTappedCount = 0;
  if (proc) {
    try { proc.kill('SIGTERM'); } catch {}
  }
}

async function startMute(udid) {
  if (!existsSync(MUTE_BIN)) {
    return { ok: false, muted: false, error: 'sim-mute helper missing' };
  }
  stopMute();
  return new Promise((resolve) => {
    const proc = spawn(MUTE_BIN, ['--udid', udid], { stdio: ['pipe', 'pipe', 'pipe'] });
    muteProc = proc;
    let settled = false;
    let outCarry = '';
    let lastErrorMsg = '';

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      if (muteProc === proc) {
        stopMute();
      } else {
        try { proc.kill('SIGTERM'); } catch {}
      }
      finish({ ok: false, muted: false, error: '静音初始化超时' });
    }, 3500);

    proc.stdout.on('data', (chunk) => {
      if (muteProc !== proc) return;
      outCarry += chunk.toString('utf8');
      const lines = outCarry.split('\n');
      outCarry = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.event === 'ready') {
            audioMuted = true;
            muteUdid = udid;
            muteTappedCount = Number(msg.tapped) || 0;
            finish({ ok: true, muted: true, tapped: muteTappedCount });
          } else if (msg.event === 'updated') {
            muteTappedCount = Number(msg.tapped) || 0;
          } else if (msg.event === 'error') {
            lastErrorMsg = msg.message || '音频静音失败';
            stopMute();
            finish({ ok: false, muted: false, error: lastErrorMsg });
          }
        } catch {}
      }
    });

    proc.on('error', (err) => {
      if (muteProc === proc) stopMute();
      finish({ ok: false, muted: false, error: err?.message || '启动静音进程失败' });
    });

    proc.on('exit', () => {
      if (muteProc === proc) {
        muteProc = null;
        audioMuted = false;
        muteUdid = '';
        muteTappedCount = 0;
      }
      finish({ ok: false, muted: false, error: lastErrorMsg || '静音服务已退出（可能需要系统音频权限）' });
    });
  });
}

async function hasActiveExternalSimWorkload() {
  try {
    const { stdout } = await execFileAsync('pgrep', ['-fl', 'simctl|xcodebuild'], { timeout: 2500 });
    const lines = String(stdout || '').split('\n').filter(Boolean);
    return lines.some((line) => {
      if (line.includes('simctl list')) return false;
      if (line.includes('simctl shutdown')) return false;
      if (line.includes('simctl')) return true;
      if (line.includes('xcodebuild') && /Simulator/i.test(line)) return true;
      return false;
    });
  } catch {
    return false;
  }
}

async function runTrafficGuardTick() {
  if (shuttingDownSidecar) return;

  // Level 1: Stop heavy IOSurface helpers after 20s without active viewer
  if (!isViewerActive() && (captureProc || inputProc || duoDaemonProc)) {
    viewerSleeping = true;
    await serializeLifecycle(() => stopAllHelpers({ clearFrame: false }));
  }

  // Refresh sidecar lease heartbeat while user is actively viewing
  if (sidecarLeaseId && isViewerActive()) {
    const hb = await heartbeatLease({ leaseId: sidecarLeaseId, ttlMs: SIDECAR_LEASE_TTL_MS }).catch(() => ({ ok: false }));
    if (!hb?.ok) sidecarLeaseId = '';
  }

  let gate;
  try {
    gate = await getGateStatus();
    cachedAutoShutdownIdleMs = gate.autoShutdownIdleMs ?? DEFAULT_AUTO_SHUTDOWN_IDLE_MS;
  } catch {
    return;
  }

  // Zero-idle short-circuit: when viewer is sleeping, no simulator is known booted,
  // and no sim-gate lease/queue is active, skip spawning `xcrun simctl list` every 10s.
  if (
    viewerSleeping &&
    !activeDeviceObj?.booted &&
    !lastKnownBootedUdid &&
    !gate.activeLease &&
    gate.queueLength === 0
  ) {
    return;
  }

  const devices = await listDevices(false);
  const bootedList = devices.filter((d) => d.booted);

  // Hard M1 Guard: never allow > 1 simulator booted at once
  if (bootedList.length > MAX_ACTIVE_SIMULATORS) {
    const keepUdid = gate.activeLease?.udid || lastKnownBootedUdid || bootedList[0].udid;
    await serializeLifecycle(async () => {
      await enforceSingleBooted({ keepUdid });
      invalidateDeviceCache();
    });
  }

  // Level 2: Auto-shutdown idle simulator when no external chat/CLI holds a lease
  const externalHolder = gate.activeLease && gate.activeLease.leaseId !== sidecarLeaseId;
  const activeExternalCmd = bootedList.length > 0 && !externalHolder
    ? await hasActiveExternalSimWorkload()
    : false;
  if (bootedList.length > 0 && (externalHolder || activeExternalCmd)) {
    // External AI task or active simctl/xcodebuild workload is using simulator — keep idle timer fresh
    lastSimulatorUsageAt = Date.now();
    return;
  }

  const idleLimit = cachedAutoShutdownIdleMs;
  const idleElapsed = Date.now() - lastSimulatorUsageAt;
  if (
    bootedList.length > 0 &&
    !externalHolder &&
    gate.queueLength === 0 &&
    idleLimit > 0 &&
    idleElapsed >= idleLimit &&
    !autoShutdownInFlight
  ) {
    autoShutdownInFlight = true;
    try {
      stopMute();
      await serializeLifecycle(() => stopAllHelpers({ clearFrame: true }));
      if (sidecarLeaseId) {
        await releaseLease({ leaseId: sidecarLeaseId, shutdownMode: 'always' }).catch(() => {});
        sidecarLeaseId = '';
      } else {
        await shutdownAllAndClear({ clearLease: false }).catch(() => {});
      }
      invalidateDeviceCache();
      activeDeviceObj = null;
      lastKnownBootedUdid = '';
      orientationUdid = '';
      deviceOrientation = 'portrait';
      resetDisplayState();
      lastAutoShutdownAt = Date.now();
      lastAutoShutdownReason = `空闲超过 ${Math.round(idleLimit / 1000)}s 自动关闭，已释放 M1 内存`;
    } finally {
      autoShutdownInFlight = false;
    }
  }
}

// Idle reaper & single-instance traffic guard (every 10s)
const idleReaper = setInterval(() => {
  runTrafficGuardTick().catch(() => {});
}, 10000);
idleReaper.unref?.();

function cleanupSync() {
  shuttingDownSidecar = true;
  clearInterval(idleReaper);
  clearTimeout(captureRestartTimer);
  try { captureProc?.stdin?.write('{"type":"quit"}\n'); } catch {}
  try { captureProc?.stdin?.end(); } catch {}
  try { captureProc?.kill('SIGTERM'); } catch {}
  try { inputProc?.stdin?.write('{"type":"quit"}\n'); } catch {}
  try { inputProc?.stdin?.end(); } catch {}
  try { inputProc?.kill('SIGTERM'); } catch {}
  try { duoDaemonProc?.kill('SIGTERM'); } catch {}
  stopMute();
  if (sidecarLeaseId) {
    releaseLease({ leaseId: sidecarLeaseId, shutdownMode: 'never' }).catch(() => {});
    sidecarLeaseId = '';
  }
}

process.on('SIGTERM', () => { cleanupSync(); process.exit(0); });
process.on('SIGINT', () => { cleanupSync(); process.exit(0); });
process.on('exit', cleanupSync);

// ───────────────────────────────────────────────────────────────────────────
// HTTP Sidecar API
// ───────────────────────────────────────────────────────────────────────────

const app = new SidecarApp();

app.page('/', () => new Response(readFileSync(join(__dirname, 'index.html'), 'utf-8'), {
  contentType: 'text/html; charset=utf-8',
  headers: { 'Cache-Control': 'no-store' },
}));
app.api('/styles.css', () => new Response(readFileSync(join(__dirname, 'styles.css'), 'utf-8'), {
  contentType: 'text/css; charset=utf-8',
  headers: { 'Cache-Control': 'no-store' },
}), 'GET');
app.api('/app.js', () => new Response(readFileSync(join(__dirname, 'app.js'), 'utf-8'), {
  contentType: 'application/javascript; charset=utf-8',
  headers: { 'Cache-Control': 'no-store' },
}), 'GET');

app.api('/api/health', async () => ({
  ok: true,
  pid: process.pid,
  standalone: IS_STANDALONE_MODE,
  booted: Boolean(activeDeviceObj?.booted),
  udid: activeDeviceObj?.udid || '',
}), 'GET');

app.api('/api/viewer/sleep', async () => {
  viewerSleeping = true;
  viewerSleepSetAt = Date.now();
  closeAllMjpegClients();
  await serializeLifecycle(() => stopAllHelpers({ clearFrame: false }));
  return { ok: true, sleeping: true };
}, 'POST');

const handleViewerWake = async () => {
  viewerSleepSetAt = 0;
  touchViewerActivity({ countsAsUsage: false });
  return { ok: true, sleeping: false };
};
app.api('/api/viewer/wake', handleViewerWake, 'POST');
app.api('/api/wake', handleViewerWake, 'POST');

// Keep VM alive for headless AI tool activity (screenshots/controls) without waking GPU viewer capture
app.api('/api/usage/touch', async () => {
  lastSimulatorUsageAt = Date.now();
  if (sidecarLeaseId) {
    await heartbeatLease({ leaseId: sidecarLeaseId, ttlMs: SIDECAR_LEASE_TTL_MS }).catch(() => {});
  }
  return { ok: true, lastSimulatorUsageAt };
}, 'POST');

app.api('/api/viewer/config', async (data) => {
  touchViewerActivity();
  const fps = Number(data?.maxFps);
  if (Number.isFinite(fps)) {
    preferredMaxFps = Math.max(5, Math.min(60, Math.round(fps)));
  }
  const edge = Number(data?.maxEdge);
  if (Number.isFinite(edge)) {
    preferredMaxEdge = Math.max(360, Math.min(1600, Math.round(edge)));
  }
  pushCaptureConfig();
  return { ok: true, maxFps: preferredMaxFps, maxEdge: preferredMaxEdge };
}, 'POST');

app.api('/api/status', async (data) => {
  // Passive queries (e.g. headless AI tools) must NEVER wake a sleeping viewer or spawn GPU capture helpers.
  const passive = data?.passive === '1' || data?.passive === 'true';
  const inSleepGrace =
    viewerSleeping && viewerSleepSetAt > 0 && Date.now() - viewerSleepSetAt < 2500;
  if (!passive && !inSleepGrace) {
    touchViewerActivity({ countsAsUsage: false });
  }
  const forceDevices = data?.force === '1' || data?.force === 'true';
  const [devices, gate] = await Promise.all([
    listDevices(forceDevices),
    getGateStatus().catch(() => ({
      maxActive: MAX_ACTIVE_SIMULATORS,
      autoShutdownIdleMs: cachedAutoShutdownIdleMs,
      busy: false,
      activeLease: null,
      queueLength: 0,
      queue: [],
      stats: {},
    })),
  ]);
  cachedAutoShutdownIdleMs = gate.autoShutdownIdleMs ?? cachedAutoShutdownIdleMs;
  const bootedList = devices.filter((d) => d.booted);
  // Prefer device matching active lease if somehow >1 booted momentarily
  const booted =
    (gate.activeLease?.udid && bootedList.find((d) => d.udid.toUpperCase() === gate.activeLease.udid.toUpperCase())) ||
    bootedList[0] ||
    null;
  activeDeviceObj = booted;
  const now = Date.now();

  if (booted) {
    const udidChanged = Boolean(lastKnownBootedUdid && lastKnownBootedUdid !== booted.udid);
    if (!lastKnownBootedUdid || udidChanged) {
      lastSimulatorUsageAt = now;
    }
    lastKnownBootedUdid = booted.udid;
    if (bootedList.length > MAX_ACTIVE_SIMULATORS) {
      // Async trim rogue extra simulators without blocking status response
      enforceSingleBooted({ keepUdid: booted.udid }).then(() => invalidateDeviceCache()).catch(() => {});
    }
    if (!passive && !viewerSleeping) {
      if (udidChanged) {
        resetDisplayState();
        captureFailureCount = 0;
        captureCircuitOpen = false;
        await restartHelpersForBootedDevice();
      } else {
        ensureActiveHelpers(booted).catch(() => {});
      }
    } else if (udidChanged) {
      resetDisplayState();
      captureFailureCount = 0;
      captureCircuitOpen = false;
    }
    if (audioMuted && muteUdid && muteUdid !== booted.udid) {
      startMute(booted.udid).catch(() => {});
    }
    if (orientationUdid !== booted.udid && !orientationSyncInFlight) {
      syncOrientationFromDevice(booted.udid).catch(() => {});
    }
    if (!displaySyncInFlight) {
      syncDisplayState(booted.udid, booted.isFoldable, udidChanged).catch(() => {});
    }
    if (!passive && !viewerSleeping) {
      maybePushCaptureTarget(booted.udid);
    }
  } else {
    lastKnownBootedUdid = '';
    deviceOrientation = 'portrait';
    orientationUdid = '';
    resetDisplayState();
    ensureActiveHelpers(null).catch(() => {});
    if (muteProc || audioMuted) {
      stopMute();
    }
    if (sidecarLeaseId) {
      releaseLease({ leaseId: sidecarLeaseId, shutdownMode: 'never' }).catch(() => {});
      sidecarLeaseId = '';
    }
  }

  const externalHolder = gate.activeLease && gate.activeLease.leaseId !== sidecarLeaseId;
  const idleLimit = cachedAutoShutdownIdleMs;
  const autoShutdownRemainingSec =
    booted && !externalHolder && gate.queueLength === 0 && idleLimit > 0
      ? Math.max(0, Math.ceil((idleLimit - (now - lastSimulatorUsageAt)) / 1000))
      : null;

  return {
    booted: Boolean(booted),
    bootedCount: bootedList.length,
    udid: booted?.udid || '',
    deviceName: booted?.name || captureMeta.deviceName || '',
    runtime: booted?.runtime || '',
    isFoldable: Boolean(booted?.isFoldable),
    activeScreen,
    displayRotation,
    pointScale,
    hingeAngle: duoHingeAngle,
    activeDisplayId,
    activeDisplayUUID,
    pixelWidth: captureMeta.pixelWidth || nativePixelWidth,
    pixelHeight: captureMeta.pixelHeight || nativePixelHeight,
    nativePixelWidth,
    nativePixelHeight,
    frameSeq,
    fps: getCurrentFps(now),
    maxFps: preferredMaxFps,
    maxEdge: preferredMaxEdge,
    captureStatus: lastCaptureStatus,
    inputReady: booted?.isFoldable ? duoDaemonReady : inputReady,
    muted: Boolean(audioMuted),
    orientation: deviceOrientation,
    uiVersion: UI_VERSION,
    gate: {
      ...gate,
      sidecarOwned: Boolean(sidecarLeaseId && gate.activeLease?.leaseId === sidecarLeaseId),
      autoShutdownRemainingSec,
      lastAutoShutdownAt,
      lastAutoShutdownReason,
    },
    devices,
  };
}, 'GET');

app.api('/api/stream', async (_data, req, res) => {
  if (!res || typeof res.writeHead !== 'function') {
    return new Response('MJPEG stream unsupported in current host SDK', {
      status: 501,
      contentType: 'text/plain',
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  if (viewerSleeping || shuttingDownSidecar) {
    return new Response('', { status: 204, contentType: 'text/plain', headers: { 'Cache-Control': 'no-store' } });
  }
  touchViewerActivity({ countsAsUsage: false });
  if (activeDeviceObj?.booted && !captureProc && !captureCircuitOpen) {
    ensureActiveHelpers(activeDeviceObj).catch(() => {});
  }
  req?.socket?.setNoDelay?.(true);
  res.writeHead(200, {
    'Content-Type': `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`,
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  mjpegClients.add(res);
  const cleanup = () => {
    mjpegClients.delete(res);
  };
  req?.on?.('close', cleanup);
  res.on?.('close', cleanup);
  res.on?.('error', cleanup);
  if (latestFrame) {
    writeMjpegFrameToClient(res, latestFrame);
  }
}, 'GET');

app.api('/api/frame', async (data) => {
  // Guard: never wake GPU capture helper when viewer is sleeping (prevents racing frame fetches
  // right after /api/viewer/sleep from respawning the IOSurface capture daemon).
  if (viewerSleeping) {
    return new Response('', { status: 204, contentType: 'text/plain', headers: { 'Cache-Control': 'no-store' } });
  }
  // Frame fetch keeps viewer streaming alive, but doesn't stop idle simulator auto-shutdown
  touchViewerActivity({ countsAsUsage: false });
  if (activeDeviceObj?.booted && !captureProc && !captureCircuitOpen) {
    ensureActiveHelpers(activeDeviceObj).catch(() => {});
  }
  const hasSince = data && data.since !== undefined && data.since !== '';
  const since = hasSince ? Number(data.since) : NaN;
  if (hasSince && Number.isFinite(since) && latestFrame && frameSeq === since) {
    await waitForNextFrame(1200);
  }
  if (!latestFrame || (hasSince && Number.isFinite(since) && frameSeq === since)) {
    return new Response('', { status: 204, contentType: 'text/plain', headers: { 'Cache-Control': 'no-store' } });
  }
  return new Response(latestFrame, {
    status: 200,
    contentType: 'image/jpeg',
    headers: {
      'Cache-Control': 'no-store',
      'X-Frame-Seq': String(frameSeq),
    },
  });
}, 'GET');

app.api('/api/input', async (data) => {
  touchViewerActivity();
  const type = String(data?.type || '');
  const isFoldable = Boolean(activeDeviceObj?.isFoldable);

  if (isFoldable && (type === 'touch' || type === 'tap')) {
    const udid = activeDeviceObj?.udid;
    if (!udid) return { ok: false, error: 'No booted foldable simulator' };
    if (!activeDisplayUUID) {
      await syncDisplayState(udid, true, true);
    }
    if (!activeDisplayUUID) return { ok: false, error: 'Active display UUID unavailable' };
    try {
      await ensureDuoDaemon(udid);
    } catch (err) {
      return { ok: false, error: err?.message || 'Duo helper unavailable' };
    }
    const x = clamp01(data.x);
    const y = clamp01(data.y);
    if (type === 'touch') {
      const phase = VALID_TOUCH_PHASES.has(data.phase) ? data.phase : 'down';
      return {
        ok: sendDuoTouch({
          type: 'touch',
          displayUUID: activeDisplayUUID,
          phase,
          x,
          y,
        }),
      };
    }
    const hold = Math.max(20, Math.min(2000, Number(data.hold) || 80));
    const res = await sendDuoRpc({
      type: 'tap',
      displayUUID: activeDisplayUUID,
      x,
      y,
      hold,
    }, 4000);
    return { ok: Boolean(res?.ok) };
  }

  if (type === 'touch') {
    const phase = VALID_TOUCH_PHASES.has(data.phase) ? data.phase : 'down';
    const x = clamp01(data.x);
    const y = clamp01(data.y);
    return { ok: await sendInputEvent({ type: 'touch', phase, x, y }) };
  }
  if (type === 'tap') {
    const x = clamp01(data.x);
    const y = clamp01(data.y);
    const hold = Math.max(20, Math.min(2000, Number(data.hold) || 80));
    return { ok: await sendInputEvent({ type: 'tap', x, y, hold }) };
  }
  if (type === 'button-tap' || type === 'button') {
    const name = VALID_BUTTON_NAMES.has(data.name) ? data.name : 'home';
    if (type === 'button') {
      const phase = VALID_BUTTON_PHASES.has(data.phase) ? data.phase : 'down';
      return { ok: await sendInputEvent({ type: 'button', name, phase }) };
    }
    return { ok: await sendInputEvent({ type: 'button-tap', name }) };
  }
  return { ok: false, error: 'Unsupported input event type' };
}, 'POST');

app.api('/api/device/boot', async (data) => {
  const headless = Boolean(data?.headless);
  if (headless) {
    lastSimulatorUsageAt = Date.now();
  } else {
    touchViewerActivity();
  }
  const udid = String(data?.udid || '').trim();
  if (!UDID_RE.test(udid)) {
    return { ok: false, error: 'Invalid device UDID' };
  }
  const forceTakeover = Boolean(data?.force);

  // Check traffic gate first so manual sidecar clicks never collide with an active AI test run
  const gate = await getGateStatus();
  const heldByOther = gate.activeLease && gate.activeLease.leaseId !== sidecarLeaseId;
  if (heldByOther && !forceTakeover) {
    return {
      ok: false,
      busy: true,
      holder: gate.activeLease,
      queueLength: gate.queueLength,
      error: `交通管制中：当前正由「${gate.activeLease.owner}」使用（${gate.activeLease.deviceName || '模拟器'}），如需强行切换请点击“强制接管”`,
    };
  }

  await serializeLifecycle(() => stopAllHelpers({ clearFrame: true }));

  // Release any prior sidecar lease cleanly before acquiring for the target device
  if (sidecarLeaseId) {
    await releaseLease({ leaseId: sidecarLeaseId, shutdownMode: 'never' }).catch(() => {});
    sidecarLeaseId = '';
  }

  const acq = await acquireLease({
    owner: String(data?.owner || 'Sidecar 侧边栏'),
    purpose: String(data?.purpose || 'interactive-preview'),
    udid,
    pid: process.pid,
    ttlMs: SIDECAR_LEASE_TTL_MS,
    wait: false,
    force: forceTakeover,
    noBoot: false,
    source: 'sidecar',
  });

  if (!acq.ok) {
    return {
      ok: false,
      busy: acq.status === 'busy',
      holder: acq.holder || null,
      queueLength: acq.queueLength || 0,
      error: acq.message || '当前模拟器正在被其他任务占用',
    };
  }

  sidecarLeaseId = acq.lease.leaseId;
  invalidateDeviceCache();
  const devices = await listDevices(true);
  const nextDev = devices.find((d) => d.udid === udid) || null;
  activeDeviceObj = nextDev ? { ...nextDev, booted: true } : null;
  lastKnownBootedUdid = udid;
  lastSimulatorUsageAt = Date.now();
  orientationUdid = '';
  deviceOrientation = 'portrait';
  resetDisplayState();
  if (!headless && !viewerSleeping) {
    await restartHelpersForBootedDevice();
  }
  return {
    ok: true,
    udid,
    leaseId: sidecarLeaseId,
    trimmedOthers: acq.trimmedOthers || [],
  };
}, 'POST');

app.api('/api/device/shutdown', async (data) => {
  touchViewerActivity();
  const respectExternalLease = Boolean(data?.respectExternalLease);
  if (respectExternalLease) {
    const gate = await getGateStatus().catch(() => null);
    const heldByExternal = gate?.activeLease && gate.activeLease.leaseId !== sidecarLeaseId;
    if (heldByExternal) {
      await serializeLifecycle(() => stopAllHelpers({ clearFrame: false }));
      return { ok: true, skippedExternalLease: true, holder: gate.activeLease, shutdownCount: 0 };
    }
  }
  stopMute();
  // Stop helpers BEFORE shutting down ALL booted simulators so IOSurface handles are cleanly released first!
  await serializeLifecycle(() => stopAllHelpers({ clearFrame: true }));
  const res = await shutdownAllAndClear({ clearLease: true });
  sidecarLeaseId = '';
  invalidateDeviceCache();
  activeDeviceObj = null;
  lastKnownBootedUdid = '';
  orientationUdid = '';
  deviceOrientation = 'portrait';
  resetDisplayState();
  return { ok: true, shutdownCount: res.shutdownCount };
}, 'POST');

app.api('/api/gate/status', async () => {
  const [gate, devices] = await Promise.all([getGateStatus(), listDevices(false)]);
  const bootedList = devices.filter((d) => d.booted);
  const externalHolder = gate.activeLease && gate.activeLease.leaseId !== sidecarLeaseId;
  const idleLimit = gate.autoShutdownIdleMs ?? cachedAutoShutdownIdleMs;
  const autoShutdownRemainingSec =
    bootedList.length > 0 && !externalHolder && gate.queueLength === 0 && idleLimit > 0
      ? Math.max(0, Math.ceil((idleLimit - (Date.now() - lastSimulatorUsageAt)) / 1000))
      : null;
  return {
    ok: true,
    ...gate,
    bootedCount: bootedList.length,
    booted: bootedList.map((d) => ({ udid: d.udid, name: d.name, runtime: d.runtime })),
    sidecarOwned: Boolean(sidecarLeaseId && gate.activeLease?.leaseId === sidecarLeaseId),
    autoShutdownRemainingSec,
    lastAutoShutdownAt,
    lastAutoShutdownReason,
    m1Profile: {
      maxActive: MAX_ACTIVE_SIMULATORS,
      maxFps: preferredMaxFps,
      maxEdge: preferredMaxEdge,
      helperIdleSleepMs: IDLE_SLEEP_MS,
      autoShutdownIdleMs: idleLimit,
    },
  };
}, 'GET');

app.api('/api/gate/config', async (data) => {
  touchViewerActivity();
  const res = await setGateConfig({ autoShutdownIdleMs: data?.autoShutdownIdleMs });
  cachedAutoShutdownIdleMs = res.autoShutdownIdleMs;
  lastSimulatorUsageAt = Date.now();
  return res;
}, 'POST');

app.api('/api/gate/enforce', async () => {
  const res = await enforceSingleBooted({});
  invalidateDeviceCache();
  return res;
}, 'POST');

app.api('/api/gate/shutdown-all', async () => {
  stopMute();
  await serializeLifecycle(() => stopAllHelpers({ clearFrame: true }));
  const res = await shutdownAllAndClear({ clearLease: true });
  sidecarLeaseId = '';
  invalidateDeviceCache();
  activeDeviceObj = null;
  lastKnownBootedUdid = '';
  resetDisplayState();
  return res;
}, 'POST');

app.api('/api/device/restart', async () => {
  touchViewerActivity();
  invalidateDeviceCache();
  const devices = await listDevices(true);
  const booted = devices.find((d) => d.booted) || null;
  activeDeviceObj = booted;
  if (!booted) {
    await serializeLifecycle(() => stopAllHelpers({ clearFrame: true }));
    return { ok: true, booted: false };
  }
  await restartHelpersForBootedDevice();
  await syncDisplayState(booted.udid, booted.isFoldable, true);
  sendCaptureCommand({ type: 'refresh-frame' });
  return { ok: true, booted: true };
}, 'POST');

app.api('/api/device/hinge', async (data) => {
  touchViewerActivity();
  const devices = await listDevices();
  const booted = devices.find((d) => d.booted);
  if (!booted) {
    return { ok: false, error: '当前没有运行中的模拟器' };
  }
  if (!booted.isFoldable) {
    return { ok: false, error: '当前设备不支持折叠铰链控制' };
  }
  let targetDeg;
  if (typeof data?.posture === 'string' && DUO_POSTURE_DEGREES[data.posture] !== undefined) {
    targetDeg = DUO_POSTURE_DEGREES[data.posture];
  } else {
    const rawDeg = Number(data?.degrees);
    if (!Number.isFinite(rawDeg)) {
      return { ok: false, error: '无效的折叠角度' };
    }
    targetDeg = Math.max(0, Math.min(180, rawDeg));
  }
  const duration = Math.max(0.45, Math.min(2.0, Number(data?.duration) || 0.45));

  try {
    await ensureDuoDaemon(booted.udid);
    let fromDeg = duoHingeAngle;
    if (!Number.isFinite(fromDeg)) {
      try {
        const angRes = await sendDuoRpc({ type: 'hinge-angle' }, 1800);
        if (angRes?.ok && Number.isFinite(angRes.degrees)) {
          fromDeg = Number(angRes.degrees);
        }
      } catch {}
    }
    if (!Number.isFinite(fromDeg)) {
      fromDeg = activeScreen === 'inner' ? 180 : 0;
    }

    await sendDuoRpc({
      type: 'hinge-sweep',
      from: fromDeg,
      to: targetDeg,
      seconds: duration,
    }, 6000);

    const expectedScreen = targetDeg <= 30 ? 'cover' : (targetDeg >= 120 ? 'inner' : null);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 450));
      await syncDisplayState(booted.udid, true, true);
      if (!expectedScreen || activeScreen === expectedScreen) break;
    }

    try {
      const finalAng = await sendDuoRpc({ type: 'hinge-angle' }, 1500);
      if (finalAng?.ok && Number.isFinite(finalAng.degrees)) {
        duoHingeAngle = Number(finalAng.degrees);
      } else {
        duoHingeAngle = targetDeg;
      }
    } catch {
      duoHingeAngle = targetDeg;
    }
    maybePushCaptureTarget(booted.udid);
    sendCaptureCommand({ type: 'refresh-frame' });

    return {
      ok: true,
      hingeAngle: duoHingeAngle,
      activeScreen,
      displayRotation,
      nativePixelWidth,
      nativePixelHeight,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || '折叠姿态切换失败',
    };
  }
}, 'POST');

app.api('/api/device/rotate', async (data) => {
  touchViewerActivity();
  const devices = await listDevices();
  const booted = devices.find((d) => d.booted);
  if (!booted) {
    return { ok: false, orientation: 'portrait', displayRotation, error: '当前没有运行中的模拟器' };
  }

  if (booted.isFoldable) {
    try {
      await ensureDuoDaemon(booted.udid);
      await syncDisplayState(booted.udid, true, true);
      const requestedRot = VALID_DISPLAY_ROTATIONS.has(data?.displayRotation)
        ? data.displayRotation
        : (displayRotation === 'rot90' || displayRotation === 'rot270' ? 'rot0' : 'rot90');

      if (displayRotation !== requestedRot) {
        for (const candidate of DUO_CANDIDATE_ORIENTATIONS) {
          await sendDuoRpc({ type: 'orientation', value: candidate }, 3000);
          await new Promise((r) => setTimeout(r, 550));
          await syncDisplayState(booted.udid, true, true);
          if (displayRotation === requestedRot) break;
        }
      }
      if (displayRotation !== requestedRot) {
        return {
          ok: false,
          displayRotation,
          activeScreen,
          error: `当前界面未响应旋转至 ${requestedRot}（可能页面锁定了方向）`,
        };
      }
      deviceOrientation = displayRotation === 'rot90'
        ? 'landscapeLeft'
        : (displayRotation === 'rot270' ? 'landscapeRight'
          : (displayRotation === 'rot180' ? 'portraitUpsideDown' : 'portrait'));
      return {
        ok: true,
        orientation: deviceOrientation,
        displayRotation,
        activeScreen,
      };
    } catch (err) {
      return {
        ok: false,
        displayRotation,
        error: err?.message || 'Duo 屏幕旋转失败',
      };
    }
  }

  let target = String(data?.orientation || '').trim();
  if (!VALID_ORIENTATIONS.has(target)) {
    const currentlyLandscape =
      deviceOrientation === 'landscapeLeft' || deviceOrientation === 'landscapeRight';
    target = currentlyLandscape ? 'portrait' : 'landscapeLeft';
  }
  try {
    const { stdout } = await execFileAsync(
      'xcrun',
      ['devicectl', 'device', 'orientation', 'set', '--device', booted.udid, target, '--json-output', '-'],
      { timeout: 8000 }
    );
    let applied = target;
    try {
      const parsed = JSON.parse(stdout || '{}');
      const resOri = parsed?.result?.deviceOrientationNonFlat || parsed?.result?.deviceOrientation;
      if (VALID_ORIENTATIONS.has(resOri)) applied = resOri;
    } catch {}
    deviceOrientation = applied;
    orientationUdid = booted.udid;
    await syncDisplayState(booted.udid, false, true);
    return { ok: true, orientation: deviceOrientation, displayRotation };
  } catch (err) {
    return {
      ok: false,
      orientation: deviceOrientation,
      error: err?.stderr?.trim() || err?.message || '旋转屏幕失败',
    };
  }
}, 'POST');

app.api('/api/screenshot', async () => {
  touchViewerActivity();
  const devices = await listDevices();
  const booted = devices.find((d) => d.booted);
  if (!booted) return { ok: false, error: 'No booted simulator' };
  await syncDisplayState(booted.udid, booted.isFoldable, false);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outPath = join(homedir(), 'Desktop', `sim-${stamp}.png`);
  const args = ['simctl', 'io', booted.udid, 'screenshot'];
  if (activeDisplayId !== null && activeDisplayId !== undefined) {
    args.push(`--display=${activeDisplayId}`);
  }
  args.push(outPath);
  await execFileAsync('xcrun', args, { timeout: 10000 });
  return { ok: true, path: outPath, activeScreen, displayId: activeDisplayId };
}, 'POST');

app.api('/api/audio/mute', async (data) => {
  touchViewerActivity();
  const wantMute = typeof data?.muted === 'boolean' ? data.muted : !audioMuted;
  if (!wantMute) {
    stopMute();
    return { ok: true, muted: false };
  }
  const devices = await listDevices();
  const booted = devices.find((d) => d.booted);
  if (!booted) {
    stopMute();
    return { ok: false, muted: false, error: '当前没有运行中的模拟器' };
  }
  if (audioMuted && muteProc && muteUdid === booted.udid) {
    return { ok: true, muted: true, tapped: muteTappedCount };
  }
  return startMute(booted.udid);
}, 'POST');

app.run();
