# Scripts Reference

This document catalogs every script in `scripts/` and the primary developer/build scripts in `package.json`.

---

## 1. Hermes-IDE Setup Scripts

### `scripts/setup-hermes-backend.sh`
Configures a user's local or remote **Hermes Agent** backend to use the Hermes-IDE model bridge and starts `hermes serve`.

- **Location:** `scripts/setup-hermes-backend.sh`
- **Prerequisites:** `hermes` CLI on `PATH`, `python3` installed.
- **Parameters:**
  - Positional `$1` (`BRIDGE_URL`): Model bridge base URL (default: `http://127.0.0.1:8083/v1`).
  - Env `HERMES_PORT`: Gateway port (default: `9119`).
  - Env `HERMES_HOST`: Gateway bind host (default: `0.0.0.0`).
- **Behavior:**
  1. Backs up `~/.hermes/config.yaml` with a timestamp (`config.yaml.bak.<YYYYMMDDHHMMSS>`).
  2. Sets `model.provider: custom`, `model.default: kilo-auto/free`, and `model.base_url: <BRIDGE_URL>` in `~/.hermes/config.yaml`.
  3. Prints the detected LAN IP and WebSocket connection URL (`ws://<LAN_IP>:9119/api/ws`).
  4. Executes `hermes serve --skip-build --host <HERMES_HOST> --port <HERMES_PORT>`.
- **Usage:**
  ```bash
  # Local setup
  ./scripts/setup-hermes-backend.sh

  # Remote/LAN setup pointing back to the IDE machine
  ./scripts/setup-hermes-backend.sh http://192.168.1.50:8083/v1
  ```

---

## 2. Application Launchers (`scripts/`)

| Script | Platform | Purpose & Usage |
|---|---|---|
| `scripts/code.sh` | Linux / macOS | Launches Hermes-IDE from source (`.build/electron/hermes-ide` on Linux or `Hermes IDE.app` on macOS). Runs `node build/lib/preLaunch.ts` unless `HERMES_SKIP_PRELAUNCH=1`. Supports `--builtin` and `--password-store=basic`. |
| `scripts/code.bat` | Windows | Windows launcher for the development build. |
| `scripts/code-cli.sh` / `.bat` | All | Launches the Hermes-IDE CLI entry point in development mode. |
| `scripts/code-server.sh` / `.bat` / `.js` | All | Starts the headless/remote server (`hermes-server`) from source. |
| `scripts/code-web.sh` / `.bat` / `.js` | All | Starts the browser-based workbench server for local web testing. |
| `scripts/code-sessions-web.sh` / `.js` | All | Launches the standalone web sessions UI (`code-sessions-web`). |
| `scripts/code-agent-host.sh` / `.js` | All | Starts the standalone agent host process for local debugging. |
| `scripts/code-perf.js` | All | Runs startup performance benchmarks against the built application. |
| `scripts/node-electron.sh` / `.bat` | All | Runs a Node.js script inside the downloaded Electron runtime (`ELECTRON_RUN_AS_NODE=1`). |

---

## 3. Testing & Validation Scripts (`scripts/`)

| Script | Purpose & Usage |
|---|---|
| `scripts/test.sh` / `test.bat` | Runs unit tests (use `--run <pattern>` to filter). |
| `scripts/test-integration.sh` / `.bat` | Runs Electron integration test suites against compiled extensions and workbench. |
| `scripts/integration-test-suites.sh` | Orchestrates the full integration test matrix. |
| `scripts/test-web-integration.sh` / `.bat` | Runs browser integration tests via Playwright. |
| `scripts/test-remote-integration.sh` / `.bat` | Runs remote server integration tests. |
| `scripts/test-agent-host-e2e.sh` / `.bat` | Runs end-to-end agent host protocol tests. |
| `scripts/test-documentation.sh` / `.bat` | Verifies documentation and API declaration checks. |

---

## 4. Maintenance & Tooling Scripts (`scripts/`)

| Script | Purpose |
|---|---|
| `scripts/sync-agent-host-protocol.ts` | Synchronizes agent host protocol schemas and generated TypeScript types. |
| `scripts/generate-definitelytyped.sh` | Generates TypeScript `.d.ts` definitions for extension APIs. |
| `scripts/xterm-update.js` / `.ps1` / `xterm-symlink.ps1` | Updates or symlinks terminal (`xterm`) dependencies. |
| `scripts/mock-policy-server/` | Local mock HTTP server (`pnpm run mock-policy-server`) for testing managed policies. |
| `scripts/chat-simulation/` | Simulation harness for chat agent workflows. |

---

## 5. Key `package.json` Scripts

| Script | Command | Purpose |
|---|---|---|
| `build-fast` | `node build/next/build-fast.ts` | Fast development transpile |
| `compile` | `npm-run-all2 -lp compile-client compile-hermes-agent` | Full build of client and extensions |
| `watch` | `npm-run-all2 -lp watch-client-transpile watch-client watch-extensions watch-hermes-agent` | Continuous incremental watch build |
| `typecheck-client` | `tsc --project ./src/tsconfig.json --noEmit --skipLibCheck` | Client TypeScript verification |
| `precommit` | `node --experimental-strip-types build/hygiene.ts` | Repo hygiene and formatting check |
| `oxlint` | `node build/oxlint.ts` | Lint TypeScript/JavaScript |
| `stylelint` | `node build/stylelint.ts` | Lint CSS |
| `valid-layers-check` | `node build/checker/layersChecker.ts && node build/checker/layersTypeCheck.ts` | Enforce architecture layer boundaries |
| `package:linux` | Gulp `hermes-linux-x64-min`, `prepare-deb`, `build-deb` | Build Linux x64 `.deb` |
| `package:win32` | Gulp `hermes-win32-x64-min`, `user-setup` | Build Windows x64 `.exe` installer |
| `package:macos` | Gulp `hermes-darwin-arm64-min` | Build macOS arm64 `.app` |

