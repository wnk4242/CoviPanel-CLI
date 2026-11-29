import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { acquireWorkerLock } from '../Application/queue-store.js';
import { backupDatabase } from '../Application/backups.js';
import { backupProject, restoreProjectBackup } from '../Application/project-backups.js';
import { exportProjectHistory } from '../Application/history-export.js';
import { listProjects, projectLocation } from '../Application/projects.js';
import { planPortableFiles, applyPortableFiles } from './sync-portable-files.mjs';
import { compactSyncBackup, pruneSyncBackups } from './sync-backup-retention.mjs';

const expectedVersion = '1.3.0';

async function side(folder, backup = false) {
  const root = await realpath(folder);
  const packageFile = path.join(root, 'Setups', 'package.json');
  const manifest = JSON.parse(await readFile(packageFile, 'utf8'));
  if (
    manifest.name !== 'covipanel-cli' ||
    !(backup ? [expectedVersion, '1.2.0', '1.1.1', '1.1.0', '1.0.0'] : [expectedVersion]).includes(
      manifest.version,
    )
  )
    throw new Error(`${root} is not a current CoviPanel ${expectedVersion} main folder.`);
  const databaseFile = path.join(root, 'Setups', 'State', 'screening.sqlite');
  const projectsRoot = path.join(root, 'Covidence Projects');
  const projects = await listProjects({ root: projectsRoot, databaseFile });
  const broken = projects.find((project) => project.error);
  if (broken) throw new Error(`${root}: ${broken.folder}: ${broken.error}`);
  for (const project of projects)
    project.settingsModifiedAt = (await stat(project.file)).mtime.toISOString();
  return { root, databaseFile, projectsRoot, projects };
}

async function cloneSide(source, folder) {
  const databaseFile = path.join(folder, 'screening.sqlite');
  const projectsRoot = path.join(folder, 'Covidence Projects');
  await backupDatabase(source.databaseFile, databaseFile);
  for (const project of source.projects) {
    const destination = projectLocation(project.reviewUrl, projectsRoot);
    await mkdir(destination, { recursive: true });
    await copyFile(project.file, path.join(destination, 'Project settings.json'));
  }
  return { databaseFile, projectsRoot };
}

function settingsPlan(sides, reviews) {
  return reviews.map((review) => {
    const candidates = sides
      .map((side) => side.projects.find((project) => project.reviewUrl === review))
      .filter(Boolean)
      .map((project) => {
        const time = Date.parse(project.settings.settingsSavedAt ?? project.settingsModifiedAt);
        if (!Number.isFinite(time)) throw new Error(`Invalid settings save time: ${project.file}`);
        return { project, time };
      })
      .sort((a, b) => b.time - a.time);
    const [latest, other] = candidates;
    if (
      other &&
      latest.time === other.time &&
      !isDeepStrictEqual(latest.project.settings, other.project.settings)
    )
      throw new Error(
        `Different settings have the same save time for ${review}. Open the preferred copy, choose 7. Save and continue, then sync again.`,
      );
    return {
      review,
      settings: {
        ...latest.project.settings,
        settingsSavedAt: new Date(latest.time).toISOString(),
      },
    };
  });
}

async function assertSettingsUnchanged(sides) {
  for (const side of sides)
    for (const project of side.projects)
      if (!isDeepStrictEqual(JSON.parse(await readFile(project.file, 'utf8')), project.settings))
        throw new Error('Project settings changed during sync. Finish editing and sync again.');
}

async function applySettings(sides, plan, portable, backupFolder) {
  // The outer sync holds both worker locks until all exports/recovery finish.
  const staged = [];
  try {
    await assertSettingsUnchanged(sides);
    // Stage complete files before publishing. The pre-sync settings copies retain
    // both originals if a drive becomes unavailable partway through publication.
    for (const side of sides)
      for (const { review, settings } of plan) {
        const file = path.join(projectLocation(review, side.projectsRoot), 'Project settings.json');
        const temporary = `${file}.${randomUUID()}.tmp`;
        staged.push({ temporary, file });
        await writeFile(temporary, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx' });
      }
    for (const { temporary, file } of staged) await rename(temporary, file);
    await applyPortableFiles(portable, backupFolder);
  } finally {
    for (const { temporary } of staged) await rm(temporary, { force: true });
  }
}

export async function syncScreeningRecords(leftFolder, rightFolder, { apply = false } = {}) {
  const roots = await Promise.all([realpath(leftFolder), realpath(rightFolder)]);
  if (roots[0].toLowerCase() === roots[1].toLowerCase())
    throw new Error('Choose two different CoviPanel main folders.');
  for (const [parent, child] of [
    [roots[0], roots[1]],
    [roots[1], roots[0]],
  ]) {
    const relative = path.relative(parent, child);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
      throw new Error('Sync folders must be separate; neither may contain the other.');
  }
  const releases = [];
  try {
    for (const root of [...roots].sort())
      releases.push(await acquireWorkerLock(path.join(root, 'Setups', 'State', 'Maintenance')));
    for (const root of [...roots].sort())
      releases.push(await acquireWorkerLock(path.join(root, 'Setups', 'State')));
    return await syncRecords(leftFolder, rightFolder, { apply });
  } finally {
    for (const release of releases.reverse()) await release();
  }
}

async function syncRecords(leftFolder, rightFolder, { apply }) {
  const [left, right] = await Promise.all([side(leftFolder), side(rightFolder, true)]);
  if (left.root.toLowerCase() === right.root.toLowerCase())
    throw new Error('Choose two different CoviPanel main folders.');
  const reviews = [
    ...new Set([...left.projects, ...right.projects].map((p) => p.reviewUrl)),
  ].sort();
  if (!reviews.length) throw new Error('Neither folder has a saved project.');
  const plan = settingsPlan([left, right], reviews);
  const portable = await planPortableFiles(left.root, right.root);
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'covipanel-sync-'));
  try {
    const trials = await Promise.all([
      cloneSide(left, path.join(scratch, 'left')),
      cloneSide(right, path.join(scratch, 'right')),
    ]);
    const archives = [new Map(), new Map()];
    for (const [index, source] of [left, right].entries()) {
      for (const project of source.projects) {
        const file = path.join(scratch, `${index}-${randomUUID()}.covipanel.json`);
        await backupProject(project.reviewUrl, {
          databaseFile: trials[index].databaseFile,
          root: trials[index].projectsRoot,
          destination: file,
        });
        archives[index].set(project.reviewUrl, file);
      }
    }
    for (const [targetIndex, sourceIndex] of [
      [0, 1],
      [1, 0],
    ]) {
      for (const file of archives[sourceIndex].values())
        await restoreProjectBackup(file, {
          databaseFile: trials[targetIndex].databaseFile,
          root: trials[targetIndex].projectsRoot,
          keepExistingSettings: true,
          reconcileSavedUpdates: true,
        });
    }
    if (!apply)
      return { applied: false, reviews, message: 'Rehearsal passed on both database clones.' };

    await assertSettingsUnchanged([left, right]);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
    const saved = [];
    for (const source of [left, right]) {
      const folder = path.join(source.root, 'Setups', 'Backups', `screening-sync-${stamp}`);
      await mkdir(folder, { recursive: true });
      await backupDatabase(source.databaseFile, path.join(folder, 'before-sync.sqlite'));
      for (const project of source.projects) {
        const destination = path.join(folder, 'Settings', path.basename(project.folder));
        await mkdir(destination, { recursive: true });
        await copyFile(project.file, path.join(destination, 'Project settings.json'));
      }
      saved.push(folder);
    }
    for (const [targetIndex, sourceIndex] of [
      [0, 1],
      [1, 0],
    ]) {
      const target = [left, right][targetIndex];
      for (const file of archives[sourceIndex].values())
        await restoreProjectBackup(file, {
          databaseFile: target.databaseFile,
          root: target.projectsRoot,
          keepExistingSettings: true,
          workerLockHeld: true,
          reconcileSavedUpdates: true,
        });
    }
    await applySettings([left, right], plan, portable, saved[1]);
    for (const target of [left, right]) {
      for (const review of reviews)
        await exportProjectHistory(target.databaseFile, review, {
          folder: projectLocation(review, target.projectsRoot),
        });
    }
    const createdSettings = reviews.filter(
      (review) =>
        !left.projects.some((project) => project.reviewUrl === review) ||
        !right.projects.some((project) => project.reviewUrl === review),
    );
    let backupWarning;
    try {
      // Never expire older recovery sets until both new copies are complete.
      for (const folder of saved) await compactSyncBackup(folder);
      for (const source of [left, right])
        await pruneSyncBackups(path.join(source.root, 'Setups', 'Backups'));
    } catch (error) {
      backupWarning = `Records synchronized; backup maintenance needs attention: ${error.message}`;
    }
    return {
      applied: true,
      reviews,
      backups: saved,
      createdSettings,
      copiedFiles: portable.length,
      backupWarning,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function formatSyncResult(result) {
  if (!result.applied) return 'REHEARSAL SUCCESSFUL. No live files were changed.';
  const files = ['Setups\\State\\screening.sqlite'];
  for (const review of result.reviews) {
    const folder = path.basename(projectLocation(review));
    files.push(`Covidence Projects\\${folder}\\Project settings.json`);
    files.push(
      `Covidence Projects\\${folder}\\Decision History.xlsx`,
      `Covidence Projects\\${folder}\\Screening Log.txt`,
    );
  }
  return [
    result.backupWarning ? 'SYNC COMPLETED WITH A BACKUP WARNING' : 'SYNC COMPLETED SUCCESSFULLY',
    '',
    'Files synchronized on both copies:',
    ...files.map((file) => `  ${file}`),
    '',
    result.backupWarning ||
      'Compressed recovery backups kept on both drives (latest successful sync).',
    'Most recently saved project settings synchronized on both drives.',
    `Program, configuration and additional project files updated in the backup: ${result.copiedFiles}.`,
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const index = args.indexOf('--apply');
    const apply = index !== -1;
    if (apply) args.splice(index, 1);
    if (args.length !== 4 || args[0] !== '--left' || args[2] !== '--right')
      throw new Error(
        'Usage: sync-screening-records.mjs --left <main folder> --right <main folder> [--apply]',
      );
    const result = await syncScreeningRecords(args[1], args[3], { apply });
    console.log(formatSyncResult(result));
  } catch (error) {
    console.error(`SYNC FAILED: ${error.message}`);
    process.exitCode = 1;
  }
}
