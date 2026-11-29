# Hermes Agent Integration

Hermes-IDE integrates natively with **Hermes Agent** (`hermes serve`) while also providing an immediate **Standalone Mode** backed by the IDE's local model bridge.

---

## Operating Modes

### 1. Standalone IDE Mode (Default when Disconnected)
When `connectionState !== Connected`, `HermesContribution.invokeHermesAgent` automatically falls back to `invokeStandaloneModel`:
- Sends conversation history and the user prompt directly through `ILanguageModelsService` -> `HermesLanguageModelProvider` -> `HermesBridgeServer` (`http://127.0.0.1:8083/v1/chat/completions`).
- Requires no running `hermes` daemon.
- Ideal for quick Q&A, code generation, and inline chat.

### 2. Connected Agent Mode
When connected to a Hermes Agent gateway (`ws://<host>:9119/api/ws`):
- `HermesContribution` creates a workspace-scoped Hermes session (`session.create` with `cwd`) and syncs the selected IDE model (`config.set`).
- Prompts are submitted via `prompt.submit`, and Hermes Agent executes autonomous multi-step tool calls (file reads/edits, shell commands, etc.) while routing LLM inference back to the IDE's model bridge.

---

## Execution & Event Flow

```mermaid
sequenceDiagram
    participant User
    participant Chat as Chat UI (hermes.contribution.ts)
    participant HS as HermesService (Renderer)
    participant Main as HermesBridgeMainService (Main)
    participant GW as Hermes Gateway (ws://...:9119/api/ws)
    participant Bridge as HermesBridgeServer (:8083/v1)

    User->>Chat: Click Status Bar -> Hermes: Connect to Gateway
    Chat->>HS: connect(url, authToken)
    HS->>Main: gatewayConnect(url, authToken)
    Main->>GW: Auth (/auth/password-login + /api/auth/ws-ticket) & WS Connect
    GW-->>Main: WebSocket Open

    User->>Chat: Submit prompt
    Chat->>HS: createSession(cwd)
    HS->>Main: gatewayRequest("session.create", { cwd })
    Main->>GW: JSON-RPC {"method":"session.create"}
    GW-->>Chat: session_id

    Chat->>HS: configureModelBridge(bridgeUrl, modelId, sessionId)
    HS->>GW: JSON-RPC {"method":"config.set", "params":{"key":"model","value":modelId}}
    Chat->>HS: submitPrompt(sessionId, text)
    HS->>GW: JSON-RPC {"method":"prompt.submit"}

    loop Agent Turn
        GW->>Bridge: POST /v1/chat/completions
        Bridge-->>GW: SSE / JSON completion
        GW-->>Main: Event (reasoning.delta / message.delta / tool.start / tool.complete)
        Main-->>Chat: IPC onDidGatewayEvent -> progress()
    end
    GW-->>Chat: message.complete
```

---

## JSON-RPC 2.0 WebSocket Protocol

Implemented in `HermesBridgeMainService` (`src/vs/platform/hermes/electron-main/hermesBridgeMainService.ts`) and `HermesGatewayClient` (`src/vs/workbench/services/hermes/browser/hermesGatewayClient.ts`):

### Outgoing RPC Methods
| Method | Params | Purpose |
|---|---|---|
| `session.create` | `{ cwd?: string }` | Creates a new Hermes session bound to the workspace folder |
| `prompt.submit` | `{ session_id: string, text: string }` | Submits a user prompt to the active session |
| `session.interrupt` | `{ session_id: string }` | Cancels an in-progress turn when the user clicks Stop |
| `config.set` | `{ key: 'model', value: string, session_id?: string }` | Syncs the user's selected IDE model to the Hermes session |

### Incoming Gateway Events
Events arrive either as `{ event, session_id, payload }` or `{ method: "event", params: { type, session_id, payload } }`:

| Event Type | UI Behavior in `hermes.contribution.ts` |
|---|---|
| `reasoning.delta` / `thinking.delta` | Emits `{ kind: 'thinking', value: text }` |
| `message.delta` | Emits `{ kind: 'markdownContent', content }` |
| `tool.start` | Shows shimmering progress message `Running <toolName>...` |
| `tool.complete` | Updates progress message `Completed <toolName>` with optional summary |
| `error` | Displays error warning in chat and finishes the turn |
| `message.complete` | Completes the turn and disposes turn listeners |

---

## Authentication Mechanisms

`HermesBridgeMainService.resolveAuthenticatedGatewayUrl` supports three authentication flows automatically:

1. **Username & Password (`username:password`):**
   - Queries `GET <http-base>/api/auth/providers` to discover the password provider ID (defaults to `basic`).
   - Sends `POST <http-base>/auth/password-login` with `{ provider, username, password }`.
   - Captures `Set-Cookie` and exchanges it via `POST <http-base>/api/auth/ws-ticket` for a one-time `ticket`, connecting to `ws://.../api/ws?ticket=<ticket>`.
2. **Bearer / Session Token:**
   - If `authToken` does not contain `:`, appends `?token=<token>` to the WebSocket URL.
3. **Automatic Local Token Discovery (`127.0.0.1` / `localhost`):**
   - When `authToken` is empty on loopback, fetches `http://127.0.0.1:9119/` and extracts `__HERMES_SESSION_TOKEN__` if present.

---

## Setup Instructions (Local & Remote/LAN)

### Local Machine
```bash
cd /path/to/Hermes-IDE
./scripts/setup-hermes-backend.sh
```
When binding `0.0.0.0` for the first time, Hermes prompts for dashboard auth:
- Choose `[1] Username & password` and enter credentials (e.g. `admin` / `admin`).
- To run in the background after initial setup:
  ```bash
  nohup hermes serve --skip-build --host 0.0.0.0 --port 9119 > /tmp/hermes-serve.log 2>&1 &
  ```

### Remote / LAN Machine
1. In Hermes-IDE Settings, set `hermes.bridgeHost` to `0.0.0.0` and restart the IDE.
2. On the remote backend machine, pass the IDE machine's IP to the setup script:
   ```bash
   ./scripts/setup-hermes-backend.sh http://<IDE_MACHINE_IP>:8083/v1
   ```
3. In Hermes-IDE (`hermes.connect`), enter `ws://<REMOTE_SERVER_IP>:9119/api/ws` and `<username>:<password>`.

