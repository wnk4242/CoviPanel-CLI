import { isDeepStrictEqual } from 'node:util';
import { claimKey } from './records.js';
import { hash, studyHash } from './profiles.js';
import { reviewDecision } from './review-decisions.js';

// Only coordinated sync opts into this narrow exception to additive restore.
// A save must extend the other copy's audit history, not merely have a later clock.
export function savedItemResolver(db, archive) {
  const names = ['jobs', 'items', 'events', 'recommendations', 'votes', 'vote_claims'];
  const local = Object.fromEntries(
    names.map((name) => [name, db.prepare(`SELECT * FROM ${name}`).all()]),
  );
  const remote = archive.tables;
  const sameRow = (a, b) => a && b && isDeepStrictEqual({ ...a }, { ...b });
  const protectedItem = (item) => {
    const data = JSON.parse(item.data);
    return (
      item.state === 'completed' ||
      data.batchApproval ||
      data.voteRecord ||
      data.voteRef ||
      data.stage === 'voting'
    );
  };
  const eventKey = ({ job_id, study_id, state, data, created_at }) =>
    JSON.stringify([job_id, study_id, state, data, created_at]);

  return (existing, incoming) => {
    let saved, older, savedTables, olderTables;
    if (existing.state === 'saved' && incoming.state === 'recommended') {
      [saved, older, savedTables, olderTables] = [existing, incoming, local, remote];
    } else if (incoming.state === 'saved' && existing.state === 'recommended') {
      [saved, older, savedTables, olderTables] = [incoming, existing, remote, local];
    } else return null;
    const current = JSON.parse(saved.data),
      previous = JSON.parse(older.data);
    const { batchReview: draft, savedWithoutSubmission: seal, ...base } = current;
    const { batchReview: oldDraft, ...oldBase } = previous;
    if (
      saved.job_id !== older.job_id ||
      saved.study_id !== older.study_id ||
      saved.ordinal !== older.ordinal ||
      !isDeepStrictEqual(base, oldBase) ||
      !draft ||
      !seal?.id ||
      !Number.isFinite(Date.parse(seal.savedAt)) ||
      seal.reviewHash !== hash(draft) ||
      !Number.isFinite(Date.parse(older.updated_at)) ||
      !(Date.parse(saved.updated_at) >= Date.parse(seal.savedAt)) ||
      !(Date.parse(seal.savedAt) >= Date.parse(older.updated_at))
    )
      return null;

    const job = savedTables.jobs.find((row) => row.id === saved.job_id);
    const otherJob = olderTables.jobs.find((row) => row.id === saved.job_id);
    if (!job || job.mode !== 'review-all' || !sameRow(job, otherJob)) return null;
    const key = claimKey({ reviewUrl: job.review_url }, saved.study_id);
    // Include other batches/settings for this study on either copy. Never erase
    // an approval, attempt, claim or uncertain submission by choosing saved-only.
    for (const tables of [local, remote]) {
      const jobs = new Map(tables.jobs.map((row) => [row.id, row]));
      if (
        tables.vote_claims.some((row) => row.claim_key === key) ||
        tables.votes.some((row) => claimKey(JSON.parse(row.record)) === key) ||
        tables.items.some(
          (row) =>
            claimKey({ reviewUrl: jobs.get(row.job_id).review_url }, row.study_id) === key &&
            protectedItem(row),
        )
      )
        return null;
    }

    const response = savedTables.recommendations.find((row) => row.run_id === draft.runId);
    const oldResponse = olderTables.recommendations.find((row) => row.run_id === draft.runId);
    if (
      !response ||
      !sameRow(response, oldResponse) ||
      response.status !== 'recommended' ||
      response.review_url !== job.review_url ||
      response.config_hash !== job.config_hash ||
      response.study_id !== saved.study_id ||
      current.recommendationRef !== `recommendation:${draft.runId}`
    )
      return null;
    const recommendation = {
      record: JSON.parse(response.record),
      parsed: JSON.parse(response.parsed || '{}'),
      study: JSON.parse(response.study || 'null'),
    };
    const record = recommendation.record;
    if (
      !recommendation.study ||
      record.runId !== draft.runId ||
      record.studyHash !== studyHash(recommendation.study) ||
      record.studyId !== saved.study_id ||
      record.reviewUrl !== job.review_url ||
      record.configHash !== job.config_hash
    )
      return null;
    // Validates decision/rationale and their binding to the immutable response.
    reviewDecision(recommendation, draft);
    if (oldDraft) reviewDecision(recommendation, oldDraft);

    const forItem = (row) => row.job_id === saved.job_id && row.study_id === saved.study_id;
    const savedEvents = savedTables.events.filter(forItem);
    const oldEvents = olderTables.events.filter(forItem);
    const history = new Set(savedEvents.map(eventKey));
    if (!oldEvents.length || !oldEvents.every((event) => history.has(eventKey(event)))) return null;
    const matches = (event, item, review, savedSeal) => {
      const data = JSON.parse(event.data);
      return (
        event.state === item.state &&
        event.created_at === item.updated_at &&
        data.recommendationRef === current.recommendationRef &&
        isDeepStrictEqual(data.batchReview, review) &&
        isDeepStrictEqual(data.savedWithoutSubmission, savedSeal) &&
        !data.batchApproval &&
        !data.voteRef
      );
    };
    if (
      !oldEvents.some((event) => matches(event, older, oldDraft, undefined)) ||
      !savedEvents.some((event) => matches(event, saved, draft, seal))
    )
      return null;
    return saved;
  };
}
