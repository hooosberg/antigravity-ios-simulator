const dot = document.getElementById('status-dot');
const select = document.getElementById('device-select');
const powerBtn = document.getElementById('power-btn');
const reconnectBtn = document.getElementById('reconnect-btn');
const homeBtn = document.getElementById('home-btn');
const lockBtn = document.getElementById('lock-btn');
const rotateBtn = document.getElementById('rotate-btn');
const shotBtn = document.getElementById('shot-btn');
const muteBtn = document.getElementById('mute-btn');
const fpsSelect = document.getElementById('fps-select');
const metrics = document.getElementById('metrics');
const gateBadge = document.getElementById('gate-badge');
const idleShutdownSelect = document.getElementById('idle-shutdown-select');
const shutdownAllBtn = document.getElementById('shutdown-all-btn');
const duoRow = document.getElementById('duo-row');
const duoBadge = document.getElementById('duo-screen-badge');
const duoCloseBtn = document.getElementById('duo-close-btn');
const duoHalfBtn = document.getElementById('duo-half-btn');
const duoOpenBtn = document.getElementById('duo-open-btn');
const duoSlider = document.getElementById('duo-hinge-slider');
const duoAngleLabel = document.getElementById('duo-angle-label');
const emptyState = document.getElementById('empty-state');
const emptySub = document.getElementById('empty-sub');
const screenWrap = document.getElementById('screen-wrap');
const screen = document.getElementById('screen');
const screenCtx = screen.getContext('2d');
const toastEl = document.getElementById('toast');

const CLIENT_UI_VERSION = '2026-12-04-m1-gate-v7';
const FPS_STORAGE_KEY = 'ios_sim_max_fps';
const VALID_MAX_FPS = [15, 20, 30, 60];
const M1_MAX_EDGE = 640;
let maxFps = 20;
let lastGateState = null;
let pendingForceTakeoverUdid = '';
try {
  const saved = Number(localStorage.getItem(FPS_STORAGE_KEY));
  if (VALID_MAX_FPS.includes(saved)) maxFps = saved;
} catch {}
if (fpsSelect) fpsSelect.value = String(maxFps);

let lastDevicesSig = '';
let bootedUdid = '';
let pointerDown = false;
let toastTimer = null;
let audioMuted = false;
let powerBusy = false;
let deviceOrientation = 'portrait';
let isFoldable = false;
let activeScreen = 'main';
let displayRotation = 'rot0';
let nativePixelWidth = 0;
let nativePixelHeight = 0;
let hingeAngle = null;
let hingeBusy = false;
let sliderDragging = false;
let lastBitmap = null;
let rotateBusy = false;
let lastFrameSeq = 0;
let lastDrawAt = 0;
let latestMetricsDims = '';
const renderedFrameTimes = [];
let lastMetricsPaintAt = 0;

function getDisplayFps(now = performance.now()) {
  const cutoff = now - 1000;
  while (renderedFrameTimes.length > 0 && renderedFrameTimes[0] < cutoff) {
    renderedFrameTimes.shift();
  }
  return renderedFrameTimes.length;
}

function updateMetricsText(now = performance.now()) {
  if (!bootedUdid) {
    metrics.textContent = '未启动';
    return;
  }
  const fps = getDisplayFps(now);
  const parts = [];
  if (isFoldable) {
    parts.push(activeScreen === 'inner' ? '内屏' : '外屏');
  }
  if (latestMetricsDims) parts.push(latestMetricsDims);
  if (fps > 0) parts.push(`${fps}fps`);
  metrics.textContent = parts.join(' · ');
}

function isLandscapeRotation() {
  if (isFoldable) {
    return displayRotation === 'rot90' || displayRotation === 'rot270';
  }
  return deviceOrientation === 'landscapeLeft' || deviceOrientation === 'landscapeRight';
}

function updateRotateButton() {
  const landscape = isLandscapeRotation();
  rotateBtn.textContent = '旋转';
  rotateBtn.className = landscape ? 'btn active' : 'btn';
  rotateBtn.title = landscape ? '当前横屏，点击切回竖屏' : '当前竖屏，点击切换横屏';
  rotateBtn.disabled = !bootedUdid || rotateBusy || hingeBusy;
}

function updateDuoControls() {
  if (!duoRow) return;
  if (!bootedUdid || !isFoldable) {
    duoRow.classList.add('hidden');
    return;
  }
  duoRow.classList.remove('hidden');

  const isInner = activeScreen === 'inner';
  duoBadge.textContent = isInner ? '内屏' : '外屏';
  duoBadge.className = isInner ? 'duo-badge inner' : 'duo-badge';

  const deg = Number.isFinite(hingeAngle) ? Math.round(hingeAngle) : (isInner ? 180 : 0);
  if (!sliderDragging) {
    duoSlider.value = String(deg);
    duoAngleLabel.textContent = `${deg}°`;
  }

  duoCloseBtn.className = deg <= 30 ? 'btn active' : 'btn';
  duoHalfBtn.className = deg > 30 && deg < 150 ? 'btn active' : 'btn';
  duoOpenBtn.className = deg >= 150 ? 'btn active' : 'btn';

  const disabled = hingeBusy || powerBusy;
  duoCloseBtn.disabled = disabled;
  duoHalfBtn.disabled = disabled;
  duoOpenBtn.disabled = disabled;
  duoSlider.disabled = disabled;
}

function fitScreenCanvas() {
  if (!screen.width || !screen.height) return;
  const availW = screenWrap.clientWidth;
  const availH = screenWrap.clientHeight;
  if (!availW || !availH) return;
  const scale = Math.min(availW / screen.width, availH / screen.height);
  const dispW = Math.max(1, Math.floor(screen.width * scale));
  const dispH = Math.max(1, Math.floor(screen.height * scale));
  screen.style.width = `${dispW}px`;
  screen.style.height = `${dispH}px`;
  const cornerRatio = isFoldable && activeScreen === 'inner' ? 0.045 : 0.095;
  screen.style.borderRadius = `${Math.max(8, Math.min(26, Math.round(Math.min(dispW, dispH) * cornerRatio)))}px`;
}

if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => fitScreenCanvas()).observe(screenWrap);
}
window.addEventListener('resize', fitScreenCanvas);

function activeCanvasTransformMode(bw, bh) {
  if (isFoldable) {
    const alreadyTransformed = nativePixelWidth > 0 && nativePixelHeight > 0 && (bw !== nativePixelWidth || bh !== nativePixelHeight);
    if (alreadyTransformed) return 'rot0';
    return displayRotation || 'rot0';
  }
  const alreadyLandscape = bw > bh;
  if (!alreadyLandscape && deviceOrientation === 'landscapeLeft') return 'rot270';
  if (!alreadyLandscape && deviceOrientation === 'landscapeRight') return 'rot90';
  if (deviceOrientation === 'portraitUpsideDown') return 'rot180';
  return 'rot0';
}

function renderBitmap(bmp) {
  if (!bmp || !screenCtx) return;
  const bw = bmp.width;
  const bh = bmp.height;
  const mode = activeCanvasTransformMode(bw, bh);

  let targetW = bw;
  let targetH = bh;
  if (mode === 'rot90' || mode === 'rot270') {
    targetW = bh;
    targetH = bw;
  }

  if (screen.width !== targetW || screen.height !== targetH) {
    screen.width = targetW;
    screen.height = targetH;
  }
  screen.style.aspectRatio = `${targetW} / ${targetH}`;

  if (mode === 'rot270') {
    screenCtx.save();
    screenCtx.translate(0, targetH);
    screenCtx.rotate(-Math.PI / 2);
    screenCtx.drawImage(bmp, 0, 0);
    screenCtx.restore();
  } else if (mode === 'rot90') {
    screenCtx.save();
    screenCtx.translate(targetW, 0);
    screenCtx.rotate(Math.PI / 2);
    screenCtx.drawImage(bmp, 0, 0);
    screenCtx.restore();
  } else if (mode === 'rot180') {
    screenCtx.save();
    screenCtx.translate(targetW, targetH);
    screenCtx.rotate(Math.PI);
    screenCtx.drawImage(bmp, 0, 0);
    screenCtx.restore();
  } else {
    screenCtx.drawImage(bmp, 0, 0);
  }
  fitScreenCanvas();
}

function updatePowerButton() {
  if (!bootedUdid) {
    powerBtn.textContent = '启动';
    powerBtn.className = 'btn primary';
    powerBtn.title = '启动所选模拟器';
  } else if (select.value && select.value !== bootedUdid) {
    powerBtn.textContent = '切换';
    powerBtn.className = 'btn primary';
    powerBtn.title = '切换到所选模拟器';
  } else {
    powerBtn.textContent = '关闭';
    powerBtn.className = 'btn danger';
    powerBtn.title = '关闭当前模拟器';
  }
}

function updateMuteButton() {
  if (audioMuted) {
    muteBtn.textContent = '开声';
    muteBtn.className = 'btn muted';
    muteBtn.title = '点击恢复模拟器声音';
  } else {
    muteBtn.textContent = '静音';
    muteBtn.className = 'btn';
    muteBtn.title = '静音模拟器（不影响 Mac 声音）';
  }
  muteBtn.disabled = !bootedUdid && !audioMuted;
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2600);
}

async function postJson(path, body) {
  const res = await window.sidecar.fetch(path, {
    method: 'POST',
    body: JSON.stringify(body || {}),
  });
  return res.json();
}

function updateDeviceOptions(devices, activeUdid) {
  const sig = devices.map((d) => `${d.udid}:${d.booted ? 1 : 0}:${d.isFoldable ? 1 : 0}`).join('|');
  if (sig === lastDevicesSig) return;
  lastDevicesSig = sig;
  const prevSelection = select.value;
  select.innerHTML = '';
  for (const dev of devices) {
    const opt = document.createElement('option');
    opt.value = dev.udid;
    const prefix = `${dev.booted ? '● ' : ''}${dev.isFoldable ? '⊞ ' : ''}`;
    opt.textContent = `${prefix}${dev.name} (${dev.runtime})`;
    select.appendChild(opt);
  }
  if (activeUdid && devices.some((d) => d.udid === activeUdid)) {
    select.value = activeUdid;
  } else if (prevSelection && devices.some((d) => d.udid === prevSelection)) {
    select.value = prevSelection;
  }
}

async function pollStatus() {
  try {
    const res = await fetch('/api/status?t=' + Date.now());
    const data = await res.json();
    if (data.uiVersion && data.uiVersion !== CLIENT_UI_VERSION) {
      window.location.reload();
      return;
    }
    const prevBootedUdid = bootedUdid;
    const prevScreen = activeScreen;
    bootedUdid = data.booted ? data.udid : '';
    audioMuted = Boolean(data.muted);
    isFoldable = Boolean(data.isFoldable);
    activeScreen = data.activeScreen || 'main';
    nativePixelWidth = Number(data.nativePixelWidth) || 0;
    nativePixelHeight = Number(data.nativePixelHeight) || 0;
    if (data.hingeAngle !== null && data.hingeAngle !== undefined && Number.isFinite(Number(data.hingeAngle))) {
      hingeAngle = Number(data.hingeAngle);
    } else if (!isFoldable) {
      hingeAngle = null;
    }

    updateDeviceOptions(data.devices || [], bootedUdid);
    updateGateBanner(data.gate || null, Number(data.bootedCount) || (data.booted ? 1 : 0));

    if (data.booted) {
      if (prevBootedUdid !== bootedUdid || prevScreen !== activeScreen) {
        lastFrameSeq = 0;
        lastDrawAt = 0;
      }
      dot.className = 'dot online';
      const nextOri = data.orientation || 'portrait';
      const nextRot = data.displayRotation || 'rot0';
      if (!rotateBusy && (nextOri !== deviceOrientation || nextRot !== displayRotation)) {
        deviceOrientation = nextOri;
        displayRotation = nextRot;
        if (lastBitmap) renderBitmap(lastBitmap);
      } else {
        deviceOrientation = nextOri;
        displayRotation = nextRot;
      }

      let dims = data.deviceName;
      const pxW = Number(data.pixelWidth) || nativePixelWidth;
      const pxH = Number(data.pixelHeight) || nativePixelHeight;
      if (pxW && pxH) {
        const swap = isLandscapeRotation() && pxW < pxH;
        const w = swap ? pxH : pxW;
        const h = swap ? pxW : pxH;
        dims = `${w}×${h}`;
      }
      latestMetricsDims = dims;
      updateMetricsText();
    } else {
      dot.className = 'dot offline';
      if (lastBitmap) {
        lastBitmap.close();
        lastBitmap = null;
      }
      lastFrameSeq = 0;
      lastDrawAt = 0;
      renderedFrameTimes.length = 0;
      latestMetricsDims = '';
      deviceOrientation = 'portrait';
      displayRotation = 'rot0';
      activeScreen = 'main';
      isFoldable = false;
      hingeAngle = null;
      metrics.textContent = '未启动';
      screenWrap.classList.add('hidden');
      emptyState.classList.remove('hidden');
      emptySub.textContent = '点击左上角“启动”开启 iPhone / iPhone Duo 模拟器，即可在这里边开发边点击测试。';
    }
    if (!powerBusy) {
      updatePowerButton();
    }
    updateRotateButton();
    updateMuteButton();
    updateDuoControls();
  } catch {
    metrics.textContent = '重连中…';
  }
}

async function pullFrameLoop() {
  while (true) {
    if (!document.hidden && bootedUdid) {
      const minInterval = Math.floor(1000 / maxFps);
      const sinceDraw = performance.now() - lastDrawAt;
      if (lastDrawAt > 0 && sinceDraw < minInterval) {
        await new Promise((r) => setTimeout(r, minInterval - sinceDraw));
      }
      try {
        const res = await fetch(`/api/frame?since=${lastFrameSeq}&t=${Date.now()}`, { cache: 'no-store' });
        if (res.status === 200) {
          const seq = Number(res.headers.get('X-Frame-Seq')) || 0;
          const blob = await res.blob();
          const bmp = await createImageBitmap(blob);
          const prev = lastBitmap;
          lastBitmap = bmp;
          emptyState.classList.add('hidden');
          screenWrap.classList.remove('hidden');
          renderBitmap(bmp);
          if (prev) prev.close();
          const now = performance.now();
          lastDrawAt = now;
          if (seq > 0) lastFrameSeq = seq;
          renderedFrameTimes.push(now);
          if (now - lastMetricsPaintAt >= 250) {
            lastMetricsPaintAt = now;
            updateMetricsText(now);
          }
        } else if (res.status === 204) {
          updateMetricsText(performance.now());
        }
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    } else {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

function normalizedPoint(ev) {
  const rect = screen.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const u = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
  const v = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
  if (isFoldable) {
    if (displayRotation === 'rot90') return { x: v, y: 1 - u };
    if (displayRotation === 'rot180') return { x: 1 - u, y: 1 - v };
    if (displayRotation === 'rot270') return { x: 1 - v, y: u };
    return { x: u, y: v };
  }
  if (deviceOrientation === 'landscapeLeft') {
    return { x: 1 - v, y: u };
  }
  if (deviceOrientation === 'landscapeRight') {
    return { x: v, y: 1 - u };
  }
  if (deviceOrientation === 'portraitUpsideDown') {
    return { x: 1 - u, y: 1 - v };
  }
  return { x: u, y: v };
}

let lastMoveSentAt = 0;
let pendingMovePt = null;
let moveFlushTimer = null;

function flushPendingMove() {
  moveFlushTimer = null;
  if (!pointerDown || !bootedUdid || !pendingMovePt) {
    pendingMovePt = null;
    return;
  }
  const pt = pendingMovePt;
  pendingMovePt = null;
  lastMoveSentAt = performance.now();
  postJson('/api/input', { type: 'touch', phase: 'move', ...pt }).catch(() => {});
}

screen.addEventListener('pointerdown', (ev) => {
  if (!bootedUdid) return;
  ev.preventDefault();
  screen.setPointerCapture(ev.pointerId);
  pointerDown = true;
  pendingMovePt = null;
  clearTimeout(moveFlushTimer);
  moveFlushTimer = null;
  lastMoveSentAt = performance.now();
  const pt = normalizedPoint(ev);
  if (pt) postJson('/api/input', { type: 'touch', phase: 'down', ...pt }).catch(() => {});
});

screen.addEventListener('pointermove', (ev) => {
  if (!pointerDown || !bootedUdid) return;
  const pt = normalizedPoint(ev);
  if (!pt) return;
  const now = performance.now();
  const elapsed = now - lastMoveSentAt;
  if (elapsed >= 16) {
    clearTimeout(moveFlushTimer);
    moveFlushTimer = null;
    pendingMovePt = null;
    lastMoveSentAt = now;
    postJson('/api/input', { type: 'touch', phase: 'move', ...pt }).catch(() => {});
  } else {
    pendingMovePt = pt;
    if (!moveFlushTimer) {
      moveFlushTimer = setTimeout(flushPendingMove, 16 - elapsed);
    }
  }
});

function endTouch(ev) {
  if (!pointerDown) return;
  pointerDown = false;
  clearTimeout(moveFlushTimer);
  moveFlushTimer = null;
  pendingMovePt = null;
  const pt = normalizedPoint(ev) || { x: 0.5, y: 0.5 };
  postJson('/api/input', { type: 'touch', phase: 'up', ...pt }).catch(() => {});
}

screen.addEventListener('pointerup', endTouch);
screen.addEventListener('pointercancel', endTouch);

select.addEventListener('change', () => {
  if (!powerBusy) {
    updatePowerButton();
  }
});

function formatCountdown(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m > 0 ? `${m}:${String(r).padStart(2, '0')}` : `${r}s`;
}

function updateGateBanner(gate, bootedCount) {
  lastGateState = gate;
  if (!gateBadge) return;
  if (idleShutdownSelect && gate && gate.autoShutdownIdleMs !== undefined) {
    const val = String(gate.autoShutdownIdleMs);
    if (Array.from(idleShutdownSelect.options).some((o) => o.value === val)) {
      idleShutdownSelect.value = val;
    }
  }
  if (shutdownAllBtn) {
    shutdownAllBtn.disabled = powerBusy || (bootedCount === 0 && !gate?.activeLease);
  }
  if (bootedCount > 1) {
    gateBadge.className = 'gate-badge warn';
    gateBadge.textContent = `⚠️ 检测到 ${bootedCount} 台运行，单机守卫自动收敛中…`;
    return;
  }
  const holder = gate?.activeLease || null;
  const qLen = Number(gate?.queueLength) || 0;
  if (holder && !gate.sidecarOwned) {
    gateBadge.className = qLen > 0 ? 'gate-badge warn' : 'gate-badge busy';
    gateBadge.textContent = `🚦 占用: ${holder.owner}${qLen > 0 ? ` · 排队 ${qLen}` : ''} · 剩余 ${formatCountdown(holder.expiresInSec)}`;
    return;
  }
  if (bootedCount > 0) {
    const rem = gate?.autoShutdownRemainingSec;
    gateBadge.className = 'gate-badge busy';
    if (rem !== null && rem !== undefined) {
      gateBadge.textContent = `● 单机运行中 · 空闲 ${formatCountdown(rem)} 后自动关机`;
    } else {
      gateBadge.textContent = `● 单机运行中${qLen > 0 ? ` · 排队 ${qLen}` : ''}`;
    }
    return;
  }
  gateBadge.className = 'gate-badge idle';
  if (gate?.lastAutoShutdownReason && gate.lastAutoShutdownAt && Date.now() - gate.lastAutoShutdownAt < 30000) {
    gateBadge.textContent = `🟢 空闲 · ${gate.lastAutoShutdownReason}`;
  } else {
    gateBadge.textContent = '🟢 单机限1 · 空闲（0 内存占用）';
  }
}

powerBtn.addEventListener('click', async () => {
  const isShutdown = Boolean(bootedUdid && select.value === bootedUdid);
  const udid = select.value;
  if (!isShutdown && !udid) return;

  const force = !isShutdown && pendingForceTakeoverUdid === udid;
  pendingForceTakeoverUdid = '';

  powerBusy = true;
  powerBtn.disabled = true;
  const isSwitch = !isShutdown && Boolean(bootedUdid && udid !== bootedUdid);
  showToast(isShutdown ? '正在关闭全部模拟器释放内存…' : force ? '正在强制接管并切换模拟器…' : isSwitch ? '正在单机切换模拟器…' : '正在启动模拟器…');
  try {
    if (isShutdown) {
      const res = await postJson('/api/device/shutdown');
      if (res.ok) {
        showToast('模拟器已关闭，内存已释放');
        await pollStatus();
      } else {
        showToast('关闭失败: ' + (res.error || '未知错误'));
      }
    } else {
      const res = await postJson('/api/device/boot', { udid, force });
      if (res.ok) {
        showToast(isSwitch ? '已切换模拟器（旧机已自动关闭）' : '模拟器已启动');
        await pollStatus();
      } else if (res.busy) {
        pendingForceTakeoverUdid = udid;
        showToast(`${res.error || '其他任务占用中'}（再次点击按钮可强制接管）`);
      } else {
        showToast((isSwitch ? '切换' : '启动') + '失败: ' + (res.error || '未知错误'));
      }
    }
  } catch (err) {
    showToast((isShutdown ? '关闭' : isSwitch ? '切换' : '启动') + '异常: ' + err.message);
  } finally {
    powerBusy = false;
    powerBtn.disabled = false;
    updatePowerButton();
    updateDuoControls();
  }
});

async function applyHinge(payload, label) {
  if (!bootedUdid || !isFoldable || hingeBusy) return;
  hingeBusy = true;
  updateDuoControls();
  updateRotateButton();
  showToast(`正在切换至 ${label}…`);
  try {
    const res = await postJson('/api/device/hinge', payload);
    if (res.ok) {
      activeScreen = res.activeScreen || activeScreen;
      displayRotation = res.displayRotation || displayRotation;
      if (Number.isFinite(Number(res.hingeAngle))) {
        hingeAngle = Number(res.hingeAngle);
      }
      lastFrameSeq = 0;
      lastDrawAt = 0;
      await pollStatus();
      showToast(`已切换：${activeScreen === 'inner' ? '内屏' : '外屏'} (${Math.round(hingeAngle ?? 0)}°)`);
    } else {
      showToast('姿态切换失败: ' + (res.error || '未知错误'));
    }
  } catch (err) {
    showToast('姿态切换异常: ' + err.message);
  } finally {
    hingeBusy = false;
    updateDuoControls();
    updateRotateButton();
  }
}

if (duoCloseBtn) duoCloseBtn.addEventListener('click', () => applyHinge({ posture: 'closed', degrees: 0 }, '合盖外屏 (0°)'));
if (duoHalfBtn) duoHalfBtn.addEventListener('click', () => applyHinge({ posture: 'half', degrees: 90 }, '半折态 (90°)'));
if (duoOpenBtn) duoOpenBtn.addEventListener('click', () => applyHinge({ posture: 'open', degrees: 180 }, '展开内屏 (180°)'));
if (duoSlider) {
  duoSlider.addEventListener('input', () => {
    sliderDragging = true;
    duoAngleLabel.textContent = `${duoSlider.value}°`;
  });
  duoSlider.addEventListener('change', () => {
    sliderDragging = false;
    const deg = Number(duoSlider.value);
    applyHinge({ degrees: deg }, `铰链 ${deg}°`);
  });
}

homeBtn.addEventListener('click', () => postJson('/api/input', { type: 'button-tap', name: 'home' }));
lockBtn.addEventListener('click', () => postJson('/api/input', { type: 'button-tap', name: 'lock' }));
rotateBtn.addEventListener('click', async () => {
  if (!bootedUdid || rotateBusy || hingeBusy) return;
  rotateBusy = true;
  updateRotateButton();
  try {
    const res = await postJson('/api/device/rotate');
    if (res.ok) {
      deviceOrientation = res.orientation || deviceOrientation;
      displayRotation = res.displayRotation || displayRotation;
      if (lastBitmap) renderBitmap(lastBitmap);
      showToast(isLandscapeRotation() ? '已切换为横屏' : '已切换为竖屏');
    } else {
      showToast('旋转失败: ' + (res.error || '未知错误'));
    }
  } catch (err) {
    showToast('旋转异常: ' + err.message);
  } finally {
    rotateBusy = false;
    updateRotateButton();
  }
});
reconnectBtn.addEventListener('click', async () => {
  reconnectBtn.disabled = true;
  showToast('正在重连画面与触控…');
  try {
    const res = await postJson('/api/device/restart');
    lastFrameSeq = 0;
    lastDrawAt = 0;
    showToast(res.ok ? '画面与触控已重连' : '重连失败: ' + (res.error || '未知错误'));
    await pollStatus();
  } catch (err) {
    showToast('重连异常: ' + err.message);
  } finally {
    reconnectBtn.disabled = false;
  }
});
shotBtn.addEventListener('click', async () => {
  const res = await postJson('/api/screenshot');
  showToast(res.ok ? `已存桌面: ${res.path.split('/').pop()}` : `截图失败: ${res.error}`);
});
function syncViewerConfig() {
  postJson('/api/viewer/config', { maxFps, maxEdge: M1_MAX_EDGE }).catch(() => {});
}

if (idleShutdownSelect) {
  idleShutdownSelect.addEventListener('change', async () => {
    const ms = Number(idleShutdownSelect.value);
    try {
      const res = await postJson('/api/gate/config', { autoShutdownIdleMs: ms });
      if (res.ok) {
        showToast(ms === 0 ? '已关闭自动关机（请记得手动关闭）' : `空闲 ${Math.round(ms / 60000)} 分钟无操作将自动关闭模拟器`);
        await pollStatus();
      }
    } catch {}
  });
}

if (shutdownAllBtn) {
  shutdownAllBtn.addEventListener('click', async () => {
    shutdownAllBtn.disabled = true;
    showToast('正在关闭全部模拟器并清空排队锁…');
    try {
      const res = await postJson('/api/gate/shutdown-all');
      showToast(res.ok ? `已关闭 ${res.shutdownCount || 0} 台模拟器并释放锁` : '全关失败');
      await pollStatus();
    } catch (err) {
      showToast('全关异常: ' + err.message);
    } finally {
      shutdownAllBtn.disabled = false;
    }
  });
}

if (fpsSelect) {
  fpsSelect.addEventListener('change', () => {
    const val = Number(fpsSelect.value);
    if (!VALID_MAX_FPS.includes(val)) return;
    maxFps = val;
    try { localStorage.setItem(FPS_STORAGE_KEY, String(maxFps)); } catch {}
    syncViewerConfig();
    showToast(`最高帧率已设为 ${maxFps}fps（源头限流）`);
  });
}
muteBtn.addEventListener('click', async () => {
  const targetMute = !audioMuted;
  muteBtn.disabled = true;
  try {
    const res = await postJson('/api/audio/mute', { muted: targetMute });
    audioMuted = Boolean(res.muted);
    if (res.ok) {
      showToast(audioMuted ? '模拟器已静音（不影响 Mac 声音）' : '已恢复模拟器声音');
    } else {
      showToast('静音切换失败: ' + (res.error || '请确认系统音频权限'));
    }
  } catch (err) {
    showToast('静音切换异常: ' + err.message);
  } finally {
    updateMuteButton();
  }
});

let statusPollTimer = null;
let statusPollInFlight = false;

function scheduleNextStatusPoll() {
  clearTimeout(statusPollTimer);
  if (document.hidden) return;
  const delay = bootedUdid ? 4000 : 6500;
  statusPollTimer = setTimeout(runStatusPollCycle, delay);
}

async function runStatusPollCycle() {
  if (document.hidden || statusPollInFlight) return;
  statusPollInFlight = true;
  try {
    await pollStatus();
  } finally {
    statusPollInFlight = false;
    scheduleNextStatusPoll();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearTimeout(statusPollTimer);
    statusPollTimer = null;
    postJson('/api/viewer/sleep', {}).catch(() => {});
  } else {
    syncViewerConfig();
    runStatusPollCycle();
  }
});

window.addEventListener('pagehide', () => {
  postJson('/api/viewer/sleep', {}).catch(() => {});
});

updatePowerButton();
updateRotateButton();
updateMuteButton();
updateDuoControls();
syncViewerConfig();
runStatusPollCycle();
pullFrameLoop();
