import { config } from './config.js';
import { fetchRecentRuns, sendRunResult } from './api.js';

const STORAGE_KEYS = {
  lastRunResult: 'lastRunResult',
  pendingRunResult: 'pendingRunResult',
  runCheckpoint: 'runCheckpoint',
};

const STEP_MB = 10;
const STEP_INTERVAL_MS = 100;
const TIMER_INTERVAL_MS = 150;
const CHECKPOINT_INTERVAL_MS = 2500;
const MAX_DURATION_MS = 15 * 60 * 1000;
const MAX_ESTIMATED_MB = 2048;
const MAX_ERRORS_IN_ROW = 3;
const TEXTURE_PROBE_EVERY_STEPS = 16;
const PAGE_SIZE_BYTES = 4096;
const LCG_A = 1664525;
const LCG_C = 1013904223;

const CHUNK_WIDTH = 2048;
const CHUNK_HEIGHT = 1280;
const CHUNK_BYTES = CHUNK_WIDTH * CHUNK_HEIGHT * 4;
const CHUNK_MB_ESTIMATE = CHUNK_BYTES / (1024 * 1024);
const RENDER_TILE_SIZE = 22;
const RENDER_TILE_GAP = 3;

const elements = {
  startBtn: document.getElementById('startBtn'),
  stopBtn: document.getElementById('stopBtn'),
  resetBtn: document.getElementById('resetBtn'),
  refreshSummaryBtn: document.getElementById('refreshSummaryBtn'),
  recentRows: document.getElementById('recentRows'),
  glCanvas: document.getElementById('glCanvas'),
  eventLog: document.getElementById('eventLog'),
  statusValue: document.getElementById('statusValue'),
  timerValue: document.getElementById('timerValue'),
  loadValue: document.getElementById('loadValue'),
  contextValue: document.getElementById('contextValue'),
};

const state = {
  running: false,
  finishing: false,
  status: 'idle',
  startTime: 0,
  elapsedMs: 0,
  allocatedMb: 0,
  contextState: 'active',
  timerId: null,
  stepId: null,
  checkpointId: null,
  runId: null,
  stepCount: 0,
  glErrorStreak: 0,
  gl: null,
  workFramebuffer: null,
  program: null,
  quadBuffer: null,
  locPosition: null,
  locResolution: null,
  locRect: null,
  locTexture: null,
  renderId: null,
  resources: [],
  uploadBuffer: null,
  uploadView32: null,
  readbackPixel: null,
  glInfo: {
    vendor: 'unknown',
    renderer: 'unknown',
  },
  samples: [],
};

elements.startBtn?.addEventListener('click', startTest);
elements.stopBtn?.addEventListener('click', stopTest);
elements.resetBtn?.addEventListener('click', resetLocal);
elements.refreshSummaryBtn?.addEventListener('click', refreshSummary);
window.addEventListener('beforeunload', onBeforeUnload);

init();

async function init() {
  appendLog(`Режим API: ${config.useMockApi ? 'mock' : 'apps-script'}`);
  appendLog(`Режим теста: webgl2_safe_step_${STEP_MB}mb`);
  renderState();
  await flushUnsavedData();
  await refreshSummary();
}

function startTest() {
  if (state.running || state.finishing) {
    return;
  }

  resetRunState();

  const initResult = initWebGL();
  if (!initResult.ok) {
    appendLog(`WebGL2 init error: ${initResult.error}`);
    finishRun('error', false, null, `WebGL2 init error: ${initResult.error}`);
    return;
  }

  state.running = true;
  state.status = 'running';
  state.startTime = Date.now();
  state.runId = generateRunId();

  appendLog('Запуск теста');
  appendLog(`GPU: ${state.glInfo.vendor} / ${state.glInfo.renderer}`);

  state.timerId = window.setInterval(() => {
    state.elapsedMs = Date.now() - state.startTime;
    renderState();
  }, TIMER_INTERVAL_MS);

  state.stepId = window.setInterval(() => {
    runAllocationStep();
  }, STEP_INTERVAL_MS);

  state.checkpointId = window.setInterval(() => {
    saveRunCheckpoint();
  }, CHECKPOINT_INTERVAL_MS);

  startRenderLoop();
  saveRunCheckpoint();
  renderState();
}

function stopTest() {
  if (!state.running || state.finishing) {
    return;
  }

  finishRun('stopped_manual', false, null, 'Stopped by user');
}

function resetLocal() {
  window.localStorage.removeItem(STORAGE_KEYS.lastRunResult);
  window.localStorage.removeItem(STORAGE_KEYS.pendingRunResult);
  window.localStorage.removeItem(STORAGE_KEYS.runCheckpoint);
  appendLog('Локальные данные очищены');
}

function resetRunState() {
  state.running = false;
  state.finishing = false;
  state.status = 'idle';
  state.startTime = 0;
  state.elapsedMs = 0;
  state.allocatedMb = 0;
  state.contextState = 'active';
  state.stepCount = 0;
  state.glErrorStreak = 0;
  state.runId = null;
  state.samples = [];
  state.resources = [];
  state.gl = null;
  state.workFramebuffer = null;
  state.program = null;
  state.quadBuffer = null;
  state.locPosition = null;
  state.locResolution = null;
  state.locRect = null;
  state.locTexture = null;
  state.renderId = null;
  state.glInfo = { vendor: 'unknown', renderer: 'unknown' };
  state.uploadBuffer = null;
  state.uploadView32 = null;
  state.readbackPixel = null;
  clearTimers();
}

function initWebGL() {
  if (!elements.glCanvas) {
    return { ok: false, error: 'Canvas not found' };
  }

  const gl = elements.glCanvas.getContext('webgl2', {
    antialias: false,
    alpha: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
  });

  if (!gl) {
    return { ok: false, error: 'WebGL2 not available' };
  }

  elements.glCanvas.addEventListener('webglcontextlost', onContextLost, false);
  elements.glCanvas.addEventListener('webglcontextrestored', onContextRestored, false);

  state.gl = gl;
  state.contextState = 'active';

  const workFramebuffer = gl.createFramebuffer();
  if (!workFramebuffer) {
    return { ok: false, error: 'Framebuffer init failed' };
  }
  state.workFramebuffer = workFramebuffer;

  const pipeline = initRenderPipeline(gl);
  if (!pipeline.ok) {
    return { ok: false, error: pipeline.error };
  }

  const info = getGlInfo(gl);
  state.glInfo.vendor = info.vendor;
  state.glInfo.renderer = info.renderer;

  return { ok: true };
}

function runAllocationStep() {
  if (!state.running || state.finishing || !state.gl) {
    return;
  }

  state.elapsedMs = Date.now() - state.startTime;

  if (state.elapsedMs >= MAX_DURATION_MS) {
    finishRun('safety_stop', false, null, 'Max duration reached');
    return;
  }

  if (state.allocatedMb >= MAX_ESTIMATED_MB) {
    finishRun('safety_stop', false, null, 'Max estimated allocation reached (2GB)');
    return;
  }

  const { ok, errorCode, errorMessage } = allocateChunk(state.gl);
  state.stepCount += 1;

  if (!ok) {
    if (errorMessage) {
      finishRun('error', false, null, errorMessage);
      return;
    }

    state.glErrorStreak += 1;

    if (errorCode === state.gl.OUT_OF_MEMORY) {
      finishRun('safety_stop', false, null, 'WebGL OUT_OF_MEMORY');
      return;
    }

    if (state.glErrorStreak >= MAX_ERRORS_IN_ROW) {
      finishRun('error', false, null, `Repeated WebGL errors: ${errorCode}`);
      return;
    }
  } else {
    state.glErrorStreak = 0;
    state.allocatedMb += CHUNK_MB_ESTIMATE;
    collectSample();
  }

  renderState();
}

function allocateChunk(gl) {
  const texture = gl.createTexture();
  if (!texture) {
    return { ok: false, errorCode: -1 };
  }
  const chunkIndex = state.resources.length + 1;
  if (!state.workFramebuffer) {
    try {
      gl.deleteTexture(texture);
    } catch {
      // no-op
    }
    return { ok: false, errorCode: -1 };
  }

  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA8,
    CHUNK_WIDTH,
    CHUNK_HEIGHT,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    prepareChunkUploadData(chunkIndex)
  );

  gl.bindFramebuffer(gl.FRAMEBUFFER, state.workFramebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);

  const framebufferStatus = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  if (framebufferStatus !== gl.FRAMEBUFFER_COMPLETE) {
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteTexture(texture);
    } catch {
      // no-op
    }
    return { ok: false, errorCode: framebufferStatus };
  }

  const shouldProbe = chunkIndex % TEXTURE_PROBE_EVERY_STEPS === 0;
  if (shouldProbe) {
    const expected = [
      state.uploadBuffer?.[0] ?? 0,
      state.uploadBuffer?.[1] ?? 0,
      state.uploadBuffer?.[2] ?? 0,
      255,
    ];
    const probeOk = probeTexturePixel(gl, texture, expected);
    if (!probeOk) {
      try {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteTexture(texture);
      } catch {
        // no-op
      }
      return { ok: false, errorCode: -2, errorMessage: 'Texture probe mismatch after upload' };
    }
  }
  gl.finish();

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, null);

  const err = gl.getError();
  if (err !== gl.NO_ERROR) {
    try {
      gl.deleteTexture(texture);
    } catch {
      // no-op
    }
    return { ok: false, errorCode: err };
  }

  state.resources.push({ texture });
  return { ok: true, errorCode: gl.NO_ERROR };
}

function prepareChunkUploadData(chunkIndex) {
  if (!state.uploadBuffer || !state.uploadView32) {
    state.uploadBuffer = new Uint8Array(CHUNK_BYTES);
    state.uploadView32 = new Uint32Array(state.uploadBuffer.buffer);

    let s = 0x12345678;
    for (let i = 0; i < state.uploadView32.length; i += 1) {
      s = nextLcg(s);
      state.uploadView32[i] = (s & 0x00ffffff) | 0xff000000;
    }
  }

  // Touch each 4KB page with chunk-specific values to avoid cross-resource dedupe tricks.
  const wordsPerPage = Math.max(1, PAGE_SIZE_BYTES / 4);
  let seed = (chunkIndex ^ 0x9e3779b9) >>> 0;
  for (let i = 0; i < state.uploadView32.length; i += wordsPerPage) {
    seed = nextLcg(seed);
    state.uploadView32[i] = (seed & 0x00ffffff) | 0xff000000;
  }

  return state.uploadBuffer;
}

function probeTexturePixel(gl, texture, expected) {
  if (!state.workFramebuffer) {
    return false;
  }
  if (!state.readbackPixel) {
    state.readbackPixel = new Uint8Array(4);
  }

  gl.bindFramebuffer(gl.FRAMEBUFFER, state.workFramebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, state.readbackPixel);
  const err = gl.getError();
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);

  if (err !== gl.NO_ERROR) {
    return false;
  }

  return (
    state.readbackPixel[0] === expected[0] &&
    state.readbackPixel[1] === expected[1] &&
    state.readbackPixel[2] === expected[2] &&
    state.readbackPixel[3] === expected[3]
  );
}

function onContextLost(event) {
  event.preventDefault();

  if (!state.running || state.finishing) {
    return;
  }

  const lostAtMs = Date.now() - state.startTime;
  state.contextState = 'lost';
  finishRun('context_lost', true, lostAtMs, 'webglcontextlost');
}

function onContextRestored() {
  state.contextState = 'restored';
  appendLog('Событие: webglcontextrestored');
  renderState();
}

async function finishRun(status, contextLost, contextLostAtMs, errorMessage = '') {
  if (state.finishing) {
    return;
  }

  state.finishing = true;
  clearTimers();

  state.running = false;
  state.status = status;
  state.elapsedMs = state.startTime ? Date.now() - state.startTime : 0;
  if (!contextLost && state.contextState !== 'restored') {
    state.contextState = 'active';
  }

  renderState();
  appendLog(`Тест завершен: ${status}`);

  const payload = buildPayload({
    runId: state.runId || generateRunId(),
    startedAtMs: state.startTime || Date.now(),
    finishedAtMs: Date.now(),
    durationMs: state.elapsedMs,
    allocatedMb: state.allocatedMb,
    contextLost,
    contextLostAtMs,
    status,
    errorMessage,
    samples: state.samples,
  });

  window.localStorage.setItem(STORAGE_KEYS.lastRunResult, JSON.stringify(payload));
  await sendWithFallback(payload, `run ${payload.run_id}`);
  clearRunCheckpoint();
  cleanupGlResources();
  state.finishing = false;
}

function cleanupGlResources() {
  if (!state.gl) {
    return;
  }

  try {
    for (const resource of state.resources) {
      state.gl.deleteTexture(resource.texture);
    }
    if (state.workFramebuffer) {
      state.gl.deleteFramebuffer(state.workFramebuffer);
    }
    if (state.quadBuffer) {
      state.gl.deleteBuffer(state.quadBuffer);
    }
    if (state.program) {
      state.gl.deleteProgram(state.program);
    }
  } catch {
    // no-op
  }

  state.resources = [];
  state.workFramebuffer = null;
  state.program = null;
  state.quadBuffer = null;
  state.locPosition = null;
  state.locResolution = null;
  state.locRect = null;
  state.locTexture = null;
  state.gl = null;
}

function clearTimers() {
  if (state.timerId) {
    window.clearInterval(state.timerId);
    state.timerId = null;
  }

  if (state.stepId) {
    window.clearInterval(state.stepId);
    state.stepId = null;
  }

  if (state.checkpointId) {
    window.clearInterval(state.checkpointId);
    state.checkpointId = null;
  }

  if (state.renderId) {
    window.cancelAnimationFrame(state.renderId);
    state.renderId = null;
  }
}

function collectSample() {
  state.samples.push({
    t_ms: state.elapsedMs,
    allocated_mb: round2(state.allocatedMb),
    step: state.stepCount,
  });

  const maxSamples = 30;
  if (state.samples.length > maxSamples) {
    state.samples.shift();
  }
}

function saveRunCheckpoint() {
  if (!state.running || !state.runId) {
    return;
  }

  const checkpoint = {
    unsaved: true,
    kind: 'progress',
    run_id: state.runId,
    started_at: new Date(state.startTime).toISOString(),
    last_seen_at: new Date().toISOString(),
    test_duration_ms: Date.now() - state.startTime,
    max_allocated_estimate_mb: round2(state.allocatedMb),
    allocation_step_mb: STEP_MB,
    status: 'running',
    source: 'webgl2_safe_v1',
    context_state: state.contextState,
    webgl_vendor: state.glInfo.vendor,
    webgl_renderer: state.glInfo.renderer,
    samples: state.samples,
    browser_user_agent: navigator.userAgent,
    platform: navigator.userAgentData?.platform || navigator.platform || 'unknown',
    screen_resolution: `${window.screen.width}x${window.screen.height}`,
    device_pixel_ratio: window.devicePixelRatio,
  };

  window.localStorage.setItem(STORAGE_KEYS.runCheckpoint, JSON.stringify(checkpoint));
}

function clearRunCheckpoint() {
  window.localStorage.removeItem(STORAGE_KEYS.runCheckpoint);
}

async function flushUnsavedData() {
  const pendingRaw = window.localStorage.getItem(STORAGE_KEYS.pendingRunResult);
  if (pendingRaw) {
    const pending = safeJsonParse(pendingRaw);
    if (pending?.run_id) {
      appendLog(`Найдены неотправленные данные: ${pending.run_id}`);
      await sendWithFallback(pending, `pending ${pending.run_id}`);
    }
  }

  const checkpointRaw = window.localStorage.getItem(STORAGE_KEYS.runCheckpoint);
  const checkpoint = safeJsonParse(checkpointRaw);
  if (!checkpoint?.unsaved || !checkpoint?.run_id) {
    return;
  }

  const recovered = {
    run_id: checkpoint.run_id,
    started_at: checkpoint.started_at || new Date().toISOString(),
    finished_at: new Date().toISOString(),
    test_duration_ms: Number(checkpoint.test_duration_ms) || 0,
    context_lost: false,
    context_lost_at_ms: null,
    max_allocated_estimate_mb: Number(checkpoint.max_allocated_estimate_mb) || 0,
    allocation_step_mb: Number(checkpoint.allocation_step_mb) || STEP_MB,
    browser_user_agent: checkpoint.browser_user_agent || navigator.userAgent,
    platform: checkpoint.platform || navigator.platform || 'unknown',
    screen_resolution: checkpoint.screen_resolution || `${window.screen.width}x${window.screen.height}`,
    device_pixel_ratio: Number(checkpoint.device_pixel_ratio || window.devicePixelRatio || 1),
    webgl_vendor: checkpoint.webgl_vendor || 'unknown',
    webgl_renderer: checkpoint.webgl_renderer || 'unknown',
    status: 'recovered_unsent',
    error_message: 'Recovered from local unsaved checkpoint',
    source: checkpoint.source || 'webgl2_safe_v1',
    local_samples: checkpoint.samples || [],
  };

  appendLog(`Найден незавершенный прогон: ${checkpoint.run_id}`);
  await sendWithFallback(recovered, `recovered ${checkpoint.run_id}`);
  clearRunCheckpoint();
}

async function sendWithFallback(payload, label) {
  window.localStorage.setItem(STORAGE_KEYS.pendingRunResult, JSON.stringify(payload));

  try {
    const response = await sendRunResult(payload);
    appendLog(`Отправлено (${label}): ${response.mode || 'remote'}`);
    window.localStorage.removeItem(STORAGE_KEYS.pendingRunResult);
  } catch (err) {
    appendLog(`Ошибка отправки (${label}): ${err.message}`);
  }
}

function renderState() {
  if (elements.startBtn) {
    elements.startBtn.disabled = state.running || state.finishing;
  }
  if (elements.stopBtn) {
    elements.stopBtn.disabled = !state.running;
  }
  if (elements.statusValue) {
    elements.statusValue.textContent = state.status;
  }
  if (elements.timerValue) {
    elements.timerValue.textContent = `${(state.elapsedMs / 1000).toFixed(1)} s`;
  }
  if (elements.loadValue) {
    elements.loadValue.textContent = `${round2(state.allocatedMb)} MB`;
  }
  if (elements.contextValue) {
    elements.contextValue.textContent = state.contextState;
  }
}

async function refreshSummary() {
  try {
    const recent = await fetchRecentRuns(50);
    renderRecentRuns(recent.rows || []);
    appendLog('Сводка обновлена');
  } catch (err) {
    appendLog(`Ошибка загрузки сводки: ${err.message}`);
  }
}

function renderRecentRuns(rows = []) {
  const mapped = rows.map((row) => ({
    browser: normalizeBrowserFromUa(row.browser_user_agent),
    os: String(row.platform || '-'),
    chip: String(row.webgl_renderer || '-'),
    memory_mb: formatMemoryMb(row.max_allocated_estimate_mb),
    result: formatResult(row.status, row.error_message),
  }));

  renderTableRows(elements.recentRows, mapped, [
    'browser',
    'os',
    'chip',
    'memory_mb',
    'result',
  ]);
}

function renderTableRows(target, rows = [], keys = []) {
  if (!target) {
    return;
  }
  target.innerHTML = '';

  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = keys.length;
    td.textContent = 'No data';
    tr.appendChild(td);
    target.appendChild(tr);
    return;
  }

  for (const row of rows) {
    const tr = document.createElement('tr');
    for (const key of keys) {
      const td = document.createElement('td');
      td.textContent = String(row[key] ?? '-');
      tr.appendChild(td);
    }
    target.appendChild(tr);
  }
}

function buildPayload({
  runId,
  startedAtMs,
  finishedAtMs,
  durationMs,
  allocatedMb,
  contextLost,
  contextLostAtMs,
  status,
  errorMessage,
  samples,
}) {
  return {
    run_id: runId,
    started_at: new Date(startedAtMs).toISOString(),
    finished_at: new Date(finishedAtMs).toISOString(),
    test_duration_ms: durationMs,
    context_lost: contextLost,
    context_lost_at_ms: contextLostAtMs,
    max_allocated_estimate_mb: round2(allocatedMb),
    allocation_step_mb: STEP_MB,
    browser_user_agent: navigator.userAgent,
    platform: navigator.userAgentData?.platform || navigator.platform || 'unknown',
    screen_resolution: `${window.screen.width}x${window.screen.height}`,
    device_pixel_ratio: window.devicePixelRatio,
    webgl_vendor: state.glInfo.vendor,
    webgl_renderer: state.glInfo.renderer,
    status,
    error_message: errorMessage,
    source: 'webgl2_safe_v1',
    local_samples: samples,
  };
}

function getGlInfo(gl) {
  let vendor = 'unknown';
  let renderer = 'unknown';

  try {
    const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
    if (debugInfo) {
      vendor = String(gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) || vendor);
      renderer = String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) || renderer);
    } else {
      vendor = String(gl.getParameter(gl.VENDOR) || vendor);
      renderer = String(gl.getParameter(gl.RENDERER) || renderer);
    }
  } catch {
    // no-op
  }

  return { vendor, renderer };
}

function initRenderPipeline(gl) {
  const vertexSource = `#version 300 es
in vec2 a_position;
uniform vec2 u_resolution;
uniform vec4 u_rect;
out vec2 v_uv;
void main() {
  vec2 pixel = u_rect.xy + (a_position * u_rect.zw);
  vec2 clip = (pixel / u_resolution) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_uv = a_position;
}`;

  const fragmentSource = `#version 300 es
precision mediump float;
uniform sampler2D u_texture;
in vec2 v_uv;
out vec4 outColor;
void main() {
  outColor = texture(u_texture, v_uv);
}`;

  const program = createProgram(gl, vertexSource, fragmentSource);
  if (!program) {
    return { ok: false, error: 'Render program init failed' };
  }

  const quadBuffer = gl.createBuffer();
  if (!quadBuffer) {
    gl.deleteProgram(program);
    return { ok: false, error: 'Quad buffer init failed' };
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([
      0, 0,
      1, 0,
      0, 1,
      0, 1,
      1, 0,
      1, 1,
    ]),
    gl.STATIC_DRAW
  );
  gl.bindBuffer(gl.ARRAY_BUFFER, null);

  state.program = program;
  state.quadBuffer = quadBuffer;
  state.locPosition = gl.getAttribLocation(program, 'a_position');
  state.locResolution = gl.getUniformLocation(program, 'u_resolution');
  state.locRect = gl.getUniformLocation(program, 'u_rect');
  state.locTexture = gl.getUniformLocation(program, 'u_texture');

  if (
    state.locPosition < 0 ||
    !state.locResolution ||
    !state.locRect ||
    !state.locTexture
  ) {
    gl.deleteBuffer(quadBuffer);
    gl.deleteProgram(program);
    return { ok: false, error: 'Render locations init failed' };
  }

  return { ok: true };
}

function createProgram(gl, vertexSource, fragmentSource) {
  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  if (!vertexShader) {
    return null;
  }

  const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  if (!fragmentShader) {
    gl.deleteShader(vertexShader);
    return null;
  }

  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vertexShader);
    gl.deleteShader(fragmentShader);
    return null;
  }

  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);

  const linked = gl.getProgramParameter(program, gl.LINK_STATUS);
  gl.deleteShader(vertexShader);
  gl.deleteShader(fragmentShader);
  if (!linked) {
    gl.deleteProgram(program);
    return null;
  }

  return program;
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) {
    return null;
  }

  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  const compiled = gl.getShaderParameter(shader, gl.COMPILE_STATUS);
  if (!compiled) {
    gl.deleteShader(shader);
    return null;
  }

  return shader;
}

function startRenderLoop() {
  if (!state.gl || !state.program || !state.quadBuffer) {
    return;
  }

  const loop = () => {
    if (!state.running || state.finishing || !state.gl) {
      state.renderId = null;
      return;
    }
    renderScene(state.gl);
    state.renderId = window.requestAnimationFrame(loop);
  };

  state.renderId = window.requestAnimationFrame(loop);
}

function renderScene(gl) {
  if (!state.program || !state.quadBuffer) {
    return;
  }

  const width = gl.drawingBufferWidth;
  const height = gl.drawingBufferHeight;
  const tile = RENDER_TILE_SIZE;
  const gap = RENDER_TILE_GAP;
  const cols = Math.max(1, Math.floor((width - gap) / (tile + gap)));

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, width, height);
  gl.clearColor(0.04, 0.05, 0.07, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);

  gl.useProgram(state.program);
  gl.bindBuffer(gl.ARRAY_BUFFER, state.quadBuffer);
  gl.enableVertexAttribArray(state.locPosition);
  gl.vertexAttribPointer(state.locPosition, 2, gl.FLOAT, false, 0, 0);
  gl.uniform2f(state.locResolution, width, height);
  gl.uniform1i(state.locTexture, 0);

  for (let i = 0; i < state.resources.length; i += 1) {
    const resource = state.resources[i];
    const col = i % cols;
    const row = Math.floor(i / cols);
    let x = gap + col * (tile + gap);
    let y = gap + row * (tile + gap);
    if (y > height) {
      // Keep sampling all textures even after the grid overflows.
      x = gap;
      y = gap;
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, resource.texture);
    gl.uniform4f(state.locRect, x, y, tile, tile);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
}

function nextLcg(value) {
  return (Math.imul(value, LCG_A) + LCG_C) >>> 0;
}

function onBeforeUnload() {
  if (!state.running) {
    return;
  }
  saveRunCheckpoint();
}

function appendLog(message) {
  if (!elements.eventLog) {
    return;
  }
  const item = document.createElement('li');
  item.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
  elements.eventLog.prepend(item);

  const maxItems = 5;
  if (elements.eventLog.children.length > maxItems) {
    elements.eventLog.removeChild(elements.eventLog.lastChild);
  }
}

function percent(value) {
  if (typeof value !== 'number') {
    return '-';
  }
  return `${(value * 100).toFixed(1)}%`;
}

function safeJsonParse(value) {
  if (!value) {
    return null;
  }

  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function round2(num) {
  return Math.round(num * 100) / 100;
}

function formatMemoryMb(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return '-';
  }
  return String(round2(n));
}

function normalizeBrowserFromUa(ua) {
  const lower = String(ua || '').toLowerCase();
  if (lower.includes('edg/')) return 'Edge';
  if (lower.includes('firefox/')) return 'Firefox';
  if (lower.includes('chrome/')) return 'Chrome';
  if (lower.includes('safari/')) return 'Safari';
  return 'Other';
}

function formatResult(status, reason) {
  const statusText = String(status || '-');
  const reasonText = String(reason || '').trim();
  if (!reasonText || reasonText.toLowerCase() === statusText.toLowerCase()) {
    return statusText;
  }
  return `${statusText}: ${reasonText}`;
}

function generateRunId() {
  if (window.crypto?.randomUUID) {
    return window.crypto.randomUUID();
  }
  return `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
}
