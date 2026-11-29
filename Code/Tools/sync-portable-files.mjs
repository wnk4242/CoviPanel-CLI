import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, utimes } from 'node:fs/promises';

async function optionalStat(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function ordinaryPath(root, relative) {
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const info = await optionalStat(current);
    if (info?.isSymbolicLink()) throw new Error(`Backup path must not be a link: ${current}`);
  }
  return current;
}

// The working copy supplies application/configuration files to the backup.
// Databases and saved project settings use the separate reconciled sync path.
// Reinstall dependencies on a new OS; browser sessions and process state stay local.
export async function planPortableFiles(source, target) {
  const relatives = [];
  async function collect(relative) {
    const file = await ordinaryPath(source, relative);
    const info = await optionalStat(file);
    if (!info) return;
    if (info.isDirectory()) {
      for (const entry of await readdir(file)) await collect(path.join(relative, entry));
    } else if (info.isFile()) relatives.push(relative);
    else throw new Error(`Unsupported backup file: ${file}`);
  }
  for (const entry of await readdir(source, { withFileTypes: true }))
    if (entry.isFile() && /\.(cmd|md)$/i.test(entry.name)) await collect(entry.name);
  for (const relative of [
    'Code',
    'docs',
    'examples',
    '.gitignore',
    'Setups/Settings',
    'Setups/package.json',
    'Setups/package-lock.json',
    'Setups/.gitignore',
  ])
    await collect(path.normalize(relative));
  const projects = path.join(source, 'Covidence Projects');
  if (await optionalStat(projects)) {
    await ordinaryPath(source, 'Covidence Projects');
    for (const project of await readdir(projects, { withFileTypes: true })) {
      if (!project.isDirectory() || project.isSymbolicLink()) continue;
      const relative = path.join('Covidence Projects', project.name);
      for (const entry of await readdir(path.join(source, relative))) {
        if (['Project settings.json', 'Decision History.xlsx', 'Screening Log.txt'].includes(entry))
          continue;
        await collect(path.join(relative, entry));
      }
    }
  }
  const plan = [];
  for (const relative of relatives) {
    const from = await ordinaryPath(source, relative);
    const to = await ordinaryPath(target, relative);
    const info = await lstat(from);
    const bytes = await readFile(from);
    const previous = (await optionalStat(to)) ? await readFile(to) : null;
    if (!isDeepStrictEqual(bytes, previous))
      plan.push({ relative, from, to, bytes, previous, mtime: info.mtime });
  }
  return plan;
}

export async function applyPortableFiles(plan, backupFolder) {
  // Verify the plan again before overwriting any destination files.
  for (const file of plan) {
    const previous = (await optionalStat(file.to)) ? await readFile(file.to) : null;
    if (
      !isDeepStrictEqual(previous, file.previous) ||
      !isDeepStrictEqual(await readFile(file.from), file.bytes)
    )
      throw new Error(
        'A program or project file changed during sync. Close both copies and sync again.',
      );
  }
  for (const file of plan) {
    if (file.previous !== null) {
      const saved = path.join(backupFolder, 'Files', file.relative);
      await mkdir(path.dirname(saved), { recursive: true });
      await copyFile(file.to, saved);
    }
    await mkdir(path.dirname(file.to), { recursive: true });
    const temporary = `${file.to}.${randomUUID()}.tmp`;
    try {
      await copyFile(file.from, temporary);
      if (!isDeepStrictEqual(await readFile(temporary), file.bytes))
        throw new Error('Backup file changed while copying.');
      await utimes(temporary, file.mtime, file.mtime);
      await rename(temporary, file.to);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
