import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { lstat, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';

const marker = 'recovery-manifest.json';
const format = 'CoviPanel compact sync recovery v1';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function files(folder, relative = '') {
  const found = [];
  for (const entry of await readdir(path.join(folder, relative), { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('Recovery folders must not contain links.');
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) found.push(...(await files(folder, name)));
    else if (entry.isFile()) found.push(name);
    else throw new Error('Unsupported recovery file.');
  }
  return found;
}

// The complete database already includes every project's screening records and
// original batch settings. Separate copies of current settings complete recovery.
export async function compactSyncBackup(
  folder,
  { readBack = readFile, pause = () => setTimeout(500) } = {},
) {
  const entries = [];
  for (const relative of await files(folder)) {
    const file = path.join(folder, relative);
    const original = await readFile(file);
    const compressed = gzipSync(original, { level: 9 });
    const sha256 = digest(original);
    if (compressed.length < original.length && !relative.endsWith('.gz')) {
      await writeFile(file + '.gz', compressed, { flag: 'wx' });
      let stored;
      // Cloud-mounted drives can briefly read back a partial just-written file.
      // Require the exact complete compressed bytes; retain the original on failure.
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          stored = await readBack(file + '.gz');
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        if (stored?.equals(compressed)) break;
        if (attempt < 9) await pause();
      }
      if (
        !stored?.equals(compressed) ||
        digest(gunzipSync(stored)) !== sha256 ||
        digest(await readFile(file)) !== sha256
      )
        throw new Error('Recovery compression verification failed.');
      await rm(file);
      entries.push({
        original: relative,
        retained: relative + '.gz',
        sha256,
        storedHash: digest(stored),
      });
    } else entries.push({ original: relative, retained: relative, sha256, storedHash: sha256 });
  }
  await writeFile(
    path.join(folder, marker),
    JSON.stringify({ format, completedAt: new Date().toISOString(), files: entries }, null, 2) +
      '\n',
    { flag: 'wx' },
  );
}

// Only this policy's successfully completed, unchanged snapshots are eligible.
// Legacy backups, failed sync recovery, manual additions and links are untouched.
export async function pruneSyncBackups(backupsRoot) {
  const root = await realpath(backupsRoot);
  const completed = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^screening-sync-/.test(entry.name))
      continue;
    const folder = path.join(root, entry.name);
    try {
      const info = await lstat(path.join(folder, marker));
      if (!info.isFile() || info.isSymbolicLink()) continue;
      const data = JSON.parse(await readFile(path.join(folder, marker), 'utf8'));
      if (data.format !== format || !Number.isFinite(Date.parse(data.completedAt))) continue;
      const names = await files(folder);
      if (
        !Array.isArray(data.files) ||
        !data.files.length ||
        names.length !== data.files.length + 1 ||
        new Set(data.files.map((file) => file.retained)).size !== data.files.length ||
        !data.files.some((file) => file.original === 'before-sync.sqlite')
      )
        continue;
      let verified = true;
      for (const file of data.files) {
        if (!names.includes(file.retained) || file.retained === marker) {
          verified = false;
          break;
        }
        if (digest(await readFile(path.join(folder, file.retained))) !== file.storedHash) {
          verified = false;
          break;
        }
      }
      if (verified) completed.push({ folder, completedAt: data.completedAt });
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  }
  completed.sort(
    (a, b) => b.completedAt.localeCompare(a.completedAt) || b.folder.localeCompare(a.folder),
  );
  for (const { folder } of completed.slice(1)) {
    // Recheck the resolved absolute target immediately before recursive removal.
    if ((await realpath(folder)) !== folder || path.dirname(folder) !== root)
      throw new Error('Recovery deletion target is outside the backup folder.');
    await rm(folder, { recursive: true });
  }
}
