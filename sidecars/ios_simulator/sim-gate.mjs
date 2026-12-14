#!/usr/bin/env node
/**
 * sim-gate.mjs — Single-Instance iOS Simulator Traffic Controller (M1 Optimized)
 *
 * Guarantees at most ONE booted iOS Simulator across all chats, projects, CLI
 * runs, and the Antigravity sidecar pane:
 *  - Cross-process POSIX atomic directory lock (mkdirSync) + atomic state rename
 *  - Fair FIFO queue with clear queued/busy receipts and automatic handoff
 *  - Dead-PID & TTL lease eviction (zero permanent deadlocks)
 *  - Smart release: auto-shutdown simulator when queue is empty or next waiter
 *    wants a different UDID; warm handoff when next waiter wants the same UDID
 *  - Hard enforcer: trims any rogue extra booted simulators down to <= 1
 */

import { randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);

export const MAX_ACTIVE_SIMULATORS = 1;
export const DEFAULT_LEASE_TTL_MS = 300_000;        // 5 min default lease TTL
export const DEFAULT_QUEUE_STALE_MS = 15_000;       // Waiter must heartbeat within 15s
export const DEFAULT_POLL_INTERVAL_MS = 450;        // Queue poll cadence
export const DEFAULT_WAIT_TIMEOUT_MS = 600_000;     // 10 min default wait timeout
export const DEFAULT_AUTO_SHUTDOWN_IDLE_MS = 180_000; // 3 min idle auto-shutdown on M1
export const LOCK_STALE_MS = 15_000;                // Stale mutex lock eviction
const UDID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

export function getGateDir() {
  return (
    process.env.SIM_GATE_DIR ||
    join(homedir(), '.gemini', 'config', 'plugins', 'ios-simulator-pane', 'runtime', 'gate')
  );
}

function getLockDir() {
  return join(getGateDir(), 'gate.lock');
}

function getStateFile() {
  return join(getGateDir(), 'state.json');
}

function makeId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    // EPERM means process exists but owned by another user
    return err?.code === 'EPERM';
  }
}

function defaultState() {
  return {
    version: 1,
    maxActive: MAX_ACTIVE_SIMULATORS,
    autoShutdownIdleMs: DEFAULT_AUTO_SHUTDOWN_IDLE_MS,
    activeLease: null,
    queue: [],
    stats: {
      totalAcquires: 0,
      totalReleases: 0,
      totalAutoShutdowns: 0,
      totalWarmHandoffs: 0,
      totalEnforcedTrims: 0,
      totalExpiredEvictions: 0,
    },
    updatedAt: Date.now(),
  };
}

function ensureGateDir() {
  mkdirSync(getGateDir(), { recursive: true });
}

function readStateUnlocked() {
  const file = getStateFile();
  if (!existsSync(file)) return defaultState();
  try {
    const raw = readFileSync(file, 'utf-8');
    const parsed = JSON.parse(raw);
    const base = defaultState();
    return {
      ...base,
      ...parsed,
      maxActive: MAX_ACTIVE_SIMULATORS,
      queue: Array.isArray(parsed?.queue) ? parsed.queue : [],
      stats: { ...base.stats, ...(parsed?.stats || {}) },
    };
  } catch {
    return defaultState();
  }
}

function writeStateUnlocked(state) {
  ensureGateDir();
  const file = getStateFile();
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`;
  state.updatedAt = Date.now();
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf-8');
  renameSync(tmp, file);
}

/**
 * Acquire cross-process POSIX directory lock with stale-lock recovery.
 */
async function withFileLock(fn, { timeoutMs = 12_000 } = {}) {
  ensureGateDir();
  const lockDir = getLockDir();
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    try {
      mkdirSync(lockDir);
      acquired = true;
      try {
        writeFileSync(
          join(lockDir, 'owner.json'),
          JSON.stringify({ pid: process.pid, at: Date.now() }),
          'utf-8'
        );
      } catch {}
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      // Check stale lock
      try {
        let stale = false;
        const ownerFile = join(lockDir, 'owner.json');
        if (existsSync(ownerFile)) {
          try {
            const info = JSON.parse(readFileSync(ownerFile, 'utf-8'));
            if (info?.pid && !isPidAlive(info.pid)) {
              stale = true;
            } else if (info?.at && Date.now() - Number(info.at) > LOCK_STALE_MS) {
              stale = true;
            }
          } catch {
            const st = statSync(lockDir);
            if (Date.now() - st.mtimeMs > LOCK_STALE_MS) stale = true;
          }
        } else {
          const st = statSync(lockDir);
          if (Date.now() - st.mtimeMs > 2500) stale = true;
        }
        if (stale) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {}

      if (Date.now() >= deadline) {
        throw new Error('sim-gate mutex lock timeout');
      }
      await sleep(20 + Math.floor(Math.random() * 25));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Prune expired / dead-PID active lease and dead waiters from state.
 * Returns { dirty, evictedLease }.
 */
function pruneState(state, now = Date.now()) {
  let dirty = false;
  let evictedLease = null;

  if (state.activeLease) {
    const lease = state.activeLease;
    const ttl = Math.max(5000, Number(lease.ttlMs) || DEFAULT_LEASE_TTL_MS);
    const lastBeat = Number(lease.heartbeatAt || lease.acquiredAt || 0);
    const expired = now - lastBeat > ttl;
    const pidDead = lease.pid ? !isPidAlive(lease.pid) : false;
    if (expired || pidDead) {
      evictedLease = { ...lease, reason: pidDead ? 'dead_pid' : 'ttl_expired' };
      state.activeLease = null;
      state.stats.totalExpiredEvictions += 1;
      dirty = true;
    }
  }

  if (state.queue.length > 0) {
    const kept = [];
    for (const item of state.queue) {
      const lastBeat = Number(item.heartbeatAt || item.enqueuedAt || 0);
      const stale = now - lastBeat > DEFAULT_QUEUE_STALE_MS;
      const pidDead = item.pid ? !isPidAlive(item.pid) : false;
      if (stale || pidDead) {
        dirty = true;
      } else {
        kept.push(item);
      }
    }
    if (kept.length !== state.queue.length) {
      state.queue = kept;
    }
  }

  return { dirty, evictedLease };
}

function summarizeHolder(lease, now = Date.now()) {
  if (!lease) return null;
  const ttl = Math.max(5000, Number(lease.ttlMs) || DEFAULT_LEASE_TTL_MS);
  const lastBeat = Number(lease.heartbeatAt || lease.acquiredAt || now);
  const expiresInMs = Math.max(0, ttl - (now - lastBeat));
  return {
    leaseId: lease.leaseId,
    owner: lease.owner,
    purpose: lease.purpose || '',
    udid: lease.udid || '',
    deviceName: lease.deviceName || '',
    pid: lease.pid || null,
    source: lease.source || 'cli',
    acquiredAt: lease.acquiredAt,
    heartbeatAt: lastBeat,
    heldSec: Math.max(0, Math.round((now - Number(lease.acquiredAt || now)) / 1000)),
    expiresInSec: Math.ceil(expiresInMs / 1000),
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Real CoreSimulator Operations (Mockable via SIM_GATE_MOCK=1 for unit tests)
// ───────────────────────────────────────────────────────────────────────────

function isMockMode() {
  return process.env.SIM_GATE_MOCK === '1';
}

function getMockSimFile() {
  return join(getGateDir(), 'mock-simulators.json');
}

function readMockBooted() {
  const file = getMockSimFile();
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeMockBooted(list) {
  ensureGateDir();
  const file = getMockSimFile();
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(2).toString('hex')}`;
  writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf-8');
  renameSync(tmp, file);
}

export async function listAvailableSimulators() {
  if (isMockMode()) {
    const booted = new Set(readMockBooted().map((d) => d.udid));
    return [
      {
        udid: '11111111-1111-1111-1111-111111111111',
        name: 'Mock iPhone 18 Pro',
        runtime: 'iOS 27.2',
        state: booted.has('11111111-1111-1111-1111-111111111111') ? 'Booted' : 'Shutdown',
        booted: booted.has('11111111-1111-1111-1111-111111111111'),
      },
      {
        udid: '22222222-2222-2222-2222-222222222222',
        name: 'Mock iPhone 17 Pro',
        runtime: 'iOS 26.5',
        state: booted.has('22222222-2222-2222-2222-222222222222') ? 'Booted' : 'Shutdown',
        booted: booted.has('22222222-2222-2222-2222-222222222222'),
      },
    ];
  }
  const { stdout } = await execFileAsync(
    'xcrun',
    ['simctl', 'list', 'devices', 'available', '--json'],
    { timeout: 25_000 }
  );
  const parsed = JSON.parse(stdout || '{}');
  const out = [];
  for (const [runtime, list] of Object.entries(parsed.devices || {})) {
    if (!runtime.includes('iOS')) continue;
    const osLabel = runtime.replace(/^.*SimRuntime\.iOS-/, 'iOS ').replace(/-/g, '.');
    for (const dev of list) {
      if (dev.isAvailable === false) continue;
      out.push({
        udid: dev.udid,
        name: dev.name,
        runtime: osLabel,
        state: dev.state,
        booted: dev.state === 'Booted',
        deviceTypeIdentifier: dev.deviceTypeIdentifier || '',
      });
    }
  }
  return out;
}

export async function listBootedSimulators() {
  if (isMockMode()) {
    return readMockBooted();
  }
  const { stdout } = await execFileAsync(
    'xcrun',
    ['simctl', 'list', 'devices', 'booted', '--json'],
    { timeout: 25_000 }
  );
  const parsed = JSON.parse(stdout || '{}');
  const out = [];
  for (const [runtime, list] of Object.entries(parsed.devices || {})) {
    if (!runtime.includes('iOS')) continue;
    const osLabel = runtime.replace(/^.*SimRuntime\.iOS-/, 'iOS ').replace(/-/g, '.');
    for (const dev of list) {
      if (dev.state !== 'Booted') continue;
      out.push({
        udid: dev.udid,
        name: dev.name,
        runtime: osLabel,
        state: dev.state,
        booted: true,
        deviceTypeIdentifier: dev.deviceTypeIdentifier || '',
      });
    }
  }
  return out;
}

export async function resolveDeviceUdid(spec) {
  const all = await listAvailableSimulators();
  if (spec && spec !== 'auto') {
    if (UDID_RE.test(spec)) {
      const found = all.find((d) => d.udid.toUpperCase() === spec.toUpperCase());
      return found || { udid: spec, name: spec, runtime: '', booted: false };
    }
    const lower = String(spec).toLowerCase();
    const byName =
      all.find((d) => d.name.toLowerCase() === lower) ||
      all.find((d) => d.name.toLowerCase().includes(lower));
    if (byName) return byName;
    throw new Error(`Simulator device not found: ${spec}`);
  }
  // Auto-pick: prefer already booted -> newest iPhone Pro / standard iPhone (not Duo) -> first available
  const booted = all.find((d) => d.booted);
  if (booted) return booted;
  const nonDuo = all.filter((d) => !/duo/i.test(d.name) && /iphone/i.test(d.name));
  if (nonDuo.length > 0) {
    nonDuo.sort((a, b) => `${b.runtime} ${b.name}`.localeCompare(`${a.runtime} ${a.name}`));
    return nonDuo[0];
  }
  if (all.length > 0) return all[0];
  throw new Error('No available iOS Simulator devices found');
}

export async function shutdownDevice(udid) {
  if (!udid) return;
  if (isMockMode()) {
    const cur = readMockBooted().filter((d) => d.udid !== udid);
    writeMockBooted(cur);
    return;
  }
  try {
    await execFileAsync('xcrun', ['simctl', 'shutdown', udid], { timeout: 20_000 });
  } catch {
    // Ignore "Unable to shutdown device in current state: Shutdown"
  }
}

export async function shutdownAllSimulators() {
  if (isMockMode()) {
    const prev = readMockBooted().length;
    writeMockBooted([]);
    return prev;
  }
  let booted = [];
  try {
    booted = await listBootedSimulators();
  } catch {
    // Even if listing times out under heavy M1 load, still issue shutdown all directly
  }
  try {
    await execFileAsync('xcrun', ['simctl', 'shutdown', 'all'], { timeout: 35_000 });
  } catch {
    for (const dev of booted) {
      await shutdownDevice(dev.udid);
    }
  }
  return booted.length;
}

export async function bootOnlySimulator(targetUdid, { deviceName = '' } = {}) {
  const booted = await listBootedSimulators();
  const others = booted.filter((d) => d.udid.toUpperCase() !== targetUdid.toUpperCase());
  for (const other of others) {
    await shutdownDevice(other.udid);
  }
  const alreadyBooted = booted.some((d) => d.udid.toUpperCase() === targetUdid.toUpperCase());
  if (!alreadyBooted) {
    if (isMockMode()) {
      writeMockBooted([{ udid: targetUdid, name: deviceName || targetUdid, booted: true }]);
    } else {
      await execFileAsync('xcrun', ['simctl', 'boot', targetUdid], { timeout: 30_000 });
    }
  }
  return {
    udid: targetUdid,
    reusedWarm: alreadyBooted,
    trimmedOthers: others.map((d) => d.udid),
  };
}

/**
 * Hard single-instance enforcer: guarantees at most 1 simulator is booted.
 */
export async function enforceSingleBooted({ keepUdid = '' } = {}) {
  const booted = await listBootedSimulators();
  if (booted.length <= MAX_ACTIVE_SIMULATORS) {
    return { ok: true, bootedCount: booted.length, trimmed: [] };
  }
  let targetKeep = keepUdid;
  if (!targetKeep) {
    const status = await getGateStatus();
    targetKeep = status.activeLease?.udid || booted[0].udid;
  }
  const trimmed = [];
  for (const dev of booted) {
    if (dev.udid.toUpperCase() !== targetKeep.toUpperCase()) {
      await shutdownDevice(dev.udid);
      trimmed.push({ udid: dev.udid, name: dev.name });
    }
  }
  if (trimmed.length > 0) {
    await withFileLock(() => {
      const state = readStateUnlocked();
      state.stats.totalEnforcedTrims += trimmed.length;
      writeStateUnlocked(state);
    });
  }
  return { ok: true, bootedCount: 1, keptUdid: targetKeep, trimmed };
}

// ───────────────────────────────────────────────────────────────────────────
// Public Gate Control API
// ───────────────────────────────────────────────────────────────────────────

export async function getGateStatus() {
  return withFileLock(() => {
    const now = Date.now();
    const state = readStateUnlocked();
    const { dirty } = pruneState(state, now);
    if (dirty) writeStateUnlocked(state);
    return {
      maxActive: MAX_ACTIVE_SIMULATORS,
      autoShutdownIdleMs: state.autoShutdownIdleMs ?? DEFAULT_AUTO_SHUTDOWN_IDLE_MS,
      busy: Boolean(state.activeLease),
      activeLease: summarizeHolder(state.activeLease, now),
      queueLength: state.queue.length,
      queue: state.queue.map((q, idx) => ({
        position: idx + 1,
        ticketId: q.ticketId,
        owner: q.owner,
        purpose: q.purpose || '',
        udid: q.udid || '',
        pid: q.pid,
        waitingSec: Math.max(0, Math.round((now - Number(q.enqueuedAt || now)) / 1000)),
      })),
      stats: state.stats,
      updatedAt: state.updatedAt,
    };
  });
}

export async function setGateConfig({ autoShutdownIdleMs } = {}) {
  return withFileLock(() => {
    const state = readStateUnlocked();
    if (autoShutdownIdleMs !== undefined) {
      const n = Number(autoShutdownIdleMs);
      if (Number.isFinite(n) && (n === 0 || (n >= 30_000 && n <= 3_600_000))) {
        state.autoShutdownIdleMs = Math.round(n);
      }
    }
    writeStateUnlocked(state);
    return {
      ok: true,
      maxActive: MAX_ACTIVE_SIMULATORS,
      autoShutdownIdleMs: state.autoShutdownIdleMs,
    };
  });
}

export async function heartbeatLease({ leaseId, ttlMs } = {}) {
  if (!leaseId) return { ok: false, error: 'Missing leaseId' };
  return withFileLock(() => {
    const now = Date.now();
    const state = readStateUnlocked();
    pruneState(state, now);
    if (!state.activeLease || state.activeLease.leaseId !== leaseId) {
      return { ok: false, error: 'Lease not active or lost' };
    }
    state.activeLease.heartbeatAt = now;
    if (Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 5000) {
      state.activeLease.ttlMs = Number(ttlMs);
    }
    writeStateUnlocked(state);
    return { ok: true, lease: summarizeHolder(state.activeLease, now) };
  });
}

export async function acquireLease({
  owner = 'unknown',
  udid = 'auto',
  purpose = '',
  pid = process.pid,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  wait = true,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  force = false,
  noBoot = false,
  source = 'cli',
  onQueued = null,
} = {}) {
  const device = noBoot && udid && udid !== 'auto'
    ? { udid, name: udid }
    : await resolveDeviceUdid(udid);
  const targetUdid = device.udid;
  const deviceName = device.name || targetUdid;
  const effectiveTtl = Math.max(5000, Number(ttlMs) || DEFAULT_LEASE_TTL_MS);
  const startWaitAt = Date.now();
  const waitDeadline = startWaitAt + Math.max(1000, Number(timeoutMs) || DEFAULT_WAIT_TIMEOUT_MS);

  let ticketId = null;
  let lastNotifiedPos = -1;
  let lastNotifiedHolder = '';
  let acquiredLease = null;

  const removeTicketIfPresent = async () => {
    if (!ticketId) return;
    await withFileLock(() => {
      const state = readStateUnlocked();
      const before = state.queue.length;
      state.queue = state.queue.filter((q) => q.ticketId !== ticketId);
      if (state.queue.length !== before) writeStateUnlocked(state);
    });
  };

  try {
    while (!acquiredLease) {
      const step = await withFileLock(() => {
        const now = Date.now();
        const state = readStateUnlocked();
        pruneState(state, now);

        const canForce = Boolean(force);
        // Warm handoff: a passive `sidecar` UI/tool lease must never deadlock a CLI `sim-gate run`
        // command from the same machine (e.g. xcodebuild after AI booted simulator via sidecar).
        const myIndex = ticketId ? state.queue.findIndex((q) => q.ticketId === ticketId) : -1;
        const isSidecarWarmHandoff =
          Boolean(state.activeLease) &&
          state.activeLease.source === 'sidecar' &&
          source !== 'sidecar' &&
          (state.queue.length === 0 || myIndex === 0);
        if ((canForce || isSidecarWarmHandoff) && state.activeLease) {
          state.activeLease = null;
        }

        // Strict FIFO check: if no active lease, either queue is empty or we are at head of queue
        const canAcquireNow =
          !state.activeLease && (canForce || isSidecarWarmHandoff || state.queue.length === 0 || myIndex === 0);

        if (canAcquireNow) {
          if (myIndex >= 0) {
            state.queue.splice(myIndex, 1);
          }
          const lease = {
            leaseId: makeId('lease'),
            owner: String(owner || 'unknown'),
            purpose: String(purpose || ''),
            udid: targetUdid,
            deviceName,
            pid: Number(pid) || process.pid,
            source,
            acquiredAt: now,
            heartbeatAt: now,
            ttlMs: effectiveTtl,
          };
          state.activeLease = lease;
          state.stats.totalAcquires += 1;
          writeStateUnlocked(state);
          return { status: 'acquired', lease: summarizeHolder(lease, now), queueLength: state.queue.length };
        }

        if (!wait) {
          writeStateUnlocked(state);
          return {
            status: 'busy',
            holder: summarizeHolder(state.activeLease, now),
            queueLength: state.queue.length,
            nextPosition: state.queue.length + 1,
          };
        }

        // Enqueue or update waiter heartbeat
        if (!ticketId) {
          ticketId = makeId('ticket');
          state.queue.push({
            ticketId,
            owner: String(owner || 'unknown'),
            purpose: String(purpose || ''),
            udid: targetUdid,
            deviceName,
            pid: Number(pid) || process.pid,
            enqueuedAt: now,
            heartbeatAt: now,
          });
        } else if (myIndex >= 0) {
          state.queue[myIndex].heartbeatAt = now;
        } else {
          // Re-enqueue at head if somehow dropped while still waiting
          state.queue.unshift({
            ticketId,
            owner: String(owner || 'unknown'),
            purpose: String(purpose || ''),
            udid: targetUdid,
            deviceName,
            pid: Number(pid) || process.pid,
            enqueuedAt: startWaitAt,
            heartbeatAt: now,
          });
        }
        writeStateUnlocked(state);
        const pos = state.queue.findIndex((q) => q.ticketId === ticketId) + 1;
        return {
          status: 'queued',
          ticketId,
          position: pos,
          queueLength: state.queue.length,
          holder: summarizeHolder(state.activeLease, now),
        };
      });

      if (step.status === 'acquired') {
        acquiredLease = step.lease;
        ticketId = null;
        break;
      }

      if (step.status === 'busy') {
        return {
          ok: false,
          status: 'busy',
          maxActive: MAX_ACTIVE_SIMULATORS,
          holder: step.holder,
          queueLength: step.queueLength,
          message: `模拟器正被「${step.holder?.owner || '未知任务'}」占用（${step.holder?.deviceName || ''}），当前已有 ${step.queueLength} 个排队任务。`,
        };
      }

      // Queued: notify caller on position/holder changes
      const holderId = step.holder?.leaseId || '';
      if (typeof onQueued === 'function' && (step.position !== lastNotifiedPos || holderId !== lastNotifiedHolder)) {
        lastNotifiedPos = step.position;
        lastNotifiedHolder = holderId;
        try {
          onQueued({
            status: 'queued',
            ticketId: step.ticketId,
            position: step.position,
            queueLength: step.queueLength,
            holder: step.holder,
            waitedSec: Math.round((Date.now() - startWaitAt) / 1000),
          });
        } catch {}
      }

      if (Date.now() >= waitDeadline) {
        await removeTicketIfPresent();
        return {
          ok: false,
          status: 'timeout',
          waitedMs: Date.now() - startWaitAt,
          holder: step.holder,
          message: `排队等待超时（已等 ${Math.round((Date.now() - startWaitAt) / 1000)}s），当前仍由「${step.holder?.owner || '未知任务'}」占用。`,
        };
      }

      await sleep(DEFAULT_POLL_INTERVAL_MS);
    }

    // Lease acquired! Now enforce single simulator & boot target if needed.
    let bootInfo = { udid: targetUdid, reusedWarm: false, trimmedOthers: [] };
    if (!noBoot) {
      try {
        bootInfo = await bootOnlySimulator(targetUdid, { deviceName });
        // Refresh heartbeat right after boot (boot can take 5-20s)
        await heartbeatLease({ leaseId: acquiredLease.leaseId, ttlMs: effectiveTtl });
      } catch (err) {
        // Boot failed: release lease immediately so queue is never blocked!
        await releaseLease({ leaseId: acquiredLease.leaseId, shutdownMode: 'auto' });
        throw err;
      }
    }

    return {
      ok: true,
      status: 'acquired',
      lease: acquiredLease,
      udid: targetUdid,
      deviceName,
      waitedMs: Date.now() - startWaitAt,
      reusedWarm: bootInfo.reusedWarm,
      trimmedOthers: bootInfo.trimmedOthers,
    };
  } catch (err) {
    await removeTicketIfPresent();
    throw err;
  }
}

export async function releaseLease({
  leaseId = '',
  force = false,
  shutdownMode = 'auto', // 'auto' | 'always' | 'never'
} = {}) {
  const decision = await withFileLock(() => {
    const now = Date.now();
    const state = readStateUnlocked();
    pruneState(state, now);

    const cur = state.activeLease;
    if (!cur) {
      return { hadLease: false, nextWaiter: state.queue[0] || null };
    }
    if (!force && leaseId && cur.leaseId !== leaseId) {
      return { hadLease: false, mismatch: true, currentHolder: summarizeHolder(cur, now) };
    }

    const releasedUdid = cur.udid || '';
    const nextWaiter = state.queue[0] || null;
    const warmHandoff =
      shutdownMode === 'auto' &&
      Boolean(nextWaiter) &&
      Boolean(releasedUdid) &&
      nextWaiter.udid &&
      nextWaiter.udid.toUpperCase() === releasedUdid.toUpperCase();

    const shouldShutdownAll =
      shutdownMode === 'always' || (shutdownMode === 'auto' && !warmHandoff);

    state.activeLease = null;
    state.stats.totalReleases += 1;
    if (warmHandoff) state.stats.totalWarmHandoffs += 1;
    if (shouldShutdownAll) state.stats.totalAutoShutdowns += 1;
    writeStateUnlocked(state);

    return {
      hadLease: true,
      released: summarizeHolder(cur, now),
      nextWaiter,
      warmHandoff,
      shouldShutdownAll,
    };
  });

  if (decision.mismatch) {
    return { ok: false, error: 'Lease ID mismatch', currentHolder: decision.currentHolder };
  }

  let shutdownCount = 0;
  if (decision.shouldShutdownAll || (!decision.hadLease && shutdownMode === 'always')) {
    shutdownCount = await shutdownAllSimulators();
  }

  return {
    ok: true,
    released: decision.released || null,
    warmHandoff: Boolean(decision.warmHandoff),
    autoShutdown: Boolean(decision.shouldShutdownAll),
    shutdownCount,
    nextWaiter: decision.nextWaiter
      ? { owner: decision.nextWaiter.owner, udid: decision.nextWaiter.udid }
      : null,
  };
}

export async function shutdownAllAndClear({ clearLease = true } = {}) {
  if (clearLease) {
    await withFileLock(() => {
      const state = readStateUnlocked();
      state.activeLease = null;
      state.stats.totalAutoShutdowns += 1;
      writeStateUnlocked(state);
    });
  }
  const count = await shutdownAllSimulators();
  return { ok: true, shutdownCount: count };
}

// ───────────────────────────────────────────────────────────────────────────
// CLI Entrypoint
// ───────────────────────────────────────────────────────────────────────────

function parseCliArgs(argv) {
  const opts = {};
  const positional = [];
  let commandAfterDash = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      commandAfterDash = argv.slice(i + 1);
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        opts[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          opts[key] = next;
          i += 1;
        } else {
          opts[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { opts, positional, commandAfterDash };
}

async function runCli() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { opts, commandAfterDash } = parseCliArgs(rest);

  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    console.log(`sim-gate — M1 单机 iOS 模拟器交通管制工具（硬性上限 1 台 + FIFO 排队 + 用完自动关机）

用法:
  sim-gate status                                  查看当前占用、排队队列与本机已启动模拟器
  sim-gate run --owner <项目名> [--udid <UDID|auto>] [--ttl 300] [--timeout 600] -- <命令...>
                                                   【推荐】排队拿锁 -> 启唯一模拟器 -> 执行命令 -> 无论成败自动释放并顺手关机
  sim-gate acquire --owner <名> [--udid <UDID|auto>] [--no-wait] [--ttl 300] [--force]
                                                   手动排队申请租约并启动唯一模拟器
  sim-gate heartbeat --lease <LEASE_ID>            为活跃租约续期
  sim-gate release --lease <LEASE_ID> [--keep]     释放租约（默认无排队/换机时自动关机，同机热移交）
  sim-gate enforce                                 强制将本机已启动模拟器收敛至 <= 1 台
  sim-gate shutdown-all                            一键关闭全部 iOS 模拟器并清空租约`);
    return;
  }

  if (cmd === 'status') {
    const [gate, booted] = await Promise.all([getGateStatus(), listBootedSimulators()]);
    const payload = { ...gate, bootedCount: booted.length, booted };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  if (cmd === 'enforce') {
    const res = await enforceSingleBooted({ keepUdid: opts.keep || '' });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'shutdown-all') {
    const res = await shutdownAllAndClear({ clearLease: true });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'heartbeat') {
    const res = await heartbeatLease({
      leaseId: opts.lease,
      ttlMs: opts.ttl ? Number(opts.ttl) * 1000 : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === 'release') {
    const shutdownMode = opts.keep ? 'never' : opts['force-shutdown'] ? 'always' : 'auto';
    const res = await releaseLease({
      leaseId: opts.lease || '',
      force: Boolean(opts.force),
      shutdownMode,
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === 'acquire') {
    const res = await acquireLease({
      owner: opts.owner || `cli-${process.pid}`,
      udid: opts.udid || 'auto',
      purpose: opts.purpose || '',
      pid: opts.pid ? Number(opts.pid) : process.ppid || process.pid,
      ttlMs: opts.ttl ? Number(opts.ttl) * 1000 : DEFAULT_LEASE_TTL_MS,
      wait: !opts['no-wait'],
      timeoutMs: opts.timeout ? Number(opts.timeout) * 1000 : DEFAULT_WAIT_TIMEOUT_MS,
      force: Boolean(opts.force),
      noBoot: Boolean(opts['no-boot']),
      source: 'cli',
      onQueued: (info) => {
        console.error(
          `[sim-gate] 排队中 (#${info.position}/${info.queueLength}) · 当前占用: ${info.holder?.owner || '未知'} (${info.holder?.deviceName || ''}, 剩余约 ${info.holder?.expiresInSec ?? '?'}s)`
        );
      },
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(res.status === 'busy' ? 2 : 1);
    return;
  }

  if (cmd === 'run') {
    if (!commandAfterDash || commandAfterDash.length === 0) {
      console.error('Error: sim-gate run requires `-- <command...>`');
      process.exit(1);
    }
    const owner = opts.owner || `run-${process.pid}`;
    const ttlMs = opts.ttl ? Number(opts.ttl) * 1000 : DEFAULT_LEASE_TTL_MS;
    const timeoutMs = opts.timeout ? Number(opts.timeout) * 1000 : DEFAULT_WAIT_TIMEOUT_MS;
    const shutdownMode = opts.keep ? 'never' : opts['force-shutdown'] ? 'always' : 'auto';

    const acq = await acquireLease({
      owner,
      udid: opts.udid || 'auto',
      purpose: opts.purpose || commandAfterDash.join(' ').slice(0, 80),
      pid: process.pid,
      ttlMs,
      wait: !opts['no-wait'],
      timeoutMs,
      force: Boolean(opts.force),
      noBoot: Boolean(opts['no-boot']),
      source: 'cli-run',
      onQueued: (info) => {
        console.error(
          `[sim-gate] 🚦 交通管制排队中：第 ${info.position} 位（共 ${info.queueLength} 位等待）· 当前运行: ${info.holder?.owner || '未知'} (${info.holder?.deviceName || ''}, 已运行 ${info.holder?.heldSec ?? 0}s)`
        );
      },
    });

    if (!acq.ok) {
      console.error(`[sim-gate] ❌ 未获得模拟器令牌: ${acq.message || acq.status}`);
      process.exit(acq.status === 'busy' ? 2 : 1);
    }

    const leaseId = acq.lease.leaseId;
    console.error(
      `[sim-gate] ✅ 已获得单机令牌 (${leaseId}) · 设备: ${acq.deviceName} (${acq.udid})${acq.reusedWarm ? ' [热移交免重启]' : ''}`
    );

    let released = false;
    const beatTimer = setInterval(() => {
      heartbeatLease({ leaseId, ttlMs }).catch(() => {});
    }, Math.min(20_000, Math.max(2000, Math.floor(ttlMs / 3))));
    beatTimer.unref?.();

    const finishRelease = async () => {
      if (released) return;
      released = true;
      clearInterval(beatTimer);
      try {
        const rel = await releaseLease({ leaseId, shutdownMode });
        if (rel.warmHandoff) {
          console.error(`[sim-gate] 🔄 已释放令牌并热移交给下一位排队任务: ${rel.nextWaiter?.owner}`);
        } else if (rel.autoShutdown) {
          console.error(`[sim-gate] 🛑 已释放令牌并自动关闭模拟器（释放 M1 内存）`);
        } else {
          console.error(`[sim-gate] 🔓 已释放令牌 (${leaseId})`);
        }
      } catch {}
    };

    const child = spawn(commandAfterDash[0], commandAfterDash.slice(1), {
      stdio: 'inherit',
      env: {
        ...process.env,
        SIM_UDID: acq.udid,
        SIM_DEVICE_NAME: acq.deviceName,
        SIM_LEASE_ID: leaseId,
      },
    });

    const onSignal = async (sig) => {
      try { child.kill(sig); } catch {}
      await finishRelease();
      process.exit(128 + (sig === 'SIGINT' ? 2 : 15));
    };
    process.once('SIGINT', () => onSignal('SIGINT'));
    process.once('SIGTERM', () => onSignal('SIGTERM'));

    const exitCode = await new Promise((resolve) => {
      child.on('exit', (code, signal) => {
        resolve(typeof code === 'number' ? code : signal ? 1 : 0);
      });
      child.on('error', (err) => {
        console.error(`[sim-gate] 子命令启动失败: ${err.message}`);
        resolve(1);
      });
    });

    await finishRelease();
    process.exit(exitCode);
  }

  console.error(`Unknown sim-gate command: ${cmd}`);
  process.exit(1);
}

// Run CLI only when executed directly (including via symlink)
const invokedPath = process.argv[1] ? fileURLToPath(new URL(`file://${process.argv[1]}`)) : '';
if (
  invokedPath === __filename ||
  (process.argv[1] && process.argv[1].endsWith('/sim-gate'))
) {
  runCli().catch((err) => {
    console.error(`[sim-gate] fatal: ${err?.message || err}`);
    process.exit(1);
  });
}
