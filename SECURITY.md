# Security Policy

Pith (`pith-wiki`) is a solo-maintained open-source project. The threat model is real
(file-system sandbox, prompt-injection-driven writes, arbitrary URI schemes,
third-party file parsers, and external MCP / HTTP integrations), while maintainer
bandwidth is limited. This policy is honest about both.

## Reporting a Vulnerability

**Please do not open public GitHub issues for security bugs.** Public
disclosure before a fix is shipped puts every user at risk.

Two channels, in order of preference:

1. **GitHub Security Advisory** (preferred) — go to
   <https://github.com/l-zhi/pith-wiki/security/advisories/new>. This gives
   us a private threaded conversation, optional CVE assignment, and a
   coordinated-disclosure timer.
2. **Email backup** — `569171010@qq.com`. Use this only
   if GHSA is unavailable or you don't have a GitHub account. Plain text is
   fine; PGP not required.

**Response expectations**: best-effort, **no SLA**. I'll typically
acknowledge within a few days but cannot promise a fix timeline. If a
vulnerability is critical and you haven't heard back in a week, please
nudge — sometimes notifications fall through the cracks.

## Scope

### In scope

Bugs that let a malicious input subvert the safety guarantees the project
claims:

- **Sandbox escape** — `read_file` / `write_file` / `list_dir` tools
  accessing paths outside `workspaceRoot ∪ wikiRoot ∪ additionalReadPaths`
  (realpath / symlink bypasses, race-window escapes, etc.).
- **Prompt-injection-driven file writes or command executions that bypass approval** —
  e.g. an ingested document or external tool output that tricks the agent into a
  `write_file` or command call without required user confirmation.
- **Arbitrary URI scheme execution or renderer escape** — e.g. Markdown links
  navigating the Electron window away from the app or launching non-`http(s)`
  schemes via `shell.openExternal` / `os.openSource`.
- **API key / secret leakage** — credentials from `config.json` or `secrets`
  ending up in outbound model requests, session logs, queue logs, or exported
  artifacts.
- **DoS or RCE via malicious source files** fed to the converter pipeline
  (PDF via `pdf-parse`, DOCX via `mammoth`, HTML via `turndown`, EML via
  `mailparser`, images via macOS Vision OCR helper).

### Out of scope

Issues that are real bugs but **not security bugs** under our threat
model:

- LLM produces wrong / low-quality hydration output. That's a quality
  issue — open a regular GitHub issue.
- The LLM is jail-broken by a clever prompt without breaking tool/sandbox
  boundaries.
- DoS via legitimately huge local files when limits are explicitly raised.
- Bugs that require physical access to the user's machine, or root /
  Administrator privileges they already have.
- CVEs in `node_modules` dependencies that are **not reachable** from
  Pith code. (Reachable ones — yes, please report.)
- Windows-specific edge cases while Windows remains experimental / best-effort
  and outside the CI test matrix (bug reports are still welcome).

## Disclosure Policy

I follow **coordinated disclosure**. After you report:

1. I acknowledge receipt and start investigating.
2. We discuss the fix privately (in the GHSA thread or via email).
3. A fix lands in `main` and ships in the next release.
4. After the fix is in the wild for a reasonable window (usually 1–2
   weeks), the GHSA is published with credit to the reporter (unless you
   ask to stay anonymous).
5. If a CVE applies, GHSA handles assignment automatically.

If I'm unresponsive for **more than 30 days** after your initial report and
the issue is serious, you're free to disclose publicly — but please give
me a 14-day heads-up first so I can at least prepare a mitigation.

## Hardening Notes

Before reporting, it's worth knowing what's already in place:

- All `read_file` / `write_file` / `list_dir` paths go through
  `resolveSafePath` in [src/tools/safety.ts](src/tools/safety.ts), which
  applies `realpathSync` + post-resolve sandbox-root containment checks.
  Symlink-based escape attempts are rejected after realpath, not before.
- The Electron main window runs with `contextIsolation: true` and
  `nodeIntegration: false`, blocks external in-window `will-navigate`,
  restricts `setWindowOpenHandler` to `http:` / `https:`, and rejects
  non-`http(s)` URI schemes in `os.openSource` / `os.revealSource`.
- An outbound security filter is enabled by default for chat and Wiki
  hydration requests to redact or block configured secret patterns.
- API keys and skill secrets are stored in the profile's `config.json`
  (mode `0600`, atomic writes; there is no `.env` file), and optional email
  account sessions are encrypted with OS `safeStorage` in the main process.
  Never paste credentials verbatim into chat messages.

If you spot a gap in any of the above, that's almost certainly in scope.
