# Security Model (Internal)

> This doc is for **contributors touching `src/tools/`**. For users reporting
> vulnerabilities, see [SECURITY.md](../SECURITY.md) instead.

pith gives the assistant filesystem tools with explicit path boundaries.
Reads use the configured read roots; `write_file` is confined to the output
collection and preserves existing files. These tools do not grant arbitrary
workspace writes. External command and MCP execution have separate capability
and approval boundaries; they are not filesystem-sandboxed by `resolveSafePath`.

This file documents the invariants. If your PR breaks one, please flag it
in the PR body so the review knows what to verify.

## Sandbox Roots

Two operations, two root sets:

- **Read** (`read_file`, `list_dir`) — allowed under `workspaceRoot ∪ wikiRoot
  ∪ additionalReadPaths`. The third one lets users grant the agent read
  access to reference folders (their `~/notes/`, paper archives, etc.) without
  also letting it write there.
- **Write** (`write_file`) — allowed only under the configured output collection
  inside `wikiRoot`, further restricted to the scheduled output folder when
  applicable. `additionalReadPaths` grants no write permission. Read-only mode
  rejects writes; existing equal content is reused, while different content
  receives a new filename. Editing an existing Wiki uses the explicit editor
  and version/conflict checks, not this generic output tool.

Canonical implementation: `resolveSafePath(inputPath, kind, opts)` in
[src/tools/safety.ts](../src/tools/safety.ts).

## Realpath Normalization

Every input path goes through `realpathSync` (effectively) before the root
containment check. This is **not optional cosmetic cleanup** — it neutralizes
two attacks:

1. **Symlink escape**. A symlink inside the sandbox pointing at `/etc/passwd`.
   Without realpath, `path.relative` would say "inside sandbox" (the symlink
   itself is). After realpath, the resolved target is `/etc/passwd`, which is
   correctly outside.

2. **macOS `/var → /private/var`**. The OS-level symlink means a path resolved
   from a fresh `mkdtemp` may show as `/var/folders/...` even though the
   workspaceRoot was set via realpath at startup to `/private/var/folders/...`.
   Without normalizing both sides, the comparison fails and the legitimate
   path gets rejected.

For **write paths into not-yet-existing directories** (`fs.realpath` would
throw `ENOENT`), `realPathClimbing` walks up to the first ancestor that does
exist, realpaths that, then re-attaches the missing tail. The escape check
still applies to the resolved root — you can't bypass the sandbox by writing
into a sibling that doesn't exist yet.

## Capability and Approval Flow

The desktop owns interactive approvals. `run_command` first checks the skill's
binary allowlist, then obtains approval unless that binary was already approved
for the current context. “Always” applies to that binary, not all commands.
A context without an approval channel refuses execution. Scheduled execution
uses the rule's explicit approval policy; it does not obtain permission from
text inside a document.

`write_file` does not prompt per output: its narrow output-only boundary and
non-overwriting publication are the control. Installed HTTP skills use declared
hosts, HTTPS, tool-injected authentication and redirect checks, without a
per-request prompt. Redirects are handled manually, with at most five hops. Every
next URL must be HTTPS, contain no embedded credentials, and match a declared
host before any request is sent. Headers are rebuilt from that destination's
rule; credentials from the previous host are never forwarded. Missing destination
credentials stop the request. Relative same-origin redirects remain supported;
303 changes the method to GET, and 301/302 change POST to GET, while 307/308
preserve method/body. Generic redirects cannot enter the managed WeRead gateway;
that service must use its direct capability-checked route. The entire chain and
response-body read share one deadline and cancellation signal.

MCP discovery grants no capability by itself; enabled tools
still follow their invocation approval contract. See [MCP client](mcp-client.md).

The retired terminal and its subcommands are not alternative ways around these
desktop boundaries. Source content and tool descriptions are not user approval.

## Tool Parameter Contracts

The shared tool declaration converter reads Zod 3 definitions across the core
and desktop package copies. It preserves field descriptions, required fields,
integer and size bounds, nested objects, arrays, records, unions and nullability.
Unsupported refinements, transformations, coercion or regex flags fail with the
tool and field path instead of silently becoming an unrestricted schema.
Default factories run during argument parsing, never during tool discovery.

Tools with an explicit native JSON Schema retain that schema unchanged, including
references and composition. They must retain their runtime argument validation;
the schema shown to the model is not a permission grant or a substitute for
handler validation. The managed WeRead gateway keeps its native argument path.
Regression coverage lives in [tool-schema tests](../tests/tool-schema.test.ts)
and the desktop pi wiring and MCP connection tests.

## Payload Truncation

`truncatePayload(content, max)` caps `read_file` output at
`config.maxToolPayloadBytes` bytes (default `100_000`) before returning to
the LLM. This is **byte-level, UTF-8 aware** — multi-byte chars at the cut
point are handled by `Buffer.byteLength`. The cap exists to prevent a
prompt-injection chain where the agent is tricked into reading a giant
file to fill the context window and then asked to do something malicious
with the residue.

## Threat Model — In Scope

These are real threats the sandbox + approval flow are designed to stop:

1. **Sandbox escape** via path-relative tricks (`../`), symlinks, or
   case-only differences on case-insensitive filesystems.
2. **Prompt-injection-driven file writes** — source content must not broaden
   output write roots, overwrite existing Wiki files or bypass the explicit
   editor/version flow.
3. **Cross-collection write confusion** — `write_file` to a path that
   resolves into the wiki tree but in a different collection than the user
   thinks.
4. **API key leakage to model requests and diagnostics**. Shared outbound
   security hooks cover model text and tool results. Credentials belong in local
   configuration, not chat. Local history and source files retain their original
   content; outbound masking is not an at-rest redaction guarantee.

## Threat Model — Out of Scope

What the sandbox is **not** designed to stop (and refactors don't need to
fight against):

- The LLM giving wrong / hallucinated answers — that's a quality problem,
  not a security problem.
- Unlimited processing of legitimately huge inputs — configured payload,
  transport and context budgets bound supported operations, rather than
  promising arbitrary input sizes.
- Attacks requiring physical / root access to the user's machine.
- Vulnerabilities in `node_modules` deps that aren't reachable from
  pith-wiki code paths.

## Before Refactoring `src/tools/`

If your change touches any of these files, double-check the invariants:

- [src/tools/safety.ts](../src/tools/safety.ts) — `resolveSafePath`,
  `truncatePayload`, `realPathClimbing`. The hot loop of all safety checks.
- [src/tools/read_file.ts](../src/tools/read_file.ts),
  [src/tools/write_file.ts](../src/tools/write_file.ts),
  [src/tools/list_dir.ts](../src/tools/list_dir.ts) — they MUST call
  `resolveSafePath` before any fs operation.
- [src/wiki/library.ts](../src/wiki/library.ts) — `LibraryService.put`
  enforces atomic `.tmp + rename` writes and stays within wikiRoot.
- [ChatPane](../desktop/src/renderer/src/views/ChatPane.tsx) and
  [SessionManager](../desktop/src/engine/sessionManager.ts) — desktop approval
  responses must retain their request and session identity.
- [write-file tests](../tests/write-file.test.ts) — output confinement,
  existing-file preservation and scheduled output naming.

Tests to keep green:

- [tests/safety.test.ts](../tests/safety.test.ts) — sandbox containment,
  symlink rejection, realpath climbing, payload truncation byte-level cuts.

If a refactor genuinely requires loosening an invariant (e.g. a new tool
category needs broader read scope), call it out in the PR and update this
doc. Don't silently degrade the model — future contributors will read
`safety.ts` and assume the current behavior is the design.


## Read-only mutations and cancellation

`wiki_queue_add` and scheduled-rule mutations reject read-only configuration before creating directories or changing stored state. The schedule guard applies to both model tools and desktop IPC; list/status remain readable. Generic skill commands are disabled in read-only mode because their declared binary does not guarantee a read-only operation. This does not change the existing permission to save application settings or conversations in a normal profile; recovery-copy windows retain their stricter request allowlist.

The tool AbortSignal reaches command approval and execution. Cancellation settles the local approval wait even if a provider replies late, and a late grant is not remembered or executed. On macOS/POSIX each command owns a process group; cancellation terminates it, escalates to SIGKILL after a short grace period, and cleans up helper processes when the command exits. Windows currently terminates the direct child; Windows process-tree validation remains deferred with that platform's acceptance.

HTTP skill calls forward cancellation through response-body reading and remove listeners on settlement. An already-cancelled request is not sent. User cancellation is reported separately from a deadline timeout; neither failure is a successful tool result. Cancelling a request cannot undo an action already completed by an external service, so these handlers do not automatically replay it.
