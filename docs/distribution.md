# Distribution, setup and accounts

## Packaging — standalone Windows installer

`npm run package` (= `scripts/build.ps1`) produces an NSIS installer under `src-tauri/target/release/bundle/nsis/`. Chain: build the renderer → fetch a portable `node.exe` → stage `core/`, `python/`, `adobe-cep/`, `dist/` and the setup script into `src-tauri/resources/` → `tauri build`.

**Mandatory rule for every runtime dependency.** Adding a Node/Python package, a model, weights, a binary, a DLL, a script or an asset must, **in the same change**, update: (1) the relevant manifest or requirements file, (2) the staging in `scripts/build.ps1`, (3) the idempotent install/repair path, (4) the post-install scan that actually imports or runs the dependency inside the packaged runtime, and (5) `test/packaging.test.cjs`. A successful check in dev never proves the installer is complete: before publishing, build the installer, audit `src-tauri/resources/`, and validate the runtime from a clean or repaired install.

- **The core is bundled as a resource**, not as an `externalBin`: `bundle.resources: ["resources/**/*"]` with an anchor file so the glob also matches in dev. In release, the Rust shell launches `resources/bin/node.exe` on `resources/core/server.js` with paths resolved through `app.path().resource_dir()`. The spawn lives in `.setup()` (the handle is needed for `resource_dir`), the child is kept in managed state and killed on exit. Dev is unchanged (Node from `PATH`, code from the repo).
- **Writable home** = `%LOCALAPPDATA%\NetsuRush`, overridable with `NR_HOME`. `loadConfig()` reads `NR_HOME/nr.config.json` first, then the legacy in-repo file. The NSIS installer is `installMode: currentUser` (no admin), so the code is installed read-only and the config plus the provisioned runtime live in the home folder, outside the install.

## First-run setup

`SetupGate` wraps the shell (not the detached window). At boot the renderer calls `setup:status`; if the venv or ffmpeg is missing it shows the install screen, and `setup:run` launches `scripts/setup.ps1`, which provisions the CUDA torch venv, the requirements, a GPL ffmpeg build with `hevc_nvenc`, and the default weights (~2.5 GB, best effort). The ffmpeg archive is a **prerelease asset of this repository**, pinned by version and SHA-256 and served by GitHub's CDN; keeping this auxiliary release marked as a prerelease prevents it from replacing the NetsuRush updater's `/releases/latest/` target. It is produced from an upstream build by [`scripts/ffmpeg-mirror.ps1`](../scripts/ffmpeg-mirror.ps1) (shared build, `ffmpeg` + `ffprobe` + their DLLs, zip). The fallback is a BtbN zip, also on GitHub — no source outside a CDN, and no external extractor. Progress is streamed over SSE with `STAGE:`/`PROGRESS:`/`ERROR:` markers, and the config file is written at the end. **A restart is required afterwards**, since the config is read when the core starts. The browser mock always reports ready, so the gate never appears outside the app. `setup.ps1` is idempotent. With no system Python, a standalone build is downloaded.

**First run is ONE screen with two questions.**

- **Language is the first step of the setup screen** (a grid of autonyms plus flags; clicking picks and advances), not a screen in front of it: there is **no separate language gate any more** — do not reintroduce one, since a question before the one that matters is pure friction. The step disappears once the language is known. Without an explicit choice, i18n follows the system locale, and Settings ▸ Interface ▸ Language remains the only other entry point.
- **There is no page picker.** Every module is visible; the sidebar is configured in Settings ▸ Interface ▸ Navigation. Asking a navigation question at install time, before the user can judge it, only delays them.
- The Python modules to provision are therefore **derived from the selected models** (`src/lib/modules.ts`: a model's task gives its module, derush always included), since that is the only choice that costs disk space.
- The models step applies the settings page's rule: current selection only, an **Advanced** button with a count for the rest, filtered by **real availability** (`models:list` → `available`) and hardware compatibility — a model with no engine would be checked and then silently dropped by the core.
- **Degraded mode**: a "continue without" button gives an app with no ML modules. Full capability needs an **NVIDIA GPU** (encoding and AI) and **DaVinci Resolve Studio** for project features (external scripting = Local). The free edition of Resolve does not expose the scripting API.
- **The core has three npm packages**, all for the MCP code mode sandbox: `quickjs-emscripten-core`, `@jitl/quickjs-wasmfile-release-sync` and their shared `@jitl/quickjs-ffi-types`, pinned to one version. `build.ps1` copies them with their licences into `resources/core/node_modules`, then runs `core/agent/mcp/code/selfcheck.js` from the staged tree with the bundled Node. They ship inside the installer, so installing or repairing the app restores them and first-run setup has nothing to download. `test/packaging.test.cjs` runs the same check outside the repository. They load only when a script runs: if they are missing, only code mode fails.
- **Nothing to package for Blackmagic's MCP server**: Studio 21.1+ installs `ResolveMCP.exe` itself, the copilot discovers it at runtime (`core/agent/mcp/resolveBin.js`), and its version must match the Resolve it drives — so it is never copied into the installer. Absent, the `bmd_*` tools simply do not exist and the rest of the copilot is unaffected.

**Updates are one icon in the title bar**, left of the window controls, mounted in the window controls so it appears in the same corner during setup, on the gates and in the app — one reflex. It is absent when no version is waiting. It goes through the Tauri updater, so it stays clickable when the core is dead, which is exactly when the install screen is the only reachable one.

- **The startup probe is deliberately faint** (`scheduleUpdateBootstrapCheck`): once per session whatever the number of mounts, deferred 6 s off the boot path, then run inside a `requestIdleCallback`, and silent on failure — an unreachable repository leaves the app in `idle` with no badge and no error. One HTTPS request for a ~1 kB manifest, no polling, no disk write.
- **Download and install are two distinct steps** (`update.download()` then `update.install()`), so nothing restarts under a user who only wanted the bytes. Clicking the icon downloads; the icon then turns into a labelled **Update** button that installs and relaunches.
- **Unattended install is opt-in and launch-only** (`nr.update.autoInstall`, off unless turned on in Settings ▸ Updates). It downloads and restarts with no click, but only on the version the *boot* probe found — a manual check keeps its two steps — only once `App.tsx` has armed it from the shell, so a relaunch can never cut the first-run provisioning or an in-flight sign-in, and only if the download lands within 120 s of that arming: past the launch window the bytes wait for the title-bar button rather than closing the window on a running export. Turning off auto-check turns it off too: there is no probe left to feed it.
- **The percentage is exact**: the store publishes the raw `downloaded / contentLength` float with no rounding and no artificial 99 % ceiling, and the UI renders it to one decimal — an integer percentage sits still for seconds on a large installer and then jumps. Progress events are coalesced to one store write per 80 ms so the title bar does not re-render per HTTP chunk.

## Authentication (`convex/` + `src/components/auth/`)

A login gate over the shell (after the setup gate, main window only; the detached notebook and the remote panel are not gated). **Not verified at runtime** — needs a Convex deployment and an OAuth application. Setup steps: `auth-setup.md`.

- **Auth lives entirely in Convex** through `@convex-dev/better-auth`, so the **OAuth secret never enters the Tauri bundle**. The backend declares the component, the auth config, a Discord social provider, session/refresh lifetimes, rate limiting and trusted origins including the custom scheme. `convex/` has **its own tsconfig**, outside the renderer build.
- **OAuth is a deep link** (`netsurush://`) plus `single-instance`, which is required on Windows to route the link to the live instance. Deterministic desktop flow: `signIn.social({ provider, callbackURL: 'netsurush://auth', disableRedirect: true })` opens the **system browser** → the callback redirects to `netsurush://auth?ott=<token>` (one-time, 3 min) → the deep-link handler verifies the token → the client fetch plugin stores the session cookie → the app is authenticated. Rust registers `single-instance` **first** (focusing the window), then the deep-link plugin.
- **Hard gate on first launch, then a 30-day offline grace** (`offlineAuth.ts`): the app stays usable offline for 30 days after the last login; past that, a real login (therefore network) is required. A timeout guards the unreachable case: if Convex does not resolve, fall back to the grace period rather than an infinite spinner.
- **Guarded boot — this is what makes the app runnable with no backend at all.** `convexConfigured` lives in `src/lib/convexEnv.ts` with **zero dependencies** and is just `!!import.meta.env.VITE_CONVEX_URL`. When it is false, the gate renders its children directly (**no login screen**), the deep-link listener is never imported, account settings show a "not configured" state, and the bug reporter falls back to its manual form. A clone with no `.env.local` therefore runs the whole app, offline, with no account — which is the nominal path for contributors and the reason CI can build without secrets. Working **on** the auth code requires one's own Convex deployment and Discord application (`auth-setup.md`).
- **The three accesses to the auth chain are DYNAMIC** (provider in an async subtree, the login gate `lazy`, the deep-link module imported inside the effect). Statically imported, `convex/react` + `better-auth` landed in the entry chunk of **every** renderer — including the CEP panel on an old Chromium — and removing them cut ~140 KB raw / 48 KB gzipped from startup parsing. **Do not reintroduce a static import** of the auth or Convex client from the app entry points.
- The renderer references Convex functions through `anyApi`, so it does not import generated files that do not exist before the first `convex dev` run, and `npm run build` stays green.

## Collaboration packaging (`src-tauri/src/collab/` + `convex/`)

Sharing adds **nothing to the installer**: everything native is compiled into the shell (iroh, Loro,
`rusqlite` with its bundled SQLite, the crypto crates), and `@noble/ed25519` is a **Convex-side**
dependency bundled by `convex deploy`, never by Vite. There is no new sidecar, no new resource and no
new download at first run. The one thing that changes at build time:

- **`src-tauri/build.rs` pins the Convex deployment into the binary** from `VITE_CONVEX_URL`
  (`.env.local`, `.env.production` or `.env`), and the native service refuses a runtime deployment
  hint that does not match it. A renderer must not be able to point the service — which holds the
  account's bearer token — at a deployment of its choosing. A build without that variable produces a
  shell whose collaboration reports itself unavailable, which is the nominal state for a contributor
  clone with no backend.
- The Rust toolchain floor is **1.85** (iroh 1.x). Declaring the old 1.77.2 made cargo silently
  resolve iroh 0.29 instead.
- `Cargo.lock` pins `wmi` — pulled in transitively by iroh's network watcher — to `windows 0.62`.
  Its requirement is a wide range (`>=0.59, <0.63`), and unifying it with the shell's own
  `windows = "0.61"` mixed two `windows-core` versions and failed to compile.

Data lives under `<data>/collab` where `<data>` is `DATA_DIR` from `core/config.js` (`~/.netsurush`).
An uninstall that clears application data must treat it as user content: it holds the device key
ring, the per-project stores and the only local copy of a shared media.

## Bug report relay (`convex/http.ts` → `core/bugreport.js`)

Reports reach a Discord channel, but **the app never carries the webhook URL**. It POSTs the multipart message to `POST <deployment>.convex.site/bug/report`, and the deployment forwards it using `BUG_WEBHOOK`, a server-side environment variable. Rotating the channel is `npx convex env set BUG_WEBHOOK …` — no rebuild, nothing to change on a tester's machine — and a URL that never ships cannot be extracted from the bundle to spam the channel.

- **Two paths, direct first.** `NR_BUG_WEBHOOK` (env) or `bugWebhook` (`nr.config.json`) posts straight to Discord; it is the development path and the only one that works without a deployment. Note that `scripts/setup.ps1` **rewrites `nr.config.json` wholesale**, so a hand-added `bugWebhook` does not survive a repair — another reason the relay is the distributed path.
- **The site URL comes from the renderer** (`VITE_CONVEX_SITE_URL`, baked at build; the core has no build-time env of its own) and is therefore **validated core-side** against `https://<name>.convex.site`. Without that check a tampered renderer could redirect reports — logs and screenshots included — to any host.
- **Session is optional.** It travels as the `Better-Auth-Cookie` header of the crossDomain plugin, since the desktop webview holds no cookie on the Convex domain, and it only names the reporter in the embed — a signed-out tester can still send, because the broken sign-in is itself a bug worth reporting. Quota: 10 reports per hour (`convex/bugs.ts`) per account, or per salted IP fingerprint (`BUG_QUOTA_SALT`) when anonymous — the raw address is never stored. Recorded **after** Discord accepts, so failed sends do not consume it.
- **A Convex HTTP action caps the request at 20 MB** where Discord allows 8 × 10 MB: the relay path drops the attachments that do not fit **before** sending and says so in the embed, rather than losing the whole report to a rejection.

## Discord Rich Presence (`core/discordRpc.js`)

Shows the active module on the user's Discord profile. **Not verified in CI** (needs Discord running).

- **Hand-written IPC client, zero dependency.** The official `discord-rpc` repo is **deprecated C++** — a protocol reference only, never vendored. Pipes `\\?\pipe\discord-ipc-0..9` are probed 0→9 (Stable/PTB/Canary). A frame is `[op u32 LE][len u32 LE][json]` written in **one single `write`** — two writes interleave header and body and break the pipe. Op 0 is the handshake; **op 3 PING must be answered with op 4 PONG carrying the exact nonce**, or Discord disconnects. Partial frames are reassembled through a buffer.
- **`SET_ACTIVITY` is capped at 1 per 15 s and an overflow is dropped SILENTLY** (no error, no close), hence a throttle in the core that replays the **last** state. Sending must **disarm the in-flight timer**: its deadline came from an earlier send, so letting it live fires inside the window and the presence freezes (real bug). `pid` is mandatory, `activity:null` clears, `timestamps.start` is in **seconds**, and `details`/`state` must be 2..128 characters (omitted below 2 — an empty string is rejected).
- The application id is **public** (the OAuth client secret never leaves the server environment). Resolution order: config → environment variable → built-in default. Empty means an inert card.
- **Settings are persisted BY THE CORE** (`NR_HOME/discord-rpc.json`) as the single source of truth; the renderer reads them at mount and listens for a change event, falling back to `localStorage` only in the browser mock. Inputs are sanitised at **both** boundaries (disk and RPC): a `null` template caused a `.trim()` inside a timer callback, which **crashed the core**.
- **Connection**: a `probing` guard (the socket stays null during the probe, otherwise toggling twice opens two sockets), a teardown that **checks identity** (an orphan socket must not kill the live connection), a re-read of the enabled flag inside the connect callback (the probe is async), a 10 s handshake timeout, and a 1 s→30 s backoff **only while enabled**. Discord being absent is the nominal case: total silence.
- **The preview is the real render**: the core exposes the activity it would send, plus the application name and icon resolved from public endpoints **without a token**, fetched **core-side** (no CORS, once per session). The renderer only formats it. Do not reimplement the render in the renderer — the clamps and omissions would diverge.
- `setPrefs` must **never** force a send: typing in a text field fires it per character, so forcing would drown Discord in dropped frames and the **final** text would be the one lost. The bypass is reserved for a fresh connection.
- The presence hook is mounted **once**, in the shell: the notebook window and the Adobe panel share the same renderer and would push a competing context.
- Content is opt-in per field: active module (label from `NAV`, not the id), project name (**off by default**, privacy), elapsed time, custom templates. The core is stopped on `SIGINT`/`SIGTERM`.
