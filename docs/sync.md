# Synchronizing a private backup

Use one folder as the working copy and another as its private backup. The folders must be separate: neither may contain the other. Close CoviPanel in both folders before syncing. Start from two initialized CLI copies with a Setups/package.json file; at least one must have a saved project. The working copy must run v1.3.0. Backup copies from v1.0.0, v1.1.0, v1.1.1 and v1.2.0 can be upgraded during sync. Do not use the backup as an independently edited copy of the same batch.

From the working application's root folder, rehearse first:

```powershell
npm.cmd --prefix Setups run sync:records -- --left "FULL_PATH_TO_WORKING_COPY" --right "FULL_PATH_TO_BACKUP_COPY"
```

Replace both quoted values with full folder paths. The rehearsal checks temporary database copies without applying live record changes. To apply, run the same command with --apply:

```powershell
npm.cmd --prefix Setups run sync:records -- --left "FULL_PATH_TO_WORKING_COPY" --right "FULL_PATH_TO_BACKUP_COPY" --apply
```

The apply command repeats the rehearsal and holds both copies' maintenance and worker locks throughout the operation. A running screening worker blocks sync.

## What is synchronized

- Screening records merge in both directions. Original responses, batch settings, researcher edits, audit events and vote evidence are retained.
- The most recently saved current project settings become current on both copies. A timestamp tie with different settings stops sync; save the preferred settings again before retrying. Historical batch settings do not change.
- Program files, documentation, examples, private API configuration and additional project files are copied from the working folder to the backup. Existing files being replaced are retained in recovery.
- Decision History.xlsx and Screening Log.txt are regenerated for both copies. The Saved-only sheet retains one row per saved study.

Browser login data, installed dependencies, Git metadata and device identity are not copied. Install dependencies and sign in separately on a new computer. Backup copies contain private research and API configuration and must not be uploaded to a public repository or shared as application source.

## Saving after an earlier sync

You can prepare a batch, sync it, later press **S**, and sync again. The saved state is accepted only when the original response and citation match, the save seal matches the final reviewed wording, and the saving copy retains the earlier copy's audit history. An older prepared copy cannot undo the save. Human edits stay separate from original AI responses.

Competing edits, different save actions, missing evidence, changed source records, approval or vote attempts, cancellations/resets, and unsupported conflicting state changes still stop synchronization. Timestamps alone never authorize a record overwrite. Ordinary project-backup restore remains additive and strict; it does not use this sync exception.

**S saves locally; it does not approve or submit votes.** You may then vote manually on Covidence. Sync never contacts Covidence or the AI API. Manual website votes do not automatically rewrite local saved decisions. The personal Covidence total can refresh separately, but the local screened-not-submitted count can still include manually voted studies until individual vote evidence is recorded.

## Recovery and completion

Before changing records, sync saves one database and the current project settings on each copy, plus replaced files on the backup. Recovery files are compressed where useful and checked by hash. After both new sets complete, only the newest unchanged, verified routine recovery set is retained on each copy. Failed, modified and historical recovery sets are preserved.

SYNC COMPLETED SUCCESSFULLY means the local folder operation completed. A backup warning means the records synchronized but recovery maintenance needs attention; review its explanation before deleting any recovery files. SYNC FAILED includes the stopping reason. A failure before application leaves records unchanged; a later file or drive failure can leave a partial sync, so retain recovery evidence and investigate before retrying.

Cloud upload completion is separate: wait for your cloud-drive client to finish before relying on another computer's copy. For recovery, decompress retained .gz files into a separate folder and inspect them before restoring; never overwrite the active database with an older backup to bypass a conflict.
