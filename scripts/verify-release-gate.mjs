/**
 * OnAir Release Qualification Benchmark Suite (`npm run verify:release`)
 *
 * Executes 5 sequential, isolated gates against the codebase and packaged Windows binary:
 *   Gate 1 - Build, Test & Packaging Invariants
 *   Gate 2 - Packaged UI, Smoothness & Idle Footprint (reusing verify-phase1-s9.mjs)
 *   Gate 3 - Deterministic Voice-Sync Audio & Aligner Suite
 *   Gate 4 - Studio Sidecar & Overload Fallback Verification
 *   Gate 5 - Clean Quit & Process Hygiene
 *
 * Outputs `benchmark-release-report.json` (gitignored) and prints a concise
 * GO / NO-GO summary table, exiting 0 iff all required gates pass.
 */
import { execSync, spawn, spawnSync } from 'child_process'
import { access, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'fs/promises'
import os from 'os'
import { join, resolve } from 'path'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'
import {
  assertS9Thresholds,
  connectCdp,
  evalJs,
  getHardwareSpecs,
  resolveTargetExe,
  runPhase1S9Benchmark,
  sleep
} from './verify-phase1-s9.mjs'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const REPO_DIR = resolve(__dirname, '..')
const require = createRequire(join(REPO_DIR, 'package.json'))
const esbuild = createRequire(require.resolve('vite'))('esbuild')

const REPORT_PATH = join(REPO_DIR, 'benchmark-release-report.json')
const FORCE_REPACKAGE = process.argv.includes('--repackage')
const STUDIO_MODEL_DIR = 'nemotron-0.6b-560ms-int8-2026-04-25'
const STUDIO_RUNTIME_DIR = 'runtime-v2.0.3-win-x64'
const VAD_DIR = 'silero-vad-v5-v1.13.6'
const STANDARD_DIR = 'zipformer-en-kroko-2025-08-06'
const HIGH_ACCURACY_DIR = 'zipformer-en-2023-06-21-int8'

const GATE2_LIMITS = {
  smoothnessMinFps: 58,
  smoothnessMaxOver33MsPct: 0,
  idleMemoryMaxMb: 125,
  idleMaxProcessCount: 4
}

const GATE3_LIMITS = {
  wasmMaxRtf: 0.25,
  studioMaxRtf: 0.55,
  maxSilenceFalseAdvances: 0,
  minWordCompletionPct: 95
}

const NORMAL_SCRIPT =
  'Welcome everyone to the architecture review. Today we evaluate streaming speech recognition and automatic scroll synchronization across every performance tier.'

const SKIP_SCRIPT_S1 = 'Welcome everyone to the architecture review today.'
const SKIP_SCRIPT_S2_SKIPPED =
  'Please examine the detailed quarterly regional financial summary tables inside the supplementary appendix document before moving forward.'
const SKIP_SCRIPT_S3 =
  'Next we confirm the live voice synchronization recovery accuracy and latency budget across every performance tier.'
const SKIP_FULL_SCRIPT = `${SKIP_SCRIPT_S1} ${SKIP_SCRIPT_S2_SKIPPED} ${SKIP_SCRIPT_S3}`

function runCheckedShell(cmd, cwd = REPO_DIR) {
  const res = spawnSync(cmd, {
    cwd,
    shell: true,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  })
  if (res.status !== 0) {
    const out = [res.stdout, res.stderr].filter(Boolean).join('\n').trim()
    throw new Error(`Command failed (${res.status}): ${cmd}\n${out.slice(-2500)}`)
  }
  return res.stdout || ''
}

async function walkFiles(dir, pred) {
  const results = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return results
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...(await walkFiles(full, pred)))
    } else if (!pred || pred(full, entry.name)) {
      results.push(full)
    }
  }
  return results
}

async function getMaxMtimeMs(paths) {
  let maxMs = 0
  for (const p of paths) {
    const s = await stat(p).catch(() => null)
    if (!s) continue
    if (s.isDirectory()) {
      const files = await walkFiles(p)
      for (const f of files) {
        const fsStat = await stat(f).catch(() => null)
        if (fsStat && fsStat.mtimeMs > maxMs) maxMs = fsStat.mtimeMs
      }
    } else if (s.mtimeMs > maxMs) {
      maxMs = s.mtimeMs
    }
  }
  return maxMs
}

function listOnAirProcesses() {
  const psScript = `
$ProgressPreference = 'SilentlyContinue'
$procs = @(Get-CimInstance Win32_Process | Where-Object {
  $_.Name -ieq 'OnAir.exe' -or
  ($_.CommandLine -and ($_.CommandLine -match 'voice-sidecar|onair-studio-asr|onair-gate[234]-'))
} | Select-Object ProcessId, ParentProcessId, Name, CommandLine)
ConvertTo-Json -InputObject $procs -Compress
`
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64')
  const raw = execSync(`powershell -NoProfile -EncodedCommand ${encoded}`, { encoding: 'utf8' }).trim()
  if (!raw) return []
  const parsed = JSON.parse(raw)
  return Array.isArray(parsed) ? parsed : [parsed]
}

function killProcessesMatching(procs) {
  for (const p of procs) {
    if (!p?.ProcessId) continue
    try {
      execSync(`taskkill /F /PID ${p.ProcessId} /T`, { stdio: 'ignore' })
    } catch {
      /* ignore exited */
    }
  }
}

async function createJunction(linkPath, targetPath) {
  await mkdir(join(linkPath, '..'), { recursive: true })
  await unlink(linkPath).catch(() => {})
  runCheckedShell(`cmd /c mklink /J "${linkPath}" "${targetPath}"`)
}

async function removeTempRootSafely(tempRoot, junctions = []) {
  for (const j of junctions) {
    // Unlink junction reparse point ONLY before recursive delete
    await unlink(j).catch(async () => {
      try {
        execSync(`cmd /c rmdir "${j}"`, { stdio: 'ignore' })
      } catch {
        /* ignore */
      }
    })
  }
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {})
}

function synthesizeSapiWav16k(text, outWavPath) {
  const escapedText = Buffer.from(text, 'utf8').toString('base64')
  const escapedOut = Buffer.from(outWavPath, 'utf8').toString('base64')
  const psScript = `
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Speech
$text = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${escapedText}'))
$outPath = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${escapedOut}'))
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $synth.Rate = 0
  $fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
  $synth.SetOutputToWaveFile($outPath, $fmt)
  $synth.Speak($text)
  $synth.SetOutputToNull()
} finally {
  $synth.Dispose()
}
`
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64')
  execSync(`powershell -NoProfile -EncodedCommand ${encoded}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
}

function parsePcm16MonoWavToFloat32(wavBuf, padTailZerosSamples = 19200) {
  if (wavBuf.toString('ascii', 0, 4) !== 'RIFF' || wavBuf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Invalid RIFF/WAVE header in synthesized clip')
  }
  let offset = 12
  let sampleRate = 16000
  let dataStart = -1
  let dataSize = 0
  while (offset + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', offset, offset + 4)
    const size = wavBuf.readUInt32LE(offset + 4)
    const payloadStart = offset + 8
    if (id === 'fmt ') {
      sampleRate = wavBuf.readUInt32LE(payloadStart + 4)
      const channels = wavBuf.readUInt16LE(payloadStart + 2)
      const bitsPerSample = wavBuf.readUInt16LE(payloadStart + 14)
      if (sampleRate !== 16000 || channels !== 1 || bitsPerSample !== 16) {
        throw new Error(`Unexpected WAV format: ${sampleRate}Hz ${channels}ch ${bitsPerSample}bit`)
      }
    } else if (id === 'data') {
      dataStart = payloadStart
      dataSize = size
      break
    }
    offset = payloadStart + size + (size % 2)
  }
  if (dataStart < 0 || dataSize <= 0) {
    throw new Error('Missing data chunk in synthesized WAV')
  }
  const sampleCount = Math.floor(Math.min(dataSize, wavBuf.length - dataStart) / 2)
  const out = new Float32Array(sampleCount + padTailZerosSamples)
  for (let i = 0; i < sampleCount; i++) {
    out[i] = wavBuf.readInt16LE(dataStart + i * 2) / 32768
  }
  return out
}

function buildSilenceNoiseClip(durationSec = 4.0) {
  const totalSamples = Math.round(durationSec * 16000)
  const out = new Float32Array(totalSamples)
  // Deterministic low-level (-45 dBFS) broadband LCG noise + faint 60 Hz hum
  let seed = 0x12345678
  for (let i = 0; i < totalSamples; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    const white = ((seed / 0xffffffff) * 2 - 1) * 0.003
    const hum = 0.0015 * Math.sin((2 * Math.PI * 60 * i) / 16000)
    out[i] = white + hum
  }
  return out
}

// ── Gate 1: Build, Test & Packaging Invariants ────────────────────────────────
async function runGate1() {
  const t0 = Date.now()
  console.log('\n[Gate 1] Running typecheck, eslint, vitest, build & packaging invariant checks...')

  const exePath = join(REPO_DIR, 'dist', 'win-unpacked', 'OnAir.exe')
  const asarPath = join(REPO_DIR, 'dist', 'win-unpacked', 'resources', 'app.asar')
  const [exeStat, asarStat] = await Promise.all([
    stat(exePath).catch(() => null),
    stat(asarPath).catch(() => null)
  ])
  const srcMaxMtime = await getMaxMtimeMs([
    join(REPO_DIR, 'src'),
    join(REPO_DIR, 'package.json'),
    join(REPO_DIR, 'electron.vite.config.ts'),
    join(REPO_DIR, 'tsconfig.json'),
    join(REPO_DIR, 'tsconfig.node.json'),
    join(REPO_DIR, 'build')
  ])
  const needsPackage =
    FORCE_REPACKAGE ||
    !exeStat ||
    !asarStat ||
    exeStat.mtimeMs < srcMaxMtime ||
    asarStat.mtimeMs < srcMaxMtime

  runCheckedShell('npm run typecheck')
  runCheckedShell('npx eslint src --max-warnings=0')
  const vitestOut = runCheckedShell('npx vitest run').replace(/\x1b\[[0-9;]*m/g, '')
  const filesMatch = /Test Files\s+(\d+)\s+passed/i.exec(vitestOut)
  const testsMatch = /Tests\s+(\d+)\s+passed/i.exec(vitestOut)

  runCheckedShell('npm run build')
  await access(join(REPO_DIR, 'out', 'main', 'voice-sidecar.js'))

  // Check network & native UI leaks in source & compiled out/renderer
  const netRe = /fetch\(|XMLHttpRequest|new WebSocket|sendBeacon/
  const uiCallRe = /(?<![.\w'"`])\b(?:window\.)?(alert|confirm|prompt)\(/
  const netLeakFiles = []
  for (const dir of [
    join(REPO_DIR, 'src', 'renderer', 'src'),
    join(REPO_DIR, 'src', 'preload'),
    join(REPO_DIR, 'out', 'renderer')
  ]) {
    const files = await walkFiles(dir, (fp) => /\.(ts|tsx|js|mjs|cjs)$/.test(fp))
    for (const f of files) {
      const content = await readFile(f, 'utf8')
      if (netRe.test(content)) netLeakFiles.push(f)
    }
  }

  const uiLeakFiles = []
  for (const dir of [join(REPO_DIR, 'src'), join(REPO_DIR, 'out', 'renderer')]) {
    const files = await walkFiles(dir, (fp) => /\.(ts|tsx|js|mjs|cjs)$/.test(fp))
    for (const f of files) {
      const content = await readFile(f, 'utf8')
      if (uiCallRe.test(content)) uiLeakFiles.push(f)
    }
  }

  if (netLeakFiles.length > 0) {
    throw new Error(`Renderer/preload network leak detected: ${netLeakFiles.join(', ')}`)
  }
  if (uiLeakFiles.length > 0) {
    throw new Error(`Native UI dialog leak detected: ${uiLeakFiles.join(', ')}`)
  }

  if (needsPackage) {
    console.log('[Gate 1] Packaged binary missing or stale; running npx electron-builder --win...')
    runCheckedShell('npx electron-builder --win')
  } else {
    console.log('[Gate 1] Packaged dist\\win-unpacked\\OnAir.exe is fresh; verifying resources...')
  }

  const resourcesDir = join(REPO_DIR, 'dist', 'win-unpacked', 'resources')
  const resourceBins = await walkFiles(resourcesDir, (_fp, name) => /\.(onnx|wasm|node)$/i.test(name))
  const forbiddenBins = resourceBins.filter((f) => {
    const lower = f.toLowerCase()
    if (lower.endsWith('.onnx') || lower.endsWith('.wasm')) return true
    // Allow non-voice native canvas addon required by pdfjs-dist; forbid sherpa/voice/asr native modules
    return !lower.endsWith('skia.win32-x64-msvc.node')
  })
  if (forbiddenBins.length > 0) {
    throw new Error(`Forbidden ASR/WASM/native binaries in packaged resources: ${forbiddenBins.join(', ')}`)
  }

  const metrics = {
    typecheck: 'passed',
    eslint: '0 warnings / 0 errors',
    vitestSuitesPassed: filesMatch ? Number(filesMatch[1]) : null,
    vitestTestsPassed: testsMatch ? Number(testsMatch[1]) : null,
    repackaged: needsPackage,
    rendererNetLeaks: netLeakFiles.length,
    uiDialogLeaks: uiLeakFiles.length,
    forbiddenPackagedBinaries: forbiddenBins.length,
    allowedNativeAddons: resourceBins.map((p) => p.replace(REPO_DIR + '\\', ''))
  }
  return { gate: 'Gate 1 - Build, Test & Packaging Invariants', passed: true, durationMs: Date.now() - t0, metrics }
}

// ── Gate 2: Packaged UI, Smoothness & Idle Footprint (S9) ─────────────────────
async function runGate2() {
  const t0 = Date.now()
  console.log('\n[Gate 2] Running packaged S9 UI latency, 60 FPS smoothness & 60s idle footprint...')
  const report = await runPhase1S9Benchmark({ cdpPort: 9231 })
  assertS9Thresholds(report, {
    smoothnessMinFps: GATE2_LIMITS.smoothnessMinFps,
    smoothnessMaxOver33MsPct: GATE2_LIMITS.smoothnessMaxOver33MsPct,
    idleMemoryMaxMb: GATE2_LIMITS.idleMemoryMaxMb
  })
  if (report.metrics.idleMemory.processCount > GATE2_LIMITS.idleMaxProcessCount) {
    throw new Error(
      `Idle process count ${report.metrics.idleMemory.processCount} exceeded ${GATE2_LIMITS.idleMaxProcessCount}`
    )
  }
  return {
    gate: 'Gate 2 - Packaged UI, Smoothness & Idle Footprint (S9)',
    passed: true,
    durationMs: Date.now() - t0,
    metrics: report.metrics,
    hardware: report.hardware,
    binary: report.binary
  }
}

const REQUIRED_STUDIO_MODEL_FILES = [
  'encoder.int8.onnx',
  'decoder.int8.onnx',
  'joiner.int8.onnx',
  'tokens.txt'
]
const REQUIRED_STUDIO_RUNTIME_FILES = [
  'sherpa-onnx.node',
  'sherpa-onnx-c-api.dll',
  'onnxruntime.dll',
  'onnxruntime_providers_shared.dll'
]

async function findAllFilesPresent(dir, fileNames) {
  for (const fileName of fileNames) {
    const s = await stat(join(dir, fileName)).catch(() => null)
    if (!s || !s.isFile() || s.size <= 0) return false
  }
  return true
}

async function resolveRealAsrModelsRoot() {
  const realAppData = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming')
  const candidates = [
    join(realAppData, 'OnAir', 'asr-models'),
    join(realAppData, 'onair', 'asr-models')
  ]
  for (const candidate of candidates) {
    const s = await stat(candidate).catch(() => null)
    if (s && s.isDirectory()) {
      return candidate
    }
  }
  return candidates[0]
}

// ── Gate 3: Deterministic Voice-Sync Audio & Aligner Suite ────────────────────
async function runGate3() {
  const t0 = Date.now()
  console.log('\n[Gate 3] Running deterministic Voice-Sync audio & aligner suite...')

  const realModelsRoot = await resolveRealAsrModelsRoot()
  for (const reqDir of [VAD_DIR, STANDARD_DIR, HIGH_ACCURACY_DIR]) {
    const p = join(realModelsRoot, reqDir)
    const exists = await stat(p).catch(() => null)
    if (!exists || !exists.isDirectory()) {
      throw new Error(`Required cached ASR directory missing for Gate 3: ${p}`)
    }
  }

  const studioModelCached = await findAllFilesPresent(
    join(realModelsRoot, STUDIO_MODEL_DIR),
    REQUIRED_STUDIO_MODEL_FILES
  )
  const studioRuntimeCached = await findAllFilesPresent(
    join(realModelsRoot, STUDIO_RUNTIME_DIR),
    REQUIRED_STUDIO_RUNTIME_FILES
  )
  const studioAvailable = studioModelCached && studioRuntimeCached

  const rendererAssets = await readdir(join(REPO_DIR, 'out', 'renderer', 'assets'))
  const vadWorkerFile = rendererAssets.find((f) => /^vad\.worker-.*\.js$/.test(f))
  const asrWorkerFile = rendererAssets.find((f) => /^asr\.worker-.*\.js$/.test(f))
  if (!vadWorkerFile || !asrWorkerFile) {
    throw new Error(`Missing built worker bundles in out/renderer/assets: ${rendererAssets.join(', ')}`)
  }

  // Bundle OnAir's actual VadHangover + VoiceAligner + hotwords directly from TypeScript source
  const bundledCore = esbuild.buildSync({
    stdin: {
      contents: `
        export { VadHangover } from './src/renderer/src/audio/vad-gate';
        export { VoiceAligner } from './src/renderer/src/lib/voice-aligner';
        export { extractScriptHotwords } from './src/renderer/src/lib/hotwords';
      `,
      resolveDir: REPO_DIR,
      loader: 'ts'
    },
    bundle: true,
    write: false,
    format: 'iife',
    globalName: '__OnAirGateCore'
  })
  const coreIifeCode = bundledCore.outputFiles[0].text

  const scratchRoot = join(os.tmpdir(), `onair-gate3-${Date.now()}`)
  const scratchAppData = join(scratchRoot, 'appdata')
  const scratchUserData = join(scratchAppData, 'OnAir')
  const scratchModelsDir = join(scratchUserData, 'asr-models')
  const junctions = []

  const normalWavPath = join(scratchRoot, 'normal.wav')
  const skipS1WavPath = join(scratchRoot, 'skip-s1.wav')
  const skipS3WavPath = join(scratchRoot, 'skip-s3.wav')

  let child = null
  let cdp = null

  try {
    await mkdir(scratchModelsDir, { recursive: true })
    for (const dirName of [VAD_DIR, STANDARD_DIR, HIGH_ACCURACY_DIR]) {
      const link = join(scratchModelsDir, dirName)
      await createJunction(link, join(realModelsRoot, dirName))
      junctions.push(link)
    }
    if (studioAvailable) {
      for (const dirName of [STUDIO_MODEL_DIR, STUDIO_RUNTIME_DIR]) {
        const link = join(scratchModelsDir, dirName)
        await createJunction(link, join(realModelsRoot, dirName))
        junctions.push(link)
      }
    }

    await writeFile(
      join(scratchUserData, 'settings.json'),
      JSON.stringify({ version: 1, clipboardWatch: false, voiceSyncEnabled: false }, null, 2),
      'utf-8'
    )

    // Synthesize deterministic 16kHz PCM speech clips via Windows SAPI
    synthesizeSapiWav16k(NORMAL_SCRIPT, normalWavPath)
    synthesizeSapiWav16k(SKIP_SCRIPT_S1, skipS1WavPath)
    synthesizeSapiWav16k(SKIP_SCRIPT_S3, skipS3WavPath)

    const normalPcm = parsePcm16MonoWavToFloat32(await readFile(normalWavPath), 19200)
    const s1Pcm = parsePcm16MonoWavToFloat32(await readFile(skipS1WavPath), 6400) // 400ms breath gap
    const s3Pcm = parsePcm16MonoWavToFloat32(await readFile(skipS3WavPath), 19200)
    const skipPcm = new Float32Array(s1Pcm.length + s3Pcm.length)
    skipPcm.set(s1Pcm, 0)
    skipPcm.set(s3Pcm, s1Pcm.length)
    const silencePcm = buildSilenceNoiseClip(4.0)

    const target = await resolveTargetExe()
    const env = { ...process.env, APPDATA: scratchAppData }
    delete env.ELECTRON_RUN_AS_NODE

    const cdpPort = 9233
    child = spawn(
      target.path,
      [`--remote-debugging-port=${cdpPort}`, `--user-data-dir=${scratchUserData}`],
      { env, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    cdp = await connectCdp(15000, cdpPort)

    // Inject production VadHangover + VoiceAligner core and PCM fixtures into isolated renderer
    const f32ToB64 = (arr) => Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64')
    await evalJs(cdp, coreIifeCode)
    await evalJs(
      cdp,
      `window.__gate3Fixtures = {
        vadWorkerUrl: './assets/${vadWorkerFile}',
        asrWorkerUrl: './assets/${asrWorkerFile}',
        normalScript: ${JSON.stringify(NORMAL_SCRIPT)},
        skipScript: ${JSON.stringify(SKIP_FULL_SCRIPT)},
        normalB64: ${JSON.stringify(f32ToB64(normalPcm))},
        skipB64: ${JSON.stringify(f32ToB64(skipPcm))},
        silenceB64: ${JSON.stringify(f32ToB64(silencePcm))}
      }`
    )

    const evaluateWasmTier = async (tier) => {
      const expr = `(async () => {
        const core = window.__OnAirGateCore;
        const fix = window.__gate3Fixtures;
        const decodeB64 = (b64) => {
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return new Float32Array(bytes.buffer);
        };

        const loaded = await window.api.asrLoadAssets(${JSON.stringify(tier)});
        if (!loaded.ok || !loaded.assets || !loaded.vadAssets) {
          throw new Error('Failed to load assets for ${tier}: ' + (loaded.error || 'missing payload'));
        }

        const bootWorker = (url, msg, transfers) => new Promise((res, rej) => {
          const w = new Worker(url);
          const timer = setTimeout(() => { w.terminate(); rej(new Error('Worker boot timeout: ' + url)); }, 15000);
          w.onmessage = (ev) => {
            if (ev.data?.type === 'ready') {
              clearTimeout(timer);
              res(w);
            } else if (ev.data?.type === 'error') {
              clearTimeout(timer);
              w.terminate();
              rej(new Error(ev.data.error || 'Worker boot error'));
            }
          };
          w.onerror = (e) => { clearTimeout(timer); w.terminate(); rej(new Error(e.message || 'Worker error')); };
          w.postMessage(msg, transfers);
        });

        const { vadAssets, assets } = loaded;
        const vadWorker = await bootWorker(
          fix.vadWorkerUrl,
          { type: 'init', assets: vadAssets },
          [vadAssets.vadGlueJs.buffer, vadAssets.vadWrapperJs.buffer, vadAssets.vadWasmBinary.buffer, vadAssets.vadModel.buffer]
        );
        const hotwords = core.extractScriptHotwords(fix.skipScript);
        const asrWorker = await bootWorker(
          fix.asrWorkerUrl,
          { type: 'init', assets, hotwords, epoch: 1 },
          [assets.glueJs.buffer, assets.wasmBinary.buffer, assets.encoder.buffer, assets.decoder.buffer, assets.joiner.buffer, assets.tokens.buffer]
        );

        const stepVad = (frameCopy) => new Promise((res, rej) => {
          vadWorker.onmessage = (ev) => {
            const m = ev.data;
            if (m?.type === 'speech' || m?.type === 'silence') res(m.type === 'speech');
            else if (m?.type === 'error') rej(new Error(m.error));
          };
          vadWorker.postMessage({ type: 'audio', samples: frameCopy }, [frameCopy.buffer]);
        });

        let aligner = null;
        let epochCounter = 1;
        let lastTranscript = [];
        let partialsSeen = 0;
        let asrErrors = [];
        let fenceResolve = null;
        let hasUnflushedAudio = false;

        asrWorker.onmessage = (ev) => {
          const m = ev.data;
          if (!m) return;
          if (m.type === 'benchmark_result') {
            fenceResolve?.();
            return;
          }
          if (m.type === 'error') {
            asrErrors.push(m.error || 'unknown');
            fenceResolve?.();
            return;
          }
          if (m.epoch !== epochCounter) return;
          if (m.type === 'partial') {
            partialsSeen++;
            aligner?.processPartial(m.text || '');
          } else if (m.type === 'endpoint') {
            if (m.text) lastTranscript.push(m.text);
            aligner?.processEndpoint(m.text || '');
          }
        };

        const flushWithFence = () => new Promise((resolveEp) => {
          hasUnflushedAudio = false;
          const timer = setTimeout(() => { fenceResolve = null; resolveEp(); }, 10000);
          fenceResolve = () => { clearTimeout(timer); fenceResolve = null; resolveEp(); };
          asrWorker.postMessage({ type: 'flush', epoch: epochCounter });
          // Deterministic FIFO barrier: worker processes benchmark_result strictly after flush & endpoint
          asrWorker.postMessage({ type: 'benchmark', audioDurationSec: 1 });
        });

        const runClip = async (scriptText, pcm) => {
          epochCounter++;
          lastTranscript = [];
          partialsSeen = 0;
          hasUnflushedAudio = false;
          aligner = new core.VoiceAligner({ acousticMode: 'earphones' });
          aligner.setScript(scriptText);
          asrWorker.postMessage({ type: 'set_hotwords', hotwords: core.extractScriptHotwords(scriptText), epoch: epochCounter });
          const gate = new core.VadHangover();
          const FRAME = 512;
          let vadSpeechFrames = 0;
          let forwardedFrames = 0;

          const tClipStart = performance.now();
          for (let off = 0; off + FRAME <= pcm.length; off += FRAME) {
            const slice = pcm.slice(off, off + FRAME);
            const isSpeech = await stepVad(pcm.slice(off, off + FRAME));
            if (isSpeech) vadSpeechFrames++;
            const step = gate.processFrame(slice, isSpeech);
            for (const f of step.forward) {
              forwardedFrames++;
              hasUnflushedAudio = true;
              const copy = f.slice();
              asrWorker.postMessage({ type: 'audio', samples: copy }, [copy.buffer]);
            }
            if (step.endpoint && hasUnflushedAudio) {
              await flushWithFence();
            }
          }
          if (hasUnflushedAudio || forwardedFrames > 0) {
            await flushWithFence();
          } else {
            await new Promise((r) => {
              const timer = setTimeout(() => { fenceResolve = null; r(); }, 3000);
              fenceResolve = () => { clearTimeout(timer); fenceResolve = null; r(); };
              asrWorker.postMessage({ type: 'benchmark', audioDurationSec: 1 });
            });
          }
          const clipWallMs = performance.now() - tClipStart;
          const totalWords = Math.max(1, aligner.getScriptWordCount());
          const finalAnchor = aligner.getAnchorWordIndex();
          const completionPct = Number((aligner.getAnchorFraction() * 100).toFixed(2));
          const falseAdvancePct = finalAnchor === 0 ? 0 : Number(((finalAnchor / totalWords) * 100).toFixed(2));
          return {
            audioSec: Number((pcm.length / 16000).toFixed(2)),
            clipWallMs: Number(clipWallMs.toFixed(1)),
            vadSpeechFrames,
            forwardedFrames,
            partialsSeen,
            asrErrors: asrErrors.slice(),
            finalAnchor,
            totalWords,
            completionPct,
            falseAdvancePct,
            transcript: lastTranscript.join(' ')
          };
        };

        const silenceRes = await runClip(fix.normalScript, decodeB64(fix.silenceB64));
        const normalRes = await runClip(fix.normalScript, decodeB64(fix.normalB64));
        const skipRes = await runClip(fix.skipScript, decodeB64(fix.skipB64));

        // Built-in pure WASM decode RTF benchmark (5s synthetic speech)
        const bench = await new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('ASR worker benchmark timeout')), 20000);
          asrWorker.onmessage = (ev) => {
            if (ev.data?.type === 'benchmark_result') {
              clearTimeout(timer);
              res(ev.data);
            } else if (ev.data?.type === 'error') {
              clearTimeout(timer);
              rej(new Error(ev.data.error));
            }
          };
          asrWorker.postMessage({ type: 'benchmark', audioDurationSec: 5 });
        });

        vadWorker.terminate();
        asrWorker.terminate();

        return {
          tier: ${JSON.stringify(tier)},
          status: 'PASSED_CANDIDATE',
          decodeRtf: Number(bench.rtf.toFixed(4)),
          p95ChunkMs: Number(bench.p95ChunkMs.toFixed(2)),
          silence: silenceRes,
          normal: normalRes,
          skipRecovery: skipRes
        };
      })()`
      return evalJs(cdp, expr, 60000)
    }

    const tierResults = {}
    for (const tier of ['standard', 'high-accuracy']) {
      console.log(`[Gate 3] Evaluating WASM tier '${tier}'...`)
      const res = await evaluateWasmTier(tier)
      const failures = []
      if (res.decodeRtf > GATE3_LIMITS.wasmMaxRtf) {
        failures.push(`decodeRtf=${res.decodeRtf} > ${GATE3_LIMITS.wasmMaxRtf}`)
      }
      if (res.silence.finalAnchor > GATE3_LIMITS.maxSilenceFalseAdvances) {
        failures.push(`silence false anchor=${res.silence.finalAnchor}`)
      }
      if (res.normal.completionPct < GATE3_LIMITS.minWordCompletionPct) {
        failures.push(`normal completion=${res.normal.completionPct}% < ${GATE3_LIMITS.minWordCompletionPct}%`)
      }
      if (res.skipRecovery.completionPct < GATE3_LIMITS.minWordCompletionPct) {
        failures.push(
          `skipRecovery completion=${res.skipRecovery.completionPct}% < ${GATE3_LIMITS.minWordCompletionPct}%`
        )
      }
      res.status = failures.length === 0 ? 'PASS' : 'FAIL'
      res.failures = failures
      tierResults[tier] = res
      console.log(`[Gate 3] ${tier} metrics: RTF=${res.decodeRtf}, sil=${res.silence.finalAnchor}, norm=${res.normal.completionPct}%, skip=${res.skipRecovery.completionPct}%`)
    }

    const failedTiers = Object.values(tierResults).filter((t) => t.status === 'FAIL')
    if (failedTiers.length > 0 && !studioAvailable) {
      throw new Error(failedTiers.map((t) => `${t.tier}: ${t.failures.join('; ')}`).join(' | '))
    }

    if (studioAvailable) {
      console.log("[Gate 3] Evaluating cached Studio 'nemotron-0.6b-560ms-int8'...")
      const studioBench = await evalJs(cdp, `window.api.asrRunStudioCallLoadBenchmark()`, 60000)
      if (!studioBench.passed) {
        throw new Error(
          `Studio Call-Load benchmark failed (RTF=${studioBench.rtf}, P95=${studioBench.p95ChunkMs}ms)`
        )
      }
      const studioClipRes = await evalJs(
        cdp,
        `(async () => {
          const core = window.__OnAirGateCore;
          const fix = window.__gate3Fixtures;
          const decodeB64 = (b64) => {
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            return new Float32Array(bytes.buffer);
          };
          const loaded = await window.api.asrLoadAssets('studio');
          if (!loaded.ok || !loaded.vadAssets) throw new Error('Failed to load Studio VAD assets');
          const vadWorker = await new Promise((res, rej) => {
            const w = new Worker(fix.vadWorkerUrl);
            w.onmessage = (ev) => {
              if (ev.data?.type === 'ready') res(w);
              else if (ev.data?.type === 'error') rej(new Error(ev.data.error));
            };
            w.postMessage({ type: 'init', assets: loaded.vadAssets }, [
              loaded.vadAssets.vadGlueJs.buffer,
              loaded.vadAssets.vadWrapperJs.buffer,
              loaded.vadAssets.vadWasmBinary.buffer,
              loaded.vadAssets.vadModel.buffer
            ]);
          });
          const stepVad = (frameCopy) => new Promise((res) => {
            vadWorker.onmessage = (ev) => res(ev.data?.type === 'speech');
            vadWorker.postMessage({ type: 'audio', samples: frameCopy }, [frameCopy.buffer]);
          });

          const portPromise = new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('Studio port handoff timeout')), 25000);
            let targetTok = null;
            const buffered = new Map();
            const handler = (ev) => {
              if (ev.source !== window || ev.data?.type !== 'onair:studio-port') return;
              const p = ev.ports?.[0];
              if (!p) return;
              if (targetTok && ev.data.token === targetTok) {
                window.removeEventListener('message', handler);
                clearTimeout(timer);
                res(p);
              } else {
                buffered.set(ev.data.token, p);
              }
            };
            window.addEventListener('message', handler);
            window.api.asrStudioStart().then((st) => {
              if (!st.ok) { clearTimeout(timer); rej(new Error(st.error)); return; }
              targetTok = st.token;
              if (buffered.has(targetTok)) {
                window.removeEventListener('message', handler);
                clearTimeout(timer);
                res(buffered.get(targetTok));
              }
            });
          });

          const port = await portPromise;
          port.start();
          let aligner = null;
          let epochCounter = 1;
          let epResolve = null;
          let hasPendingText = false;
          let lastTranscript = [];
          port.onmessage = (ev) => {
            const m = ev.data;
            if (!m || m.epoch !== epochCounter) return;
            if (m.type === 'partial') {
              if (m.text) hasPendingText = true;
              aligner?.processPartial(m.text || '');
            } else if (m.type === 'endpoint') {
              hasPendingText = false;
              if (m.text) lastTranscript.push(m.text);
              aligner?.processEndpoint(m.text || '');
              epResolve?.();
            }
          };

          const runStudioClip = async (scriptText, pcm) => {
            epochCounter++;
            hasPendingText = false;
            lastTranscript = [];
            aligner = new core.VoiceAligner({ acousticMode: 'earphones', coastCapMs: 650 });
            aligner.setScript(scriptText);
            port.postMessage({ type: 'reset', epoch: epochCounter });
            const gate = new core.VadHangover();
            let forwardedFrames = 0;
            const tClipStart = performance.now();
            for (let off = 0; off + 512 <= pcm.length; off += 512) {
              const slice = pcm.slice(off, off + 512);
              const isSpeech = await stepVad(pcm.slice(off, off + 512));
              const step = gate.processFrame(slice, isSpeech);
              for (const f of step.forward) {
                forwardedFrames++;
                port.postMessage({ type: 'audio', samples: f });
              }
              if (step.endpoint && forwardedFrames > 0) {
                await new Promise((r) => {
                  const t = setTimeout(() => { epResolve = null; r(); }, 6000);
                  epResolve = () => { clearTimeout(t); epResolve = null; r(); };
                  port.postMessage({ type: 'flush', epoch: epochCounter });
                });
              }
            }
            if (forwardedFrames > 0 && (hasPendingText || lastTranscript.length === 0)) {
              await new Promise((r) => {
                const t = setTimeout(() => { epResolve = null; r(); }, 6000);
                epResolve = () => { clearTimeout(t); epResolve = null; r(); };
                port.postMessage({ type: 'flush', epoch: epochCounter });
              });
            }
            const clipWallMs = performance.now() - tClipStart;
            const totalWords = Math.max(1, aligner.getScriptWordCount());
            const finalAnchor = aligner.getAnchorWordIndex();
            const speechSec = Math.max(0.1, (forwardedFrames * 512) / 16000);
            return {
              forwardedFrames,
              clipWallMs: Number(clipWallMs.toFixed(1)),
              replayRtf: Number(((clipWallMs / 1000) / speechSec).toFixed(4)),
              finalAnchor,
              totalWords,
              completionPct: Number((aligner.getAnchorFraction() * 100).toFixed(2)),
              transcript: lastTranscript.join(' ')
            };
          };

          const silence = await runStudioClip(fix.normalScript, decodeB64(fix.silenceB64));
          const normal = await runStudioClip(fix.normalScript, decodeB64(fix.normalB64));
          const skipRecovery = await runStudioClip(fix.skipScript, decodeB64(fix.skipB64));
          vadWorker.terminate();
          port.close();
          await window.api.asrStudioStop();
          return { silence, normal, skipRecovery };
        })()`,
        60000
      )
      const studioRtf = Number((studioClipRes.normal.replayRtf || studioBench.loadedRtf || studioBench.rtf).toFixed(4))
      const studioFailures = []
      if (studioRtf > GATE3_LIMITS.studioMaxRtf) {
        studioFailures.push(`decodeRtf=${studioRtf} > ${GATE3_LIMITS.studioMaxRtf}`)
      }
      if (studioClipRes.silence.finalAnchor > GATE3_LIMITS.maxSilenceFalseAdvances) {
        studioFailures.push(`silence false anchor=${studioClipRes.silence.finalAnchor}`)
      }
      if (studioClipRes.normal.completionPct < GATE3_LIMITS.minWordCompletionPct) {
        studioFailures.push(`normal completion=${studioClipRes.normal.completionPct}%`)
      }
      if (studioClipRes.skipRecovery.completionPct < GATE3_LIMITS.minWordCompletionPct) {
        studioFailures.push(`skipRecovery completion=${studioClipRes.skipRecovery.completionPct}%`)
      }
      tierResults.studio = {
        tier: 'studio',
        status: studioFailures.length === 0 ? 'PASS' : 'FAIL',
        decodeRtf: studioRtf,
        callLoadRtf: Number((studioBench.loadedRtf ?? studioBench.rtf).toFixed(4)),
        p95ChunkMs: Number(studioBench.p95ChunkMs.toFixed(2)),
        ...studioClipRes,
        failures: studioFailures
      }
      console.log(`[Gate 3] studio metrics: RTF=${studioRtf} (callLoad=${tierResults.studio.callLoadRtf}), sil=${studioClipRes.silence.finalAnchor}, norm=${studioClipRes.normal.completionPct}%, skip=${studioClipRes.skipRecovery.completionPct}%`)
      if (studioFailures.length > 0) {
        failedTiers.push(tierResults.studio)
      }
    } else {
      tierResults.studio = {
        tier: 'studio',
        status: 'SKIPPED',
        reason: 'Studio model/runtime not downloaded in %APPDATA%\\OnAir\\asr-models'
      }
    }

    if (failedTiers.length > 0) {
      throw new Error(failedTiers.map((t) => `${t.tier}: ${t.failures.join('; ')}`).join(' | '))
    }

    return {
      gate: 'Gate 3 - Deterministic Voice-Sync Audio & Aligner Suite',
      passed: true,
      durationMs: Date.now() - t0,
      metrics: tierResults
    }
  } finally {
    if (cdp?.ws) {
      try {
        cdp.ws.close()
      } catch {
        /* ignore */
      }
    }
    if (child?.pid) {
      try {
        execSync(`taskkill /F /PID ${child.pid} /T`, { stdio: 'ignore' })
      } catch {
        /* ignore */
      }
    }
    await sleep(300)
    await removeTempRootSafely(scratchRoot, junctions)
  }
}

// ── Gate 4: Studio Sidecar & Overload Fallback Verification ───────────────────
async function runGate4() {
  const t0 = Date.now()
  console.log('\n[Gate 4] Verifying Studio sidecar utilityProcess + MessageChannelMain + overload fallback...')

  const scratchRoot = join(os.tmpdir(), `onair-gate4-${Date.now()}`)
  const electronExe = join(REPO_DIR, 'node_modules', 'electron', 'dist', 'electron.exe')
  await access(electronExe)
  await mkdir(scratchRoot, { recursive: true })

  try {
    // Compile isolated harness worker (uses real StudioOverloadTracker over MessagePort + utilityProcess)
    const workerOut = join(scratchRoot, 'gate4-sidecar-worker.cjs')
    esbuild.buildSync({
      stdin: {
        contents: `
          import { StudioOverloadTracker } from './src/main/studio-overload';
          const tracker = new StudioOverloadTracker();
          let port = null;
          let epoch = 1;
          process.parentPort.on('message', (ev) => {
            const msg = ev.data;
            if (!msg) return;
            if (msg.type === 'init') {
              if (typeof msg.epoch === 'number') epoch = msg.epoch;
              port = ev.ports && ev.ports[0];
              if (port) {
                port.on('message', (pev) => {
                  const cmd = pev.data;
                  if (!cmd) return;
                  if (cmd.type === 'reset') {
                    if (typeof cmd.epoch === 'number') epoch = cmd.epoch;
                    tracker.reset();
                  } else if (cmd.type === 'audio') {
                    port.postMessage({ type: 'partial', text: 'echo ok', epoch });
                  } else if (cmd.type === 'simulate_decode_burst') {
                    const overload = tracker.record(cmd.decodeMs, cmd.audioMs, cmd.queuedAudioMs || 0);
                    if (overload) {
                      port.postMessage({ type: 'overload', ...overload, epoch });
                    } else {
                      port.postMessage({ type: 'burst_ok', epoch });
                    }
                  } else if (cmd.type === 'dispose') {
                    try { port.close(); } catch {}
                    process.exit(0);
                  }
                });
                port.start();
              }
              process.parentPort.postMessage({ type: 'ready' });
            } else if (msg.type === 'dispose') {
              try { port?.close(); } catch {}
              process.exit(0);
            }
          });
        `,
        resolveDir: REPO_DIR,
        loader: 'ts'
      },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: workerOut
    })

    // Compile preload preserving sandbox:true + contextIsolation:true port forwarding invariant
    const preloadOut = join(scratchRoot, 'gate4-preload.cjs')
    await writeFile(
      preloadOut,
      `
const { contextBridge, ipcRenderer } = require('electron');
let queuedPorts = [];
ipcRenderer.on('onair:studio-port', (ev, payload) => {
  const port = ev.ports && ev.ports[0];
  if (!port) return;
  try {
    window.postMessage({ type: 'onair:studio-port', token: payload?.token }, '*', [port]);
  } catch {
    queuedPorts.push({ token: payload?.token, port });
  }
});
contextBridge.exposeInMainWorld('gateApi', {
  startSession: () => ipcRenderer.invoke('gate4:start'),
  stopSession: () => ipcRenderer.invoke('gate4:stop'),
  killImmediate: () => ipcRenderer.invoke('gate4:kill-immediate'),
  isRunning: () => ipcRenderer.invoke('gate4:is-running'),
  onOverload: (cb) => {
    const l = (_e, p) => cb(p);
    ipcRenderer.on('studio:overload', l);
    return () => ipcRenderer.removeListener('studio:overload', l);
  }
});
`,
      'utf-8'
    )

    // Bundle StudioSidecarBackend from voice-sync-session.ts directly into browser page
    const rendererBundle = esbuild.buildSync({
      stdin: {
        contents: `export { StudioSidecarBackend } from './src/renderer/src/audio/voice-sync-session';`,
        resolveDir: REPO_DIR,
        loader: 'ts'
      },
      bundle: true,
      write: false,
      format: 'iife',
      globalName: '__Gate4RendererCore',
      define: {
        'import.meta.url': '"file:///"',
        'import.meta.env': '{}'
      }
    })

    const htmlOut = join(scratchRoot, 'gate4.html')
    await writeFile(
      htmlOut,
      `<!doctype html><html><body><script>${rendererBundle.outputFiles[0].text}</script></body></html>`,
      'utf-8'
    )

    // Compile Electron main harness exercising real utilityProcess + MessageChannelMain + teardown
    const mainOut = join(scratchRoot, 'gate4-main.cjs')
    await writeFile(
      mainOut,
      `
const { app, BrowserWindow, MessageChannelMain, ipcMain, utilityProcess } = require('electron');
const { randomBytes } = require('crypto');
const path = require('path');

let win = null;
let activeChild = null;
let activeGen = 0;

function stopSession() {
  activeGen++;
  const child = activeChild;
  activeChild = null;
  if (!child) return Promise.resolve({ stopped: true, exitCode: null });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stopped: true, exitCode: code });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(-1);
    }, 1500);
    child.once('exit', (code) => finish(code));
    try { child.postMessage({ type: 'dispose' }); } catch {
      try { child.kill(); } catch {}
      finish(-1);
    }
  });
}

function killImmediate() {
  activeGen++;
  const child = activeChild;
  activeChild = null;
  if (child) {
    try { child.kill(); } catch {}
  }
}

app.setPath('userData', ${JSON.stringify(join(scratchRoot, 'electron-userdata'))});
app.whenReady().then(async () => {
  win = new BrowserWindow({
    show: false,
    width: 400,
    height: 300,
    webPreferences: {
      preload: ${JSON.stringify(preloadOut)},
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  });

  ipcMain.handle('gate4:is-running', () => activeChild !== null);
  ipcMain.handle('gate4:stop', async () => stopSession());
  ipcMain.handle('gate4:kill-immediate', () => {
    killImmediate();
    return { running: activeChild !== null };
  });
  ipcMain.handle('gate4:start', async () => {
    await stopSession();
    const gen = ++activeGen;
    const { port1, port2 } = new MessageChannelMain();
    const token = randomBytes(12).toString('hex');
    const child = utilityProcess.fork(${JSON.stringify(workerOut)}, [], { serviceName: 'onair-studio-asr' });
    activeChild = child;
    await new Promise((resolve, reject) => {
      let settled = false;
      child.on('message', (m) => {
        if (settled) return;
        if (m?.type === 'ready') { settled = true; resolve(); }
      });
      child.on('exit', (code) => {
        if (activeChild === child) activeChild = null;
        if (!settled) { settled = true; reject(new Error('utilityProcess exited ' + code)); }
      });
      child.postMessage({ type: 'init', epoch: gen }, [port1]);
    });
    win.webContents.postMessage('onair:studio-port', { token }, [port2]);
    return { ok: true, token };
  });

  await win.loadFile(${JSON.stringify(htmlOut)});

  const result = await win.webContents.executeJavaScript(\`(async () => {
    const { StudioSidecarBackend } = window.__Gate4RendererCore;
    const errors = [];
    window.addEventListener('error', (e) => errors.push(e.message || 'error'));
    window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));

    // 1. Clean start -> MessageChannelMain audio/partial -> dispose stop cycle
    const partialTexts = [];
    const s1 = new StudioSidecarBackend(() => window.gateApi.startSession(), () => window.gateApi.stopSession());
    await s1.boot(10000, 1, (ev) => { if (ev.type === 'partial') partialTexts.push(ev.text); }, (err) => errors.push(err));
    const runningDuring1 = await window.gateApi.isRunning();
    const frame = new Float32Array(8960);
    s1.sendAudio(frame);
    await new Promise((r) => setTimeout(r, 150));
    await s1.dispose();
    const runningAfter1 = await window.gateApi.isRunning();

    // 2. Rolling 10-chunk x 2 sustained-window overload detection -> clean fallback teardown
    const overloadEvents = [];
    let portRef = null;
    const origPostMsg = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (...args) {
      portRef = this;
      return origPostMsg.apply(this, args);
    };
    const s2 = new StudioSidecarBackend(
      () => window.gateApi.startSession(),
      () => window.gateApi.stopSession(),
      (payload) => overloadEvents.push(payload)
    );
    await s2.boot(10000, 2, () => {}, (err) => errors.push(err));
    MessagePort.prototype.postMessage = origPostMsg;

    // Feed 10 chunks @ RTF 1.15 -> window 1 ends WITHOUT triggering overload
    for (let i = 0; i < 10; i++) {
      portRef.postMessage({ type: 'simulate_decode_burst', decodeMs: 644, audioMs: 560, queuedAudioMs: 200 });
    }
    await new Promise((r) => setTimeout(r, 150));
    const afterWindow1Count = overloadEvents.length;

    // Feed 10 more chunks @ RTF 1.20 -> window 2 ends AND triggers overload
    for (let i = 0; i < 10; i++) {
      portRef.postMessage({ type: 'simulate_decode_burst', decodeMs: 672, audioMs: 560, queuedAudioMs: 250 });
    }
    await new Promise((r) => setTimeout(r, 150));
    const afterWindow2Count = overloadEvents.length;

    // Simulated fallback dispose on overload
    await s2.dispose();
    const runningAfterFallback = await window.gateApi.isRunning();

    // 3. Synchronous killImmediate teardown
    const s3 = new StudioSidecarBackend(() => window.gateApi.startSession(), () => window.gateApi.stopSession());
    await s3.boot(10000, 3, () => {}, (err) => errors.push(err));
    const killed = await window.gateApi.killImmediate();
    s3.port?.close?.();
    await new Promise((r) => setTimeout(r, 150));
    const runningAfterKill = await window.gateApi.isRunning();

    return {
      errors,
      partialTexts,
      runningDuring1,
      runningAfter1,
      afterWindow1Count,
      afterWindow2Count,
      overloadPayload: overloadEvents[0] || null,
      runningAfterFallback,
      syncKillRunningState: killed.running,
      runningAfterKill
    };
  })()\`);

  console.log('GATE4_RESULT=' + JSON.stringify(result));
  app.quit();
}).catch((err) => {
  console.error('GATE4_FATAL=', err);
  app.exit(1);
});
`,
      'utf-8'
    )

    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const run = spawnSync(electronExe, ['--no-sandbox', '--disable-gpu', mainOut], {
      env,
      encoding: 'utf8',
      timeout: 45000
    })
    if (run.status !== 0) {
      throw new Error(`Gate 4 Electron harness failed (${run.status}):\n${run.stdout}\n${run.stderr}`)
    }
    const line = (run.stdout || '')
      .split(/\r?\n/)
      .find((l) => l.startsWith('GATE4_RESULT='))
    if (!line) {
      throw new Error(`Missing GATE4_RESULT output:\n${run.stdout}\n${run.stderr}`)
    }
    const result = JSON.parse(line.slice('GATE4_RESULT='.length))
    if (result.errors.length > 0) {
      throw new Error(`Gate 4 renderer errors: ${result.errors.join('; ')}`)
    }
    if (!result.runningDuring1 || result.runningAfter1 !== false) {
      throw new Error(`Gate 4 start/stop cycle mismatch: ${JSON.stringify(result)}`)
    }
    if (!result.partialTexts.includes('echo ok')) {
      throw new Error(`Gate 4 MessageChannelMain roundtrip failed: ${JSON.stringify(result.partialTexts)}`)
    }
    if (result.afterWindow1Count !== 0 || result.afterWindow2Count !== 1) {
      throw new Error(
        `Gate 4 rolling 10-chunk overload mismatch: win1=${result.afterWindow1Count}, win2=${result.afterWindow2Count}`
      )
    }
    if (
      result.runningAfterFallback !== false ||
      result.syncKillRunningState !== false ||
      result.runningAfterKill !== false
    ) {
      throw new Error(`Gate 4 teardown check failed: ${JSON.stringify(result)}`)
    }

    return {
      gate: 'Gate 4 - Studio Sidecar & Overload Fallback Verification',
      passed: true,
      durationMs: Date.now() - t0,
      metrics: result
    }
  } finally {
    await sleep(200)
    await rm(scratchRoot, { recursive: true, force: true }).catch(() => {})
  }
}

// ── Gate 5: Clean Quit & Process Hygiene ──────────────────────────────────────
async function runGate5() {
  const t0 = Date.now()
  console.log('\n[Gate 5] Checking Windows process list for lingering OnAir or sidecar processes...')

  // Give OS scheduler a brief beat to reap just-exited worker processes
  await sleep(500)
  const tasklistOut = execSync('tasklist /FI "IMAGENAME eq OnAir.exe" /NH', { encoding: 'utf8' }).trim()
  const onAirMatches = tasklistOut
    .split(/\r?\n/)
    .filter((l) => /onair\.exe/i.test(l))
  const orphanedSidecars = listOnAirProcesses()

  if (onAirMatches.length > 0 || orphanedSidecars.length > 0) {
    killProcessesMatching(orphanedSidecars)
    throw new Error(
      `Process hygiene failure: OnAir.exe=${onAirMatches.length}, sidecar/orphans=${orphanedSidecars.length}`
    )
  }

  return {
    gate: 'Gate 5 - Clean Quit & Process Hygiene',
    passed: true,
    durationMs: Date.now() - t0,
    metrics: {
      lingeringOnAirExeCount: onAirMatches.length,
      orphanedSidecarCount: orphanedSidecars.length
    }
  }
}

function printSummaryTable(report) {
  console.log('\n==================== ONAIR RELEASE QUALIFICATION SUMMARY ====================')
  const rows = [
    ['Gate 1: Build, Test & Packaging', report.gates.gate1.passed ? 'PASS' : 'FAIL', `${report.gates.gate1.metrics?.vitestTestsPassed ?? '?'} tests, 0 forbidden bins, 0 net/UI leaks`],
    [
      'Gate 2: S9 UI, Smoothness & Idle',
      report.gates.gate2.passed ? 'PASS' : 'FAIL',
      report.gates.gate2.metrics
        ? `${report.gates.gate2.metrics.smoothnessAvgFps} FPS (${report.gates.gate2.metrics.smoothnessOver33MsPct}% >33ms), ${report.gates.gate2.metrics.idleMemory.taskManagerMemoryMb} MB (${report.gates.gate2.metrics.idleMemory.processCount} procs)`
        : report.gates.gate2.error
    ],
    [
      'Gate 3: Standard WASM Audio',
      report.gates.gate3.metrics?.standard?.status ?? 'FAIL',
      report.gates.gate3.metrics?.standard
        ? `RTF ${report.gates.gate3.metrics.standard.decodeRtf}, sil=${report.gates.gate3.metrics.standard.silence.finalAnchor}, norm=${report.gates.gate3.metrics.standard.normal.completionPct}%, skip=${report.gates.gate3.metrics.standard.skipRecovery.completionPct}%`
        : report.gates.gate3.error
    ],
    [
      'Gate 3: High-Accuracy WASM Audio',
      report.gates.gate3.metrics?.['high-accuracy']?.status ?? 'FAIL',
      report.gates.gate3.metrics?.['high-accuracy']
        ? `RTF ${report.gates.gate3.metrics['high-accuracy'].decodeRtf}, sil=${report.gates.gate3.metrics['high-accuracy'].silence.finalAnchor}, norm=${report.gates.gate3.metrics['high-accuracy'].normal.completionPct}%, skip=${report.gates.gate3.metrics['high-accuracy'].skipRecovery.completionPct}%`
        : report.gates.gate3.error
    ],
    [
      'Gate 3: Studio Native Audio',
      report.gates.gate3.metrics?.studio?.status ?? 'SKIPPED',
      report.gates.gate3.metrics?.studio?.reason ||
        (report.gates.gate3.metrics?.studio
          ? `RTF ${report.gates.gate3.metrics.studio.decodeRtf}, norm=${report.gates.gate3.metrics.studio.normal?.completionPct}%`
          : 'not run')
    ],
    [
      'Gate 4: Studio Sidecar & Overload',
      report.gates.gate4.passed ? 'PASS' : 'FAIL',
      report.gates.gate4.metrics
        ? `win1=${report.gates.gate4.metrics.afterWindow1Count}, win2=${report.gates.gate4.metrics.afterWindow2Count}, syncKill=${!report.gates.gate4.metrics.runningAfterKill}`
        : report.gates.gate4.error
    ],
    [
      'Gate 5: Clean Quit & Hygiene',
      report.gates.gate5.passed ? 'PASS' : 'FAIL',
      report.gates.gate5.metrics
        ? `OnAir.exe=${report.gates.gate5.metrics.lingeringOnAirExeCount}, orphans=${report.gates.gate5.metrics.orphanedSidecarCount}`
        : report.gates.gate5.error
    ]
  ]

  for (const [label, status, detail] of rows) {
    console.log(`${label.padEnd(36)} | ${status.padEnd(8)} | ${detail}`)
  }
  console.log('=============================================================================')
  console.log(`VERDICT: ${report.verdict}`)
  console.log(`Report saved to: ${REPORT_PATH}`)
}

async function main() {
  const startedAt = new Date().toISOString()
  // Ensure clean baseline before Gate 1/2
  const initialProcs = listOnAirProcesses()
  if (initialProcs.length > 0) killProcessesMatching(initialProcs)

  const gates = {
    gate1: { passed: false },
    gate2: { passed: false },
    gate3: { passed: false },
    gate4: { passed: false },
    gate5: { passed: false }
  }

  let verdict = 'GO'
  const runGate = async (key, fn) => {
    try {
      gates[key] = await fn()
    } catch (err) {
      verdict = 'NO-GO'
      gates[key] = {
        gate: key,
        passed: false,
        error: err instanceof Error ? err.message : String(err)
      }
      console.error(`[${key} FAILED]`, gates[key].error)
    }
  }

  const onlyGateArg = process.argv.find((a) => a.startsWith('--gate='))?.split('=')[1]
  if (onlyGateArg === '3') {
    await runGate('gate3', runGate3)
  } else if (onlyGateArg === '4') {
    await runGate('gate4', runGate4)
  } else {
    await runGate('gate1', runGate1)
    if (gates.gate1.passed) {
      await runGate('gate2', runGate2)
      await runGate('gate3', runGate3)
      await runGate('gate4', runGate4)
    } else {
      verdict = 'NO-GO'
    }
  }
  await runGate('gate5', runGate5)

  const report = {
    startedAt,
    completedAt: new Date().toISOString(),
    hardware: getHardwareSpecs(),
    verdict,
    gates
  }

  await writeFile(REPORT_PATH, JSON.stringify(report, null, 2), 'utf-8')
  printSummaryTable(report)
  process.exitCode = verdict === 'GO' ? 0 : 1
}

await main()
