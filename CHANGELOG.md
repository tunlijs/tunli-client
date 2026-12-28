# Changelog

## [0.11.1] - 2026-12-28

### fix: release binary crashes while reporting an error
- esbuild resolved `#…` imports to `src/`, so the logger and the daemon client were bundled twice and errors ended in `Cannot read properties of undefined`. Both build scripts now resolve them to `dist/` and fail if sources end up in a bundle
- `tunli update` says that the binary is not available yet instead of `Download failed: 404`

## [0.11.0] - 2026-12-28

### feat: `tunli receive` works with `curl`
- A file or data can be sent in a single `PUT` or `POST` request to the upload URL
- `--stdout` prints received data instead of saving it
- The terminal shows incoming uploads, their progress and aborts; the upload page shows `curl` examples

## [0.10.1] - 2026-12-26

### security: update dependencies
- `ws` 8.23.4, `es-toolkit` 1.54.0, `socket.io-parser` 4.2.8, `engine.io-client` 6.6.9
- remove the unused development dependency `nodemon`, which pulled in `minimatch`

## [0.10.0] - 2026-12-26

### feat: `tunli serve`, `tunli send` and `tunli secret`
- `serve` offers files or directories for download (`--once`, `--zip`)
- `send` uploads files or directories to a `tunli receive` URL
- `secret` receives a password or key through a one-time, end-to-end encrypted browser form

### fix: transfers
- Response bodies are no longer read into memory faster than they can be sent
- `receive` lets a retried chunk replace an earlier attempt that is still hanging

## [0.9.1] - 2026-10-13

### fix: release binary crashes on startup (`__APP_VERSION__ is not defined`)
- The launcher bundle was built without `--define:__APP_VERSION__`. Since the version check (0.7.1), the launcher reads the client version on startup, so every `tunli` binary from the GitHub release crashed immediately. npm installs were not affected.
- `build-launcher.sh` now injects the version like `build-main.sh`
- `readPackageJson()` no longer crashes if the constant is missing
- Both SEA build scripts fail if `__APP_VERSION__` is left in a bundle

### feat: `tunli receive` directory is optional
- Defaults to the current directory

## [0.9.0] - 2026-09-28

### feat: `tunli receive <directory>` command for file uploads via browser
- Starts a temporary upload page behind the tunnel; the sender uploads files from a browser directly into a local directory
- Uploads are chunked (4 MB), verified, and resumable, with pause/cancel per file and collision-safe filenames
- `--once` stops the receiver after one successful upload, `--max-size` sets the per-file limit (default 10240 MB)

### perf: stream proxied request bodies instead of buffering them
- The proxy now forwards request chunks to the local target as they arrive rather than buffering the full body first, so uploads no longer consume memory proportional to file size

## [0.8.3] - 2026-09-28

### feat: show active profile on connect
- `tunli http`/`tunli use <profile>` now print the profile name alongside the public/target URLs on a successful connect

## [0.8.2] - 2026-09-28

### fix: helpful hint when running `tunli` without a profile
- Bare `tunli` starts the default profile. If none exists, it now shows how to get started (`register`, `http`, `setup`, `--help`) instead of the parser error `Invalid default for <profile>: …` with a misleading `tunli start --help` hint

## [0.8.1] - 2026-09-28

### fix: crash on startup (`logger.debug is not a function`)
- `bin/tunli` still called `proxyChildProcess(path)` with the pre-logger-refactor signature; it now creates the logger (like the SEA launcher) and passes it in

## [0.8.0] - 2026-09-24

### ci: move GitHub Actions to the Node.js 24 runtime
- `actions/checkout` v4 → v7, `actions/setup-node` v4 → v7, `softprops/action-gh-release` v2 → v3 (CI and release workflows)
- Fixes the Node.js 20 deprecation warning in the release build; Node.js 20 was removed from GitHub runners on 2026-09-16

## [0.7.1] - 2026-09-24

### fix: send target host on connect
- `targetHost` (local target hostname) passed in socket.io `auth`, so the server only rewrites `Location` headers for redirects to the local target — redirects to foreign domains stay untouched

### feat: CIDR allow/deny enforcement via WebSocket handshake
- `allowCidr`/`denyCidr` passed in socket.io `auth` on every connect/reconnect
- Server stores rules in `TunnelSocketRegistry` (in-memory, tied to socket lifetime)
- `client-blocked` event forwarded to `AppEventEmitter`

### refactor: custom error classes for version errors
- New `UserFacingError` base class and `ServerTooOldError` / `VersionIncompatibleError` in `src/lib/errors.ts`
- `Command.ts` catches `UserFacingError` and logs as `error` (not `exception`) — no stack trace in log file for expected user-facing errors

### feat: server version check
- Client requires server >= `0.4.0` (`MIN_SERVER_VERSION` in `defs.ts`)
- `GET /connect-info` now returns `serverVersion` — missing or too old fails with clear error message

### feat: client/server version compatibility check
- `CLIENT_VERSION` constant in `defs.ts` — resolved from `__APP_VERSION__` (SEA build) or `package.json` at runtime
- `isVersionCompatible()` in `versionFunctions.ts` for semver comparison
- `GET /connect-info` returns `minClientVersion` — checked in `tunli share` and `tunli connect`
- `POST /proxy/:id/connect` used in `Proxy.ts` — checked on initial connect and every reconnect
- Client exits with clear message if server requires a newer version

### Refactor: centralized error messages
- New `src/lib/errorMessages.ts` with all user-facing error and status messages
- Eliminates duplicate strings across commands (`NO_LOCAL_CONFIG`, `NOT_REGISTERED`, `NO_DAEMON_RUNNING`, `NO_ACTIVE_TUNNELS`, `UNEXPECTED_DAEMON_RESPONSE`, `FAILED_TO_REACH_RELAY`, `PROFILE_NOT_FOUND`, `ABORTED`, `REGISTRATION_FAILED`, `VERSION_INCOMPATIBLE`, and more)

### `tunli http` / `tunli https`: add `--allow` / `--deny` CIDR options
- `--allow <cidr>` and `--deny <cidr>` flags now available on the `http`/`https` commands, consistent with `tunli use`

### `tunli setup`: interactive setup wizard
- New `setup` command — 5-step wizard for first-time configuration
- Step 1 (Relay): auto-registers with tunli.app if no account exists, reuses existing registration otherwise
- Step 2 (Config location): uses existing local config, offers to create one in the current directory, or falls back to global config
- Step 3 (Profile name): prompted with default `default`; warns and confirms before overwriting an existing profile
- Step 4 (Target): protocol (`http`/`https`, validated loop), host (default `localhost`), port (validated loop with clear error)
- Step 5 (Access control): optional CIDR allow-list, gracefully skipped on empty input
- Registers proxy with relay via `validateProfileConfig`, saves config, prints `tunli use <name>` and optionally `tunli up` hint

### Refactor: unified logging system
- New `LoggerAbstract` base class with level filtering and pluggable write function
- `FileLogger` (daemon, writes daily log files) and `StdOutLogger` (CLI, writes to console) extend `LoggerAbstract`
- `ComputedLogger`: factory that resolves log level from env (`TUNLI_LOG_LEVEL`) → dev mode → global config, creates `FileLogger` always and adds `StdOutLogger` when `process.stdout.isTTY` (daemon foreground mode)
- `logLevel` added to global config (default `'info'`); valid values: `error`, `warn`, `info`, `debug`, `verbose`
- `IS_DEV_ENV` in `defs.ts` — defaults log level to `debug` in development
- Logger injected via DI throughout: `createShareHost`, `createShareClient`, `applyUpdate`, `proxyChildProcess`, `DaemonServer` all accept `Logger` as parameter
- `ctx.stdOut` / `ctx.stdErr` added to `Context` for user-facing CLI output, replacing `ctx.logger.info/warn/error` in all commands
- `logger.ts` replaced by the new class hierarchy; `debugLogStdOut` removed

### Fix: `tunli share` / `tunli connect` session stability
- After a session ends (local TCP close or remote `share-end`), the client now resets the session ID and re-emits `share-connect` to obtain a fresh reservation — subsequent connections no longer fail with a stale session ID

### `tunli init`: local config registry
- Running `tunli init` now registers the created config path in the global config (`~/.tunli/config.json`) under `localConfigs`
- Global config gains `localConfigs: string[]` — a registry of all known local config paths across projects
- `tunli init` prints the path of the created config; `--force` logs the removed file before recreating
- On every startup, the registry is synced automatically: stale paths (deleted configs) are pruned, and the current local config is registered if not already present (migration for existing setups)

### Refactor: daemon extraction to `@tunli/daemon`
- `DaemonClient` class replaced by `daemonClient()` singleton function and `attachTunnel()` free function
- `send`, `isRunning`, `spawnDaemon`, `start`, `stop`, `ensureRunning` fully delegated to `@tunli/daemon`; no more inline socket/spawn logic in the client
- `resolveDaemonFile` from `@tunli/daemon` replaces the manual `import.meta.url` path resolution
- All callsites migrated from `new DaemonClient().send(…)` / `DaemonClient.isRunning()` to `daemonClient().send(…)` / `daemonClient().isRunning()`
- `DaemonServer` delegates socket server lifecycle to `@tunli/daemon`

## [0.7.0] - 2026-03-27

### HTTPS target support
- `tunli https <port>` — new command to tunnel to a local HTTPS service; mirrors `tunli http` with protocol set to `https`
- Proxy forwards requests and WebSocket upgrades to HTTPS targets using `https.request` / `tls.connect` with `rejectUnauthorized: false`, correct `host` header, and `servername` to avoid SNI `unrecognized_name` errors
- Replay works for HTTPS targets with the same fixes applied
- Dashboard forwarding URL and daemon tunnel info now include the protocol (`https://…`)
- URL shorthand (e.g. `tunli https://localhost:8443`) correctly routes to the `https` command

### Fixes
- `confirm()`: resolved `false` twice when the readline interface was closed after an answer was given

## [0.6.0] - 2026-03-27

### Request Replay
- Requests are stored per tunnel in an in-memory ring buffer (capacity 200, configurable)
- `tunli replay [profile]` — interactive picker to replay past requests; `--last` replays the most recent one directly; `--id <id>` for scripting
- Dashboard: `[r]` in the detail modal replays the request and shows the new status/duration inline; replayed entries get a `↺` marker in the log list
- Bodies are excluded for multipart/form-data, application/octet-stream, and payloads > 1 MB
- On daemon shutdown, request metadata (without bodies) is persisted to `~/.tunli/replay-meta.json` and restored on next start (TTL 24 h); entries with unavailable bodies are shown but replay is disabled

### Dashboard fixes
- Log list is now limited to available terminal rows — info rows at the top no longer get squished when many requests arrive
- Path column is capped to available terminal width and truncated with `…`; each row uses `wrap="truncate"` to prevent horizontal overflow and garbled output
- Log updates are throttled to 50 ms — batches concurrent requests into a single render, eliminating most header flicker
- Log container is remounted on each update flush, forcing a clean redraw and preventing leftover characters from shorter entries
- Fixed: closing the dashboard while a request was in-flight could crash the daemon (EPIPE on the attach socket with no error handler)
- Update message corrected: "Restart the daemon to apply" instead of "Restart tunli"

### Fixes
- `tunli update`: daemon is no longer implicitly stopped during the update — the binary is swapped first, the daemon is only stopped if the user confirms the restart prompt

## [0.5.0] - 2026-03-26

### `tunli update`
- After a successful update, prompts to restart the daemon (`Restart daemon now to apply the update? [y/N]`) if the daemon was running at the time of the update
- `--restart` — skip prompt, always restart
- `--no-restart` — skip prompt, never restart
- Both flags set together is an error

### Daemon version check
- On every command (except `--help`, `--version`, and `tunli daemon …`), the CLI queries the running daemon's version and compares it to the binary version
- If they differ, an error is shown and the process exits: `Daemon version mismatch: binary is X, daemon is Y. Run \`tunli daemon restart\` to apply the update.`
- The daemon captures its version at startup so the check is reliable even after the binary has been swapped on disk

### Fixes
- `tunli register` and `tunli auth` without `--relay` / `--name` now correctly fall back to the default server URL and name — `Option.default()` values are not forwarded by the CLI parser, so the fallback is now applied explicitly in the command

## [0.4.2] - 2026-03-26

### Fixes
- Tunnel restore after `daemon restart` / update no longer reports "No active tunnels" — daemon now restores the dump before opening the socket, so `DaemonClient.start()` only returns once all tunnels are back

## [0.4.1] - 2026-03-26

### Fixes
- DEP0169 (`url.parse`) deprecation warning no longer printed by `tunli share` / `tunli connect` — `process.removeAllListeners('warning')` is now called before the selective filter, since Node.js emits warnings via its own internal listener
- Version check now uses proper semver comparison instead of strict equality — a remote version equal to the local version no longer triggers an update prompt

## [0.4.0] - 2026-03-26

### New commands
- `tunli up` — start all profiles defined in the local `.tunli/config.json`; skips profiles that are already running
- `tunli down` — stop all tunnels belonging to local config profiles, without touching the daemon

### Dashboard
- Pre-start tunnel picker: if multiple tunnels are active and no profile argument is given, an interactive list is shown before opening the dashboard (↑↓ + Enter)
- Ctrl+T opens a tunnel switcher modal inside the dashboard to switch between active tunnels without restarting
- Header shows "(Ctrl+T switch · Ctrl+C quit)" hint when multiple tunnels are available

### `tunli daemon`
- `restart` now preserves active tunnels (dumps state, restarts daemon, restores tunnels — previously the behaviour of `reload`)
- `reload` is kept as an alias for `restart`
- `stop` now requires `--force` / `-f` if tunnels are active, with an explanatory message pointing to `daemon reload`
- `status` now includes the number of active tunnels

### `tunli stop`
- Accepts multiple profile names: `tunli stop api frontend worker`

### `tunli http`
- `--foreground` alias: `--fg`
- `--dashboard` alias: `--db`

### Output improvements
- `tunli http` / `tunli start`: structured output on connect — `✓ Connected`, `✓ Public URL`, `✓ Target URL`
- Re-running a tunnel that is already active shows the same structured output with "Already running" instead of an error

### Profile naming
- Ad-hoc tunnels (no `--save`) are now named `adjective-port` (e.g. `swift-3000`) instead of `http://localhost:3000`
- Adjective is derived from a hash of `host:port`, so different hosts on the same port get distinct names

## [0.3.0] - 2026-03-24

### Share / Connect (private peer-to-peer tunnels)
- `tunli share <port>` — share a local port privately; outputs a public key for the other party
- `tunli connect <pubkey>` — connect to a remote share, opens a local TCP port (random or `--port`)
- Connecting client's public key shown on host side at connect/disconnect
- `docs/share-relay-spec.md` — relay server implementation spec (Socket.IO `/share` namespace)

### Identity
- Ed25519 keypair generated once at `tunli register` time, stored in `~/.tunli/identity.key` (private, mode 0600) and `~/.tunli/identity.pub`
- Public key encoded as `tunli1<base64url>` — recognisable, copy-paste-safe
- Short fingerprint (8-char hex) for display
- `tunli identity` — show public key and fingerprint
- Foundation for private peer-to-peer tunnels (`tunli share` / `tunli connect`)

### `tunli http` foreground mode
- `--foreground` — run the tunnel in the CLI process without a background daemon; exits when the process is killed
- `--dashboard` — foreground mode with the live TUI dashboard attached
- `--logs` — foreground mode with live log output to stdout

## [0.2.0] - 2026-03-24

### Dashboard
- Request runtime per log entry, color-coded (green <100ms, yellow <500ms, red ≥500ms)
- Path and status columns dynamically sized to longest entry
- Pause access log with Ctrl+P — new entries are buffered and flushed on resume
- Keyboard navigation through log entries (↑↓), Enter opens detail view, Esc exits
- Detail modal: request/response headers, status, duration, timestamp
- `dev:dashboard` script for UI development with simulated fake data (`npm run dev:dashboard`)

## [0.1.0] - 2026-03-23

Initial release after full rewrite.

### Core
- Daemon-based tunnel management via Unix socket
- HTTP & WebSocket tunneling
- Profiles & environments
- Global and local (per-project) configuration
- CIDR allow/deny access control
- Self-hosted relay server support
- React + Ink TUI dashboard

### Distribution
- Two-binary SEA distribution: stable launcher (`tunli`) + auto-updated main binary (`tunli-main`)
- Launcher auto-downloads `tunli-main` from GitHub Releases on first run
- Separate `build-main.sh` / `build-launcher.sh` scripts; matrix release workflow for Linux and macOS

### Updates
- `tunli update` — download and apply the latest binary release
- Dashboard Ctrl+U triggers in-place update with live progress output
- `UpdateResult` type replaces boolean callbacks: `progress` / `success` / `failed`

### Daemon lifecycle
- `tunli daemon reload` — dump active tunnels, restart daemon, restore tunnels
- Tunnel dump & restore: active tunnels serialized to `~/.tunli/dump.json` before daemon stops; new daemon instance reads and restores them on startup
- After an update-triggered restart `tunli-main` auto-starts the daemon if a dump file is present

### Dashboard
- Restart feedback: "Restarting…" shown immediately when Ctrl+R is pressed

### Proxy
- Connection pool size negotiated with server via `connectInfo` response
