import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import {
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  rename,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { acquireWorkerLock, QueueStore } from '../Application/queue-store.js';
import { projectLocation } from '../Application/projects.js';
import { formatSyncResult, syncScreeningRecords } from '../Tools/sync-screening-records.mjs';
import { loadProfile } from './fixtures.js';
import { validateProfile } from '../Application/profiles.js';
import { editableSettings } from '../Application/prompt-sections.js';

test('record sync rehearses without changes and additively merges both folders', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'covipanel-sync-test-'));
  try {
    const config = await loadProfile('demo', '1');
    const roots = [path.join(temporary, 'D'), path.join(temporary, 'G')];
    const databases = [];
    for (const [index, root] of roots.entries()) {
      const setups = path.join(root, 'Setups');
      const projects = path.join(root, 'Covidence Projects');
      const project = projectLocation(config.reviewUrl, projects);
      await mkdir(path.join(setups, 'State'), { recursive: true });
      await mkdir(project, { recursive: true });
      await writeFile(
        path.join(setups, 'package.json'),
        JSON.stringify({ name: 'covipanel-cli', version: index === 0 ? '1.3.0' : '1.2.0' }),
      );
      await writeFile(path.join(project, 'Project settings.json'), JSON.stringify(config));
      const database = path.join(setups, 'State', 'screening.sqlite');
      const store = new QueueStore(database);
      store.create(config, [String(index + 1)], 'recommend-only');
      store.close();
      databases.push(database);
    }
    await mkdir(path.join(roots[0], 'Code'), { recursive: true });
    await mkdir(path.join(roots[1], 'Code'), { recursive: true });
    await writeFile(path.join(roots[0], 'Code', 'portable.js'), 'new program');
    await writeFile(path.join(roots[1], 'Code', 'portable.js'), 'old program');
    await mkdir(path.join(roots[0], 'Setups', 'Settings'), { recursive: true });
    await writeFile(
      path.join(roots[0], 'Setups', 'Settings', '.env'),
      'SYNTHETIC_TEST_KEY=fixture',
    );
    await mkdir(path.join(roots[0], 'Setups', 'Browser Login'), { recursive: true });
    await writeFile(path.join(roots[0], 'Setups', 'Browser Login', 'session'), 'machine-local');
    for (const relative of ['docs/sync.md', 'examples/demo/README.md', '.gitignore']) {
      await mkdir(path.dirname(path.join(roots[0], relative)), { recursive: true });
      await writeFile(path.join(roots[0], relative), 'Generic portable fixture');
    }
    await mkdir(path.join(roots[0], '.git'), { recursive: true });
    await writeFile(path.join(roots[0], '.git/config'), 'Do not copy Git state');
    const count = (file) => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count;
      } finally {
        db.close();
      }
    };
    const before = await Promise.all(databases.map((file) => readFile(file)));
    for (const root of roots) {
      const release = await acquireWorkerLock(path.join(root, 'Setups', 'State'));
      try {
        await assert.rejects(syncScreeningRecords(...roots, { apply: true }), /worker is running/);
        assert.deepEqual(await Promise.all(databases.map((file) => readFile(file))), before);
      } finally {
        await release();
      }
    }
    const rehearsal = await syncScreeningRecords(...roots);
    assert.equal(rehearsal.applied, false);
    assert.deepEqual(databases.map(count), [1, 1]);
    assert.deepEqual(await Promise.all(databases.map((file) => readFile(file))), before);
    assert.equal(await readFile(path.join(roots[1], 'Code', 'portable.js'), 'utf8'), 'old program');
    const result = await syncScreeningRecords(...roots, { apply: true });
    assert.equal(result.applied, true);
    const display = formatSyncResult(result);
    assert.match(display, /SYNC COMPLETED SUCCESSFULLY/);
    const warningDisplay = formatSyncResult({
      ...result,
      backupWarning: 'Recovery verification failed; original retained.',
    });
    assert.match(warningDisplay, /SYNC COMPLETED WITH A BACKUP WARNING/);
    assert.doesNotMatch(warningDisplay, /SYNC COMPLETED SUCCESSFULLY/);
    assert.match(warningDisplay, /original retained/);
    assert.match(display, /screening\.sqlite/);
    assert.match(display, /Decision History\.xlsx/);
    assert.match(display, /Screening Log\.txt/);
    assert.doesNotMatch(display, /https?:\/\//);
    assert.doesNotMatch(display, /Before-sync backups: [A-Z]:\\/);
    assert.deepEqual(databases.map(count), [2, 2]);
    assert.equal(result.backups.length, 2);
    assert.equal(result.backupWarning, undefined);
    async function recovered(folder, original) {
      const manifest = JSON.parse(
        await readFile(path.join(folder, 'recovery-manifest.json'), 'utf8'),
      );
      const entry = manifest.files.find((file) => file.original === original);
      assert.ok(entry);
      const stored = await readFile(path.join(folder, entry.retained));
      return entry.retained.endsWith('.gz') ? gunzipSync(stored) : stored;
    }
    for (const [index, folder] of result.backups.entries()) {
      const restored = path.join(temporary, `recovered-${index}.sqlite`);
      await writeFile(restored, await recovered(folder, 'before-sync.sqlite'));
      assert.equal(count(restored), 1);
      assert.deepEqual(
        JSON.parse(
          await recovered(
            folder,
            path.join(
              'Settings',
              path.basename(projectLocation(config.reviewUrl)),
              'Project settings.json',
            ),
          ),
        ),
        config,
      );
      const manifest = JSON.parse(
        await readFile(path.join(folder, 'recovery-manifest.json'), 'utf8'),
      );
      assert.ok(!manifest.files.some((file) => file.original.endsWith('.covipanel.json')));
    }
    assert.equal(await readFile(path.join(roots[1], 'Code', 'portable.js'), 'utf8'), 'new program');
    assert.equal(
      (await recovered(result.backups[1], path.join('Files', 'Code', 'portable.js'))).toString(
        'utf8',
      ),
      'old program',
    );
    assert.equal(
      await readFile(path.join(roots[1], 'Setups', 'Settings', '.env'), 'utf8'),
      'SYNTHETIC_TEST_KEY=fixture',
    );
    await assert.rejects(readFile(path.join(roots[1], 'Setups', 'Browser Login', 'session')), {
      code: 'ENOENT',
    });
    for (const relative of ['docs/sync.md', 'examples/demo/README.md', '.gitignore'])
      assert.equal(
        await readFile(path.join(roots[1], relative), 'utf8'),
        'Generic portable fixture',
      );
    await assert.rejects(readFile(path.join(roots[1], '.git/config')), { code: 'ENOENT' });
    const settingsFile = (root) =>
      path.join(
        projectLocation(config.reviewUrl, path.join(root, 'Covidence Projects')),
        'Project settings.json',
      );
    await rename(path.dirname(settingsFile(roots[1])), path.join(temporary, 'saved-project'));
    const newProject = await syncScreeningRecords(...roots, { apply: true });
    assert.deepEqual(newProject.createdSettings, [config.reviewUrl]);
    assert.deepEqual(
      JSON.parse(await readFile(settingsFile(roots[1]), 'utf8')),
      JSON.parse(await readFile(settingsFile(roots[0]), 'utf8')),
    );
    assert.deepEqual(databases.map(count), [2, 2]);
    // Settings saved before the timestamp field existed use file modification time once.
    for (const [index, root] of roots.entries()) {
      await writeFile(
        settingsFile(root),
        JSON.stringify({ ...config, projectName: `Legacy ${index}` }),
      );
      const date = new Date(`2026-09-2${index + 1}T12:00:00.000Z`);
      await utimes(settingsFile(root), date, date);
    }
    const latest = await syncScreeningRecords(...roots, { apply: true });
    assert.equal(latest.backupWarning, undefined);
    for (const folder of result.backups)
      await assert.rejects(readFile(path.join(folder, 'recovery-manifest.json')), {
        code: 'ENOENT',
      });
    for (const folder of newProject.backups)
      await assert.rejects(readFile(path.join(folder, 'recovery-manifest.json')), {
        code: 'ENOENT',
      });
    for (const folder of latest.backups) {
      assert.ok((await recovered(folder, 'before-sync.sqlite')).length > 0);
      assert.ok((await readFile(path.join(folder, 'recovery-manifest.json'))).length > 0);
    }
    for (const root of roots) {
      const saved = JSON.parse(await readFile(settingsFile(root), 'utf8'));
      assert.equal(saved.projectName, 'Legacy 1');
      assert.equal(saved.settingsSavedAt, '2026-09-22T12:00:00.000Z');
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('sync shares the latest settings, preserves batch history and still rejects record conflicts', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'covipanel-sync-conflict-'));
  try {
    const config = await loadProfile('demo', '1');
    const roots = [path.join(temporary, 'D'), path.join(temporary, 'G')];
    const configs = [],
      jobs = [],
      databases = [],
      settingsFiles = [];
    for (const [index, root] of roots.entries()) {
      const setups = path.join(root, 'Setups');
      const project = projectLocation(config.reviewUrl, path.join(root, 'Covidence Projects'));
      await mkdir(path.join(setups, 'State'), { recursive: true });
      await mkdir(project, { recursive: true });
      await writeFile(
        path.join(setups, 'package.json'),
        JSON.stringify({ name: 'covipanel-cli', version: '1.3.0' }),
      );
      const current = await validateProfile(
        {
          ...config,
          projectName: `Different ${index}`,
          headless: index === 0,
          settingsSavedAt: `2026-09-2${6 - index}T12:00:00.000Z`,
          criteria: { ...config.criteria, inclusion: [`Criteria from device ${index}`] },
          openai: { ...config.openai, model: index === 0 ? 'gpt-6-luna' : 'gpt-5.6-luna' },
        },
        'demo',
        '1',
      );
      configs.push(current);
      const settingsFile = path.join(project, 'Project settings.json');
      settingsFiles.push(settingsFile);
      await writeFile(settingsFile, JSON.stringify(current));
      const database = path.join(setups, 'State', 'screening.sqlite');
      databases.push(database);
      const store = new QueueStore(database);
      jobs.push(store.create(current, [String(index + 1)], 'recommend-only'));
      store.close();
    }
    const beforeSettings = await Promise.all(settingsFiles.map((f) => readFile(f)));
    const beforeDatabases = await Promise.all(databases.map((f) => readFile(f)));
    const rehearsal = await syncScreeningRecords(...roots);
    assert.equal(rehearsal.applied, false);
    assert.deepEqual(await Promise.all(databases.map((f) => readFile(f))), beforeDatabases);
    assert.deepEqual(await Promise.all(settingsFiles.map((f) => readFile(f))), beforeSettings);
    const result = await syncScreeningRecords(...roots, { apply: true });
    assert.equal(result.applied, true);
    assert.match(formatSyncResult(result), /Most recently saved project settings synchronized/);
    for (const file of settingsFiles)
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), configs[0]);
    // The opposite copy can become newer; file-copy timestamps must not override save time.
    const latest = {
      ...editableSettings(configs[1]),
      projectName: 'Newest project name',
      promptSections: {
        inclusion: 'Latest inclusion',
        exclusion: 'Latest exclusion',
        responseFormat: 'Latest format',
      },
      settingsSavedAt: '2026-09-27T12:00:00.000Z',
      openai: { ...configs[1].openai, model: 'gpt-6-luna', maxOutputTokens: 4096 },
    };
    await writeFile(settingsFiles[1], JSON.stringify(latest));
    await utimes(settingsFiles[0], new Date('2030-01-01'), new Date('2030-01-01'));
    await syncScreeningRecords(...roots, { apply: true });
    for (const file of settingsFiles)
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), latest);
    const syncedSettings = await Promise.all(settingsFiles.map((f) => readFile(f)));
    await syncScreeningRecords(...roots, { apply: true });
    assert.deepEqual(await Promise.all(settingsFiles.map((f) => readFile(f))), syncedSettings);
    // Ambiguous timestamps require a deliberate save instead of silently choosing a drive.
    await writeFile(settingsFiles[1], JSON.stringify({ ...latest, projectName: 'Tie conflict' }));
    await assert.rejects(syncScreeningRecords(...roots, { apply: true }), /same save time/);
    await writeFile(settingsFiles[1], syncedSettings[1]);
    for (const database of databases) {
      const store = new QueueStore(database);
      try {
        assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count, 2);
        for (const [index, job] of jobs.entries())
          assert.deepEqual(store.settings(job.id), configs[index]);
      } finally {
        store.close();
      }
    }
    // A differing saved row must still abort during rehearsal, even with different current settings.
    const store = new QueueStore(databases[1]);
    store.db.prepare('UPDATE items SET state=? WHERE job_id=?').run('error', jobs[0].id);
    store.close();
    const beforeConflict = await Promise.all(databases.map((f) => readFile(f)));
    await assert.rejects(
      syncScreeningRecords(...roots, { apply: true }),
      /Existing items record differs/,
    );
    assert.deepEqual(await Promise.all(databases.map((f) => readFile(f))), beforeConflict);
    assert.deepEqual(await Promise.all(settingsFiles.map((f) => readFile(f))), syncedSettings);
    // Reconcile the synthetic row, then prove reset tombstones are still honored.
    await copyFile(databases[0], databases[1]);
    const resetStore = new QueueStore(databases[1]);
    resetStore.db.prepare('DELETE FROM items WHERE job_id=?').run(jobs[0].id);
    resetStore.db
      .prepare(
        'INSERT INTO project_events (event_id,review_url,kind,created_at,data) VALUES (?,?,?,?,?)',
      )
      .run(
        'reset-fixture',
        config.reviewUrl,
        'study_reset',
        new Date().toISOString(),
        JSON.stringify({ itemKeys: [[jobs[0].id, '1']] }),
      );
    resetStore.close();
    const beforeReset = await Promise.all(databases.map((f) => readFile(f)));
    await assert.rejects(syncScreeningRecords(...roots, { apply: true }), /verified study reset/);
    assert.deepEqual(await Promise.all(databases.map((f) => readFile(f))), beforeReset);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('sync rejects identical or nested roots before creating state or copying files', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'covipanel-sync-roots-'));
  try {
    const child = path.join(temporary, 'nested');
    await mkdir(child);
    await assert.rejects(syncScreeningRecords(temporary, temporary), /two different/);
    for (const roots of [
      [temporary, child],
      [child, temporary],
    ]) {
      await assert.rejects(syncScreeningRecords(...roots, { apply: true }), /neither may contain/);
      await assert.rejects(readFile(path.join(roots[0], 'Setups/State/worker.lock')), {
        code: 'ENOENT',
      });
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
