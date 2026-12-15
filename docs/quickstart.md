# Quickstart — Five Minutes to Your First Knowledge Workspace

> 中文版 → [quickstart.zh-CN.md](./quickstart.zh-CN.md)

Go from download to searching, reading, and chatting over your local knowledge base.

---

## 1. Download & Install

Grab the desktop installer from [GitHub Releases](https://github.com/l-zhi/pith-wiki/releases/latest):

- **macOS (Apple Silicon, recommended)**: `Pith-<version>-arm64.dmg`
- **macOS (Intel)**: `Pith-<version>-x64.dmg`
- **Windows x64 (Experimental / unsigned)**: `Pith-Setup-<version>.exe`

> macOS builds are Developer ID signed and Apple notarized. Native image OCR requires **macOS 13+**.
> To run from source instead, see [README.md](../README.md#run-from-source).

---

## 2. Configure an LLM API (or Browse Locally First)

On first launch, Pith opens a lightweight model setup modal:

1. Pick a preset (**DeepSeek**, **Qwen**, **OpenAI**) or choose **Other** for any OpenAI-compatible endpoint (e.g., OpenRouter, Volcengine Ark, local Ollama).
2. Paste your API key and click **Start**. Settings are saved locally to `~/.pith-wiki/config.json` (mode `0600`; there is no `.env` file).
3. Want to explore local files first without a key? Click **Browse local library** (or press `Esc`). You can configure or test providers anytime in **Settings → Providers & models**.

---

## 3. Bring In Your Knowledge

Pith stores Markdown entries and retained sources under `~/.pith-wiki/wiki-data/` by default. Your external originals stay unchanged.

- **File import** — Drop files on a sidebar collection or into the window, or use the import button in the collection list. For an empty library, start in the sidebar and create a collection in the dialog. Confirm the files and collection to save copies under `.sources/local/`, parse them, and generate Wiki entries with the configured model. Choose **View** when ready or check **Dashboard** for progress and failures. Reimporting the same path preserves the existing copy and Wiki. Each batch accepts up to 50 files totaling 512 MB, with a 64 MB limit per image and 256 MB for each other file.

- **Images and scans** — Recognition defaults to local OCR. To use a vision model, open **Settings → Providers & models → Images and scans**, choose **Automatic** or **Prefer vision model**, confirm the destination and save.
- **Watched folders (recommended for Obsidian / local note folders)**: open **Settings → Watched folders**, choose a folder (optionally mapping first-level subfolders into collections), preview the file count, and enable. Supports `.md`, `.txt`, `.pdf`, `.docx`, `.html`, `.eml`, and PNG/JPEG images (macOS Vision OCR or an approved vision model). Monitor progress in **Dashboard**.
- **Manual creation & chat**: click **`+`** next to Collections to create a Markdown Wiki entry directly, or paste images/screenshots into **Chat**.
- **Integrations & scheduled tasks**: click **Skills & connections** or **Schedule** in the sidebar and sign in with an email verification code to unlock external MCP servers (`stdio` / Streamable HTTP / SSE), Feishu/Lark import, WeRead notes/shelf access, and scheduled digest tasks.

---

## 4. Search, Read, Graph & Cited Chat

- **Global Search**: click the search icon in the top-left corner to browse your 10 most recent entries, filter by collection path or topic-grouped tags, and run on-demand full-text source search.
- **Wiki + Source**: read hydrated Markdown entries by default, click **View original** to open the source in its default app, or inspect edit history and export copies.
- **Knowledge Graph**: switch to **Graph** to explore entry links, filter by collection, and pin connected documents.
- **Scoped Chat**: type **`@`** in the chat composer to pin a specific collection, folder, or document for the current turn, with clickable citations back to the Wiki or source anchor.

---

## 5. Optional: Read-Only MCP Server

Expose your local Pith knowledge base to external MCP hosts (Claude Desktop, Cursor, etc.) over stdio without initializing a chat model:

```bash
npm ci
npm run build
node dist/bin/pith-mcp.js
```

See [docs/config.md](config.md) for profile configuration and [docs/backup-recovery.md](backup-recovery.md) for backup & recovery workflows.
