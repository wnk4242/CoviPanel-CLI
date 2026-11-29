import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { QueueStore } from '../Application/queue-store.js';
import { loadProfile, decisionResponse } from './fixtures.js';
import { runQueue } from '../Application/queue-runner.js';
import { queueOperations } from '../Application/queue-operations.js';
import { projectLocation, pendingScreenings } from '../Application/projects.js';
import {
  readApprovalBatch,
  saveBatchEdit,
  saveBatchWithoutSubmitting,
  confirmBatch,
  cancelBatch,
} from '../Application/batch-approval.js';
import { backupProject, restoreProjectBackup } from '../Application/project-backups.js';
import { syncScreeningRecords } from '../Tools/sync-screening-records.mjs';
import { claimKey } from '../Application/records.js';
import { spreadsheetLibrary } from '../Application/dependencies.js';
import { editableSettings } from '../Application/prompt-sections.js';
import { validateProfile } from '../Application/profiles.js';

async function fixture() {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'covipanel-sync-saved-'));
  const roots = ['working', 'backup'].map((name) => path.join(folder, name));
  const databases = roots.map((root) => path.join(root, 'Setups/State/screening.sqlite'));
  const config = await validateProfile(
    {
      ...editableSettings(await loadProfile('demo', '1')),
      promptSections: {
        inclusion: 'Synthetic eligibility.',
        exclusion: '',
        responseFormat: 'A short rationale.',
      },
    },
    'demo',
    '1',
  );
  for (const [index, root] of roots.entries()) {
    const project = projectLocation(config.reviewUrl, path.join(root, 'Covidence Projects'));
    await mkdir(project, { recursive: true });
    await mkdir(path.join(root, 'Setups'), { recursive: true });
    await writeFile(
      path.join(root, 'Setups/package.json'),
      JSON.stringify({ name: 'covipanel-cli', version: '1.3.0' }),
    );
    await writeFile(path.join(project, 'Project settings.json'), JSON.stringify(config));
    new QueueStore(databases[index]).close();
  }
  const store = new QueueStore(databases[0]);
  const job = store.create(config, ['1', '2', '3'], 'review-all');
  let calls = 0;
  const operations = queueOperations({
    config,
    databasePath: databases[0],
    client: {
      responses: {
        create: async () => {
          calls++;
          return decisionResponse('Exclude', 'Original synthetic rationale.');
        },
      },
    },
  });
  operations.extract = async (id) => ({
    ready: true,
    studyId: id,
    title: `Study ${id}`,
    abstract: 'Synthetic abstract.',
    author: '',
    year: '',
  });
  operations.vote = () => assert.fail('No sync may submit a vote');
  await runQueue({ store, job, config, operations, log: () => {} });
  assert.deepEqual(store.counts(job.id), { recommended: 3 });
  store.close();
  await syncScreeningRecords(...roots, { apply: true });
  const snapshot = (index) => readApprovalBatch(databases[index], [job.id]);
  const edit = (index, rationale) =>
    saveBatchEdit(databases[index], snapshot(index).entries[0], { decision: 'Maybe', rationale });
  const save = (index) =>
    saveBatchWithoutSubmitting(databases[index], [job.id], snapshot(index).fingerprint, config);
  const mutate = (index, fn) => {
    const current = new QueueStore(databases[index]);
    try {
      return fn(current);
    } finally {
      current.close();
    }
  };
  return {
    folder,
    roots,
    databases,
    config,
    job,
    snapshot,
    edit,
    save,
    mutate,
    calls: () => calls,
  };
}

test('sync reconciles audited saves in either direction, keeps original responses and exports saved-only once', async () => {
  for (const savedSide of [0, 1]) {
    const f = await fixture();
    try {
      const originals = f.mutate(0, (s) => ({
        responses: s.db.prepare('SELECT * FROM recommendations').all(),
        payloads: s.db.prepare('SELECT * FROM recommendation_payloads').all(),
      }));
      // Multiple edits followed by a save retain every intermediate audit event.
      f.edit(savedSide, 'Earlier shared draft.');
      const draftCopy = await backupProject(f.config.reviewUrl, {
        databaseFile: f.databases[savedSide],
        root: path.join(f.roots[savedSide], 'Covidence Projects'),
        destination: path.join(f.folder, 'draft.json'),
      });
      // Plain restore must remain strict even for review edits.
      await assert.rejects(
        restoreProjectBackup(draftCopy.file, {
          databaseFile: f.databases[1 - savedSide],
          root: path.join(f.roots[1 - savedSide], 'Covidence Projects'),
          keepExistingSettings: true,
        }),
        /Existing items record differs/,
      );
      f.edit(savedSide, 'Final human wording.');
      f.save(savedSide);
      const savedCopy = await backupProject(f.config.reviewUrl, {
        databaseFile: f.databases[savedSide],
        root: path.join(f.roots[savedSide], 'Covidence Projects'),
        destination: path.join(f.folder, 'saved.json'),
      });
      await assert.rejects(
        restoreProjectBackup(savedCopy.file, {
          databaseFile: f.databases[1 - savedSide],
          root: path.join(f.roots[1 - savedSide], 'Covidence Projects'),
          keepExistingSettings: true,
        }),
        /Existing items record differs/,
      );
      const before = await Promise.all(f.databases.map((file) => readFile(file)));
      await syncScreeningRecords(...f.roots);
      assert.deepEqual(await Promise.all(f.databases.map((file) => readFile(file))), before);
      const expected = f.mutate(savedSide, (s) =>
        s.db.prepare('SELECT * FROM items ORDER BY ordinal').all(),
      );
      const result = await syncScreeningRecords(...f.roots, { apply: true });
      assert.equal(result.backupWarning, undefined);
      for (const index of [0, 1]) {
        f.mutate(index, (s) => {
          assert.deepEqual(s.db.prepare('SELECT * FROM items ORDER BY ordinal').all(), expected);
          assert.deepEqual(
            s.db.prepare('SELECT * FROM recommendations').all(),
            originals.responses,
          );
          assert.deepEqual(
            s.db.prepare('SELECT * FROM recommendation_payloads').all(),
            originals.payloads,
          );
          assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM votes').get().n, 0);
          assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM vote_claims').get().n, 0);
          assert.deepEqual(pendingScreenings(s, f.config), []);
          assert.throws(
            () => s.create({ ...f.config, configHash: 'different-settings' }, ['1'], 'review-all'),
            /saved without submission/,
          );
        });
        const { Workbook } = await spreadsheetLibrary(),
          workbook = new Workbook();
        await workbook.xlsx.readFile(
          path.join(
            projectLocation(f.config.reviewUrl, path.join(f.roots[index], 'Covidence Projects')),
            'Decision History.xlsx',
          ),
        );
        const sheet = workbook.getWorksheet('Saved-only');
        assert.equal(sheet.rowCount, 4);
        assert.equal(sheet.getCell('C2').value, 'Maybe');
        assert.match(String(sheet.getCell('D2').value), /Final human wording/);
      }
      const eventsBefore = f.mutate(
        0,
        (s) => s.db.prepare('SELECT COUNT(*) AS n FROM events').get().n,
      );
      await syncScreeningRecords(...f.roots, { apply: true });
      assert.equal(
        f.mutate(0, (s) => s.db.prepare('SELECT COUNT(*) AS n FROM events').get().n),
        eventsBefore,
      );
      assert.equal(f.calls(), 3);
    } finally {
      await rm(f.folder, { recursive: true, force: true });
    }
  }
});

test('sync rejects divergent edits, seals, sources, missing audit and all vote evidence before live changes', async () => {
  for (const failure of [
    'edit',
    'two-saves',
    'source',
    'payload',
    'audit',
    'seal',
    'approval',
    'other-batch-approval',
    'claim',
    'vote',
    'uncertain',
    'cancel',
  ]) {
    const f = await fixture();
    try {
      f.edit(0, 'Working edit.');
      f.save(0);
      if (failure === 'edit') f.edit(1, 'Competing backup edit.');
      if (failure === 'two-saves') f.save(1);
      if (failure === 'approval')
        confirmBatch(f.databases[1], [f.job.id], f.snapshot(1).fingerprint, f.config);
      if (failure === 'cancel') cancelBatch(f.databases[1], [f.job.id], f.snapshot(1).fingerprint);
      f.mutate(failure === 'audit' || failure === 'seal' ? 0 : 1, (s) => {
        if (failure === 'source') s.db.prepare("UPDATE recommendations SET parsed='{}'").run();
        if (failure === 'payload')
          s.db.prepare("UPDATE recommendation_payloads SET response='changed payload'").run();
        if (failure === 'audit') s.db.prepare("DELETE FROM events WHERE state='saved'").run();
        if (failure === 'seal')
          s.db
            .prepare(
              "UPDATE items SET data=json_set(data,'$.savedWithoutSubmission.reviewHash','invalid')",
            )
            .run();
        if (failure === 'claim')
          s.db
            .prepare('INSERT INTO vote_claims VALUES (?,?)')
            .run(claimKey(f.config, '1'), 'attempt');
        if (failure === 'vote')
          s.db
            .prepare('INSERT INTO votes VALUES (?,?)')
            .run(
              'attempt',
              JSON.stringify({ reviewUrl: f.config.reviewUrl, studyId: '1', status: 'uncertain' }),
            );
        if (failure === 'uncertain')
          s.db
            .prepare(
              "UPDATE items SET data=json_set(data,'$.voteRef','vote:attempt'),state='needs_review' WHERE study_id='1'",
            )
            .run();
        if (failure === 'other-batch-approval') {
          const other = s.create(
            { ...f.config, configHash: 'other-settings' },
            ['1'],
            'review-all',
          );
          s.db
            .prepare(
              "UPDATE items SET data=json_set(data,'$.batchApproval.id','confirmed') WHERE job_id=?",
            )
            .run(other.id);
        }
      });
      const before = await Promise.all(f.databases.map((file) => readFile(file)));
      await assert.rejects(
        syncScreeningRecords(...f.roots, { apply: true }),
        /Existing .* record differs|cancelled batch/,
        failure,
      );
      assert.deepEqual(
        await Promise.all(f.databases.map((file) => readFile(file))),
        before,
        failure,
      );
    } finally {
      await rm(f.folder, { recursive: true, force: true });
    }
  }
});
