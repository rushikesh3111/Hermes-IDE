# Hermes-IDE Architecture

Hermes-IDE is a multi-process Electron application organized around a strict separation between the **Renderer (Workbench)**, **Electron Main Process**, **Extension Host**, and optional external **Hermes Agent** backend.

---

## High-Level System Architecture

```mermaid
flowchart LR
    subgraph Renderer["Renderer Process (Workbench)"]
        UI["Chat UI & Status Bar\nhermes.contribution.ts"]
        HS["HermesService\nhermesServiceImpl.ts"]
        LMP["HermesLanguageModelProvider\nhermesLanguageModelProvider.ts"]
        GWC["HermesGatewayClient (Fallback)\nhermesGatewayClient.ts"]
        IPC_R["IPC Proxy\nhermesBridgeService.ts"]
    end

    subgraph Main["Electron Main Process"]
        IPC_M["HermesBridgeMainService\nhermesBridgeMainService.ts"]
        HTTP["HermesBridgeServer\nhttp://127.0.0.1:8083/v1"]
        WS_M["Gateway WebSocket Client\n(JSON-RPC 2.0 + Auth)"]
        OA["OpenCodeAdapter\n(secondary)"]
        KA["KiloAdapter\n(primary)"]
    end

    subgraph External["External Runtimes"]
        OC["Local opencode serve\n127.0.0.1:<ephemeral>"]
        OCC["OpenCode Zen Cloud\nopencode.ai/zen/v1"]
        KILO["Kilo / OpenRouter API\napi.kilo.ai/api/openrouter"]
        HERMES["Hermes Agent Backend\nws://<host>:9119/api/ws"]
    end

    UI --> HS
    UI --> LMP
    LMP -- "POST /v1/chat/completions" --> HTTP
    HS -- "IPC (hermesBridge)" --> IPC_R
    IPC_R <--> IPC_M
    HS -. "Browser fallback" .-> GWC
    IPC_M --> HTTP
    IPC_M --> WS_M
    HTTP --> OA
    HTTP --> KA
    OA --> OC
    OA -- "When API key set" --> OCC
    KA --> KILO
    WS_M <--> HERMES
    HERMES -- "LLM requests -> base_url" --> HTTP
```

---

## Process & Layer Responsibilities

### 1. Renderer / Workbench (`src/vs/workbench/services/hermes/`)
The Workbench layer runs in the Chromium renderer process and owns UI integration, settings, and chat orchestration:

- **`common/hermesService.ts`**: Defines `IHermesService`, `HermesConfiguration` keys (`hermes.*`), `HermesConnectionState` (`disconnected`, `connecting`, `connected`, `error`), and `IHermesGatewayEvent`.
- **`browser/hermes.contribution.ts`**:
  - Registers the `hermes.*` configuration schema under **Settings → Hermes Agent**.
  - Registers commands: `hermes.connect`, `hermes.disconnect`, and `hermes.switchModelEngine`.
  - Manages the bottom-right **Hermes** status bar entry (`$(sparkle) Hermes`, `$(loading~spin) Hermes`, `$(warning) Hermes`, `$(plug) Hermes`).
  - Registers the dynamic default chat agent (`hermes.agent`) for `Chat`, `EditorInline`, and `Terminal` locations across `Agent`, `Edit`, and `Ask` modes.
  - Registers `HermesLanguageModelProvider` under vendor `hermes`.
- **`browser/hermesServiceImpl.ts`**: Implements `IHermesService` (`DEFAULT_HERMES_GATEWAY_URL = 'ws://127.0.0.1:9119/api/ws'`). Delegates gateway calls to `IHermesBridgeService` over Electron IPC when available, or falls back to `HermesGatewayClient` in browser-only environments.
- **`browser/hermesLanguageModelProvider.ts`**: Implements `ILanguageModelChatProvider` (`HERMES_VENDOR_ID = 'hermes'`). Maps bridge models into IDE chat models (`hermes/<id>`) and streams SSE responses from `POST <bridgeUrl>/chat/completions`.
- **`browser/hermesGatewayClient.ts`**: Browser-compatible JSON-RPC 2.0 WebSocket client fallback used when main-process IPC is unavailable.
- **`electron-browser/hermesBridgeService.ts`**: Registers the IPC proxy (`registerMainProcessRemoteService(IHermesBridgeService, 'hermesBridge')`).

### 2. Electron Main Process (`src/vs/platform/hermes/`)
The main process owns network sockets, child processes, and authenticated WebSocket connections:

- **`common/hermesBridge.ts`**: Defines `HERMES_BRIDGE_CHANNEL_NAME = 'hermesBridge'`, `IHermesBridgeService`, `HermesModelEngine` (`'primary' | 'secondary'`), `IHermesBridgeModel`, `IHermesBridgeError`, `IHermesBridgeConfig`, and `IHermesGatewayEventMsg`.
- **`electron-main/hermesBridgeMainService.ts`**:
  - Instantiates `OpenCodeAdapter` (`secondary`) and `KiloAdapter` (`primary`).
  - Starts `HermesBridgeServer` on `preferredPort` (`8083`) and `bindHost` (`127.0.0.1`).
  - Aggregates models from both engines (`_modelToEngine` map) and filters by `freeOnly`.
  - Manages the authenticated WebSocket connection (`_gwWs`) to Hermes Agent, including password login (`/auth/password-login`), WebSocket ticket minting (`/api/auth/ws-ticket`), and local token extraction (`__HERMES_SESSION_TOKEN__`).
- **`electron-main/hermesBridgeServer.ts`**: Lightweight Node `http.Server` exposing an OpenAI-compatible API with CORS enabled:
  - `GET /v1/models` (and `/models`)
  - `POST /v1/chat/completions` (and `/chat/completions`)
  - Automatically falls back to an ephemeral port (`0`) if `preferredPort` is already occupied.
- **`electron-main/adapters/`**:
  - `bridgeAdapter.ts`: Shared interface (`IBridgeAdapter`), model name sanitization (`sanitizeModelDisplayName`), and SSE/JSON forwarding (`forwardOpenAICompatibleRequest`).
  - `openCodeAdapter.ts`: Spawns local `~/.npm-global/bin/opencode serve --port 0 --hostname 127.0.0.1` or forwards to `https://opencode.ai/zen/v1` when an API key is configured.
  - `kiloAdapter.ts`: Connects to `https://api.kilo.ai/api/openrouter` for model listing and chat completions.

---

## Core Workflows

### Standalone IDE Chat & Live Execution Activity Flow
1. User submits a prompt in the Chat panel while Hermes gateway is disconnected.
2. `HermesContribution.invokeHermesAgent` detects `connectionState !== Connected` and calls `invokeStandaloneModel`.
3. `HermesActivityService` creates a tracked task, reveals the **Hermes Activity** panel (`HermesActivityViewPane` in the bottom Panel), and records real execution steps with timestamps and clickable workspace file paths.
4. `buildWorkspaceSystemPrompt` (`hermesWorkspaceTools.ts`) injects the opened workspace folder path and top-level file listing, and `HermesLanguageModelProvider.sendChatRequest` sends `POST /chat/completions` (`stream: true`) with `HERMES_WORKSPACE_TOOLS` (`list_dir`, `read_file`, `create_file`, `edit_file`, `delete_file`, `search_files`, `run_command`).
5. `HermesBridgeServer` routes the `model` ID via `_modelToEngine` to `OpenCodeAdapter` or `KiloAdapter`, with automatic exponential-backoff retries and free-model fallback on transient `429`/`503` errors.
6. SSE text and `tool_calls` deltas are streamed back; `HermesContribution` executes each requested workspace tool via `IFileService` / `IHermesBridgeService.runCommand`, updates `HermesActivityService` in real time, and loops up to 12 turns until completion or user cancellation (`Stop Task`).

### Extension Compatibility & OpenVSX Gallery
- `product.json` sets `"version": "1.0.0"` for Hermes-IDE application identity and `"extensionEngineVersion": "1.149.0"` for extension engine compatibility.
- `extensionGalleryService.ts`, `abstractExtensionManagementService.ts`, `node/extensionManagementService.ts`, `extensionsScannerService.ts`, and `extensionsWorkbenchService.ts` evaluate `engines.vscode` against `productService.extensionEngineVersion || productService.version` so OpenVSX extensions download, install, and load cleanly.

### Connected Agent Flow
1. User clicks **Hermes** in the status bar (`hermes.connect`) and provides `ws://<host>:9119/api/ws` and optional `username:password` or token.
2. `HermesBridgeMainService.gatewayConnect` authenticates and opens the JSON-RPC 2.0 WebSocket.
3. On a chat prompt, `HermesContribution` creates a session via `session.create` (passing workspace `cwd`), syncs the selected model via `config.set`, and submits the prompt via `prompt.submit`.
4. Hermes Agent executes autonomous tool calls and sends LLM requests back to `model.base_url` (`http://<ide-host>:8083/v1`).
5. Streaming events (`reasoning.delta`, `thinking.delta`, `message.delta`, `tool.start`, `tool.complete`, `message.complete`, `error`) are forwarded from Main -> Renderer over IPC and rendered in Chat.

---

## Key Source Directories

| Path | Purpose |
|---|---|
| `src/vs/platform/hermes/` | Main-process bridge service, HTTP server, adapters, and shared IPC types |
| `src/vs/workbench/services/hermes/` | Renderer-side Hermes service, gateway client, language model provider, and UI contribution |
| `src/vs/workbench/contrib/welcomeGettingStarted/` | First-launch Welcome page content and onboarding contributions |
| `product.json` | Application identity, app IDs, OpenVSX gallery URLs, protocol handler, and data folder names |
| `resources/` | Platform icons, desktop entries (`resources/linux/code.desktop`), and installer assets |
| `scripts/` | Launchers, test runners, and `setup-hermes-backend.sh` |
| `.github/workflows/` | Automated release CI workflow (`release-hermes-ide.yml`) |

