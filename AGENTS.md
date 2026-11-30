# Working in pith

The desktop-first refactor is in progress. Use `docs/refactor-execution-todo.md` for scope and dependencies, `docs/refactor-progress.md` for evidence and outstanding acceptance. A passing test batch does not complete the whole plan.

## Commands

Install root and desktop dependencies separately (`npm ci` and `npm ci --prefix desktop`).

```bash
npm run dev                    # Electron development app
npm start                      # preview desktop build
npm run build                  # clean generated dist/, build core + optional MCP server
npm run build --prefix desktop # Electron + native OCR build
npm test                       # core and desktop Vitest tests
npm run typecheck
npm run typecheck --prefix desktop
node scripts/smoke-mcp.mjs      # after root build; isolated profile, no model account
```

Single test: `npx vitest run tests/library.test.ts`. On macOS, `PITH_NATIVE_OCR_TEST=1 npm test` includes native OCR coverage. Windows packaging/device acceptance is deferred; preserve platform-neutral core behavior.

Terminal UI and Claude Code/Codex/pi CLI chat delegation are retired. Root `dev` starts Electron. Business CLIs such as lark-cli remain supported; `bin/pith-mcp.ts` remains an independent read-only server. Do not uninstall users' tools, delete their terminal history or change published npm releases. The old core Agent loop is also retired; runtime regressions exercise PiCoreAgent with the shared handlers.

## Data compatibility

Existing Wiki bytes, frontmatter (including unknown fields), IDs, paths, links and source sidecars must survive scans, indexing, migration and upgrades unchanged. Source changes only produce a notice; explicit Wiki regeneration creates a separate version. This round exposes no document deletion, recycle bin or automatic cleanup. Disconnecting Feishu/WeRead stops remote access/import, retaining committed local copies for reading, search and citations.

Use isolated temporary fixtures for destructive, failure and migration tests. Real-library activation needs a read-only inventory, recoverable backup and verified copy rehearsal. Never use an upgrade or a retry to implicitly regenerate old Wikis or replay an uncertain external write.

## Architecture

- `desktop/src/engine/index.ts` installs polyfills before dynamically importing `bootstrap.ts`. Keep that boundary: ESM static imports can run PDF dependencies before DOMMatrix exists.
- Engine runs in a utility process. Main forwards shared protocol requests/events; request correlation and session identity must be preserved. Engine rebuild/shutdown drains active operations and rejects late effects.
- Desktop chat uses `PiCoreAgent` and pi-agent-core. Shared system instructions are in `src/llm/systemPrompt.ts`. Model construction/transport, sandboxed handlers and security filtering remain separate responsibilities.
- `SessionStore` retains JSONL. Opening history is read-only; legacy conversations require an explicit current API selection before continuation. New messages record their route; original model fields stay intact. Read `docs/session-api-continuation.md` before changing this contract.
- Context compression is a disposable request projection, never replacement of stored history. Read `docs/conversation-context.md` for budgets, model-call bounds and failure semantics.
- `LibraryService` recursively scans nested collections and excludes `config.outputDir` transcripts. Forward links live in frontmatter; backlinks are derived. Preserve atomic writes and physical-path disambiguation for duplicate IDs.
- `HydrationService` handles structured Wiki generation; `ContextAssembler` handles keyword scoring and link expansion. Reuse these services. API JSON mode and tool calls cannot be combined in the same request.
- `QueueStore`, `ScheduleStore`, source metadata and existing output files remain authoritative. Prefer their services and read projections to new tables or parallel stores. The dashboard uses `taskDashboard.ts`, not a separate inventory scan.
- Scheduled tasks execute only while the desktop engine is running, using persisted queue state and catch-up rules. Changes must preserve old schedule/run records and avoid replaying uncertain effects.
- Engine imports shared `src` through `@core/*`; production core stays UI-free. Preserve `.js` suffixes in NodeNext relative imports. Root tests are excluded from `tsc` build.

## Configuration, tools and security

`config.json` is the persisted configuration source; there is no `.env`. Precedence is explicit override > environment > profile config > defaults. Profile defaults to `~/.pith-wiki`, with `PITH_WIKI_HOME` for isolation. Provider literal credentials and `secrets[ENV_NAME]` remain compatible; do not echo secrets into responses, logs or tests.

Retain read/write path sandboxing with realpath/symlink handling, argument validation, payload limits and cancellation at tool boundaries. Keep the outbound security filter on by default. Structured hydration uses `createClient`; pi chat/summary requests use the shared security hooks. Never bypass filtering by constructing a fresh SDK client in a business handler.

Skills are declarative prompt/HTTP/command integrations. Preserve host and binary allowlists, HTTPS/auth injection, redirect boundaries, command `shell:false`, timeouts and approvals. In-process arbitrary-JS code skills are not a supported capability. Business CLI execution remains separate from the removed chat delegates. `src/skills/install.ts` owns shared installation, bundled skills, Git-source resolution and requirement checks.

Before changing retrieval or imports, inspect the corresponding `src/wiki`/`src/tools` implementation and data contracts: source-only documents, failed Wiki jobs and lost originals remain meaningful states. Source tools and Wiki tools share scope filtering; a missing original does not invalidate its Wiki. MCP client capabilities and read-only server exposure are separate surfaces.

## UI and documentation

Before UI work, read `design/pith-design-system/README.md` and the relevant HTML/CSS/script sources. Respect its source-only inspection rule unless the user requests rendering or screenshots. Current navigation is chat, dashboard, graph, skills/connections, schedule and collections; outputs occupy a separate collection section. Memory and All Documents are excluded from this round.

Keep current entry-point docs accurate. Old CLI PRDs/usage pages are explicitly historical. Record what changed, tests run and unverified real-service/installation requirements in the progress log. Issues and PRDs use GitHub `l-zhi/pith-wiki` via `gh`; no publishing, merging or messaging is implied by ordinary local implementation work.
