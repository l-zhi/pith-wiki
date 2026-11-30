# Desktop configuration and data locations

[中文](config.zh-CN.md) · [Source setup](install.zh-CN.md)

The current user interface is the desktop application. Edit common preferences in Settings and save explicitly. A failed read can be retried; background refreshes preserve unsaved drafts. API providers, the default chat provider and the Wiki provider are saved together. Retired terminal commands and historical CLI providers are not current configuration interfaces.

Settings has six categories: Profile, Providers and models, Appearance, General, Watched folders, and Updates. Switching categories preserves unsaved configuration drafts; the fixed footer provides Save and Discard. Closing Settings returns to the previous page. Local display preferences in Profile and Appearance save immediately as indicated by their controls.

## Profiles and precedence

| Entry point | Default without `PITH_WIKI_HOME` |
| --- | --- |
| `npm run dev` (desktop development) | `~/.pith-wiki-dev` |
| `npm start` (built desktop preview), installed application | `~/.pith-wiki` |
| `npm run mcp` (source MCP server) | `~/.pith-wiki-dev` |
| `node dist/bin/pith-mcp.js` (built MCP server) | `~/.pith-wiki` |

Set `PITH_WIKI_HOME` to select a profile explicitly. It changes default locations; **it does not move data or rebind absolute paths in existing configuration**. Follow [backup and recovery](backup-recovery.md) before taking over a real library. A backup copy is not a new writable library merely because this variable points to it.

Normal desktop configuration resolves supported environment variables before the profile's `config.json`, then built-in defaults. Only documented environment variables apply. Internal programmatic overrides used for controlled recovery and testing take higher precedence; these are not retired CLI flags. The default file is `<profile>/config.json`; `PITH_WIKI_CONFIG_PATH` selects another file. Exit the application before editing configuration manually, then restart it.

**There is no `.env` loader.** Credentials are stored in provider fields or the `secrets` map in local `config.json`. This file contains plaintext secrets; keep it out of Git and chat. Application saves preserve unknown fields, check concurrent revisions and retain the prior file bytes in the adjacent `config.json.history/` directory. Those history files can also contain credentials.

The [example configuration](config.example.json) is a template with placeholder endpoint/model values, no data-path overrides and workers/watchers disabled. It is not a replacement for an existing configuration. Keep existing profiles intact and change individual settings through the application.

## Models and credentials

- `providers` maps names to API configurations. Desktop chat uses API + pi.
- `activeProvider` selects the default chat provider; `PITH_WIKI_PROVIDER` can override it.
- `hydrationProvider` selects the Wiki-generation provider separately. When omitted, API chat configuration is reused; legacy non-API chat configuration uses the compatible API-provider fallback. An invalid explicit selection fails rather than silently selecting a different paid model.
- A provider can hold a literal `apiKey`, or use `apiKeyEnv` to name an entry in `secrets`. A literal provider key wins over that reference; an existing external environment variable wins over the corresponding file secret.
- `supportsJsonMode` describes the provider's JSON-mode support. Disable it only for an endpoint that rejects that parameter; generated results are still validated.
- Legacy top-level `apiKey`, `baseURL` and `model` remain readable when no provider is selected. Endpoint/model defaults come from the current program configuration. Historical `claude-code`, `codex` and `pi` records are retained but no longer launch chat delegates.

Local reading and search do not require a model. Without credentials, the sidebar shows “Local library” and chat offers “Configure chat model” with sending disabled. Saving displays the selected model; this indicates configuration, not verified remote connectivity or answer quality. Model-list retrieval and short diagnostic requests are explicit actions, separate from saving or switching providers; see [provider diagnostics](provider-diagnostics.md). Choose an API explicitly before continuing a legacy conversation; see [session compatibility](session-api-continuation.md).

## Common fields

This is a focused reference, not the complete schema. See [src/config.ts](../src/config.ts) for other fields.

| Field | Environment variable | Default / meaning |
| --- | --- | --- |
| `wikiRoot` | `PITH_WIKI_ROOT` | `<profile>/wiki-data` |
| `workspaceRoot` | `PITH_WIKI_WORKSPACE` | The desktop engine runs from the profile directory |
| `additionalReadPaths` | `PITH_WIKI_READ_PATHS` | `[]`; extends reads, not writes |
| `readOnly` | `PITH_WIKI_READ_ONLY=true` | `false`; recovery copies use a dedicated read-only window |
| `queueStatePath` / `queueLogDir` | None | `<profile>/queue/state.json` / `logs/` |
| `queueConcurrency` / `queueMaxAttempts` | None | `2` / `3` |
| `queueAutoStart` | None | `true`; disabling stops automatic ordinary queue-worker startup |
| `watchDirs` / `watchAutoStart` | None | `[]` / `true`; preview and enable in Settings |
| `scheduleStatePath` | None | `<profile>/schedule/state.json` |
| `digestCollection` | None | `output`, the output collection name |
| `outputDir` | None | `<wikiRoot>/output/transcripts`; excluded historical raw-record subtree, not the output collection root |
| `cacheConverted` | None | `true`, conversion caching |
| `requestTimeoutMs` | `PITH_WIKI_TIMEOUT_MS` | `120000`, per model request |
| `maxSteps` | `PITH_WIKI_MAX_STEPS` | `25`, tool-loop limit |
| `maxContextTokens` | `PITH_WIKI_MAX_CONTEXT_TOKENS` | `256000`, also bounded by known model windows; currently estimated conservatively from UTF-8 bytes |
| `commandTimeoutMs` / `httpTimeoutMs` | None | `60000` / `30000` |
| `maxToolPayloadBytes` | None | `100000` |
| `skillDirs` | `PITH_WIKI_SKILLS` | Profile and workspace `skills/`; later matching names take precedence |
| `soulFile` | `PITH_WIKI_SOUL` | Discover profile/workspace `SOUL.md` by default |
| `securityEnabled` | `PITH_WIKI_SECURITY` | `true`, outbound sensitive-data filtering |
| `securityRulesFiles` | `PITH_WIKI_SECURITY_RULES` | Profile/workspace `security.json` |
| `notifications` | None | `{ "enabled": false, "sound": false }` |
| `telemetry` | None | Optional and off by default; see [telemetry](telemetry.md) |

Use absolute paths to avoid differences in launch directories; not every path field expands `~`. Legacy fields such as `transcriptEnabled`, `historyFile` and `agentImpl` do not restore the terminal transcript writer or old Agent loop. Desktop conversations live in `sessions/`, separately from historical transcripts.

### Additional readable directories

Add only the directories you intend to expose in `config.json`:

```json
{ "additionalReadPaths": ["/Users/me/notes", "/Users/me/research/papers"] }
```

`read_file` and `list_dir` can access the workspace, Wiki root and these directories. `write_file` remains limited to workspace/Wiki roots and retains the existing Wiki-protection checks. Read scope does not enable a watcher or authorize regenerating existing content; preview and select watched directories separately in Settings. Realpath checks reject symlink escapes. Source reads/imports also enforce their respective scope and access rules. See [security](security-model.md) and [source reading and watchers](source-reading.md).

### Task completion notifications

Enable notifications and optional sound in Settings, then save. Only newly completed queue tasks notify; startup does not replay historical completions, and failures/cancellations do not count. Foreground notifications are in-app; background notifications request OS delivery and contain only a count. Clicking opens the dashboard. Delivery and sound depend on system settings. Tasks do not continue after the application exits. Disabling `queueAutoStart` is not a substitute for stopping writes and backing up: scheduling and other write paths have separate lifecycles.

### Local display preferences

Settings provides a display name and six built-in avatars for this device’s interface. The sidebar retains the model configuration status below the name. Enter saves a name; Escape cancels. Avatar choices save immediately. Choose pith red or neutral controls independently of light/dark mode.

Like the existing theme/language preferences, these values live in Electron application local storage and survive restarts. They do not modify the library config.json, rebuild the Engine or enter model context. They are not account data and do not migrate with library backups; clearing application UI data restores defaults. A failed save shows a retry message and leaves the prior values intact.

## Data locations and compatibility

The default layout is below. Custom paths may live outside the profile; backups must inventory the effective configuration rather than copy only one directory.

```text
<profile>/
├── config.json                  # Local preferences and credentials
├── config.json.history/         # Previous configuration bytes
├── security.json                # Security rules, created when needed
├── SOUL.md                      # Optional prompt preferences
├── skills/                      # Installed declarative skills
├── sessions/                    # Desktop conversation history
├── queue/state.json             # Document tasks
├── queue/logs/                  # Task logs
├── schedule/state.json          # Schedules and execution history
└── wiki-data/
    ├── work/                    # Wikis and nested folders
    └── output/                  # Output collection
        └── transcripts/         # Historical raw records, excluded from default knowledge retrieval
```

This diagram is not a complete backup manifest. Inventory source caches, indexes and compatibility metadata from actual state. Existing Wiki files, conversations, unknown fields and source paths stay in place; configuration updates, scanning and index rebuilds do not regenerate them. New Wiki versions require an explicit action; this release scope has no document deletion. Disconnecting Feishu/WeRead preserves committed local copies.

Real upgrades use the original directory after stopping writers, backing up and checking a copy. Development and production libraries remain separate. Copies are for verification and recovery. Preserve post-upgrade additions before recovery; do not overwrite them with an older snapshot. See [backup and recovery](backup-recovery.md) and [updates and installation preparation](app-updates.md).
