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

For automatic selection, start a new session with `PI_UNDO_SNAPSHOT_BACKEND=auto pi`. Small plain directories use `files` without launching Git. Verified Git workspaces use `files-git`, including nested repositories, submodules and linked worktrees. Inconclusive scans keep the Git backend. If the executable is missing, `auto` uses `files` and warns about ignore rules. Leaving the variable unset keeps the Git default.

To select file storage explicitly, start a new session with `PI_UNDO_SNAPSHOT_BACKEND=files-git pi`. Git identifies each checkout and its tracked and ignored paths. pi-undo stores history in files, without a private Git repository. One undo can span multiple repositories. Uninitialized submodules stay untouched. Existing single-root sessions keep their scope; start a new session to include newly added repositories.

The choice is fixed per session. Plain `files` only reads `.gitignore` files inside the workspace, so check your ignore rules before exposing sensitive files. See [Operations](docs/operations.md) for the scope and limitations of both backends.

## Quick start

Use `/diff` to inspect the latest round, `/undo` to revert it and `/redo` to bring it back. Chat-only rounds, read-only requests and image-only requests each count as a round; image-only input still tracks tool writes. Only text input is restored to the editor when undoing.

| Command | Description |
| --- | --- |
| `/undo` | Undo the latest round's conversation and verified file changes. Requests an abort and waits for settlement if the Agent is running. |
| `/redo` | Redo the latest undone round. Restores files when only chat or read-only requests happened in between. |
| `/diff` | Show the latest round's diff, or use `/diff N` for the Nth round back. |
| `/undo-recover` | Recheck pending transactions and rebuild history once the current round settles. |
| `/undo-compact` | Preview old session compression and convert eligible snapshots to operation logs after confirmation. |

`/undo` also accepts `partial` to keep conflicting files, `checkpoint` to review files in advance, `cancel` to stop an undo, redo or storage operation safely, `tree <node id>` to switch only the conversation, and `reclaim <relative dir>` to reclaim a closed child workspace.

Pi's native `/tree` still works. Each window records only the files it has receipts for. When a merge cannot be proven, the default `write_conflict` result leaves files and conversation untouched.

Input sent during an operation is queued and submitted in order only after full success. On cancellation, conflict or partial completion, text goes back to the editor while image attachments must be re-added.

## How it works

- **Conversation boundaries:** each successful round stores a logical boundary in the Pi session tree and a manifest describing the workspace snapshot. Chat-only rounds record only the boundary and an empty file scope.
- **On-demand snapshots:** for verified local `write`/`edit` targets and simple default Bash commands such as `rm file` or `mv old new`, both backends capture the affected paths instead of backing up unrelated files. A later tool can expand the scope. In ordinary projects, unknown commands, custom tools, changes to ignore rules or uncertain targets require full observation. A path alone is not proof of authorship.
- **Temporary observations:** by default, both backends keep only net changes attributed to the round or awaiting review. Both stores deduplicate file contents.
- **File history:** both stores can save a baseline and reversible edits for eligible files, including text changes, binary blocks, permission changes, creates, deletes, moves and renames. Replay chains are limited to eight steps. It checks file fingerprints when replaying changes and never reruns a shell command. Large rewrites and unsupported files keep independent versions. `/tree` backs up only the paths in the checkpoints it crosses.
- **File history compression:** `files` and `files-git` sample new objects of 64 KiB or more and compress them in blocks only when this saves space. Existing raw objects remain readable. Older versions cannot read compressed objects.
- **Large files (`files` and `files-git`):** snapshots and restores stream regular files of 32 MiB or more, including files larger than 256 MiB. `/diff` shows their change status instead of loading the contents.
- **Large file deletions (Git backend):** for regular files of 32 MiB or more, checkpoint verification and restore use a verified temporary file, even without the native helper. Allow free space for staging. `/diff` reports status only for files at or above this size.
- **New large files (Git backend):** for a single verified creation of at least 32 MiB, pi-undo can defer saving the contents until the first undo. It verifies and backs up the file before removing it. If the file has changed or disappeared, undo stops; the creation record alone cannot recover it.
- **Verifiable writes:** built-in `write`, `edit` and simple Bash redirects are recorded as continuous per-file versions. Simple assignments, finite loops, `printf`/`echo`/`rm` and similar commands can be verified byte-for-byte without re-running them. This also covers simple literal Python `Path.write_text` and Node.js `writeFileSync` calls through Bash or Codemode. For scripts with uncertain output, `/undo` asks you to choose the files instead of silently undoing only the conversation.
- **Snapshot retries:** concurrent changes and temporary resource shortages trigger bounded retries within the original observation window. Once a tool can run, retries of the pre-write snapshot use only the bytes already captured. They never reread the workspace to reconstruct the original, rerun commands, or append a checkpoint twice. End-of-round review checks just the observed files when their scope is known. If capture still fails, verified tool receipts can supply those files’ contents. Script changes without independent receipts can be kept for confirmation only if their original observation still matches.
- **Interrupted rounds:** a failed tool snapshot no longer discards independent verified writes. In a persistent session, retry `/undo` before starting another round, even after a restart. Recovery uses saved pre-write bytes and checks the latest file identity, contents and version. Files replaced or deleted externally are not restored.
- **Crash safety:** restores use a write-ahead log and no-clobber file installation, verify content fingerprints and inodes, and leave external replacements untouched. Pending transactions can be replayed with `/undo-recover`.
- **Parallel windows:** file tools acquire per-target leases and release them after the write; built-in Bash batches coordinate through shared observations and version handoffs. Unrecognized tools and out-of-workspace paths use non-blocking independent observation leases. Independent edits and in-place formatting can be preserved when the changes align uniquely and the reverse merge reproduces the live file exactly. Ambiguous conflicts are not overwritten.
- **Sub-workspaces and worktrees:** a parent session does not claim files owned by a child workspace or a separate Git worktree it has observed. With `git` or multi-root `files-git`, verified linked checkouts under `.worktrees/` can stay out of the parent's snapshots. For a worktree created in this session, pi-undo can follow built-in edits across rounds and a restart, then record the files brought into the parent by a verified fast-forward merge. Undo and redo change those files, not Git history, and do not recreate a removed checkout. Independent repositories, submodules and overlapping scopes keep the usual multi-root checks.

## Storage and recovery

History normally lives in `<sessionDir>/.pi-undo/`. In your home directory or at a filesystem root, **home safe mode** limits both backends to verified file targets. It does not recursively search for repositories or fall back to a full snapshot. Built-in `write`, `edit` and simple Bash commands with known targets still support undo and redo. If a tool's scope is unknown, pi-undo warns you and leaves those changes on disk. Open the project directory for full observation.

In safe mode, new sessions prefer private storage under the Pi agent directory. Snapshots and restores exclude Pi's internal state. Existing sessions keep using their original storage. On macOS and Linux, external fallback directories under `/var/tmp` or the system temporary directory may be removed by system cleanup.

With `--no-session`, pi-undo keeps a workspace-scoped private history log and snapshots (normally in `<agentDir>/.pi-undo/`), so undo/redo history survives restarts. Pi does not persist the no-session conversation itself: older rounds restored after a restart update files only, while rounds created in the current process still undo their conversation. A durable cursor marker protects in-flight restores; if a crash leaves an operation pending, run `/undo-recover`.

- `review_required`: in a terminal, choose the files or cancel. In non-interactive mode use `/undo <id> all`, `/undo <id> 1,3` or `/undo <id> none`. For default Bash candidates, `all` skips stale files. Use `/undo checkpoint` to review in advance.
- `history_paused`: retry `/undo` after resolving snapshot or storage issues. Without valid receipts the previous round remains protected; the next successful round starts a fresh boundary.
- `recovery_required` means a transaction must be verified. Keep workspace and session backups, wait for the current round to finish, then run `/undo-recover`. Deleting `.pi-undo` can destroy the only recovery copy.

### Compress old sessions

**Back up your sessions, upgrade all windows and close the target projects.** Run `/undo-compact` from another workspace. By default it only previews changes. It finds private Git stores for standard sessions, subagent runs and forks in the current Pi profile, then reports the proposed action, estimated logical savings and skips. It does not edit chat logs or workspace files.

Review the report and run the exact `/undo-compact --confirm <code>` it prints. The code binds the batch to the preview. If the stores or dependencies change, preview again. Each store is swapped separately and the original is removed after verification. Eligible pairs of full snapshots or per-file versions become operation logs. **Migration preserves checkpoint changes and recovery dependencies, but drops redundant copies of unchanged files.** For unpaired checkpoints and certain recovery records it only attempts lossless repacking that preserves every object. It never automatically deletes entire stores for missing workspaces.

Requires Git and space for temporary stores, not Python. On macOS and Linux, the helper can swap directories atomically when supported. Otherwise, including on Windows, the switch uses a recovery journal and three renames under lock. If interrupted, keep both copies and the journal and follow [Operations](docs/operations.md#存储管理) before reopening the project. Use `/undo cancel` to request cancellation.

Operation logs work without APFS. For duplicate private objects, pi-undo checks the **session storage volume**: ext4 and NTFS can share immutable objects through hard links, while APFS, Btrfs, reflink-enabled XFS and ReFS can use copy-on-write. It never hard-links workspace files. APFS and Windows acceleration require a matching helper. If sharing is unavailable, snapshots remain independent. Windows recovery uses TypeScript; native Windows end-to-end testing is still pending.

History has no size cap. Idle maintenance tries to share recent large objects and remove stale Git temporary files. To preview duplicate objects in existing standard stores, run `/undo-compact --dedup --all --dry-run`. Logical bytes shared are not a measure of free space gained. Do not edit private objects in place, including those in `sessions/.pi-undo-cas-v1/`: one change to a hard-linked object affects every linked copy.

## Configuration

Set these before starting Pi. See [Operations](docs/operations.md) for the complete list and behavior.

| Variable | Purpose |
| --- | --- |
| `PI_UNDO_SNAPSHOT_BACKEND=auto` | Choose a backend once for each new session. |
| `PI_UNDO_SNAPSHOT_BACKEND=files` | Store snapshots without calling Git. |
| `PI_UNDO_SNAPSHOT_BACKEND=files-git` | Use Git to verify checkout boundaries and file visibility; store history in files. |
| `PI_UNDO_MIGRATE_GIT_HISTORY=1` | Copy eligible Git history to file storage as you read it. Uses extra disk space; the session still needs Git. |
| `PI_UNDO_FULL_CAPTURE=1` | Use full snapshots for new file-writing rounds in ordinary projects. Does not override home safe mode. |
| `PI_UNDO_BASH_REVIEW=1` | Prompt for confirmation on Bash changes instead of auto-confirming verifiable outputs. |
| `PI_UNDO_TOOL_WAIT_MS` | Maximum wait for a tool write lock (default 60 seconds). |
| `PI_UNDO_GIT_TIMEOUT_MS` | Per-Git-invocation timeout. |
| `PI_UNDO_OPERATION_TIMEOUT_MS` | Operation timeout (default 300 seconds; 3,600 seconds for history migration, full GC, manifest compaction and object sharing, including previews). |
| `PI_UNDO_TRUSTED_READ_ONLY_TOOLS` | Comma-separated names of verified read-only custom tools that need no write lock. |
| `PI_UNDO_DELEGATE_TOOLS` | Comma-separated names of custom tools that only dispatch independent pi-undo SDK sessions. |
| `PI_UNDO_OBSERVED_DELEGATE_TOOLS` | Comma-separated names of trusted subagent runners whose child processes write directly to this workspace. |

## Documentation

- [Operations and troubleshooting](docs/operations.md): multiple windows, Bash attribution, manual checkpoints, timeouts, recovery and storage.
- [Architecture and development](docs/architecture.md): implementation, source installation, tests and benchmarks.
- [Native helper performance](docs/native-performance.md)
- [Pi 1.11.0 validation](docs/pi-1.11.0-validation.md)
- [Pi 1.10.0 validation](docs/pi-1.10.0-validation.md)

## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)
