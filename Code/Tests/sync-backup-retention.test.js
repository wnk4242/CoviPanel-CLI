import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { compactSyncBackup, pruneSyncBackups } from '../Tools/sync-backup-retention.mjs';

test('backup verification retries a transient truncated read before removing the original', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'covipanel-backup-readback-'));
  try {
    const file = path.join(root, 'before-sync.sqlite');
    await writeFile(file, 'database fixture '.repeat(1000));
    let attempts = 0,
      pauses = 0;
    await compactSyncBackup(root, {
      readBack: async (file) => (++attempts === 1 ? Buffer.alloc(0) : readFile(file)),
      pause: async () => {
        pauses++;
      },
    });
    assert.equal(attempts, 2);
    assert.equal(pauses, 1);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    assert.ok((await readFile(path.join(root, 'recovery-manifest.json'))).length);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('persistent read-back failure preserves the original and never completes recovery', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'covipanel-backup-readback-fail-'));
  try {
    const file = path.join(root, 'before-sync.sqlite');
    const original = 'database fixture '.repeat(1000);
    await writeFile(file, original);
    let attempts = 0;
    await assert.rejects(
      compactSyncBackup(root, {
        readBack: async () => {
          attempts++;
          return Buffer.alloc(0);
        },
        pause: async () => {},
      }),
      /verification failed/,
    );
    assert.equal(attempts, 10);
    assert.equal(await readFile(file, 'utf8'), original);
    await assert.rejects(readFile(path.join(root, 'recovery-manifest.json')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('sync retention keeps one verified set and preserves failed, legacy and changed recovery', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'covipanel-retention-'));
  try {
    async function snapshot(name, index) {
      const folder = path.join(root, name);
      await mkdir(folder);
      await writeFile(path.join(folder, 'before-sync.sqlite'), 'fixture database '.repeat(1000));
      await compactSyncBackup(folder);
      const file = path.join(folder, 'recovery-manifest.json');
      const data = JSON.parse(await readFile(file, 'utf8'));
      data.completedAt = `2026-10-11T00:00:0${index}.000Z`;
      await writeFile(file, JSON.stringify(data));
      return folder;
    }
    await snapshot('screening-sync-old', 0);
    const changed = await snapshot('screening-sync-changed', 1);
    await writeFile(path.join(changed, 'before-sync.sqlite.gz'), 'corrupt');
    const added = await snapshot('screening-sync-added', 2);
    await writeFile(path.join(added, 'manual-note.txt'), 'keep me');
    for (const name of ['screening-sync-legacy', 'screening-sync-failed', 'Historical settings']) {
      await mkdir(path.join(root, name));
      await writeFile(path.join(root, name, 'original.json'), '{}');
    }
    await snapshot('screening-sync-newer', 3);
    await snapshot('screening-sync-newest', 4);
    await pruneSyncBackups(root);
    assert.deepEqual(
      (await readdir(root)).sort(),
      [
        'Historical settings',
        'screening-sync-added',
        'screening-sync-changed',
        'screening-sync-failed',
        'screening-sync-legacy',
        'screening-sync-newest',
      ].sort(),
    );
    await pruneSyncBackups(root);
    assert.equal(await readFile(path.join(added, 'manual-note.txt'), 'utf8'), 'keep me');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('sync retention never follows linked folders and incomplete compression never becomes eligible', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'covipanel-retention-link-'));
  try {
    const root = path.join(temporary, 'Backups');
    const outside = path.join(temporary, 'outside');
    await mkdir(root);
    await mkdir(outside);
    await writeFile(path.join(outside, 'keep.txt'), 'outside');
    await symlink(outside, path.join(root, 'screening-sync-linked'), 'junction');
    const folder = path.join(root, 'screening-sync-incomplete');
    await mkdir(folder);
    await writeFile(path.join(folder, 'before-sync.sqlite'), 'fixture '.repeat(1000));
    await writeFile(path.join(folder, 'before-sync.sqlite.gz'), 'existing');
    await assert.rejects(compactSyncBackup(folder), { code: 'EEXIST' });
    await assert.rejects(readFile(path.join(folder, 'recovery-manifest.json')), { code: 'ENOENT' });
    await pruneSyncBackups(root);
    assert.equal(await readFile(path.join(outside, 'keep.txt'), 'utf8'), 'outside');
    assert.equal(
      await readFile(path.join(folder, 'before-sync.sqlite'), 'utf8'),
      'fixture '.repeat(1000),
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
