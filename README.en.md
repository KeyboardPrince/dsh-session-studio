<p align="center">
  <img src="icon.svg" alt="dsh-session-studio" width="80">
</p>

# dsh-session-studio

[简体中文](README.md) | English

A session organization studio for DeepSeek Harness (DSH): **permanent session deletion** (JSONL & DSH 0.3.x / 0.4.x SQLite, pre-delete impact preview & running guard, subagent & native side-chat cascade), a full **Settings → Session Management** console (storage overview, rewind snapshot slimming, orphan child-session cleanup, SQLite VACUUM compaction, workspace storage ranking & missing-folder detection, clean Markdown note export, batch archive/unarchive & bulk delete), and toggleable **recent-activity sidebar workspace ordering**.

Pure ESM JavaScript, **zero build step**, zero `@deepseek-ai/*` client imports, and only a single hard Host dependency (`connection`).

---

## Installation

Requires DeepSeek Harness `0.2.1-rc.2` – `0.4.x` and Node.js 18+.

### Option 1: npm (recommended)

Package name: `dsh-session-studio`. Add it from DSH's Plugins panel (**Add plugin**), or via CLI:

```sh
dsh plugin --profile <your-profile> add dsh-session-studio
```

### Option 2: GitHub

```sh
dsh plugin --profile <your-profile> add github:KeyboardPrince/dsh-session-studio
# Or pin a release tag:
dsh plugin --profile <your-profile> add github:KeyboardPrince/dsh-session-studio#v0.1.4
```

### Option 3: Local directory

```sh
git clone https://github.com/KeyboardPrince/dsh-session-studio.git
dsh plugin --profile <your-profile> add ./dsh-session-studio
```

> After installing or updating, **restart DSH** for Host changes and **hard-refresh** (`Cmd/Ctrl+Shift+R`) for Client changes.

---

## Key Features

### 1. Single-Session Permanent Delete with Impact Preview
- Adds one clean destructive row (**Delete session** / **Delete archive**) below Archive in each session row's `...` menu.
- Opens a confirmation dialog with best-effort **pre-delete impact preview** (reclaimable disk space + cascaded subagent count) and upfront blocking when the session is currently running.
- Destroys JSONL log directories OR DSH 0.3.x / 0.4.x SQLite records (2PC marker-isolated, fork-safe atomic transaction that preserves ancestor segments shared with forked siblings, cleans `.jsonl.zst` cold archives, and restores append-only triggers verbatim), projection caches (via DSH's FIFO storage-domain queue), and rewind snapshots.

### 2. Settings → Session Management Console
Mounts only while open (zero idle DOM, subscriptions, or Host calls):
- **Storage overview**: Total disk usage across conversation logs, attached subagents, orphan subagents, and rewind snapshots.
- **One-click space slimming**:
  - **Clear rewind snapshots (keep chats)**: Reclaim heavy rewind file backups while keeping 100% of chat history intact (all idle sessions or selected sessions).
  - **Orphan child-session cleanup**: Detect and sweep single- and multi-level orphaned subagent and native side-chat threads left behind by deleted parents.
  - **SQLite storage compaction**: Trigger DSH's background SQLite `VACUUM` to reclaim freelist pages left behind after deletions.
- **Workspace storage ranking & health**: Proportional storage bars per workspace (click to filter) plus detection and one-click removal of workspaces whose folder no longer exists on disk.
- **Session organizer**:
  - Status tabs (**All / Active / Archived**), quick filters (**Inactive >30d**, **Nearly empty**), workspace filter, keyword search, and sort by **Recent** or **Largest**.
  - **Open** button on active rows to preview a conversation before deleting.
  - **Markdown note export**: Export 1 session as `.md` or multiple sessions as a server-compressed DEFLATE UTF-8 `.zip` archive (toggle **Clean Q&A** to strip reasoning & tool-call noise, or export full logs; optional **YAML frontmatter** for Obsidian; works on both JSONL and SQLite).
  - **Batch Archive / Unarchive**, **Clear selected snapshots**, and **Bulk permanent delete** (Shift+Click range select, 200-item batch cap, two-step confirmation, 60 s timeout protection).
- **Auto-order preference switch**: Toggle recent-activity sidebar workspace ordering on/off live (turning it off restores DSH's manual order immediately).

### 3. Toggleable Recent-Activity Workspace Ordering
Four-tier stable sidebar ranking with zero-reflow monotonicity fast-path and hover/menu freeze protection:
1. Newly created empty workspaces (120 s grace window)
2. Workspaces with running sessions
3. Remaining active workspaces (newest user activity first)
4. Empty workspaces

---

## Testing

```sh
npm test                  # Run all offline unit, feature, SQLite & performance suites
npm run test:contract     # Verify shipped DSH app.asar contracts (0.2.x, 0.3.x & 0.4.x)
```

See [GLOSSARY.md](GLOSSARY.md) for domain definitions.

---

## License

MIT — see [LICENSE](LICENSE).
