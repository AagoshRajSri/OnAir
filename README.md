# OnAir - Floating Reader Companion

**OnAir** is a lightweight Windows desktop companion that displays any text in a floating, freely resizable, always-on-top window with Word-style reading controls, instant clipboard transfer, and a secure local WebSocket bridge for live browser streaming.

---

## Features

### Floating Frameless Reader (Phase 1)
- **Screen-capture, taskbar & cursor invisibility**: Protected by default via `setContentProtection(true)` (`WDA_EXCLUDEFROMCAPTURE`) + `skipTaskbar: true` (toggleable in **Settings → Window**), hiding OnAir from Zoom, Teams, Google Meet, Discord, OBS, Windows Game Bar, Snipping Tool, taskbar, and Alt+Tab / share pickers while locking DOM cursor glyphs to neutral `default` (`data-capture-protected="true"`) so buttons, text panes, and resize edges never betray hover states. Supports unified `Ctrl+Alt+R` recovery (across Hide, Minimize, `--hidden` startup, and single-instance icon relaunch) plus optional **Start hidden at Windows login** (`--hidden`).
- **Ghost Mode (click-through) & keyboard mid-share sizing**: Press `Ctrl+Alt+G` for zero-tell mouse pass-through (`win.setIgnoreMouseEvents(true)`, non-persisted with conflict-guarding and auto-exit on `Ctrl+Alt+S`/`P` or relaunch), signaled cleanly by a **2.5 px left-edge amber glow strip** (`.ghost-edge-glow`) that consumes zero reading space; cycle practical presets via `Ctrl+Alt+W`, snap to default via `Ctrl+Alt+Home`, and resize mid-call via `Ctrl+Alt+Shift+Arrows`.
- **Always on top**: Runs at `screen-saver` level so it stays pinned above presentations and full-screen meetings while hidden from viewers.
- **Frameless shadowless transparent window**: Supports DPI-aware custom 8-edge/corner resizing (down to `180×110` including the bottom-left exterior drag gutter) and compositor alpha opacity (`--win-opacity`) with a clean shadowless card.
- **Camera top-center & custom default bounds**: First-run placement centers the visible card below the webcam flush with the top edge (`computeTopCenterBounds`). Includes a **Snap** (`Top`) quick button, **Use Current** capture, editable custom `W`/`H`/`X`/`Y` default bounds, **Reset**, and **Always open at default location & size** on launch (preserving current window size when no custom default is saved).
- **Unobstructed compact mode & left-only scrollable docks**: When resized below `320×200` (down to `180×110`), top chrome collapses and controls move cleanly outside into a single **left-side** vertical pill dock (window, file/paste/edit/AI/mode, hide, and `Close` at the end) plus an exterior bottom navigation dock—leaving the right edge completely clear. Both the compact left dock and the standard top bar's left action group support smooth scrolling with hidden scrollbars (`scrollbar-width: none` / `::-webkit-scrollbar`) and progressive edge-fade overflow cues, paired with unified `16×16` SVG icons, one-word in-DOM `data-tooltip` labels, and automatic `Scroll` label hiding below `380 px` stage width.
- **Drag & lock controls**: Dedicated 10 px top drag strip + exterior circular drag handle, with position Lock (`Ctrl+Alt+L`) pinning always-on-top while keeping drag and resize active.
- **Zero-shift overlay toolbar**: 32 px toolbar keeping all reading/window actions horizontally scrollable on the left (wheel-to-horizontal scrolling + fade-edge cues, right window controls pinned with `Close` at the end). In `Hover` mode, `.toolbar-overlay` floats as an `absolute` top overlay so hovering never shifts or reflows reading text; also supports `Always` and `Minimal` visibility modes (auto-collapsed below `100 px` height).
- **Capture-safe in-DOM UI & context menu**: Right-click menu, portaled settings dropdowns (`createPortal` to `document.body` to prevent `backdrop-filter` offset), color pickers, and one-word tooltips render purely in-DOM inside the protected HWND with zero external Chromium/Win32 popup leaks (uses Drag & Drop or `Ctrl+Alt+V` while sharing if avoiding the OS File Open dialog).
- **Clean exit & GitHub Releases auto-updater (`electron-updater`)**: `before-quit` explicitly tears down global shortcuts, active AI streams, clipboard watcher, bounds timer, and awaits `stopAllBridges()` (with a 1,500 ms guard) so zero processes linger in Task Manager. Packaged builds include an in-DOM **Updates** section under **Settings → Window** (`autoDownload = false`, `autoInstallOnAppQuit = true`, `isUpdateInstalling` handoff, zero native `Notification` or `dialog` popups; upload `latest.yml` and `.blockmap` alongside `OnAir Setup <version>.exe` on each GitHub Release).
- **Window size presets**: Column (398×678), Compact (438×438), Wide (938×398), and Stage (1280×720).
- **State persistence**: Remembers window position and dimensions across restarts with disconnected multi-monitor overlap recovery.

### Typography, Optics & High-Contrast Themes
- **Zero re-render styling**: High-performance CSS custom properties power instant theme and font changes without DOM thrashing.
- **Vision-science responsive optics (`responsiveScale`)**: `ResizeObserver` dynamically adapts stage typography, measure-based leading, and dark-polarity halation micro-tracking to fill ultra-wide bars while preserving $\ge 3$ readable lines vertically and scaling cleanly into compact narrow panes.
- **Optical teleprompter visibility**: Upper-third (`39%`) camera-aligned focus band (`Focus` toggle + directional ticks), overflow-aware peripheral scroll fade (`edgeFade`), smart soft-wrap reflow for PDFs/copied prose (`Reflow`), edge-to-edge progress track, and speech time-remaining telemetry HUD.
- **Customizable typography**: Font size (8–200 px), weight (100–900), line height (1.0–3.0), letter spacing (-2–10 px), padding (0–80 px), text shadow/glow, optional max readable column width, and X/Y beam-splitter mirroring.
- **System & custom fonts**: Segoe UI, Arial, Calibri, Cambria, Consolas, Georgia, Times New Roman, Verdana, or any locally installed font.
- **Direct font scaling**: `Ctrl + Mouse Wheel` increments or decrements font size by 2 px per notch.
- **6 WCAG AAA high-contrast presets** (> 11:1 contrast ratio):
  - **Obsidian** (default dark)
  - **Midnight** (deep navy)
  - **Forest** (calming dark green)
  - **Warm Charcoal** (soft sepia dark)
  - **OLED Black** (pure black, > 18:1 contrast)
  - **Slate** (cool graphite)
  - Plus full user **Custom** foreground/background and chrome accent/surface colors.

### Reading, Tabs & Navigation
- **Multi-tab answer workspace**: Each imported document or mirrored answer can open in its own tab (`Ctrl+Alt+V`, file import, or OnAir Bridge); optional **Open last pasted item on startup** setting (default launches a clean blank `New tab`).
- **Prev/Next navigation**: Step between previous/next answers via the bottom navigation arrows (`←` / `→`), or toggle **Page-by-page view** (`Intl.Segmenter` sentence spans `<span data-i="n">` with `15%` highlight tint).
- **Continuous auto-scrolling**: `requestAnimationFrame`-driven smooth scrolling (`10–400 px/s`, default `60 px/s`) with clamped frame steps (`<= 50 ms`), manual scroll interception, hover pause, optional **Auto-scroll on LLM stream** (`autoScrollOnStream`), loop, and end-of-text banner.

### Input, Live Editing & File Importers
- **Live dynamic edit mode**: Toggle inline editing (`Ctrl+E` or toolbar **Edit**) with live auto-save across tab switches, **Revert** snapshot recovery, and `Ctrl+Enter` / `Esc` exit.
- **Global clipboard hotkey**: `Ctrl+Alt+V` instantly imports clipboard content into a new session.
- **Clipboard watcher**: Optional 500 ms polling watcher with visual indicator dot on the drag strip.
- **Drag-and-drop import**: Drop plain text or supported document files straight onto the window.
- **Supported file formats**:
  - `.txt`: Automatic encoding detection for UTF-8 (with or without BOM), UTF-16 LE/BE, and Windows-1252.
  - `.pdf`: Fast text extraction via `pdfjs-dist` (scanned PDFs with < 20 characters trigger an OCR notification).
  - `.docx`: Paragraph-preserved text extraction via `mammoth`.
- **Text normalization**: Automatic newline normalization (CRLF/CR → LF), trailing whitespace stripping, and 3+ blank line collapsing.

### Localhost Browser Bridge & Extension (Phase 2)
- **Local WebSocket Bridge**:
  - Main process binds strictly to `127.0.0.1:47821` (never `0.0.0.0`).
  - Strict `Origin` header check verifies connections originate from `chrome-extension://<bridgeExtensionId>`.
  - Constant-time 64-char hex pairing token comparison (`crypto.timingSafeEqual`) eliminates timing attack oracles.
  - Rejection with WebSocket close code **`1008`** (Policy Violation) for invalid tokens, bad origins, unconfigured extension IDs, or non-hello initial frames.
  - Strict monotonic packet sequencing (`seq`) drops out-of-order and duplicated frames.
  - Automatic `ping`/`pong` keepalive (25 s plain-text `'ping'` answered at Cloudflare's edge without waking hibernated Durable Objects, 10 s pong timeout, and 35 s / 40 s zombie socket recovery) plus a 1-minute `chrome.alarms` wakeup keeps Manifest V3 service workers alive across long idle periods.
  - Graceful `EADDRINUSE` handling: surfaces an informative error state in Settings without crashing the app.
- **Chrome Extension (Manifest V3)**:
  - Bundled via esbuild into `extension/dist/`.
  - Least-privilege permissions: only `["contextMenus", "storage", "alarms"]` (no cookies, history, tabs, or `<all_urls>`).
  - Scoped `host_permissions` strictly for validated providers (`https://chatgpt.com/*`, `https://claude.ai/*`).
  - DOM `MutationObserver` with 50 ms leading + trailing throttle so streaming updates render smoothly and the final response chunk is never dropped.
  - Automatic streaming state detection with a 1,500 ms idle finalization fallback.
  - Universal right-click **"Send to reader"** context menu (`contexts: ["selection"]`) allows sending highlighted text from any website without requiring elevated permissions.
  - Per-tab mirroring toggle stored in `chrome.storage.session`.
- **In-Place Dynamic Streaming**:
  - Updates matching active `bridgeId` replace text in-place via `requestAnimationFrame`-coalesced updates, preserving user `scrollTop` and clamping `sentenceIndex` dynamically if text length shrinks.
  - New bridge IDs automatically create clean separate sessions.
  - **Stream only new answers** (`streamOnlyNew` fresh-start mode) skips already-settled chat replies when enabling mirroring so only newly arriving answers stream to OnAir.
- **Settings UI**:
  - Dedicated Browser Bridge section supporting **Local (`127.0.0.1`)** and **Remote Room (E2EE)** modes, live status badges, editable port / Extension ID / Relay Worker URL, and copyable pairing credentials.

### Remote Room Relay (Cloudflare Workers + Zero-Trust E2EE)
Stream live ChatGPT/Claude answers from **Laptop B** (Chrome + OnAir Bridge) to **Laptop A** (OnAir Desktop) across any Wi-Fi or network with **zero extra downloads** (no VPN, no Tailscale, no port forwarding) and **zero trust in the relay server**:
- **Zero-Trust E2EE (`src/shared/relay-crypto.ts`)**: Pairing code `OA1.<roomId>.<secret>` keeps the 256-bit secret out of the relay URL; HKDF-SHA256 derives a non-extractable AES-256-GCM key with per-frame 96-bit random IVs and AAD binding (`OA1|roomId|role|sid|seq`).
- **Windows DPAPI Secret Isolation**: Only the public `remoteRoomId` is saved in `settings.json`; the full pairing code is encrypted at rest in `userData/secrets.enc` via `safeStorage` and copied directly to the clipboard from the main process.
- **Cloudflare Workers Free Plan (`relay/`)**: Standalone Durable Object (`RelayRoom` with `new_sqlite_classes` and WebSocket Hibernation API) forwards opaque `{ v, role, sid, seq, iv, ct }` ciphertext envelopes with **0 bytes** written to Durable Object storage.

#### Deploying Your Relay (3 Steps)
```bash
cd relay && npm install
npx wrangler login && npx wrangler deploy
```
1. Copy the deployed `https://onair-relay.<subdomain>.workers.dev` URL printed by Wrangler.
2. On **Laptop A (OnAir Desktop)** → **Settings → Browser Bridge**: switch **Bridge Mode** to **Remote Room (E2EE)**, paste the Worker URL, click **Generate New Room**, and click **Copy Pairing Code**.
3. On **Laptop B (Chrome → OnAir Bridge popup)** → **Connection → Remote Room (E2EE)**: paste the Worker URL and Pairing Code, click **Save & Connect**, then toggle **Mirror this tab** on ChatGPT or Claude.

### Speed Engine & Streaming AI Pipeline (Phase 3)
- **Reading Modes (`Ctrl+Alt+M` to cycle)**:
  - **Flow**: Default smooth paragraph & sentence navigation.
  - **RSVP**: Rapid Serial Visual Presentation with Optimal Recognition Point (ORP) accent character locked to a fixed horizontal center reticle (zero horizontal jitter), 150–1,000 WPM (step 25, default 350 WPM), and punctuation pause multipliers (`, ; :` 1.5×, `. ! ?` 2.2×, `\n\n` 2.8×). Keyboard controls: `Space` play/pause, `Left`/`Right` step 1 word (`Shift` steps 10 words), `Up`/`Down` ±25 WPM.
  - **Bionic**: Configurable prefix-bolded fixation scanning (20–70%, default 40%).
- **Direct Main-Process AI Streaming (`src/main/ai/`)**:
  - Native Node `fetch` SSE & Ollama NDJSON streaming with zero vendor SDK bloat and a 15-second connection timeout.
  - Supports **Local Ollama** (`http://127.0.0.1:11434` / `localhost`, zero API key) plus **OpenAI**, **Anthropic**, **Gemini**, and **Groq**.
  - 16 ms (~60 Hz) leading + trailing chunk coalescer prevents React render thrashing during 300+ tok/s bursts.
- **Quick-Prompt Bar (`Ctrl+Alt+P`)**:
  - Inline prompt input + 1-click transform chips (**Summarize**, **Bullets**, **Simplify**) operating on the active session.
  - Streams directly into a new session (`flow`, `rsvp`, or `bionic`) while preserving the pre-prompt session for instant `Ctrl+Alt+B` revert.
  - `Esc` or **Stop** cancels the `AbortController` immediately and saves any partial output as a valid session.
- **DPAPI Encrypted Key Storage (`src/main/secrets.ts`)**:
  - Cloud API keys are encrypted at rest via Electron `safeStorage` (Windows DPAPI) in `userData/secrets.enc`. Write-only inputs in **AI & Speed Engine** Settings display `"Saved (encrypted)"` + **Clear** without ever reading raw keys back into the renderer.

---

## Security Architecture

| Boundary | Policy | Implementation |
|---|---|---|
| **Renderer Sandbox** | Fully isolated | `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` |
| **Preload Bridge** | Typed IPC only | APIs strictly exposed via `contextBridge` (`window.api`); zero raw IPC channels exposed |
| **Network Binding** | Loopback only | WebSocket server bound strictly to `127.0.0.1` (never `0.0.0.0`) |
| **Extension Auth** | Timing-safe check | Pairing token validated via `crypto.timingSafeEqual`; Origin validated to exact extension ID |
| **Attack Rejection** | Fast fail | WebSocket code `1008` issued immediately on auth failure, origin mismatch, or invalid handshake |
| **Extension Scope** | Least privilege | Manifest V3 permissions restricted to `["contextMenus", "storage", "alarms"]`; no wildcards or broad hosts |
| **AI Network Boundary** | Main process only | All HTTP/SSE/NDJSON requests execute solely in `src/main/ai/`; renderer & preload stay 100% offline |
| **API Key Storage** | DPAPI encrypted | Secrets encrypted at rest in `userData/secrets.enc` via `safeStorage`; renderer only queries `secretsHasKey` boolean |
| **Screen Capture** | Excluded (`WDA_EXCLUDEFROMCAPTURE`) | `setContentProtection(true)` + `skipTaskbar: true` default on across lifecycle & display hooks; Ghost Mode (`Ctrl+Alt+G`) click-through + `data-capture-protected` cursor lock; zero external popup HWNDs (`ContextMenu`, selects, color pickers, tooltips rendered in-DOM) |

*Live runtime verification (`netstat` + `ws` client probes on `127.0.0.1:47821`): confirmed loopback-only `LISTENING` socket owned by `OnAir.exe` and `1008` policy rejection for foreign `Origin`, missing pairing token, and invalid handshake.*

---

## Development & Testing

### Prerequisites
- Node.js LTS (v22.x)
- Windows 10 (22H2) or Windows 11 64-bit

### Running the App
```bash
# Start desktop app in development mode
npm run dev

# Run ESLint across renderer, main, and preload sources
npm run lint

# Run TypeScript type check across all targets (app, node, extension)
npm run typecheck

# Run full Vitest test suite (133 tests)
npm test

# Build production bundles
npm run build

# Package Windows NSIS Installer (dist/OnAir Setup 1.2.0.exe + latest.yml + .blockmap)
npm run build:win
```

### Building the Chrome Extension
```bash
# Bundle extension into extension/dist/
node extension/build.mjs
```
Then in Chrome:
1. Navigate to `chrome://extensions`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select `extension/dist/`.
4. Copy the generated Extension ID into **OnAir Settings $\rightarrow$ Browser Bridge $\rightarrow$ Chrome Extension ID**.

---

## Benchmarks & Performance Reports

### 1. Phase 1 §9 Latency, Smoothness & Memory Protocol (Packaged Build)
Measured directly on the packaged build (`dist/win-unpacked/OnAir.exe`, Electron `45.5.0`) via `scripts/verify-phase1-s9.mjs` with `FR_METRICS=1` (`33` trials per latency metric with first `3` warm-up trials discarded $\rightarrow$ `30` measured trials). `clipboard-transfer` reads from real Windows clipboard population and `show-window` toggles visibility through the main-process window handler via CDP.

**Test Host & Environment:**
- **CPU**: `13th Gen Intel(R) Core(TM) i7-1360P` (12 cores / 16 logical processors, 2200 MHz max clock)
- **RAM**: `15.65 GB`
- **GPU**: `Intel(R) Iris(R) Xe Graphics` (`Parsec Virtual Display Adapter` also present)
- **OS**: `Microsoft Windows 11 Home Single Language` (`10.0.26300`, Build `26300`, 64-bit)
- **Primary Display**: `1536×864` logical (`125%` DPI scaling / `1920×1080` physical)

| Metric | Workload | Measured Trials | Median | P95 | Min / Max | Spec Target |
|---|---|---:|---:|---:|---:|---|
| `show-window` | Hide $\rightarrow$ Show (`win.show()`) | 31 | **3.367 ms** | **5.963 ms** | 1.457 / 6.923 ms | Median `< 300 ms` |
| `clipboard-transfer` | ~1,000 chars | 30 | **24.657 ms** | **33.219 ms** | 2.299 / 33.628 ms | Median `< 200 ms` |
| `clipboard-transfer` | ~50,000 chars | 30 | **26.051 ms** | **33.732 ms** | 7.408 / 34.587 ms | Median `< 200 ms` |
| `content-display` | ~1,000 chars | 30 | **23.450 ms** | **32.100 ms** | 1.300 / 32.700 ms | Median `< 100 ms` |
| `content-display` | ~50,000 chars | 30 | **24.700 ms** | **32.500 ms** | 6.100 / 33.000 ms | Median `< 100 ms` |
| `theme-switch` | Theme swatch (~50k chars) | 30 | **25.100 ms** | **32.400 ms** | 17.400 / 32.600 ms | Median `< 100 ms` |
| `session-switch` | ~100,000 chars | 30 | **22.250 ms** | **34.200 ms** | 19.100 / 34.400 ms | Median `< 300 ms` |
| `Smoothness` | 10 s auto-scroll @ speed `200` | 10 s run | **60.057 FPS** avg | **0.0%** > 33 ms | — | $\ge$ 55 FPS, $\le$ 1% > 33 ms |
| `Idle memory` | 60 s idle, 4 processes (no flags) | 4 procs | **107.58 MB** *(Task Mgr)* | — | 195.86 MB private commit / 361.48 MB total WS | Proposed `< 250 MB` |

*(Task Manager's `Memory` metric sums `WorkingSetPrivate` across all 4 `OnAir.exe` processes without double-counting shared Chromium binaries. Note on measurement path: synthetic `WM_HOTKEY` global keystrokes are isolated in non-interactive Windows shells, so `scripts/verify-phase1-s9.mjs` invokes `window.api.windowApply({ hidden })` and `window.api.clipboardImport()` over CDP after real Windows clipboard updates; this bypasses OS `WM_HOTKEY` queue dispatch before `metrics.start()` and converges on the identical `win.show()` -> `win.on('show')` and `importFromClipboard()` -> double-`rAF` pipelines.)*

---

### 2. Localhost Bridge & Streaming Performance (Phase 2)
Measured end-to-end latency from local WebSocket frame arrival through the Electron main bridge, IPC relay, and React renderer to completion of two consecutive animation frames (`FR_METRICS=1`).

- **Protocol**: Local WebSocket over `ws://127.0.0.1:47821`
- **Payload**: Incremental streaming sentences mimicking live AI response chunks
- **Automated harness**: `scripts/verify-step6-e2e.mjs`
- **Target**: Median < 150 ms

| Metric | Result | Target | Margin |
|---|---:|---:|---:|
| Total trials | 33 | — | — |
| Discarded warmup trials | 3 | — | — |
| Measured trials | 30 | — | — |
| **Median latency** | **16.821 ms** | **< 150 ms** | **8.9× faster** |
| P95 latency | 33.484 ms | < 250 ms | 7.5× faster |
| Minimum latency | 0.784 ms | — | — |
| Maximum latency | 33.837 ms | — | — |

---

### 3. Speed Engine & Streaming AI Performance (Phase 3)
Measured directly on the packaged Electron build (`dist/win-unpacked/OnAir.exe`) via `scripts/verify-phase3-e2e.mjs` with `FR_METRICS=1` (33+ trials per local metric, first 3 warm-up trials discarded), strictly separating AI network latency from local renderer paint timing.

| Metric | Category | Trials (Measured) | Median | P95 | Target (Median / P95) |
|---|---|---:|---:|---:|---|
| `mode-switch` | Local | 36 (33) | **36.8 ms** | **39.5 ms** | < 100 ms / < 200 ms |
| `ai-chunk-paint` | Local | 42 (39) | **25.6 ms** | **32.4 ms** | < 33 ms / < 66 ms |
| `rsvp-jitter` | Local | 39 (36) | **7.8 ms** | **18.1 ms** | < 16 ms / < 32 ms |
| `ai-ttft-<provider>` | AI / Network | 2 | 50.87 / 3.39 ms | — | Report only (separated) |
| `ai-tps-<provider>` | AI / Network | 2 | 32.99 / 38.87 tok/s | — | Report only (separated) |
| RSVP reticle center drift | Visual | 20 words | **0.00 px** | — | 0 px |

---

## Test Coverage Summary

OnAir maintains **133 automated tests across 20 test suites** (100% passing):

1. **`tests/normalize.test.ts`** (10 tests): CRLF/CR normalization, NUL stripping, trailing whitespace trimming, newline collapsing, edit mode constraints.
2. **`tests/storage.test.ts`** (8 tests): Session history pruning, 7-day retention limit, 20-session cap, sort order integrity, default settings (`streamOnlyNew`, `autoScrollOnStream`, `alwaysOpenAtTopCenter`, `defaultBounds`).
3. **`tests/themes.test.ts`** (4 tests): WCAG AAA contrast ratio mathematical verification for all presets (Obsidian, Slate, OLED Black $\ge 18:1$).
4. **`tests/metrics.test.ts`** (4 tests): Trial counter persistence across restarts, metric file parsing, disabled state handling, Phase 3 local vs AI metric recording.
5. **`tests/sentences.test.ts`** (11 tests): `Intl.Segmenter` splitting, paragraph indexing, directional paragraph navigation, sentence clamping on text shrinkage.
6. **`tests/bridge.test.ts`** (7 tests): Port & token generation, timing-safe auth, close code 1008 rejection cases, seq ordering, ping/pong, `EADDRINUSE` resilience, `streamOnlyNew` config sync.
7. **`tests/importers.test.ts`** (8 tests): UTF-8 BOM, Windows-1252, selectable PDF extraction, scanned PDF detection, DOCX extraction, oversized file rejection (>10 MB).
8. **`extension/tests/providers.test.ts`** (14 tests): ChatGPT & Claude DOM adapters against HTML fixtures, streaming indicator detection, 50 ms leading/trailing throttle controller, 1500 ms idle finalization fallback, `syncNow()`, re-enable `seq` monotonic emission, and `streamOnlyNew` filtering.
9. **`tests/secrets.test.ts`** (6 tests): Phase 3 default contracts, DPAPI `safeStorage` round-trip, zero plaintext on disk (`secrets.enc`), unavailability refusal, multi-provider deletion.
10. **`tests/rsvp.test.ts`** (5 tests): ORP index buckets (`1..14+`), punctuation-aware lossless splitting, pause multipliers (`1.5×`, `2.2×`, `2.8×`), 300 WPM timing accuracy (50 words in 10 s).
11. **`tests/bionic.test.ts`** (4 tests): Prefix length calculation, strength clamping, lossless reconstruction across newlines/punctuation.
12. **`tests/sse-parser.test.ts`** (8 tests): Split multi-byte UTF-8 / TCP chunk boundaries, `[DONE]` & provider SSE/NDJSON parsers, 16 ms coalescing, HTTP 401/429 error toasts, mid-stream `AbortController` cancellation, localhost-only Ollama URL validation.
13. **`tests/optics-reflow.test.ts`** (9 tests): Smart PDF/copy soft-wrap recovery (`reflowWrappedText`), heading & `Key: Value` preservation, speech duration telemetry, viewport-responsive & compact optical font scaling (`computeStageOptics`), dark-polarity tracking, dynamic RSVP sizing, and `AutoScroller` frame clamping & streaming overflow lifecycle.
14. **`tests/window-bounds.test.ts`** (3 tests): Camera top-center placement (`computeTopCenterBounds`), secondary monitor workArea clamping, and custom `defaultBounds` resolution (`resolveDefaultBounds`).
15. **`tests/window-protection.test.ts`** (10 tests): `setContentProtection(true)` + `skipTaskbar: true` pre-show enforcement, `ready-to-show`/`restore`/display-change re-assertion, protected hide-on-minimize routing, unified `showReaderWindow()`/`hideReaderWindow()` recovery without `setSkipTaskbar` churn, `--hidden` startup suppression, packaged-only `openAtLogin` login-item sync, Ghost Mode pass-through & anti-lockout guards, DPI-safe keyboard resize/preset clamping, and conflict-free global shortcut registration (`Ctrl+Alt+G`, `W`, `Home`, `Shift+Arrows`, `S`, `P`).
16. **`tests/ui-compact.test.ts`** (6 tests): Unified `16×16` SVG `Icons` rendering without Unicode/emoji fallbacks across `Toolbar`, `Reader`, `RsvpView`, and `PromptBar`; `Scroll` label auto-hiding under `380px`; left-only scrollable toolbars with hidden scrollbars, fade-edge scroll cues, and enlarged small-window dock icons; and left-edge `.ghost-edge-glow` overlay replacing `.ghost-pill`.
17. **`tests/relay-crypto.test.ts`** (5 tests): `OA1.<roomId>.<secret>` pairing code encoding/decoding, HKDF-SHA256 + AES-256-GCM round-trip, AAD tamper rejection, and wrong-key rejection.
18. **`relay/tests/relay.test.ts`** (3 tests): Cloudflare Durable Object `RelayRoom` capacity caps, role isolation (`sender ↔ receiver`), and `256 KiB` frame size enforcement.
19. **`tests/relay-client.test.ts`** (4 tests): Main-process E2EE relay client decryption, content forwarding, monotonic replay rejection, and encrypted welcome/config reply.
20. **`tests/updater.test.ts`** (4 tests): Dev-mode `!app.isPackaged` no-op guard, `checking → available → downloading → downloaded` state transitions, error handling, and `quitAndInstall(false, true)` handoff.
