# Troubleshooting Guide

Common issues encountered when building, running, or connecting **Hermes-IDE** and how to resolve them.

---

## 1. Hermes Gateway Connection Issues

### `Refusing to start: this host is already served by PID ... (127.0.0.1:9119)`
- **Cause:** A previous `hermes serve` process is already running bound to `127.0.0.1:9119`.
- **Fix:** Stop the existing `hermes` process before starting with `--host 0.0.0.0`, or connect Hermes-IDE to `ws://127.0.0.1:9119/api/ws`.

### WebSocket Connection Fails on `0.0.0.0` / LAN IP
- **Cause:** Non-loopback `hermes serve` binds require dashboard authentication (`dashboard.basic_auth` in `~/.hermes/config.yaml`).
- **Fix:**
  1. Run `hermes serve --skip-build --host 0.0.0.0 --port 9119` interactively once and choose `[1] Username & password`.
  2. In Hermes-IDE, run **Hermes: Connect to Gateway...** and enter `username:password` (e.g., `admin:admin`) at the auth prompt.

### Remote Hermes Backend Cannot Reach Model Bridge (`:8083`)
- **Cause:** `hermes.bridgeHost` defaults to `127.0.0.1`, which only accepts loopback connections.
- **Fix:** Set `hermes.bridgeHost` to `0.0.0.0` in Hermes-IDE Settings (`Ctrl+,`), restart Hermes-IDE, and ensure firewall port `8083` is open on the IDE host.

---

## 2. Model Bridge & AI Engine Issues

### No Models Shown in Chat Picker
- **Cause:** Neither `OpenCodeAdapter` nor `KiloAdapter` could fetch models on startup (for example, `~/.npm-global/bin/opencode` is missing or offline).
- **Fix:**
  1. Verify internet connectivity and/or check `~/.npm-global/bin/opencode --version`.
  2. Switch engines using **Hermes: Switch Model Engine** (`hermes.switchModelEngine`) in the Command Palette (`Ctrl+Shift+P`).

### HTTP `429` Rate Limit Error
- **Cause:** The active upstream model engine (`secondary` or `primary`) hit a provider rate limit.
- **Fix:** Click **Switch Model Engine** on the warning notification (or run `Hermes: Switch Model Engine` from the Command Palette) to switch to the alternate engine.

### Port `8083` Already in Use
- **Behavior:** `HermesBridgeServer` automatically falls back to an ephemeral port (`0`) if `hermes.bridgePort` (`8083`) is occupied.
- **Fix:** Check the actual bound URL in the Hermes-IDE log (`[hermes-bridge] Listening on http://127.0.0.1:<port>/v1`) or set `hermes.bridgePort` to a free port in Settings.

---

## 3. Linux Runtime & Keyring Issues

### Keyring / Secret Storage Prompts or Token Persistence Errors on Linux
- **Cause:** Desktop session lacks an unlocked GNOME Keyring / KWallet daemon.
- **Fix:** Launch Hermes-IDE with basic password storage:
  ```bash
  hermes-ide --password-store=basic
  ```

---

## 4. Build & Packaging Issues

### `HTTP 403` When Running `gulp hermes-linux-x64-prepare-deb`
- **Cause:** Unauthenticated GitHub API rate limit when downloading Linux sysroot build-agent assets.
- **Fix:** Export `GITHUB_TOKEN` before running Gulp:
  ```bash
  GITHUB_TOKEN=<your_github_token> pnpm run gulp hermes-linux-x64-prepare-deb
  ```
  Or package the `.deb` directly from `../Hermes-IDE-linux-x64` using `dpkg-deb --build` as documented in [BUILD.md](BUILD.md).

### `rpmbuild: command not found`
- **Cause:** Building `.rpm` packages locally requires the `rpm` / `rpmbuild` package, which is not installed by default on Ubuntu/Debian.
- **Fix:** Install `rpm` (`sudo apt-get install rpm`) or rely on the automated GitHub Actions release workflow.

### `pnpm` / Node Version Mismatch
- **Cause:** Using `npm`, `yarn`, or an older Node.js version.
- **Fix:** Use Node.js `v24.x` (e.g., `v24.22.3`) and `pnpm@12.16.0` as pinned in `package.json`.

## 5. Agent File Changes

### Files created in chat do not appear in the workspace

- **Cause (versions before this fix):** in Review Mode, changes made by the connected Hermes Agent were reverted on disk right after each tool call and kept only as staged proposals, so the agent could not find its own files and looped or wrote elsewhere. Large documents also failed because the default model engine dropped tool definitions and hand-written JSON tool calls broke on newlines and quotes.
- **Fix:** update Hermes IDE. Changes are now written to disk immediately and listed for review (see [Hermes Agent](HERMES_AGENT.md#file-changes-and-review)). Proposals staged by an older version appear under **Files with changes**: click **Accept** to write them.

### Reject reports "Cannot revert ... it was modified after Hermes changed it"

- **Cause:** the file was edited after the agent's change, so reverting would overwrite those edits.
- **Fix:** click **Accept** to keep the current file, or undo the change by hand.

### Large tool calls are rejected with HTTP 413

- **Cause:** the model bridge limits request bodies, which contain the whole conversation including file contents.
- **Fix:** the limit is now 64 MB. If you still hit it, start a new chat to drop old file contents from the history.
