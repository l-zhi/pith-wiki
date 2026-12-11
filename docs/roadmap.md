# Roadmap

Pith is a local-first desktop knowledge workspace built around the **LLM Wiki** workflow: turn raw documents into dense, linked Markdown entries stored in plain files on your machine, and retrieve them via keyword scoring, tag filters, and link traversal — **no embeddings or vector database required**.

> Solo-maintained open-source project — **no committed release dates**.
> Priorities are guided by real usage feedback and [GitHub Issues](https://github.com/l-zhi/pith-wiki/issues).

---

## Shipped (v0.7.x – v0.8.x)

- **Desktop-first workspace (macOS signed & notarized)**: unified chat (`PiCoreAgent`), knowledge library, global search, dashboard, interactive knowledge graph, skills & integrations, and scheduled tasks.
- **Local-first data protection**: existing Markdown Wikis and frontmatter survive scans, indexing, and upgrades untouched; source edits only notify and never silently overwrite existing Wikis; v3 backup & recovery verification.
- **Multi-format ingestion & local OCR**: `.md`, `.txt`, `.pdf`, `.docx`, `.html`, `.eml`, plus macOS Vision OCR for PNG/JPEG images and chat image attachments.
- **Integrations & MCP**: external MCP client (`stdio`, Streamable HTTP, SSE, JSON import, OAuth), Feishu/Lark user-auth import, WeRead notes/shelf/stats integration, and an independent read-only `pith-mcp` server.
- **Scheduled tasks & daily outputs**: cron/one-time rules with IANA time zones, calendar agenda view, dedicated Output section, and traceable source citations.

---

## Likely next

High-value improvements for everyday desktop workflows:

| Area | Direction |
| --- | --- |
| **Zero-friction local import** | Drag-and-drop files or pick individual files directly in the app to ingest into a collection (without first configuring a watched folder) |
| **Safe document removal** | Explicit, confirmed delete / remove action for Wiki entries and outputs (without touching external original files) |
| **Web URL capture** | Fetch and extract readable article text from a pasted URL into a source + optional Wiki entry |
| **Full English UI polish** | Finish extracting remaining hardcoded Chinese strings in renderer views and native main-process dialogs |
| **Windows parity & signing** | Add Windows CI coverage, real-device acceptance, code signing, in-app updates, and cross-platform OCR fallback |
| **Real-world sync & edge cases** | Real iCloud placeholder download verification, remote permission-revocation sync, and N→N+1 upgrade rehearsal across devices |

---

## Maybe someday

Directions we keep conservative until clear real-world demand emerges:

- **BM25 / synonym tuning**: if users with 5,000+ entries demonstrate concrete recall issues that keyword weighting + BFS link traversal cannot solve.
- **Optional hybrid embeddings**: strictly opt-in if ever added; plain Markdown + keyword + link graph remains the zero-dependency default.
- **Cross-device sync / hosted features**: optional sync or team workflows only if they preserve local-first plain-Markdown ownership.
- **Automated `[[concept-id]]` link reconciliation & rename**: keep frontmatter `links:` and body wikilinks synchronized when renaming or refactoring entries.

---

## Won't do

To keep Pith focused, fast, and maintainable:

- ❌ **Replace Obsidian or Notion as a full block/canvas editor** — Pith complements Markdown editors by focusing on ingestion, hydration, retrieval, AI synthesis, and scheduled workflows.
- ❌ **Generic RAG framework** — use LangChain / LlamaIndex if you want a programmable RAG library.
- ❌ **Arbitrary in-process JS plugins** — extensions stay declarative (skills + MCP servers with explicit process/network boundaries).
- ❌ **Silent cloud lock-in** — your knowledge base remains readable plain Markdown files on disk, even if you disconnect every external service or stop using Pith.

---

## Want to suggest something?

Open an issue on [GitHub Issues](https://github.com/l-zhi/pith-wiki/issues) with your concrete workflow and pain point, or upvote existing discussions. Bug reports with reproduction steps are always prioritized.
