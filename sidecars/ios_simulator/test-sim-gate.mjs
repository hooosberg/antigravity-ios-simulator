#!/usr/bin/env node
/**
 * Comprehensive concurrency, queue fairness, crash-recovery & chaos test suite
 * for sim-gate.mjs (isolated via SIM_GATE_DIR + SIM_GATE_MOCK=1).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const GATE_CLI = join(__dirname, 'sim-gate.mjs');
const UDID_A = '11111111-1111-1111-1111-111111111111';
const UDID_B = '22222222-2222-2222-2222-222222222222';

function makeTempEnv(tag) {
  const dir = join(tmpdir(), `sim-gate-test-${tag}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  mkdirSync(dir, { recursive: true });
  return {
    dir,
    env: {
      ...process.env,
      SIM_GATE_DIR: dir,
      SIM_GATE_MOCK: '1',
    },
  };
}

function runGate(args, env, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [GATE_CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`Timeout running sim-gate ${args.join(' ')}`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function test1_fiveConcurrentChats() {
  const { dir, env } = makeTempEnv('t1');
  const logFile = join(dir, 'events.jsonl');
  const workerScript = join(dir, 'worker.mjs');
  writeFileSync(
    workerScript,
    `import { appendFileSync, readFileSync, existsSync } from 'node:fs';
     const [owner, ms] = process.argv.slice(2);
     const mockFile = process.env.SIM_GATE_DIR + '/mock-simulators.json';
     const readBooted = () => existsSync(mockFile) ? JSON.parse(readFileSync(mockFile,'utf8')).length : 0;
     appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ ev: 'enter', owner, udid: process.env.SIM_UDID, booted: readBooted(), ts: Date.now() }) + '\\n');
     await new Promise((r) => setTimeout(r, Number(ms)));
     appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ ev: 'exit', owner, udid: process.env.SIM_UDID, booted: readBooted(), ts: Date.now() }) + '\\n');
    `
  );

  const procs = [];
  for (let i = 1; i <= 5; i++) {
    const udid = i % 2 === 0 ? UDID_B : UDID_A;
    // Slight stagger 35ms so FIFO order is deterministic
    await sleep(35);
    procs.push(
      runGate(
        ['run', '--owner', `Chat-${i}`, '--udid', udid, '--', process.execPath, workerScript, `Chat-${i}`, '220'],
        env,
        { timeoutMs: 30000 }
      )
    );
  }
  const results = await Promise.all(procs);
  for (const r of results) {
    assert.equal(r.code, 0, `Worker failed: ${r.stderr}`);
  }

  const events = readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(events.length, 10, 'Expected 5 enter + 5 exit events');

  let active = 0;
  let maxConcurrent = 0;
  for (const e of events) {
    assert.ok(e.booted <= 1, `Booted simulators exceeded 1: ${e.booted}`);
    assert.equal(e.booted, 1, `Expected exactly 1 booted simulator inside critical section`);
    if (e.ev === 'enter') active += 1;
    if (e.ev === 'exit') active -= 1;
    maxConcurrent = Math.max(maxConcurrent, active);
  }
  assert.equal(maxConcurrent, 1, `Concurrency violated! maxConcurrent=${maxConcurrent}`);

  const st = JSON.parse((await runGate(['status'], env)).stdout);
  assert.equal(st.bootedCount, 0, 'Simulator must auto-shutdown to 0 when queue empties');
  assert.equal(st.activeLease, null, 'Active lease must be null after all finish');
  assert.equal(st.queueLength, 0, 'Queue must be empty');
  rmSync(dir, { recursive: true, force: true });
  return `PASS (5 concurrent chats -> maxConcurrent=1, finalBooted=0)`;
}

async function test2_nonBlockingBusyReceipt() {
  const { dir, env } = makeTempEnv('t2');
  const holder = spawn(
    process.execPath,
    [GATE_CLI, 'run', '--owner', 'Project-Alpha', '--udid', UDID_A, '--', process.execPath, '-e', 'setTimeout(()=>{}, 2500)'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  await sleep(600);

  const probe = await runGate(['acquire', '--owner', 'Project-Beta', '--udid', UDID_B, '--no-wait'], env);
  assert.equal(probe.code, 2, `Expected busy exit code 2, got ${probe.code}`);
  const parsed = JSON.parse(probe.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.status, 'busy');
  assert.equal(parsed.holder.owner, 'Project-Alpha');
  assert.equal(parsed.maxActive, 1);

  holder.kill('SIGTERM');
  await new Promise((r) => holder.once('exit', r));
  await sleep(250);
  const st = JSON.parse((await runGate(['status'], env)).stdout);
  assert.equal(st.bootedCount, 0, 'SIGTERM must trigger clean release & auto-shutdown');
  rmSync(dir, { recursive: true, force: true });
  return `PASS (busy code=2 + holder=Project-Alpha + SIGTERM auto-shutdown)`;
}

async function test3_warmHandoffVsDifferentDeviceShutdown() {
  const { dir, env } = makeTempEnv('t3');
  const p1 = runGate(
    ['run', '--owner', 'Same-1', '--udid', UDID_A, '--', process.execPath, '-e', 'setTimeout(()=>{}, 700)'],
    env
  );
  await sleep(200);
  const p2 = runGate(
    ['run', '--owner', 'Same-2', '--udid', UDID_A, '--', process.execPath, '-e', 'setTimeout(()=>{}, 700)'],
    env
  );
  await sleep(200);
  const p3 = runGate(
    ['run', '--owner', 'Diff-3', '--udid', UDID_B, '--', process.execPath, '-e', 'setTimeout(()=>{}, 300)'],
    env
  );
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.code, 0);
  assert.equal(r2.code, 0);
  assert.equal(r3.code, 0);
  assert.match(r1.stderr, /热移交/, 'Same-1 -> Same-2 should trigger warm handoff');
  assert.match(r2.stderr, /自动关闭/, 'Same-2 -> Diff-3 (different UDID) should auto-shutdown before handoff');
  assert.match(r3.stderr, /自动关闭/, 'Diff-3 (empty queue) should auto-shutdown');

  const st = JSON.parse((await runGate(['status'], env)).stdout);
  assert.equal(st.stats.totalWarmHandoffs, 1);
  assert.ok(st.stats.totalAutoShutdowns >= 2);
  assert.equal(st.bootedCount, 0);
  rmSync(dir, { recursive: true, force: true });
  return `PASS (warmHandoffs=${st.stats.totalWarmHandoffs}, autoShutdowns=${st.stats.totalAutoShutdowns})`;
}

async function test4_crashSigkillDeadlockRecovery() {
  const { dir, env } = makeTempEnv('t4');
  const crasher = spawn(
    process.execPath,
    [GATE_CLI, 'run', '--owner', 'Crash-Chat', '--udid', UDID_A, '--', process.execPath, '-e', 'setTimeout(()=>{}, 30000)'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  await sleep(500);

  const waiterPromise = runGate(
    ['run', '--owner', 'Survivor-Chat', '--udid', UDID_B, '--', process.execPath, '-e', 'setTimeout(()=>{}, 150)'],
    env,
    { timeoutMs: 10000 }
  );
  await sleep(300);

  const killAt = Date.now();
  crasher.kill('SIGKILL');
  const res = await waiterPromise;
  const recoveryMs = Date.now() - killAt;
  assert.equal(res.code, 0, `Waiter failed after SIGKILL: ${res.stderr}`);
  assert.ok(recoveryMs < 4000, `Crash recovery too slow: ${recoveryMs}ms`);

  const st = JSON.parse((await runGate(['status'], env)).stdout);
  assert.ok(st.stats.totalExpiredEvictions >= 1, 'Dead PID lease must be evicted');
  assert.equal(st.bootedCount, 0);
  rmSync(dir, { recursive: true, force: true });
  return `PASS (SIGKILL recovered in ${recoveryMs}ms, evictions=${st.stats.totalExpiredEvictions})`;
}

async function test5_ttlExpirationEviction() {
  const { dir, env } = makeTempEnv('t5');
  // Manually acquire a 5s TTL lease pinned to our own alive PID without sending heartbeats
  const acq = await runGate(['acquire', '--owner', 'Frozen-Chat', '--udid', UDID_A, '--ttl', '5', '--pid', String(process.pid)], env);
  assert.equal(acq.code, 0);

  const start = Date.now();
  const res = await runGate(
    ['run', '--owner', 'Next-Chat', '--udid', UDID_B, '--timeout', '12', '--', process.execPath, '-e', 'setTimeout(()=>{}, 100)'],
    env,
    { timeoutMs: 15000 }
  );
  const elapsed = Date.now() - start;
  assert.equal(res.code, 0, `TTL recovery failed: ${res.stderr}`);
  assert.ok(elapsed >= 4500 && elapsed < 10000, `Unexpected TTL wait time: ${elapsed}ms`);

  const st = JSON.parse((await runGate(['status'], env)).stdout);
  assert.ok(st.stats.totalExpiredEvictions >= 1);
  assert.equal(st.bootedCount, 0);
  rmSync(dir, { recursive: true, force: true });
  return `PASS (TTL expired & handed off in ${elapsed}ms)`;
}

async function test6_rogueMultiBootEnforcer() {
  const { dir, env } = makeTempEnv('t6');
  // Simulate 3 rogue simulators booted outside sim-gate
  writeFileSync(
    join(dir, 'mock-simulators.json'),
    JSON.stringify([
      { udid: UDID_A, name: 'iPhone 18 Pro', booted: true },
      { udid: UDID_B, name: 'iPhone 17 Pro', booted: true },
      { udid: '33333333-3333-3333-3333-333333333333', name: 'iPhone Duo', booted: true },
    ])
  );
  const enf = JSON.parse((await runGate(['enforce', '--keep', UDID_B], env)).stdout);
  assert.equal(enf.bootedCount, 1);
  assert.equal(enf.keptUdid, UDID_B);
  assert.equal(enf.trimmed.length, 2);

  const st = JSON.parse((await runGate(['status'], env)).stdout);
  assert.equal(st.bootedCount, 1);
  assert.equal(st.booted[0].udid, UDID_B);
  assert.equal(st.stats.totalEnforcedTrims, 2);
  rmSync(dir, { recursive: true, force: true });
  return `PASS (3 rogue simulators trimmed to 1, kept=${UDID_B.slice(0, 8)})`;
}

async function test7_tenProcessChaosStress() {
  const { dir, env } = makeTempEnv('t7');
  const logFile = join(dir, 'chaos.jsonl');
  const workerScript = join(dir, 'chaos-worker.mjs');
  writeFileSync(
    workerScript,
    `import { appendFileSync } from 'node:fs';
     const [owner] = process.argv.slice(2);
     appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ ev: 'in', owner }) + '\\n');
     await new Promise((r) => setTimeout(r, 120));
     appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ ev: 'out', owner }) + '\\n');
    `
  );

  // Launch 8 normal runners + 2 short-timeout waiters simultaneously
  const tasks = [];
  for (let i = 1; i <= 8; i++) {
    tasks.push(
      runGate(
        ['run', '--owner', `Stress-${i}`, '--udid', i % 3 === 0 ? UDID_B : UDID_A, '--', process.execPath, workerScript, `Stress-${i}`],
        env,
        { timeoutMs: 30000 }
      )
    );
  }
  const timeoutTasks = [1, 2].map(async (j) => {
    const r = await runGate(
      ['acquire', '--owner', `ShortWait-${j}`, '--udid', UDID_B, '--timeout', '1'],
      env,
      { timeoutMs: 10000 }
    );
    // If ShortWait legitimately won the FIFO race before its 1s timeout expired,
    // release its lease cleanly so the remaining Stress-* runners are not held by parent PID.
    if (r.code === 0) {
      try {
        const parsed = JSON.parse(r.stdout);
        if (parsed?.lease?.leaseId) {
          await runGate(['release', '--lease', parsed.lease.leaseId], env, { timeoutMs: 10000 });
        }
      } catch {}
    }
    return r;
  });

  const [normalRes, shortRes] = await Promise.all([Promise.all(tasks), Promise.all(timeoutTasks)]);
  for (const r of normalRes) assert.equal(r.code, 0, `Stress worker failed: ${r.stderr}`);

  const events = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  let active = 0;
  let maxActive = 0;
  for (const e of events) {
    if (e.ev === 'in') active++;
    if (e.ev === 'out') active--;
    maxActive = Math.max(maxActive, active);
  }
  assert.equal(maxActive, 1, `Chaos stress violated mutex! maxActive=${maxActive}`);
  assert.equal(events.length, 16);

  // Ensure no leftover lock dir & 0 booted simulators
  assert.equal(existsSync(join(dir, 'gate.lock')), false, 'Mutex lock dir leaked!');
  const st = JSON.parse((await runGate(['status'], env)).stdout);
  assert.equal(st.bootedCount, 0);
  assert.equal(st.queueLength, 0);
  assert.equal(st.activeLease, null);
  rmSync(dir, { recursive: true, force: true });
  return `PASS (10-proc chaos stress: maxActive=1, lockClean=true, finalBooted=0, shortWaitHandled=${shortRes.length})`;
}

const tests = [
  ['Test 1: 5-Chat Concurrent Mutex & FIFO', test1_fiveConcurrentChats],
  ['Test 2: Non-Blocking Busy Receipt & SIGTERM Cleanup', test2_nonBlockingBusyReceipt],
  ['Test 3: Warm Handoff vs Cross-Device Auto-Shutdown', test3_warmHandoffVsDifferentDeviceShutdown],
  ['Test 4: SIGKILL Crash Deadlock Recovery', test4_crashSigkillDeadlockRecovery],
  ['Test 5: TTL Expiration Eviction', test5_ttlExpirationEviction],
  ['Test 6: Rogue Multi-Boot Single-Instance Enforcer', test6_rogueMultiBootEnforcer],
  ['Test 7: 10-Process Chaos Stress Test', test7_tenProcessChaosStress],
];

let failed = 0;
for (const [name, fn] of tests) {
  try {
    const summary = await fn();
    console.log(`✅ ${name} — ${summary}`);
  } catch (err) {
    failed += 1;
    console.error(`❌ ${name} — ${err?.stack || err}`);
  }
}

if (failed > 0) {
  console.error(`\nFAILED: ${failed}/${tests.length}`);
  process.exit(1);
}
console.log(`\nALL ${tests.length}/${tests.length} TESTS PASSED`);
