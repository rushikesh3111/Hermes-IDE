# Configuration Reference

Hermes-IDE is configured through IDE User/Workspace Settings (`hermes.*`), `product.json`, Hermes Agent's `~/.hermes/config.yaml`, and runtime environment variables.

---

## IDE Settings (`hermes.*`)

All settings are available in the UI under **Settings → Hermes Agent** (`Ctrl+,` / `Cmd+,`) or in `settings.json`:

| Setting Key | Type | Default | Description |
|---|---|---|---|
| `hermes.gatewayUrl` | `string` | `ws://127.0.0.1:9119/api/ws` | WebSocket URL of the Hermes Agent gateway (`ws://` or `wss://`). |
| `hermes.authToken` | `string` | `""` | Authentication token or `username:password` (e.g., `admin:admin`) for the Hermes gateway. |
| `hermes.autoConnect` | `boolean` | `true` | Automatically connect to `hermes.gatewayUrl` when Hermes-IDE starts or when settings change. |
| `hermes.modelEngine` | `'secondary' \| 'primary'` | `'secondary'` | Active default model engine (`secondary` = OpenCode engine, `primary` = Kilo/OpenRouter engine). |
| `hermes.freeModelsOnly` | `boolean` | `true` | Filter the IDE model picker and `/v1/models` endpoint to free models only. |
| `hermes.modelApiKey` | `string` | `""` | Optional API key for upstream cloud models (routes `secondary` to `opencode.ai/zen/v1` and authenticates `primary`). |
| `hermes.bridgePort` | `number` | `8083` | Preferred local HTTP port for `HermesBridgeServer` (falls back to an ephemeral port if occupied). |
| `hermes.bridgeHost` | `string` | `'127.0.0.1'` | Bind host for `HermesBridgeServer`. Use `127.0.0.1` for local-only access, or `0.0.0.0` (or LAN IP) for remote Hermes backends. |

### Example `settings.json`

```json
{
  "hermes.gatewayUrl": "ws://192.168.1.50:9119/api/ws",
  "hermes.authToken": "admin:admin",
  "hermes.autoConnect": true,
  "hermes.modelEngine": "secondary",
  "hermes.freeModelsOnly": true,
  "hermes.bridgePort": 8083,
  "hermes.bridgeHost": "0.0.0.0"
}
```

---

## Hermes Agent Backend Configuration (`~/.hermes/config.yaml`)

When running `hermes serve` as the backend for Hermes-IDE, `~/.hermes/config.yaml` points Hermes Agent at the IDE's local model bridge:

```yaml
model:
  default: kilo-auto/free
  provider: custom
  base_url: http://127.0.0.1:8083/v1
```

- For remote/LAN setups where `hermes serve` runs on a different machine, set `hermes.bridgeHost` to `0.0.0.0` in Hermes-IDE and set `model.base_url` to `http://<IDE_MACHINE_IP>:8083/v1`.
- When binding `hermes serve` to `0.0.0.0`, Hermes saves dashboard credentials under `dashboard.basic_auth` in `~/.hermes/config.yaml`.

---

## Product Identity Configuration (`product.json`)

Key branding and runtime fields defined in `product.json`:

| Field | Value | Purpose |
|---|---|---|
| `nameShort` / `nameLong` | `Hermes IDE` | Display name in menus, window titles, and installers |
| `applicationName` | `hermes-ide` | Executable and CLI command name |
| `dataFolderName` | `.hermes-ide` | User data and extensions directory (`~/.hermes-ide`) |
| `sharedDataFolderName` | `.hermes-ide-shared` | Shared state folder |
| `urlProtocol` | `hermes-ide` | Custom OS URI scheme (`hermes-ide://`) |
| `darwinBundleIdentifier` | `com.hermes.ide` | macOS bundle identifier |
| `linuxDesktopName` | `com.hermes.HermesIDE` | Linux `.desktop` application ID |
| `linuxIconName` | `hermes-ide` | Linux icon theme name |
| `extensionsGallery.serviceUrl` | `https://open-vsx.org/vscode/gallery` | Extension marketplace backend |
| `defaultChatAgent.extensionId` | `hermes.hermes-agent` | Built-in default chat agent ID |

---

## Environment Variables

### Runtime Variables
- `HERMES_PORT` (used by `scripts/setup-hermes-backend.sh`): Overrides the Hermes backend port (default: `9119`).
- `HERMES_HOST` (used by `scripts/setup-hermes-backend.sh`): Overrides the Hermes backend bind host (default: `0.0.0.0`).

### Development & Build Variables
- `VSCODE_SKIP_PRELAUNCH=1`: Skips `node build/lib/preLaunch.ts` when launching `./scripts/code.sh` after compilation is already up to date.
- `NODE_ENV=development` / `VSCODE_DEV=1`: Set automatically by `./scripts/code.sh` in dev mode.
- `GITHUB_TOKEN`: Used in CI (`release-hermes-ide.yml`) to avoid GitHub API rate limits when fetching Linux sysroot artifacts during `.deb`/`.rpm` packaging.

