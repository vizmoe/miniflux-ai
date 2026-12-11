# Architecture

`miniflux-ai` is a single-account Miniflux companion organized as a strictly acyclic, five-tier TypeScript service with an independently bundled browser console.

## Layer Topology

All cross-module dependencies flow strictly downward. The executable source of truth for allowed cross-module edges is `ALLOWED_MODULE_DEPENDENCIES` in [tests/architecture.test.ts](tests/architecture.test.ts).

```mermaid
flowchart TD
  subgraph T4["Tier 4: Composition, Transport & Entrypoints"]
    main["src/main.ts · src/healthcheck.ts"]
    server["src/server"]
    runtime["src/runtime"]
  end

  subgraph T3["Tier 3: Isolated Features & Intake"]
    ingest["src/ingest"]
    translation["src/features/translation"]
    summary["src/features/summary"]
    digest["src/features/digest"]
  end

  subgraph T2["Tier 2: Domain Services & Subsystems"]
    source["src/source"]
    render["src/render"]
    generation["src/generation"]
    lang["src/lang"]
    queue["src/queue"]
    admin_be["src/admin"]
    obs["src/obs"]
  end

  subgraph T1["Tier 1: Core Substrates & Protocol Adapters"]
    config["src/config"]
    db["src/db"]
    html["src/html"]
    scheduler["src/scheduler"]
    miniflux["src/miniflux"]
    ai["src/ai"]
  end

  subgraph T0["Tier 0: Foundation"]
    shared["src/shared"]
  end

  browser["admin/ (Browser Console, type-only from src/admin)"]

  main --> server
  main --> runtime
  server --> runtime
  runtime --> T3
  runtime --> T2
  T3 --> T2
  T2 --> T1
  T1 --> T0
  browser -. "import type only" .-> admin_be
```

## Module Jurisdictions

Use this table to locate where code belongs and what a module must not reach into.

| Module                                                                | Tier    | Owns                                                                                                                                                                                                                                | Explicitly Does Not Own                                                          |
| --------------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [src/shared/](src/shared/)                                            | 0       | Zero-dependency constants, text/primitive helpers, error types, stats, concurrency locks, and persisted/internal contracts (`contracts/`)                                                                                           | Any import from another `src/` module, SQLite, HTTP, or framework code           |
| [src/config/](src/config/)                                            | 1       | CLI flag parsing, YAML schema validation, prompt templates, redaction snapshots, and locked atomic YAML writes (`YamlConfiguration`)                                                                                                | SQLite state, HTTP routes, or live service orchestration                         |
| [src/db/](src/db/)                                                    | 1       | Single-instance `flock`, WAL SQLite lifecycle, Drizzle migrations, `Repository` facade, and focused stores (`entries`, `artifacts`, `tasks`, `task-operations`, `digest*`, `sessions`, `state`, `admin-queries`, `metrics-queries`) | Network I/O, AI calls, HTML rendering, or HTTP serialization                     |
| [src/html/](src/html/)                                                | 1       | HTML5 parsing, block/inline extraction, Miniflux sanitizer parity, ownership marker projection (`mfai-v1-*`), and rendered HTML composition                                                                                         | Miniflux HTTP calls, database reads, or AI generation                            |
| [src/scheduler/](src/scheduler/)                                      | 1       | UTC cron evaluation and periodic timer loop                                                                                                                                                                                         | Feature business rules or database access                                        |
| [src/miniflux/](src/miniflux/)                                        | 1       | Miniflux REST client (`MinifluxClient`) and account/reachability gate (`BindingController` via `BindingStore`)                                                                                                                      | Direct `src/db` imports, HTML composition, or task orchestration                 |
| [src/ai/](src/ai/)                                                    | 1       | Chat Completions JSON/SSE transport, provider routing/cooldowns, and response envelope parsing                                                                                                                                      | Feature-specific prompts, SQLite persistence, or Miniflux calls                  |
| [src/source/](src/source/)                                            | 2       | Authoritative source projection (`MinifluxSourceReader`) and SHA-256 source fingerprinting                                                                                                                                          | Writing back to Miniflux or running AI generation                                |
| [src/lang/](src/lang/)                                                | 2       | Deterministic language detection, generated IANA subtag registry, and AI language review                                                                                                                                            | Entry admission or database mutation                                             |
| [src/queue/](src/queue/)                                              | 2       | Lease-backed task claiming, heartbeat renewal, reaper loop, cooperative abort, and graceful drain                                                                                                                                   | Feature logic, scheduling, or HTTP handling                                      |
| [src/generation/](src/generation/)                                    | 2       | Shared translation/summary generation engines and recursive split-merge overflow reduction                                                                                                                                          | Feature policy, SQLite writes, or Miniflux I/O                                   |
| [src/admin/](src/admin/)                                              | 2       | Session cookies/CSRF origin checks (`AdminSessions`), model/scope settings mutations, read projections, and static console asset serving                                                                                            | Fastify server assembly or direct `src/runtime` imports                          |
| [src/obs/](src/obs/)                                                  | 2       | Structured redacting logger and Prometheus metrics registry                                                                                                                                                                         | Raw SQL queries (reads via `Repository`) or business mutations                   |
| [src/render/](src/render/)                                            | 2       | Sole production Miniflux entry write-back (`Renderer`): per-entry locking, sanitizer preflight, `updateEntry`, and post-PUT integrity verification                                                                                  | AI generation or entry ingestion                                                 |
| [src/features/translation/](src/features/translation/)                | 3       | Translation artifact workflow                                                                                                                                                                                                       | Other features, raw Miniflux reads/writes, or ownership marker manipulation      |
| [src/features/summary/](src/features/summary/)                        | 3       | Summary artifact workflow                                                                                                                                                                                                           | Other features, raw Miniflux reads/writes, or ownership marker manipulation      |
| [src/features/digest/](src/features/digest/)                          | 3       | Scheduled/manual digest windows, recursive digest generation, Atom feed provisioning, and Miniflux entry import                                                                                                                     | Translation or summary feature internals                                         |
| [src/ingest/](src/ingest/)                                            | 3       | Webhook/polling intake normalization, batched language review, and dry-run/live historical backfill                                                                                                                                 | Feature workflows, scheduling, or Miniflux article write-back                    |
| [src/runtime/](src/runtime/)                                          | 4       | Composition root (`createService`), scope admission planning, generate-task dispatch, entry regenerate/revert actions, and drift recovery                                                                                           | HTTP routing, raw SQL, or direct HTML sanitizer logic                            |
| [src/server/](src/server/)                                            | 4       | Fastify assembly (`buildServer`), shared HTTP/signature/error helpers (`http.ts`), and domain route plugins (`routes/*.ts`)                                                                                                         | Raw SQL, HTML projection, or direct Miniflux writes                              |
| [src/main.ts](src/main.ts) · [src/healthcheck.ts](src/healthcheck.ts) | 4       | Process bootstrap, signal shutdown, and container `/healthz` probe                                                                                                                                                                  | Business logic                                                                   |
| [admin/](admin/)                                                      | Browser | Standalone console UI (`main.ts`, `api.ts`, `ui.ts`, `scopes.ts`, `views/*.ts`) bundled by [scripts/build-admin.mjs](scripts/build-admin.mjs)                                                                                       | Any runtime import from `src/` (only `import type` from `src/admin/` is allowed) |

## Authority Boundaries

Each durable invariant has a single authoritative owner:

| Concern                              | Single Authority                                                                           | Core Invariant                                                                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Configuration & atomic updates       | [src/config/store.ts](src/config/store.ts)                                                 | Exclusive `.lock` (`flock`), SHA-256 revision check, alias isolation, and atomic temp-file rename (`0600`)                                                                     |
| Operational state & SQL              | [src/db/](src/db/)                                                                         | Exclusive instance lock in `Database`, WAL mode + `drizzle/` migrations on startup, and zero SQL/SQLite imports outside `src/db/`                                              |
| Miniflux account & reachability gate | [src/miniflux/binding.ts](src/miniflux/binding.ts)                                         | Reachability probe gates ingestion and claims without restricting Miniflux versions; account mismatch blocks work; base URL changes require explicit confirmation              |
| Source HTML & ownership markers      | [src/html/ownership.ts](src/html/ownership.ts), [src/source/index.ts](src/source/index.ts) | `mfai-v1-*` markers separate owned overlays from original source; source SHA-256 fingerprint detects upstream edits                                                            |
| Miniflux article write-back          | [src/render/index.ts](src/render/index.ts)                                                 | Sole caller of `MinifluxClient.updateEntry` (aside from `client.ts`); runs under `EntryLock` with pre-PUT sanitizer preflight and post-PUT marker/signature/title verification |
| Task leases & shutdown               | [src/queue/index.ts](src/queue/index.ts), [src/db/tasks.ts](src/db/tasks.ts)               | Periodic lease renewal aborts work on lease loss; reaper recovers expired leases; shutdown settles in-flight work cleanly                                                      |
| Drift recovery                       | [src/runtime/recovery.ts](src/runtime/recovery.ts)                                         | Bounded candidate scan checks Miniflux source integrity and queues repair or source refresh                                                                                    |
| Digest publication                   | [src/features/digest/](src/features/digest/), [src/db/digest.ts](src/db/digest.ts)         | UTC window evaluation, feed URL invariant checks, and idempotent issue publication                                                                                             |
| Admin auth & browser boundary        | [src/admin/session.ts](src/admin/session.ts), [admin/](admin/)                             | Bearer token or HTTP-only session cookie with same-origin enforcement for writes; browser assets stay decoupled from Node runtime                                              |

## Surface Compatibility Grades

Before changing an interface, classify it by grade:

- **Grade A — External & Persisted Contracts (Strict Compatibility)**: CLI/container entrypoints (`dist/main.js`, `dist/healthcheck.js`), YAML schema and persistence semantics, SQLite schema and applied [drizzle/](drizzle/) migrations, persisted JSON schemas in [src/shared/contracts/](src/shared/contracts/), HTTP routes/status codes/error codes/cookies/metrics, `mfai-v1-*` HTML markers, Chat Completions JSON/SSE protocol, and the browser console contract (including `class ScopeEditor` in the embedded sourcemap verified by [scripts/docker-smoke.mjs](scripts/docker-smoke.mjs)).
- **Grade B — Cross-Module Internal Interfaces (Coordinated Cutover)**: Contracts in [src/shared/](src/shared/), `Repository` methods, `BindingStore`, `AdminSessionContext`, `AdmissionPlanner`, `SourceReader`, and `TaskHandler`. Changes require updating all callers in the same atomic PR.
- **Grade C — Module-Private Internals (Parallel-Safe)**: Files inside a single module directory (such as individual `src/server/routes/*.ts`, `admin/views/*.ts`, `src/db/*.ts` stores, `src/ingest/*.ts`, or `src/generation/*.ts`). Agents can edit separate modules concurrently without colliding on shared abstractions.

## Executable Guards and Verification

Architecture rules are enforced automatically rather than by convention alone:

- [tests/architecture.test.ts](tests/architecture.test.ts) validates:
  - zero file-level and module-level cycles across `src/` and `admin/`;
  - strict adherence to `ALLOWED_MODULE_DEPENDENCIES` (including feature isolation and zero-dependency `src/shared/`);
  - type-only imports from `admin/` to `src/admin/`;
  - SQL and SQLite driver confinement to `src/db/`;
  - single-owner write-back, marker isolation, and prohibited extraction/storage paths;
  - shrink-only production file-size ceiling (`MAX_PRODUCTION_FILE_LINES`, with a narrow allowlist for generated files);
  - negative-control tests proving each guard fails on a planted violation.
- [eslint.config.mjs](eslint.config.mjs) additionally blocks `better-sqlite3` and `drizzle-orm` imports outside `src/db/`.
- Authoritative build, test, browser, and container verification commands are defined in [package.json](package.json) (`pnpm check`, `pnpm test:admin`, `pnpm docker:test`).
