# Model Integrations & Multi-Engine Bridge

Hermes-IDE includes a built-in OpenAI-compatible HTTP bridge (`HermesBridgeServer`) running inside the Electron main process. It exposes models from multiple upstream engines through a unified API and registers them into the IDE's Chat model picker under the `hermes` vendor.

---

## Bridge Architecture

- **Server:** `HermesBridgeServer` (`src/vs/platform/hermes/electron-main/hermesBridgeServer.ts`)
- **Orchestrator:** `HermesBridgeMainService` (`src/vs/platform/hermes/electron-main/hermesBridgeMainService.ts`)
- **IDE Provider:** `HermesLanguageModelProvider` (`src/vs/workbench/services/hermes/browser/hermesLanguageModelProvider.ts`)
- **Default Endpoint:** `http://127.0.0.1:8083/v1` (falls back to an ephemeral port if `8083` is occupied)

### Exposed HTTP Endpoints
| Method & Path | Description |
|---|---|
| `GET /v1/models` (or `/models`) | Returns OpenAI-formatted model list (`object: "list"`, `owned_by: "hermes"`, `context_length`, `is_free`). |
| `POST /v1/chat/completions` (or `/chat/completions`) | Routes chat completion requests (streaming SSE or JSON) to the adapter owning `body.model`. |
| `OPTIONS *` | Returns `204` with permissive CORS headers (`Access-Control-Allow-Origin: *`). |

---

## Supported Engines & Adapters

`HermesBridgeMainService` registers two neutral engine identifiers (`HermesModelEngine = 'primary' | 'secondary'`):

### 1. `secondary` Engine — `OpenCodeAdapter` (Default)
Implemented in `src/vs/platform/hermes/electron-main/adapters/openCodeAdapter.ts`.

- **Local Runtime Mode (no API key):**
  - Spawns `~/.npm-global/bin/opencode serve --port 0 --hostname 127.0.0.1`.
  - Discovers available models from `GET <serveUrl>/provider` (filtering the `opencode` provider).
  - Identifies free models (`id.includes('free')`, `id === 'big-pickle'`, or `cost.input === 0 && cost.output === 0`).
  - Creates a session (`POST /session`) and submits messages (`POST /session/<id>/message`), injecting the Hermes identity system prompt (`You are Hermes, the AI coding assistant built into Hermes-IDE...`) and converting responses to OpenAI JSON or SSE chunks.
- **Cloud Mode (when `hermes.modelApiKey` is set):**
  - Forwards `POST /chat/completions` directly to `https://opencode.ai/zen/v1/chat/completions` with `Authorization: Bearer <apiKey>`.

### 2. `primary` Engine — `KiloAdapter`
Implemented in `src/vs/platform/hermes/electron-main/adapters/kiloAdapter.ts`.

- Connects to `https://api.kilo.ai/api/openrouter`.
- Fetches models from `GET /models`, marks `:free` or zero-cost models as `isFree`, and detects tool-calling support from `supported_parameters`.
- Prepends the Hermes identity system message to `messages` and streams OpenAI-compatible SSE/JSON responses via `forwardOpenAICompatibleRequest`.

---

## Model Aggregation, Filtering & Sanitization

1. **Aggregation (`listModels`):**
   - Queries both `secondary` and `primary` adapters concurrently using `Promise.allSettled`, prioritizing the active `hermes.modelEngine` first.
   - Deduplicates by `model.id` and records each model's owning engine in `_modelToEngine`.
   - When a request arrives at `/v1/chat/completions`, `HermesBridgeServer` looks up `body.model` in `_modelToEngine` and routes it to the corresponding adapter (falling back to the active default engine).
2. **Free-Only Filtering:**
   - Controlled by `hermes.freeModelsOnly` (default: `true`). Only models with `isFree === true` are exposed to the IDE picker and `/v1/models` unless disabled.
3. **Display Name Sanitization (`sanitizeModelDisplayName`):**
   - Strips upstream vendor prefixes (`kilo`, `opencode`, `openrouter`) and trailing `(free)` tags so all models appear cleanly under Hermes branding.

---

## Switching Engines & Rate-Limit Handling

- **Command Palette:** Run **Hermes: Switch Model Engine** (`hermes.switchModelEngine`) to toggle between `secondary` and `primary`.
- **Automatic Error Prompt:** If an upstream engine returns HTTP `429` (rate limit) or another upstream error, `HermesBridgeMainService` emits `onDidProviderError`, and `HermesContribution` displays a notification with a one-click **Switch Model Engine** button.

