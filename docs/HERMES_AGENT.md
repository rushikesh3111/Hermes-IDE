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

## File Changes and Review

Hermes writes file changes to the workspace as soon as a tool runs, in both Standalone and Connected mode. This lets the agent read and build on its own files (for example, write a long document in several parts) and guarantees the result is on disk even if the chat is interrupted.

What happens next depends on `hermes.executionMode`:

| Mode | Behavior |
| --- | --- |
| `review` (default) | Each change is listed under **Files with changes** above the chat input and in the Hermes Activity view. **Accept** keeps the change. **Reject** reverts the file to its original content (a deleted file is restored, a new file is moved to the trash). Reverting is refused if the file was edited after Hermes changed it, so your own edits are never overwritten. |
| `autoApply` | Changes are saved without review. |
| `readOnly` | File tools are blocked; changes made by commands or by the connected agent are undone. |

Changes waiting for review survive a restart. Entries saved by older Hermes versions, which staged changes without writing them, are still listed: for those, **Accept** writes the file and **Reject** discards the proposal.

In Connected mode the Hermes Agent runs its own tools. The IDE takes a snapshot of the workspace text files at the start of each turn and compares it after every tool that can write, to list (or, in Read-Only Mode, undo) what changed.

### Built-in workspace tools (Standalone mode)

`list_dir`, `read_file`, `create_file`, `append_file`, `edit_file`, `patch_file`, `delete_file`, `rename_file`, `search_files`, `run_command`.

- Paths are relative to the workspace root. Absolute paths inside the workspace (also through a symbolic link) are accepted; a path like `/docs/notes.md` is taken relative to the workspace root; anything outside the workspace is refused.
- Long files are written with `create_file` followed by `append_file` calls. If a tool call is cut off by the model output limit, the part that arrived is saved and the model is asked to continue with `append_file`.
- `edit_file` and `patch_file` replace exact text (no regular expression or `$` pattern semantics), tolerate Windows line endings and line-number prefixes copied from `read_file`, and refuse ambiguous targets unless `replaceAll` is set.
- `run_command` runs in the real workspace (stopped after 3 minutes); files it changes are tracked like other changes.
- Common tool and parameter names used by other agents (`write_file`, `file_path`, `old_string`, ...) are accepted.

### Models without native tool calling

The model bridge emulates tool calling for models that cannot use OpenAI function calling (including the default OpenCode engine without an API key): tools are described in the system prompt and calls are written as `<hermes_tool name="...">` blocks with XML style parameters, so file content never needs JSON escaping. The bridge turns those blocks back into regular `tool_calls`. In Standalone mode the IDE does the same for custom providers that do not advertise tool support, and switches automatically when a provider rejects native tools.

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

