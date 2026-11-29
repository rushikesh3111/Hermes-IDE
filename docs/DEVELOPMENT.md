# Development Guide

This guide explains how to set up a local development environment for **Hermes-IDE**, run from source, execute tests, and contribute changes.

---

## 1. Prerequisites

- **Node.js:** `v24.x` (for example, `v24.22.3` via `nvm`)
- **pnpm:** `12.16.0` (enforced by `packageManager` in `package.json`; `npm` and `yarn` are not supported)
- **Git** and **Python 3**
- **Native build dependencies:**
  - **Linux (Ubuntu/Debian):** `build-essential`, `pkg-config`, `libx11-dev`, `libxkbfile-dev`, `libsecret-1-dev`, `libkrb5-dev`
  - **macOS:** Xcode Command Line Tools (`xcode-select --install`)
  - **Windows:** Visual Studio Build Tools with "Desktop development with C++"

---

## 2. Initial Setup

1. Clone the repository and enter the project directory:
   ```bash
   git clone <your-hermes-ide-repo-url>
   cd Hermes-IDE
   ```
2. Install workspace dependencies:
   ```bash
   pnpm install
   ```
3. Perform an initial fast build (compiles TypeScript sources, extensions, and downloads Electron if needed):
   ```bash
   pnpm run build-fast
   ```

---

## 3. Running from Source

Launch the development build of **Hermes-IDE**:

```bash
# Linux / macOS
./scripts/code.sh --password-store=basic

# Skip preLaunch compile if already compiled
HERMES_SKIP_PRELAUNCH=1 ./scripts/code.sh --password-store=basic
```

On Windows:
```powershell
.\scripts\code.bat
```

### Continuous Watch Mode
For active development with automatic incremental recompilation:
```bash
pnpm run watch
```
Or run individual watchers (`watch-client-transpile`, `watch-client`, `watch-extensions`) or daemonized watchers (`pnpm run watchd`, `pnpm run kill-watchd`).

---

## 4. Code Quality, Linting & Type Checking

Run these checks before opening a pull request:

| Check | Command | Purpose |
|---|---|---|
| Typecheck Client | `pnpm run typecheck-client` | Full TypeScript check on `src/tsconfig.json` |
| Hygiene Check | `pnpm run precommit` | Formatting, copyright headers, and repository hygiene |
| Linter (oxlint) | `pnpm run oxlint` | Fast JavaScript/TypeScript linting |
| Style Linter | `pnpm run stylelint` | CSS linting |
| Layer Check | `pnpm run valid-layers-check` | Verifies `common` / `browser` / `node` / `electron-main` boundaries |
| Cyclic Deps | `pnpm run check-cyclic-dependencies` | Detects circular imports in `out/` |

---

## 5. Testing

- **Unit Tests (Node):** `pnpm run test-node`
- **Unit Tests (Browser via Playwright):** `pnpm run test-browser` (or `./scripts/test.sh`)
- **Integration Tests:** `./scripts/test-integration.sh`
- **Smoke Tests:** `pnpm run smoketest`
- **Build Script Tests:** `pnpm run test-build-scripts`

---

## 6. Architecture Boundaries & Contribution Rules

1. **Respect Layer Boundaries:**
   - `common/` must never import Node.js, DOM, or Electron APIs.
   - `browser/` must never import Node.js (`fs`, `http`, `child_process`) or Electron main APIs; use IPC services (like `IHermesBridgeService`) for main-process work.
   - `electron-main/` owns HTTP servers, child processes, and authenticated WebSocket connections.
2. **Disposable Pattern:** Extend `Disposable` and register all event listeners/timers with `this._register(...)`.
3. **Cancellation:** Use `CancellationToken` / `CancellationTokenSource` internally; adapt `AbortSignal` at `fetch()` boundaries.
4. **Documentation Sync:** Whenever adding settings, scripts, or Hermes bridge endpoints, update the corresponding file in `docs/`.

