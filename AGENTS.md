# @a2a-js/sdk

## Project Overview

`@a2a-js/sdk` is the official TypeScript/JavaScript SDK for the **Agent2Agent (A2A) Protocol**. It enables developers to build both:

1.  **A2A Clients**: Applications that can discover, connect to, and interact with A2A agents.
2.  **A2A Servers**: Agents that expose their capabilities via the A2A protocol (JSON-RPC or HTTP+JSON/REST).

The SDK implements the **A2A Protocol Specification v1.0** with an opt-in
compatibility layer for v0.3 peers (see section 5 below).

## Tech Stack

*   **Language**: TypeScript (Node.js >= 20)
*   **Build System**: `tsup` (Outputs ESM and CJS)
*   **Testing Framework**: `vitest`
*   **Linting/Formatting**: `eslint`, `prettier`
*   **Peer Dependencies** (all optional): `express` (Express integration), `@grpc/grpc-js` + `@bufbuild/protobuf` (gRPC), `kysely` + `pg` / `mysql2` / `better-sqlite3` (database stores and the `a2a-db` CLI), `@opentelemetry/api` (OpenTelemetry plugin)

## Architecture & Key Components

The project is structured into modular entry points to allow tree-shaking and separation of concerns.

### 1. Common (`src/index.ts`)
*   **Types**: Core protocol types (`Message`, `Task`, `AgentCard`, `Part`) generated from protobuf.
*   **Constants**: Protocol constants (`AGENT_CARD_PATH`, `A2A_VERSION_HEADER`, `A2A_PROTOCOL_VERSION`, `A2A_CONTENT_TYPE`).
*   **Signing**: `generateAgentCardSignature`, `verifyAgentCardSignature`, `canonicalizeAgentCard`.

### 2. Client (`src/client/index.ts`)
*   **`ClientFactory`**: The main entry point. `createFromUrl(baseUrl, path?)` fetches the agent card; `createFromAgentCard(card)` works from an in-memory card.
*   **`Client`**: Transport-agnostic API (`sendMessage`, `sendMessageStream`, `getTask`, `cancelTask`, `listTasks`, `createTaskPushNotificationConfig`, …).
*   **Transport factories**:
    *   `JsonRpcTransportFactory`: JSON-RPC over HTTP (Workers-safe).
    *   `RestTransportFactory`: HTTP+JSON/REST per spec §11.3 (Workers-safe).
    *   `GrpcTransportFactory` (from `@a2a-js/sdk/client/grpc`): Node only.
*   **`CallInterceptor`**: `before` / `after` hooks for header injection, metrics, A2A extensions.
*   **Auth**: `AuthenticationHandler` and `createAuthenticatingFetchWithRetry` for token refresh + 401/403 retry.
*   **`DefaultAgentCardResolver`**: Stand-alone card fetcher/parser; pass into `ClientFactoryOptions` (e.g. with `legacyCompat: { enabled: true }`).

### 3. Server (`src/server/index.ts`)
*   **`AgentExecutor`**: The core interface you implement (`execute`, `cancelTask`).
*   **`DefaultRequestHandler`**: Orchestrates request routing, task storage, version validation, cancellation, push notifications.
*   **`ExecutionEventBus`**: Used inside `AgentExecutor` to publish events; wrap each event with `AgentEvent.message(...)` / `AgentEvent.task(...)` / `AgentEvent.statusUpdate(...)` / `AgentEvent.artifactUpdate(...)`.
*   **`InMemoryTaskStore`**: Default tenant-scoped task store. Implements `list()` for `ListTasks`.
*   **Push Notifications**: `PushNotificationSender`, `InMemoryPushNotificationStore`, `V1PushNotificationSerializer`, `DefaultPushNotificationSender`.
*   **Errors**: `TaskNotFoundError`, `RequestMalformedError`, `VersionNotSupportedError`, `UnsupportedOperationError`, `PushNotificationNotSupportedError`, etc.
*   **Version**: `validateVersion`, `getSupportedVersions`.

### 4. Server Express Integration (`src/server/express/index.ts`)
*   **Handlers**: `agentCardHandler`, `jsonRpcHandler`, `restHandler` for mounting A2A endpoints. All three accept a `legacyCompat: { enabled: boolean }` option.
*   **`UserBuilder`**: Middleware-friendly callback for extracting user identity from requests.

### 4b. Server gRPC Integration (`src/server/grpc/index.ts`)
*   **`grpcService`** + **`A2AService`** descriptor for `grpc.Server.addService(...)`.

### 4c. Server Database Stores (`src/server/database/index.ts`)
*   **`DatabaseTaskStore`** / **`DatabasePushNotificationStore`**: Kysely-backed stores for PostgreSQL, MySQL, SQLite and Cloudflare D1 (via `kysely-d1`). They accept a Kysely connection of any schema type and take a `tableName` option. Workers-safe (D1 suites in `test/edge/`).
*   **Migrations**: in `src/cli/{task,push_notification}/migrations/`. The stores never create tables themselves.
*   **`a2a-db` CLI** (`src/cli/`, the package's `bin`): `status`, `upgrade`, `downgrade`, and `--sql` to render the migrations as SQL offline (the only way to provision D1).

See `docs/persistent-stores.md` for the user guide.

### 4d. Plugins (`src/plugins/index.ts`)
*   **`A2APlugin`**: One object with optional hooks for the client (`before`/`around`/`afterClientRequest`), server requests (`before`/`around`/`afterHandlerRun`), agent execution (`before`/`around`/`afterExecution`, `onExecutionEvent`), task writes (`onTaskEvent`) and push delivery (`beforePushSend`, `onPushSent`). Workers-safe (type-only imports).
*   **Registration**: `DefaultRequestHandlerOptions.plugins` (server, execution, task, and push via the default sender), `ClientConfig.plugins`, `DefaultPushNotificationSenderOptions.plugins`.
*   **`OpenTelemetryPlugin`** (`@a2a-js/sdk/plugins/otel`, peer `@opentelemetry/api`): reports client and server calls as spans following the A2A semantic conventions; on the server it enriches an active HTTP or gRPC server span instead of starting its own. Workers-safe.
*   **`SequentialPluginManager`** / **`sequential()`**: Run plugins in order. Hook wiring lives next to each call site (`server_plugin_hooks.ts`, `plugin_agent_executor.ts`, `result_manager.ts`, `default_request_handler.ts` for the follow-up message write, `default_push_notification_sender.ts`, `multitransport-client.ts`); the shared call and stream runner is `src/plugins/run.ts`.

See `docs/plugins.md` for the user guide.

### 5. v0.3 Backward Compatibility (`src/compat/v0_3/`)
The compat layer is shipped as six subpath exports off `@a2a-js/sdk`, mirroring the v1.0 layout (`server` is framework-agnostic; `server/express` and `server/grpc` carry the runtime-specific bits):

*   **`@a2a-js/sdk/compat/v0_3`** — v0.3 protocol constants and method-name translators (`isLegacyJsonRpcMethod`, `isV1JsonRpcMethod`). Workers-safe (no Node-only peer deps).
*   **`@a2a-js/sdk/compat/v0_3/server`** — Framework-agnostic transport handlers (`LegacyJsonRpcTransportHandler`, `LegacyRestTransportHandler`) and the push-notification factory (`createLegacyAwarePushNotificationSender`). Workers-safe.
*   **`@a2a-js/sdk/compat/v0_3/server/express`** — Express routers (`legacyAgentCardRouter`, `legacyRestRouter`); mount alongside or under the v1.0 `agentCardHandler` / `restHandler` to negotiate v0.3 by `A2A-Version` header.
*   **`@a2a-js/sdk/compat/v0_3/server/grpc`** — v0.3 gRPC service (`legacyGrpcService`, `LegacyA2AService`); register alongside the v1.0 `grpcService` on the same `Server`.
*   **`@a2a-js/sdk/compat/v0_3/client`** — v0.3 JSON-RPC + REST client transports (`LegacyJsonRpcTransport`, `LegacyRestTransport`) and card-resolver helpers. Workers-safe.
*   **`@a2a-js/sdk/compat/v0_3/client/grpc`** — v0.3 gRPC client transport (`LegacyGrpcTransport`), lazy-loaded by the v1.0 `GrpcTransportFactory`.

The bidirectional v0.3 ↔ v1.0 translators in `./translate/` are intentionally internal. See `src/compat/v0_3/README.md` for the full architecture.

## Building and Running

### Key Commands
| Command | Description |
| :--- | :--- |
| `npm run build` | Builds the SDK using `tsup` into `dist/`. |
| `npm test` | Runs unit tests using `vitest`. |
| `npm run test:edge` | Runs the Workers-compatible suites, including the D1 store tests, in Miniflare. |
| `npm run test:db` | Runs the database suites against PostgreSQL and MySQL in containers (docker or podman); `npm test` covers SQLite only. |
| `npm run test:package` | Packs the SDK, installs the tarball into a temp project and runs `a2a-db --help`, as a user would. Needs network access. |
| `npm run lint`    | Runs all linting checks and applies automatic fixes (`tsc --noEmit` + ESLint + Prettier). |
| `npm run lint:ci` | Runs all linting checks without applying fixes. Fails if any issues are found.      |
| `npm run format:readme` | Formats the README file. |

## Samples

The `src/samples` directory contains practical examples. Each subdirectory has its own `README.md` with run instructions.

*   **`agents/`**:
    *   `sample-agent/`: Minimal streaming agent over JSON-RPC.
    *   `movie-agent/`: A realistic agent backed by Genkit + the TMDB API.
    *   `multi-transport-agent/`: One agent exposed over JSON-RPC, REST, and gRPC simultaneously from a single `DefaultRequestHandler`.
    *   `cancellable-agent/`: Implements `cancelTask` so a client can abort an in-flight task.
    *   `push-notification-agent/`: Long-running agent that POSTs events to a client-provided webhook (server + webhook receiver + client).
    *   `verify-signing/`: Client-side verification of signed agent cards (JWS + JWKS).
    *   `compat-v1-server/`: v1.0-native server with `legacyCompat: { enabled: true }` on every transport.
    *   `compat-v1-client/`: v1.0-native client driving both the compat-aware server above and an in-process mock v0.3 server.
    *   `database-agent/`: Agent with a server that uses persistent stores, so tasks and push notification configs survive restarts.
*   **`authentication/`**: Bearer/JWT authentication with Passport, including a `UserBuilder` that propagates the authenticated user into the agent context.
*   **`extensions/`**: Protocol extension implemented as an `AgentExecutor` decorator that stamps metadata onto outgoing events.
*   **`client/interceptors/`**: Client `CallInterceptor`s for header injection and request timing, plus per-call `AbortSignal.timeout(...)`.
*   **`plugins/`**: Client and server plugins (`@a2a-js/sdk/plugins`) over JSON-RPC, REST and gRPC: experiment-ID propagation, call audit and timing, and `aroundExecution` scoping (server + client).
*   **`cli.ts`**: Multi-transport interactive CLI client (JSON-RPC / REST / gRPC); `--auth` / `--svc-param` inject headers (gRPC metadata) into every request.

## Development Conventions

*   **Testing**: All new features should have accompanying unit tests in `test/` or alongside source files.
*   **Exports**: The project uses specific export paths in `package.json` (`.`, `./client`, `./client/grpc`, `./server`, `./server/express`, `./server/grpc`, `./server/database`, `./plugins`, `./plugins/otel`, `./compat/v0_3`, `./compat/v0_3/server`, `./compat/v0_3/server/express`, `./compat/v0_3/server/grpc`, `./compat/v0_3/client`, `./compat/v0_3/client/grpc`). Ensure new components are exported from the correct entry point.
