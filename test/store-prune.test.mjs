import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pruneStoreHistory } from '../src/store.mjs';

function makeJob(id, finishedAt, { status = 'completed', eventCount = 12, answerLen = 3000 } = {}) {
  return {
    id,
    status,
    createdAt: finishedAt - 1000,
    finishedAt,
    answer: 'x'.repeat(answerLen),
    events: Array.from({ length: eventCount }, (_, idx) => ({
      seq: idx + 1,
      status: idx === eventCount - 1 ? status : 'running',
      summary: `evt-${idx + 1}`,
      at: finishedAt - (eventCount - idx) * 10,
    })),
  };
}

test('pruneStoreHistory keeps newest 40 terminal jobs lossless, compacts older jobs, caps at 160, and protects active/session-linked jobs', () => {
  const jobs = [];
  for (let i = 1; i <= 170; i++) {
    jobs.push(makeJob(`job-${i}`, 1_000_000 + i * 1000));
  }
  const runningJob = makeJob('job-running', 500_000, { status: 'running', eventCount: 25, answerLen: 5000 });
  jobs.push(runningJob);

  const data = {
    schema: 1,
    projects: [],
    sessions: [{ id: 'sess-old', lastJobId: 'job-1' }],
    jobs,
    disabled: [],
    defaults: {},
  };

  const mutated = pruneStoreHistory(data);
  assert.equal(mutated, true);

  const byId = new Map(data.jobs.map(j => [j.id, j]));

  // Active non-terminal job stays completely untouched
  assert.equal(byId.get('job-running').events.length, 25);
  assert.equal(byId.get('job-running').answer.length, 5000);

  // Newest 40 terminal jobs (job-131..job-170) remain lossless
  assert.equal(byId.get('job-170').events.length, 12);
  assert.equal(byId.get('job-170').answer.length, 3000);
  assert.equal(byId.get('job-131').events.length, 12);
  assert.equal(byId.get('job-131').answer.length, 3000);

  // Older retained terminal job (job-50) is archived: 2 events + capped answer
  const archived = byId.get('job-50');
  assert.ok(archived);
  assert.equal(archived.events.length, 2);
  assert.equal(archived.events[0].summary, 'evt-1');
  assert.equal(archived.events[1].summary, 'evt-12');
  assert.equal(archived.eventsArchived, true);
  assert.equal(archived.answerArchived, true);
  assert.ok(archived.answer.length < 1300);

  // Beyond maxRetained (160): job-1 is protected by session.lastJobId, job-2..job-10 dropped
  assert.ok(byId.has('job-1'));
  assert.equal(byId.has('job-2'), false);
  assert.equal(byId.has('job-10'), false);
  assert.ok(byId.has('job-11'));
});
