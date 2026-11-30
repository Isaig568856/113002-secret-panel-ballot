'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Ballot, BallotError } = require('./ballot.cjs');

const directory = `${__dirname}/records`;

function records({ rolls, agenda, events = [] }) {
  return new Ballot({ records: { rolls, agenda, ballot_events: events } });
}

function baseQuestion(overrides = {}) {
  return {
    id: 'q1',
    committee: 'panel-1',
    topic: 'review-1',
    minimum_participation: 2,
    round: 1,
    opens_at: 30,
    ...overrides,
  };
}

function baseRolls() {
  return [
    { id: 'local-a', account: 'local-3', person: 'a3', committee: 'panel-1' },
    { id: 'guest-b', account: 'guest-7', person: 'b7', committee: 'panel-1' },
    { id: 'local-c', account: 'local-8', person: 'c8', committee: 'panel-1' },
  ];
}

function assertCode(fn, code) {
  assert.throws(fn, (error) => error instanceof BallotError && error.code === code);
}

test('合成名册把校内外两个账号合并到同一主体', () => {
  const ballot = Ballot.fromDirectory(directory);
  const a3 = ballot.secretaryView().members.find((member) => member.person === 'a3');
  assert.deepEqual(a3.accounts, ['guest-7', 'local-3']);
  assert.deepEqual(a3.sources, ['guest-b', 'local-a', 'same-late']);
  assert.equal(a3.corrections.length, 1);
  assert.equal(a3.corrections[0].at, 42);
});

test('投票期间只公布参与人数与缺票数，不公布选项统计', () => {
  const ballot = records({ rolls: baseRolls(), agenda: [baseQuestion({ opens_at: 0 })] });
  ballot.cast({ issue: 'q1', account: 'local-3', option: 'approve', at: 10 });
  const publicView = ballot.publicView('q1');
  assert.deepEqual(Object.keys(publicView).sort(), ['issue', 'participants', 'round', 'status']);
  assert.equal(publicView.participants, 1);

  const host = ballot.hostView('q1');
  assert.equal(host.participants, 1);
  assert.equal(host.votesNeeded, 1);
  assert.equal(host.required, 2);
  assert.equal(host.seatsAvailable, 3);
  for (const view of [publicView, host]) {
    const text = JSON.stringify(view);
    assert.ok(!text.includes('approve'));
    assert.ok(!text.includes('reject'));
  }
});

test('同一个人本轮只可投一次，重传只确认本人已投', () => {
  const ballot = records({ rolls: baseRolls(), agenda: [baseQuestion({ opens_at: 0 })] });
  const first = ballot.cast({ issue: 'q1', account: 'local-3', option: 'approve', at: 10 });
  assert.equal(first.status, 'accepted');

  const retry = ballot.cast({ issue: 'q1', account: 'local-3', option: 'reject', at: 12 });
  assert.equal(retry.status, 'already_voted');
  assert.equal(retry.receipt, first.receipt);

  const resubmission = ballot.resubmit({ issue: 'q1', account: 'local-3', option: 'reject', at: 13 });
  assert.equal(resubmission.status, 'voted');
  assert.equal(resubmission.receipt, first.receipt);

  assert.equal(ballot.ballots.length, 1);
  assert.equal(ballot.hostView('q1').participants, 1);
  assert.equal(ballot.publicView('q1').participants, 1);
});

test('合并后的两个账号仍只算一票', () => {
  const ballot = records({ rolls: baseRolls(), agenda: [baseQuestion({ opens_at: 0 })] });
  ballot.correctIdentity({ accounts: ['local-3', 'guest-7'], person: 'a3', at: 5 });
  ballot.cast({ issue: 'q1', account: 'local-3', option: 'approve', at: 10 });
  const second = ballot.cast({ issue: 'q1', account: 'guest-7', option: 'reject', at: 11 });
  assert.equal(second.status, 'already_voted');
  assert.equal(ballot.ballots.length, 1);
});

test('回避人员不能投票，主席只看到席位可用数与资格问题', () => {
  const ballot = records({
    rolls: baseRolls(),
    agenda: [baseQuestion({ opens_at: 30 })],
  });
  ballot.addRecusal({ person: 'c8', topic: 'review-1', at: 28 });
  assertCode(() => ballot.cast({ issue: 'q1', account: 'local-8', option: 'approve', at: 31 }), 'E_RECUSED');

  const host = ballot.hostView('q1');
  assert.equal(host.seatsTotal, 3);
  assert.equal(host.seatsAvailable, 2);
  const recusal = host.qualificationIssues.find((issue) => issue.type === 'recusal');
  assert.deepEqual(recusal, { type: 'recusal', person: 'c8', accounts: ['local-8'], action: 'excluded_from_vote' });
  assert.equal(JSON.stringify(host).includes('approve'), false);
});

test('参与门槛按已确认选票计算，争议身份不计入', () => {
  const ballot = Ballot.fromDirectory(directory);
  const before = ballot.hostView('issue-x');
  assert.equal(before.participants, 0);
  assert.equal(before.votesNeeded, 2);
  assert.equal(before.qualificationIssues[0].type, 'duplicate_identity');
  assert.equal(before.qualificationIssues[0].action, 'resubmission_required');

  const closed = ballot.closeRound('issue-x', { at: 44 });
  assert.equal(closed.status, 'published');
  assert.equal(closed.counted, 0);
  assert.equal(closed.thresholdMet, false);
  assert.equal(closed.outcome, 'quorum_not_met');

  const audit = ballot.audit('issue-x').rounds[0];
  assert.deepEqual(audit.disputed.map((item) => item.reason), ['duplicate_identity', 'duplicate_identity']);
  assert.deepEqual(audit.disputed.map((item) => item.account), ['local-3', 'guest-7']);
});

test('封票前确认合并时两张旧票暂不计，本人补投一张后生效，另一议题的有效票保留', () => {
  const ballot = Ballot.fromDirectory(directory);
  // issue-y 中 a3 只有一张票（local-3, 34），合并后仍然有效。
  assert.equal(ballot.hostView('issue-y').participants, 1);

  const resubmission = ballot.resubmit({ issue: 'issue-x', account: 'local-3', option: 'approve', at: 44 });
  assert.equal(resubmission.status, 'accepted');
  assert.deepEqual(ballot.hostView('issue-x').qualificationIssues, []);

  const member = ballot.memberStatus({ issue: 'issue-x', account: 'guest-7' });
  assert.equal(member.status, 'voted');
  assert.equal(member.receipt, resubmission.receipt);

  const closedX = ballot.closeRound('issue-x', { at: 45 });
  assert.equal(closedX.counted, 1);
  assert.equal(closedX.thresholdMet, false);

  const closedY = ballot.closeRound('issue-y', { at: 46 });
  assert.equal(closedY.counted, 1);
  assert.equal(closedY.outcome, 'quorum_not_met');
});

test('封票前补投后立即重传不会产生第二张票', () => {
  const ballot = Ballot.fromDirectory(directory);
  ballot.resubmit({ issue: 'issue-x', account: 'local-3', option: 'approve', at: 44 });
  const duplicate = ballot.cast({ issue: 'issue-x', account: 'guest-7', option: 'reject', at: 44 });
  assert.equal(duplicate.status, 'already_voted');
  const retry = ballot.resubmit({ issue: 'issue-x', account: 'guest-7', option: 'reject', at: 45 });
  assert.equal(retry.status, 'voted');
  assert.equal(ballot.hostView('issue-x').participants, 1);
  assert.equal(ballot.ballots.filter((item) => item.issue === 'issue-x' && item.at >= 44).length, 1);
});

test('两名委员达到门槛后按选项汇总形成结论', () => {
  const ballot = records({ rolls: baseRolls(), agenda: [baseQuestion({ opens_at: 0 })] });
  ballot.cast({ issue: 'q1', account: 'local-3', option: 'approve', at: 10 });
  ballot.cast({ issue: 'q1', account: 'local-8', option: 'approve', at: 11 });
  const closed = ballot.closeRound('q1', { at: 20 });
  assert.equal(closed.counted, 2);
  assert.equal(closed.thresholdMet, true);
  assert.equal(closed.outcome, 'adopted');
  assert.equal(closed.selected, 'approve');
  assert.deepEqual(closed.options, { approve: 2 });
  assert.equal(ballot.publicView('q1').selected, 'approve');
});

test('封票后影响结论的更正保留原版并转为待复议，重开使用修正名册且旧票不带入', () => {
  const ballot = records({
    rolls: baseRolls(),
    agenda: [baseQuestion()],
    events: [
      { id: 'e1', topic: 'review-1', round: 1, voter_ref: 'local-3', ballot_ref: 'box-1', at: 32, option: 'approve' },
      { id: 'e2', topic: 'review-1', round: 1, voter_ref: 'guest-7', ballot_ref: 'box-2', at: 33, option: 'approve' },
    ],
  });

  const closed = ballot.closeRound('q1', { at: 40 });
  assert.equal(closed.counted, 2);
  assert.equal(closed.outcome, 'adopted');

  const correction = ballot.correctIdentity({ accounts: ['local-3', 'guest-7'], person: 'a3', at: 43 });
  assert.deepEqual(correction.pendingRounds, [{ issue: 'q1', round: 1 }]);

  const pending = ballot.publicView('q1', 1);
  assert.equal(pending.status, 'pending_reconsideration');
  assert.equal(pending.pendingReconsideration, true);
  assert.deepEqual(pending.original, {
    issue: 'q1',
    round: 1,
    status: 'published',
    closedAt: 40,
    counted: 2,
    required: 2,
    thresholdMet: true,
    options: { approve: 2 },
    outcome: 'adopted',
    selected: 'approve',
  });
  assert.equal(JSON.stringify(pending).includes('local-3'), false);

  const host = ballot.hostView('q1', 1);
  assert.equal(host.pendingReconsideration, true);
  assert.equal(host.seatsTotal, 2);
  assert.equal(host.seatsAvailable, 2);

  const reopened = ballot.reopenRound('q1', { at: 45, reason: '封票后确认两个账号同属 a3，原结论需复议' });
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.round, 2);
  assert.equal(reopened.participants, 0);

  const oldRound = ballot.publicView('q1', 1);
  assert.equal(oldRound.status, 'reopened');
  assert.equal(oldRound.original.outcome, 'adopted');
  assert.equal(oldRound.reopenedRound, 2);

  assert.equal(ballot.hostView('q1', 2).participants, 0);
  ballot.cast({ issue: 'q1', round: 2, account: 'local-3', option: 'approve', at: 46 });
  ballot.cast({ issue: 'q1', round: 2, account: 'local-8', option: 'approve', at: 47 });
  const closedAgain = ballot.closeRound('q1', { round: 2, at: 50 });
  assert.equal(closedAgain.counted, 2);
  assert.equal(closedAgain.outcome, 'adopted');
});

test('更正期间不公开个人选择，主席可回查资格范围与重开原因', () => {
  const ballot = records({
    rolls: baseRolls(),
    agenda: [baseQuestion()],
    events: [
      { id: 'e1', topic: 'review-1', round: 1, voter_ref: 'local-3', ballot_ref: 'box-1', at: 32, option: 'approve' },
      { id: 'e2', topic: 'review-1', round: 1, voter_ref: 'guest-7', ballot_ref: 'box-2', at: 33, option: 'approve' },
    ],
  });
  ballot.closeRound('q1', { at: 40 });
  ballot.correctIdentity({ accounts: ['local-3', 'guest-7'], person: 'a3', at: 43 });

  const audit = ballot.audit('q1').rounds[0];
  assert.deepEqual(audit.eligibilityAtClose.persons, ['a3', 'b7', 'c8']);
  assert.equal(audit.eligibilityAtClose.seats, 3);
  assert.equal(audit.pendingReason, 'identity_correction');
  assert.deepEqual(audit.pendingCorrection.accounts, ['local-3', 'guest-7']);
  for (const disputed of audit.disputed) {
    assert.equal(Object.hasOwn(disputed, 'option'), false);
  }

  ballot.reopenRound('q1', { at: 45, reason: '主体更正' });
  const detail = ballot.audit('q1').rounds[0];
  assert.equal(detail.reopenReason, '主体更正');
  assert.equal(detail.reopenAt, 45);
  assert.equal(detail.reopenedRound, 2);

  const publicAudit = ballot.publicAudit('q1');
  assert.deepEqual(Object.keys(publicAudit.rounds[0]).sort(), [
    'pendingReconsideration', 'reopenedRound', 'result', 'round', 'status',
  ]);
  assert.equal(JSON.stringify(publicAudit).includes('a3'), false);
  assert.equal(JSON.stringify(publicAudit).includes('主体更正'), false);
});

test('封票后未改变结论的更正不触发重开', () => {
  const ballot = records({
    rolls: baseRolls(),
    agenda: [baseQuestion({ opens_at: 0, minimum_participation: 1 })],
  });
  ballot.cast({ issue: 'q1', account: 'local-3', option: 'approve', at: 10 });
  ballot.cast({ issue: 'q1', account: 'local-8', option: 'reject', at: 11 });
  ballot.closeRound('q1', { at: 20 });
  // local-3 与 guest-7 合并只影响未投票的 guest-7，不改变已计结论。
  const correction = ballot.correctIdentity({ accounts: ['local-3', 'guest-7'], person: 'a3', at: 25 });
  assert.deepEqual(correction.pendingRounds, []);
  assert.equal(ballot.publicView('q1').status, 'published');
});

test('封票后不能投票，未封票轮次不能补入已封轮次', () => {
  const ballot = records({ rolls: baseRolls(), agenda: [baseQuestion({ opens_at: 0 })] });
  ballot.closeRound('q1', { at: 20 });
  assertCode(() => ballot.cast({ issue: 'q1', account: 'local-3', option: 'approve', at: 21 }), 'E_ROUND_CLOSED');
  assertCode(() => ballot.closeRound('q1', { at: 22 }), 'E_ROUND_CLOSED');
  assertCode(() => ballot.reopenRound('q1', { at: 23, reason: 'x' }), 'E_NOT_PENDING');
});

test('无效账号与非本委员会账号不能投票', () => {
  const ballot = records({
    rolls: [...baseRolls(), { id: 'other', account: 'other-1', person: 'z9', committee: 'panel-2' }],
    agenda: [baseQuestion({ opens_at: 0 })],
  });
  assertCode(() => ballot.cast({ issue: 'q1', account: 'nobody', at: 1 }), 'E_UNKNOWN_ACCOUNT');
  assertCode(() => ballot.cast({ issue: 'q1', account: 'other-1', at: 1 }), 'E_NOT_ELIGIBLE');
});

test('未到开放时间不能投票', () => {
  const ballot = records({ rolls: baseRolls(), agenda: [baseQuestion({ opens_at: 30 })] });
  assertCode(() => ballot.cast({ issue: 'q1', account: 'local-3', at: 29 }), 'E_OUTSIDE_WINDOW');
});
