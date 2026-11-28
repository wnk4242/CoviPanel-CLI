import { requiresReview } from './states.js';
import { claimKey } from './records.js';

export function browserDisconnected(error) {
  const seen = new Set();
  for (let current = error; current && !seen.has(current); current = current.cause) {
    seen.add(current);
    if (
      /Target (?:page, context or browser|page|context|browser) has been closed|Page crashed|Browser (?:closed|disconnected)|browser has disconnected/i.test(
        String(current.message || current),
      )
    )
      return true;
  }
  return false;
}

// Leave failed preparation untouched for explicit review. This is not a finished
// decision, a retry authorization, or permission to bypass a vote checkpoint.
export function deferredPreparation(item, mode) {
  return (
    mode === 'review-all' &&
    requiresReview(item.state) &&
    ['extracting', 'api', 'recommended'].includes(item.data.stage) &&
    !item.data.batchApproval &&
    !item.data.voteRecord &&
    !item.data.voteRef &&
    !browserDisconnected(item.data.error)
  );
}

export function deferredStudyIds(db, reviewUrl) {
  const review = claimKey({ reviewUrl }, '1');
  return new Set(
    db
      .prepare(
        "SELECT i.study_id,i.state,i.data,j.mode,j.review_url FROM items i JOIN jobs j ON j.id=i.job_id WHERE i.state IN ('error','needs_review')",
      )
      .all()
      .filter(
        (row) =>
          claimKey({ reviewUrl: row.review_url }, '1') === review &&
          deferredPreparation({ ...row, data: JSON.parse(row.data) }, row.mode),
      )
      .map((row) => row.study_id),
  );
}
