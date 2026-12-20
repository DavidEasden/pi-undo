# pi-undo

Persistent, turn-by-turn undo and redo for [Pi](https://github.com/badlogic/pi-mono). Each round records the conversation boundary together with the file changes it can prove. History survives restarts, works without committing anything, and never rolls back Git commits.

English | [Chinese](README_zh.md)

## Highlights

- Undo or redo an entire Agent round: conversation plus the workspace changes that have verifiable write receipts.
- Persistent history in the session directory, so `/undo` and `/redo` still work after restarting Pi.
- Parallel use across windows, sibling subdirectories and independent projects. Built-in `write`, `edit` and `bash` calls coordinate at file or batch scope instead of blocking unrelated work.
- Never touches repository `HEAD`, reflog, stash or commit history. Snapshots live in a private store.
- Two snapshot backends: a private Git object store (default) and a plain filesystem store for workspaces without Git.
- Bundled Rust native helpers for macOS, Linux and Windows (arm64 and x64), with a TypeScript fallback when no binary matches.

## Requirements

- Pi 1.2.0 or newer
- Node.js 22.19.0 or newer
- Git on `PATH` for the default backend (or use the filesystem backend in a new session)

## Installation

```bash
pi install npm:@davideasden/pi-undo
```

Restart Pi after installing. If several Pi windows are open, finish any in-flight writes and restart all of them together so they share the same lock protocol.

To try a workspace without Git, start a new session with the filesystem backend:

```bash
PI_UNDO_SNAPSHOT_BACKEND=files pi
```

The backend is fixed per session. The filesystem backend only reads `.gitignore` files inside the workspace, so check your ignore rules before exposing sensitive files. See [Operations](docs/operations.md) for the scope and limitations of both backends.

## Quick start

Use `/diff` to inspect the latest round, `/undo` to revert it and `/redo` to bring it back. Chat-only rounds, read-only requests and image-only requests each count as a round; image-only input still tracks tool writes. Only text input is restored to the editor when undoing.

| Command | Description |
| --- | --- |
| `/undo` | Undo the latest round's conversation and verified file changes. Requests an abort and waits for settlement if the Agent is running. |
| `/undo partial` | Undo only the files that can be handled safely; keep conflicting files and move the conversation. |
| `/redo` | Redo the latest undone round. Restores files when only chat or read-only requests happened in between. |
| `/diff`, `/diff N` | Show the saved diff for the latest round or the Nth round back. |
| `/undo-checkpoint` | Review and confirm files that need manual attribution from a round. |
| `/undo-cancel` | Request a safe stop of an in-flight undo, redo or storage operation. |
| `/undo-tree <node id>` | Switch the conversation only, keep current files, then establish a new history boundary. |
| `/undo-reclaim <relative dir>` | Reclaim a child workspace after its window has closed normally. |
| `/undo-recover` | Re-verify unfinished transactions and rebuild history after the current round settles. |
| `/undo-storage [--all [--details]]` | Report local storage, or totals and Git repack candidates for standard sessions. Add `--details` for individual Git roots. |
| `/undo-gc --dry-run`, `/undo-gc` | Estimate or remove unreferenced objects, leaf caches and stale Git temporary files for the current workspace and backend. |
| `/undo-gc --compact [--dry-run]` | Compact older manifests without changing snapshot IDs. Add `--dry-run` to estimate savings first. |
| `/undo-gc --temp [--dry-run]` | Check only stale temporary files in the current private Git stores. |
| `/undo-gc --dedup [--dry-run]` | Share identical objects on local APFS for the current workspace and backend. |
| `/undo-gc --dedup --all [--dry-run]` | Deduplicate both backends across all standard session directories in this Pi profile. |
| `/undo-gc --optimize --all [--dry-run]` | Compact old manifests, remove stale private Git temporary files and deduplicate where supported across the same stores. |
| `/undo-gc --orphaned --all` | Preview removal of private Git stores for missing workspaces. Only the separate command with the reported `--confirm` code deletes data. |
| `/undo-gc --repack --all [--dry-run] [--details]` | Repack private Git objects only. |
| `/undo-gc --physical --all [--exclude keyword] [--dry-run] [--details]` | Pack small private Git objects and share identical files across eligible stores on local APFS. |
| `/undo-gc --cache --all [--dry-run] [--details]` | Reclaim prebuilt restore packs after verifying their source snapshots. |
| `/undo-gc --delta --all [--dry-run] [--details]` | Preview a checkpoint-by-checkpoint migration of older single-root Git snapshots. Applying it requires the reported `--confirm` code. |
| `/undo-gc --baseline --all [--dry-run] [--details]` | Compare files with the original workspace and remove verified unchanged copies from eligible Git history. |
| `/undo-gc --slim --all [--dry-run] [--details]` | Convert verified full Git snapshots to path snapshots and reclaim unreferenced objects. |
| `/undo-gc --optimize --all --deep [--dry-run] [--details]` | Include private Git repacking in global optimization. |

Pi's native `/tree` still works. Each window records only the files it has receipts for. When a merge cannot be proven, the default `write_conflict` result leaves files and conversation untouched.

Input sent during an operation is queued and submitted in order only after full success. On cancellation, conflict or partial completion, text goes back to the editor while image attachments must be re-added.

## How it works

- **Conversation boundaries:** each successful round stores a logical boundary in the Pi session tree and a manifest describing the workspace snapshot. Chat-only rounds record only the boundary and an empty file scope.
- **On-demand snapshots:** for verified local `write`/`edit` targets and simple default Bash commands such as `rm file` or `mv old new`, both backends capture the affected paths instead of backing up unrelated files. A later tool can expand the scope. Unknown commands, custom tools, changes to ignore rules or uncertain targets require full observation. A path alone is not proof of authorship.
- **Git history:** by default, both targeted and full observations use temporary storage. At the end of a round, Git keeps the before and after versions of files with net changes attributed to the round or awaiting review. Intermediate versions, same-content writes and edits reverted within the round do not add file contents to history. This is file-level storage, not a line-by-line patch. `/tree` backs up only the paths in the checkpoints it crosses, even when navigating to an older full snapshot.
- **Verifiable writes:** built-in `write`, `edit` and simple Bash redirects are recorded as continuous per-file versions. Simple assignments, finite loops, `printf`/`echo`/`rm` and similar commands can be verified byte-for-byte without re-running them. Commands that are not verifiable (dynamic scripts, generators, custom tools) are not auto-claimed; their changed paths become candidates for `/undo-checkpoint`, while already verified files in the same round still settle normally.
- **Crash safety:** restores use a write-ahead log and no-clobber file installation, verify content fingerprints and inodes, and leave external replacements untouched. Pending transactions can be replayed with `/undo-recover`.
- **Parallel windows:** file tools acquire per-target leases and release them after the write; built-in Bash batches coordinate through shared observations and version handoffs. Unrecognized tools and out-of-workspace paths use non-blocking independent observation leases. When two writers touch the same bytes, conflicts are preserved or merged from proven version sources rather than overwritten.
- **Sub-workspaces and worktrees:** a parent session does not claim files owned by a child workspace or a separate Git worktree it has observed. With the default Git backend settings, verified linked checkouts under `.worktrees/` can stay out of the parent's snapshots. For a worktree created in this session, pi-undo can follow built-in edits across rounds and a restart, then record the files brought into the parent by a verified fast-forward merge. Undo and redo change those files, not Git history, and do not recreate a removed checkout. Independent repositories, submodules and overlapping scopes keep the usual multi-root checks.

## Storage and recovery

History lives in `<sessionDir>/.pi-undo/`. With `--no-session`, pi-undo keeps a workspace-scoped private history log and snapshots outside the workspace, so undo/redo history survives restarts. Pi does not persist the no-session conversation itself: older rounds restored after a restart update files only, while rounds created in the current process still undo their conversation. A durable cursor marker protects in-flight restores; if a crash leaves an operation pending, run `/undo-recover`.

- `review_required` means some files are waiting for confirmation; run `/undo-checkpoint` to review them.
- `history_paused` means the history boundary was interrupted; the next successful round starts a fresh boundary.
- `recovery_required` means a transaction must be verified. Keep workspace and session backups, wait for the current round to finish, then run `/undo-recover`. Deleting `.pi-undo` can destroy the only recovery copy.

Both backends now compress and share large lists of ignored paths within each store. Old manifests remain readable. **Upgrade all windows sharing a store before writing new snapshots or compacting history**: older versions cannot read the compact format. To reclaim space in an existing workspace, run `/undo-gc --compact --dry-run`, then `/undo-gc --compact`. Each manifest is replaced atomically; rerun after interruption to continue.

On local APFS, idle maintenance can share the physical blocks of identical loose Git objects or filesystem blobs across stores. With the `dedup-pool-v2` helper, standard subagents and forks also check their project's main stores for matches among newly saved loose Git objects (original files of at least 128 KiB). Each copy remains independent. Idle maintenance and ordinary deduplication leave Git packs alone. Unsupported systems skip sharing. The report shows logical bytes, not guaranteed reclaimed space; `/undo-storage` may stay unchanged.

**Optimize existing history in one pass:** run `/undo-gc --optimize --all --dry-run` in one window to preview without changing history. Back up important sessions and upgrade all windows before running `/undo-gc --optimize --all`. The report shows the change in logical size of successfully checked stores. APFS sharing is reported separately and is not added to this reduction. Without APFS or the native helper, compaction and stale Git temporary file cleanup still work. For deduplication alone, use `/undo-gc --dedup --all`.

**Reduce Git disk allocation on local APFS:** preview with `/undo-gc --physical --all --exclude foxit --dry-run --details`. This requires the bundled helper with `dedup-pool-v2`. It includes standard sessions, nested `run-N` subagents, standard forks and each verified Git root, including worktree history. The optional single keyword matches session paths, workspace paths and repository root names without regard to case. Close windows using the target stores and run from another workspace. Back up important history, then remove `--dry-run` to apply. Rerun after interruption. Use `--memory 512` to set a working budget (128–4096 MiB; not a hard memory cap).

The preview builds and verifies temporary packs. Eligible private loose objects below 16 KiB are grouped by which stores have them, then by store for the remainder. A new pack and its index must save at least 16 KiB of allocated blocks. The command preserves object IDs and manifests. Identical packs and larger loose objects are compared byte for byte before copy-on-write sharing, with no dependency on another store. The report separates logical size, pack allocation and previously private blocks targeted for sharing. Matching new packs in a preview are candidates only. Neither directory size nor free space is guaranteed to change by the reported amount.

**Optional deep optimization:** start with `/undo-storage --all --details` for a quick inventory. Preview with `/undo-gc --optimize --all --deep --dry-run --details` to see the before/after sizes and skipped items for each Git root. This builds temporary packs and can take time and disk space. Remove `--dry-run` to apply. Both deep and repack modes accept `--memory 512` (128–4096 MiB, default 512; a working budget, not an RSS ceiling). Only batches saving at least 8 MiB and either 5% or 64 MiB are replaced. All object IDs are retained, even those outside manifest trees. Mixed packs can be regrouped within the memory budget. A compatible native helper can combine up to eight similar-sized versions of one path into a single-level delta pack, including compatible older packs. Repacking skips unsupported layouts and APFS files that cannot be confirmed private. Repacking skips objects identified by common compressed file extensions (such as APK, ZIP and PNG) and entire packs containing them. Deep optimization can also share byte-identical retained packs across stores on local APFS. This leaves indexes and logical sizes unchanged and creates no cross-store dependencies. If interrupted, rerun the same command to finish publication.

**Retire missing workspaces:** run `/undo-gc --orphaned --all` for a read-only preview, including standard `run-N` and `forks` stores. Check every listed path: a moved project or an offline disk can also look missing. Back up important history and keep other windows idle. Only if you want to permanently discard **all listed stores**, run the exact `/undo-gc --orphaned --all --confirm <code>` command from the report. The command rechecks the selection and skips active, pinned, recovery-dependent or unverifiable stores. It preserves conversations and project files, but those stores can no longer restore files. Logical sizes are not guaranteed disk savings. Neither idle maintenance nor general optimization performs this deletion.

**Reclaim restore caches:** for standard projects, nested `run-N` sessions and standard forks, preview with `/undo-gc --cache --all --dry-run --details`, then remove `--dry-run` to apply. The next restore may take longer. New prebuilt packs skip payloads above 8 MiB across both versions. Each backend's cache index targets at most 16 packs and 32 MiB of pack data, not a limit on history or recovery transactions.

**Offline file-history rebuild (source checkout):** New Git tool checkpoints store per-path content IDs, modes and absences. Older manifests remain readable. Upgrade all windows, back up your sessions, close the target project and pause writers. From the repository root on macOS or Linux with atomic directory exchange, Node.js, Git and Python 3, run:

```sh
node --experimental-transform-types scripts/migrate-file-history.ts "$HOME/.pi/agent/sessions" '--project-directory--' preview
```

Use a project path relative to `sessions`, including the full subpath for a `run-N` session or standard `forks` directory. Preview independently rebuilds and verifies the store and reports logical bytes and a confirmation code. Replace `preview` with `apply <code>` to switch atomically, retaining the original in `.pi-undo/.file-history-<code>`. **Before reopening the project**, use `rollback <code>` to undo the switch or `finalize <code>` to reverify and permanently remove the original to reclaim space. Changed stores are not overwritten or discarded. If interrupted, inspect the staging directory rather than deleting it manually.

This mode does not read the live workspace, edit session logs, or expire versions by age or size. It retains actual checkpoint differences, recorded and review paths, verified cursor dependencies, and unique versions from unbound observations. **Unchanged directory copies are not retained as backups**, even if the original files have since been deleted. Migration does not grant file write permissions to legacy records without ownership evidence.

The default mode requires one private Git store without pins. To select a store, append `--store <full-store-id>` to **every** command, using the 64-character directory name under `.pi-undo/stores/`. Finish or roll back one store before starting another. Selected mode preserves pinned snapshots, cross-store references and incompatible topology transitions in full. It checks each Git root independently and keeps uninitialized submodule boundaries without claiming their contents. Active windows, unresolved recovery state and missing objects block the switch. Check free space and existing APFS sharing: a smaller logical pack can consume more physical space.

**Lossless repacking:** for unpaired snapshots or archived recovery records, append `--store <full-store-id> --lossless` to all four actions above. This does not trim file scopes or require deleting recovery backups. It checks recovery boundaries, materialized checkpoint indexes and transactions, then replaces only private loose objects in the same Git root with self-contained packs. All object IDs, existing packs and manifests are preserved. Normal migration still rejects recovery backups and materialized indexes. macOS requires same-volume cloning; APFS also requires the bundled native helper. Preview fields `packed.allocatedBefore` and `packed.allocatedAfter` measure allocated bytes for the replaced files only, not the change in free disk space. Switching requires a decrease in both logical size and those allocated bytes.

**Migrate older snapshots by checkpoint:** back up the sessions, upgrade all windows and close the target workspaces. From another workspace, run `/undo-gc --delta --all --dry-run --details`. Omitting `--dry-run` still only previews. Check the estimated net savings and the skipped stores. To apply, use the exact `/undo-gc --delta --all --confirm <code>` command from the report. If interrupted, preview again and use the new report.

This mode compares both sides of each verified checkpoint, including supported manual restore boundaries. It keeps actual differences, recorded changes and paths awaiting review. Only unchanged ordinary files that still match the workspace can lose their snapshot copies. An unbound snapshot also needs evidence from a verified checkpoint pair in the same Git root. Original IDs still resolve without rewriting session logs, but omitted files can no longer be recovered from these snapshots. Logical savings and estimated disk savings are separate; neither is a guarantee of free space.

**Remove unchanged copies:** preview with `/undo-gc --baseline --all --dry-run --details` after cache cleanup. Unlike `--slim`, this also handles snapshots with nested Git repositories. It reads files from the original workspace and checks each repository separately. It keeps changed and review paths and only drops redundant copies of ordinary files unchanged across the eligible full snapshots of a Git root and still matching on disk. It can handle older checkpoints without granting them new restore permissions. Both cache and baseline cleanup skip stores registered to open windows. Close those windows and run from another workspace to include them.

**Slim existing Git history:** preview with `/undo-gc --slim --all --dry-run --details`. This also checks nested `run-N` subagent stores. It reads session logs without rewriting them. It keeps all checkpoints and only narrows full snapshots whose required paths can be verified. Unbound, pinned, multi-root and recovery-dependent snapshots are kept intact. A single such snapshot can keep a large object alive. The preview reports net logical savings separately from optional APFS sharing.

**Back up the sessions and upgrade all windows before applying** `/undo-gc --baseline --all` or `/undo-gc --slim --all`. Keep other sessions idle. Old versions cannot read migrated snapshots. Removed content outside the verified paths cannot be recovered from those snapshots. Rerun after interruption. This is separate from ordinary cleanup and deep optimization.

Other global commands check the applicable stores under `<agentDir>/sessions/--*--/.pi-undo/` without opening projects or editing conversations. They skip busy, pending or invalid stores and do not remove snapshots, orphaned objects or caches. Cancel with `/undo-cancel` and rerun to continue. For custom session locations and `--no-session` stores, use the individual workspace commands instead.

History has no size cap. Idle maintenance can remove private Git temporary files at least seven days old, not ordinary snapshots. Manual cleanup is optional; preview it with `/undo-gc --dry-run`. It preserves published manifests, referenced objects, transactions, recovery backups and completed Git packs.

## Configuration

Set these before starting Pi. See [Operations](docs/operations.md) for the complete list and behavior.

| Variable | Purpose |
| --- | --- |
| `PI_UNDO_SNAPSHOT_BACKEND=files` | Use the filesystem snapshot backend for new sessions. |
| `PI_UNDO_FULL_CAPTURE=1` | Use full workspace snapshots for new file-writing rounds instead of on-demand capture. |
| `PI_UNDO_BASH_REVIEW=1` | Prompt for confirmation on Bash changes instead of auto-confirming verifiable outputs. |
| `PI_UNDO_TOOL_WAIT_MS` | Maximum wait for a tool write lock (default 60 seconds). |
| `PI_UNDO_GIT_TIMEOUT_MS` | Per-Git-invocation timeout. |
| `PI_UNDO_OPERATION_TIMEOUT_MS` | Operation timeout (default 300 seconds; 3,600 seconds for full GC, manifest compaction and object sharing, including previews). |
| `PI_UNDO_TRUSTED_READ_ONLY_TOOLS` | Comma-separated names of verified read-only custom tools that need no write lock. |
| `PI_UNDO_DELEGATE_TOOLS` | Comma-separated names of custom tools that only dispatch independent pi-undo SDK sessions. |
| `PI_UNDO_OBSERVED_DELEGATE_TOOLS` | Comma-separated names of trusted subagent runners whose child processes write directly to this workspace. |

## Documentation

- [Operations and troubleshooting](docs/operations.md): multiple windows, Bash attribution, manual checkpoints, timeouts, recovery and storage.
- [Architecture and development](docs/architecture.md): implementation, source installation, tests and benchmarks.
- [Native helper performance](docs/native-performance.md)
- [Pi 1.10.0 validation](docs/pi-1.10.0-validation.md)

## License

[MIT](LICENSE)
