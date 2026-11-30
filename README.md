# pith

[中文](README.zh-CN.md)

A local-first desktop knowledge workspace. Read existing Markdown Wikis and original documents, search and cite them in API-powered conversations, and manage processing and scheduled tasks from one dashboard. Outputs stay separate from source collections.

This branch is implementing the desktop-first refactor. The plan and remaining acceptance work are tracked in [the execution checklist](docs/refactor-execution-todo.md) and [progress log](docs/refactor-progress.md). Passing automated tests does not establish signed-installation or real-service acceptance.

## Run from source

Requires Node 20 or newer. Install both dependency trees:

```bash
npm ci
npm ci --prefix desktop
export PITH_WIKI_HOME="$PWD/.pith-dev-profile"
npm run dev
```

The root `dev` command starts Electron with the isolated, Git-ignored profile selected above. To use a built desktop in the same terminal:

```bash
npm run build --prefix desktop
npm start
```

Configuration and data use the profile selected by `PITH_WIKI_HOME`. Without it, `npm run dev` uses `~/.pith-wiki-dev`; built previews and installed applications use `~/.pith-wiki`. Configure API credentials through Settings or the profile's `config.json`; there is no `.env` file. Changing profiles does not move data or rebind old configuration paths. See [configuration](docs/config.md) and use an isolated profile for compatibility checks.

## Compatibility

- Existing Wiki files, source sidecars, paths and links are preserved. Scanning, indexing and upgrading do not regenerate old Wikis.
- Source changes are reported; generating a new Wiki version is explicit. This release scope has no document deletion feature.
- Disconnecting Feishu or WeRead stops remote calls and imports; committed local copies remain readable and searchable.
- Legacy conversations remain readable. Choose an API model explicitly before continuing them; original messages and model metadata remain intact.
- Terminal UI and chat delegation to Claude Code, Codex and pi CLI are retired in this branch. Existing installed npm releases, user histories and external business CLIs are untouched.
- macOS is the full acceptance target; Windows packaging and device testing are a later batch.

## Optional MCP server

The read-only service for external MCP hosts remains available, independently of desktop chat:

```bash
npm run build
node scripts/smoke-mcp.mjs
node dist/bin/pith-mcp.js
```

The last command speaks MCP over stdio; it is not an interactive shell. Development entry: `npm run mcp`. It uses the same profile and does not initialize a model client for local retrieval.

## Development and documentation

```bash
npm test
npm run typecheck
npm run typecheck --prefix desktop
npm run build
npm run build --prefix desktop
```

See [CONTRIBUTING.md](CONTRIBUTING.md), [source installation](docs/install.zh-CN.md), [session continuation](docs/session-api-continuation.md), [conversation budgets](docs/conversation-context.md), [backup and recovery](docs/backup-recovery.md), [MCP connections](docs/mcp-client.md), [Feishu](docs/lark-client.md), [WeRead](docs/weread-client.md), and [security reporting](SECURITY.md).

Old CLI references in historical PRDs and usage documents describe earlier releases, not the current entry points.

[Apache 2.0](LICENSE) · Copyright (c) 2026 lizhi
