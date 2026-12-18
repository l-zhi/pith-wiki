# Pith

[中文文档](README.zh-CN.md) · [5-Minute Quickstart](docs/quickstart.md) · [Download Latest Release](https://github.com/l-zhi/pith-wiki/releases/latest) · [Changelog](CHANGELOG.md)

[![Latest Release](https://img.shields.io/github/v/release/l-zhi/pith-wiki?style=flat-square)](https://github.com/l-zhi/pith-wiki/releases/latest)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue?style=flat-square)](LICENSE)
[![macOS Signed & Notarized](https://img.shields.io/badge/macOS-Signed%20%26%20Notarized-black?style=flat-square)](https://github.com/l-zhi/pith-wiki/releases/latest)

**A local-first LLM Wiki desktop workspace.** Turn raw documents (Markdown, PDF, DOCX, HTML, EML, and images) into dense, linked Markdown entries on your own disk — retrieve by keyword scoring, topic-grouped tags, and link traversal, **with no embeddings and no vector database**.

> Inspired by the Karpathy-style LLM Wiki architecture ([arXiv:2605.15184](https://arxiv.org/abs/2605.15184)). Your knowledge stays as plain Markdown files in `~/.pith-wiki/wiki-data/` — readable in Obsidian, VS Code, or any editor, forever.

![Pith — Local-First LLM Wiki, No Vector DB](docs/screenshots/hero-overview.jpg)

---

## Download

Get the latest desktop installer from [GitHub Releases](https://github.com/l-zhi/pith-wiki/releases/latest):

| Platform | Package | Status |
| --- | --- | --- |
| **macOS · Apple Silicon (M-series)** | `Pith-<version>-arm64.dmg` | Signed & Apple notarized (recommended, macOS 13+ for local OCR) |
| **macOS · Intel** | `Pith-<version>-x64.dmg` | Signed & Apple notarized |
| **Windows · x64** | `Pith-Setup-<version>.exe` | Experimental (unsigned; not yet in CI / full device acceptance) |

---

## Core Capabilities

- **Plain-Markdown LLM Wiki & Original Source Separation** — Keep original files untouched while optionally hydrating them into structured Markdown Wikis with frontmatter, tags, links, edit history, and one-click export. Failed Wiki jobs never discard collected sources.
- **File import** — Drop files onto the window or a sidebar collection, or choose files in the collection list. Confirm once to save local copies, parse them, and generate Wiki entries using your configured model.
- **Multi-Format Ingestion & Local OCR** — Watch local folders (such as an Obsidian vault) and map first-level subfolders into collections. Built-in parsers for `.md`, `.txt`, `.pdf`, `.docx`, `.html`, `.eml`, plus native macOS Vision OCR for PNG/JPEG images.
- **Fast Search, Tag Filters & Knowledge Graph** — Global search opens with your 10 most recent items, supports collection path + topic-grouped multi-tag filters and on-demand full-text source search. Explore links in an interactive WebGL knowledge graph.
- **Cited AI Chat with Long Context & Image Input** — Works with DeepSeek, Qwen, OpenAI, or any OpenAI-compatible API. Scope answers explicitly with `@collection` / `@entry`, paste or upload up to 4 images per message (vision models or macOS OCR), with a 512K default context budget, automatic history summarization, and an outbound secret filter on by default.
- **Unified Task Dashboard** — Monitor file ingestion and scheduled runs in one persistent queue with crash recovery, pause/resume/cancel, batch retry/ignore, sorting, and filtering.
- **Integrations, MCP & Scheduled Digests** — Connect Feishu/Lark (official CLI user OAuth), WeRead (official API Key for shelves, highlights, and stats), custom MCP servers (`stdio` / Streamable HTTP / SSE with JSON import and OAuth), and automated cron digests with an interactive calendar and dedicated Output collection.

![Why Pith Skips Vector Databases](docs/screenshots/rag-vs-pith.jpg)

| Wiki Reader & Library | Unified Task Dashboard |
| :---: | :---: |
| ![Pith Wiki Reader](docs/screenshots/desktop-reader.png) | ![Pith Dashboard](docs/screenshots/desktop-dashboard.png) |

| Scheduled Tasks & Calendar | Skills, Feishu, WeRead & MCP Connections |
| :---: | :---: |
| ![Pith Schedule](docs/screenshots/desktop-schedule.png) | ![Pith Connections](docs/screenshots/desktop-connections.png) |

---

## Local-First Guarantees & Account Privacy

- **Zero lock-in, zero silent overwrites**: Existing Wiki files, frontmatter (including unknown fields), links, and source sidecars remain untouched across scans, indexing, and upgrades. Source changes only notify; generating a new Wiki version is always explicit.
- **Offline local workspace**: Reading, browsing, searching, editing, graph exploration, task management, and chat history work locally without signing in. Disconnecting Feishu or WeRead stops remote calls while keeping committed local copies readable and searchable.
- **Optional Pith email account**: Signing in via email verification code (in **Settings → Personal details**, or by clicking **Skills & connections** / **Schedule** in the sidebar) unlocks the **Skills & connections** and **Schedule** views. Your email is used solely for account verification; sessions are encrypted with OS `safeStorage`, and your local knowledge base stays offline on your machine.
- **Scheduled task boundary**: Pith is a desktop-local app — scheduled tasks run only while the desktop engine is running, with catch-up rules on relaunch.

---

## Images and scans

Open **Settings → Providers & models → Images and scans**. Recognition defaults to local processing with Apple Vision on macOS 13 or later. Generating a Wiki still sends the extracted text to the document model.

- **Automatic** uses a vision model when local OCR is unavailable, fails, or detects sparse or low-confidence text. **Prefer vision model** skips local OCR.
- Use the document model or select a separate image-capable API. Confirm the destination and save. Approval includes Wiki jobs from watched folders. Changing the endpoint or model requires confirmation again. Previews and source-only jobs never send images.
- Pith supports PNG, JPEG and scanned PDFs. It first extracts the PDF text layer and recognizes only image-bearing pages with sparse or damaged text, up to 30 scan pages per PDF. Diagram interpretations inform the Wiki and stay separate from the source transcription.
- The provider receives re-encoded images or page renders. Sensitive details in pixels remain visible and each page may incur charges. Select **Local recognition only** and save to turn this off. Changing modes leaves existing Wikis intact.

---

## Connect external AI clients to Pith

Open **Settings → General → External AI** without signing in, or **Skills & connections → External AI** when signed in. The desktop app serves Streamable HTTP at `http://127.0.0.1:17321/mcp` while running. No source checkout, Node.js installation or model key is needed.

![Give Claude Code, Codex & Cursor Your Local Brain via MCP](docs/screenshots/mcp-workflow.jpg)

Run the command for your client once, then reconnect.

```bash
codex mcp add pith --url http://127.0.0.1:17321/mcp
claude mcp add --transport http --scope user pith http://127.0.0.1:17321/mcp
```

Copy the Cursor configuration from the app. Try “Find my recent reading notes in Pith, verify them against the originals and cite the sources.”

- The server starts by default and stops when the app quits. Recovery copies never serve MCP. If the port is busy, check for other instances and restart Pith after resolving the conflict.
- Only `wiki_collections`, `wiki_query`, `wiki_list`, `wiki_get`, `wiki_grep` (literal matching) and `wiki_read_source` are available. Counts reflect searchable Wikis and admitted originals. The server makes no model calls and exposes no writes, WeRead or Lark tools.
- **Local access requires no key.** Other local processes can read Wikis, paths and accessible originals in this profile. Your client may send results to a model provider. Do not forward the port. Disable and save in Settings → General or set `wikiMcpEnabled` to `false` in `config.json` before starting.

## Optional standalone stdio server

Expose your local Pith knowledge base to external MCP hosts (Claude Desktop, Cursor, etc.) over stdio without initializing a chat model:

```bash
npm ci
npm run build
node scripts/smoke-mcp.mjs
node dist/bin/pith-mcp.js
```

Development entry: `npm run mcp`. It shares the same profile (`PITH_WIKI_HOME` or `~/.pith-wiki`).

---

## Run from Source

Requires **Node 20+** (and Xcode Command Line Tools on macOS for native OCR). Install both dependency trees:

```bash
npm ci
npm ci --prefix desktop
export PITH_WIKI_HOME="$PWD/.pith-dev-profile"
npm run dev
```

To run a production preview from source:

```bash
npm run build --prefix desktop
npm start
```

Configuration and credentials are stored in the profile's `config.json` (mode `0600`; there is no `.env` file). Without `PITH_WIKI_HOME`, `npm run dev` defaults to `~/.pith-wiki-dev`, while packaged apps use `~/.pith-wiki`.

### Verification commands

```bash
npm test
npm run typecheck
npm run typecheck --prefix desktop
npm run build
npm run build --prefix desktop
```

---

## Documentation

- [5-Minute Quickstart](docs/quickstart.md) ([中文](docs/quickstart.zh-CN.md))
- [Configuration Reference](docs/config.md) ([中文](docs/config.zh-CN.md))
- [Backup & Recovery](docs/backup-recovery.md) · [Session Continuation](docs/session-api-continuation.md) · [Conversation Context Budgets](docs/conversation-context.md)
- [MCP Connections](docs/mcp-client.md) · [Feishu / Lark](docs/lark-client.md) · [WeRead](docs/weread-client.md)
- [Roadmap](docs/roadmap.md) · [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md)

---

[Apache 2.0](LICENSE) · Copyright (c) 2026 lizhi
