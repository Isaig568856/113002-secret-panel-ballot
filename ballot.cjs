'use strict';

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

class BallotError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BallotError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new BallotError(code, message);
}

function requireString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    fail('E_INVALID', `${label} 必须是非空字符串`);
  }
  return value;
}

function requireInteger(value, label, minimum = 0) {
  if (!Number.isInteger(value) || value < minimum) {
    fail('E_INVALID', `${label} 必须是不小于 ${minimum} 的整数`);
  }
  return value;
}

function unique(values) {
  return [...new Set(values)];
}

function normalizeQuestion(raw) {
  if (raw === null || typeof raw !== 'object') fail('E_INVALID', '议题必须是对象');
  const id = requireString(raw.id, '议题编号');
  const committee = requireString(raw.committee, '议题委员会');
  const topic = requireString(raw.topic, '议题主题');
  const minimumParticipation = requireInteger(
    raw.minimum_participation ?? raw.minimumParticipation,
    `${id} 的参与门槛`,
    1,
  );
  const opensAt = requireInteger(raw.opens_at ?? raw.opensAt, `${id} 的开放时间`);
  const round = requireInteger(raw.round ?? 1, `${id} 的轮次`, 1);
  return { id, committee, topic, minimumParticipation, opensAt, round };
}

function normalizeRecusal(raw) {
  if (raw === null || typeof raw !== 'object') fail('E_INVALID', '回避记录必须是对象');
  const person = requireString(raw.person, '回避人员');
  const from = requireInteger(raw.at ?? raw.from ?? 0, `${person} 的回避起始时间`);
  const until = raw.until === undefined ? undefined : requireInteger(raw.until, `${person} 的回避结束时间`);
  if (until !== undefined && until <= from) fail('E_INVALID', '回避结束时间必须晚于开始时间');
  return {
    person,
    issue: raw.issue === undefined ? undefined : requireString(raw.issue, '回避议题编号'),
    topic: raw.topic === undefined ? undefined : requireString(raw.topic, '回避议题主题'),
    from,
    until,
  };
}

function recusalMatches(recusal, question) {
  if (recusal.issue !== undefined && recusal.issue !== question.id) return false;
  if (recusal.topic !== undefined && recusal.topic !== question.topic) return false;
  return true;
}

function recusalActive(recusal, at) {
  return recusal.from <= at && (recusal.until === undefined || at < recusal.until);
}

function publicSummary(conclusion) {
  if (conclusion === null) return null;
  const summary = {
    counted: conclusion.counted,
    required: conclusion.required,
    thresholdMet: conclusion.thresholdMet,
    options: { ...conclusion.options },
    outcome: conclusion.outcome,
  };
  if (conclusion.selected !== undefined) summary.selected = conclusion.selected;
  return summary;
}

// 判断封票后更正是否影响结论时使用同一份可比较的摘要；席位本身不是结论。
function orginalSummary(score) {
  return {
    counted: score.counted,
    required: score.required,
    thresholdMet: score.thresholdMet,
    options: score.options,
    outcome: score.outcome,
    selected: score.selected,
    participants: score.participants,
  };
}

function latestBallot(ballots) {
  return [...ballots].sort((left, right) => left.at - right.at || left.id.localeCompare(right.id)).at(-1);
}

function distinctAccountsOf(ballots) {
  return unique(ballots.map((ballot) => ballot.account));
}

class Ballot {
  constructor(options = {}) {
    this.questions = new Map();
    this.rolls = [];
    this.corrections = [];
    this.recusals = [];
    this.rounds = new Map();
    this.ballots = [];
    this.events = [];
    this.now = options.now ?? 0;
    this.receiptSalt = options.receiptSalt ?? 'synthetic-local-ballot';
    this._sequence = 0;
    this._accountCache = new Map();
    if (options.records !== undefined) this._loadRecords(options.records);
    if (options.now !== undefined) this.now = options.now;
  }

  static fromDirectory(directory = join(__dirname, 'records'), options = {}) {
    const records = {};
    for (const name of ['rolls', 'agenda', 'ballot_events']) {
      const rows = JSON.parse(readFileSync(join(directory, `${name}.json`), 'utf8'));
      if (!Array.isArray(rows)) fail('E_INVALID', `${name}.json 应包含记录数组`);
      records[name] = rows;
    }
    return new Ballot({ ...options, records });
  }

  // ── 载入合成资料 ────────────────────────────────────────────────────────────

  _loadRecords(records) {
    const agenda = records.agenda ?? records.questions ?? [];
    const rolls = records.rolls ?? [];
    const events = records.ballot_events ?? records.events ?? [];
    if (!Array.isArray(agenda) || !Array.isArray(rolls) || !Array.isArray(events)) {
      fail('E_INVALID', '合成资料应为记录数组');
    }

    for (const row of rolls) {
      const accounts = row.accounts ?? (row.account === undefined ? [] : [row.account]);
      if (!Array.isArray(accounts) || accounts.length === 0) fail('E_INVALID', '名册记录缺少账号');
      this._addRoll({ ...row, accounts });
    }

    // 多账号且带确认时间的名册记录就是主体合并证据。
    for (const roll of this.rolls) {
      if (roll.isCorrection) {
        this._addCorrection({
          id: `correction:${roll.id}`,
          rollId: roll.id,
          person: roll.person,
          accounts: roll.accounts,
          at: roll.confirmedAt,
        });
      }
    }

    for (const row of agenda) {
      if (row !== null && typeof row === 'object' && row.person !== undefined && row.minimum_participation === undefined) {
        this.addRecusal(row);
      } else {
        this.addQuestion(row);
      }
    }

    for (const question of this.questions.values()) {
      const key = this._roundKey(question.id, question.round);
      if (!this.rounds.has(key)) {
        this.rounds.set(key, this._newRound(question, question.round, question.opensAt));
      }
    }

    const sorted = [...events].sort((left, right) => {
      const delta = (left.at ?? 0) - (right.at ?? 0);
      return delta !== 0 ? delta : String(left.id).localeCompare(String(right.id));
    });
    for (const event of sorted) this._recordHistoricalBallot(event);

    this.now = Math.max(
      this.now,
      ...[...this.questions.values()].map((question) => question.opensAt),
      ...this.corrections.map((correction) => correction.at),
      ...this.ballots.map((ballot) => ballot.at),
    );
  }

  _addRoll(raw) {
    const id = requireString(raw.id, '名册编号');
    const person = requireString(raw.person, '委员主体');
    const accounts = unique([
      ...(raw.account === undefined ? [] : [raw.account]),
      ...(raw.accounts ?? []),
    ].map((account) => requireString(account, '账号')));
    if (accounts.length === 0) fail('E_INVALID', `${id} 缺少账号`);
    if (this.rolls.some((roll) => roll.id === id)) fail('E_INVALID', `名册编号重复：${id}`);
    const confirmedAt = raw.confirmed_at ?? raw.confirmedAt;
    this.rolls.push({
      id,
      person,
      accounts,
      committee: raw.committee ?? null,
      confirmedAt,
      // 多账号且注明确认时间的记录是主体合并证据，不单独代表一个席位。
      isCorrection: raw.account === undefined && accounts.length > 1 && confirmedAt !== undefined,
      raw,
    });
  }

  addQuestion(raw) {
    const question = normalizeQuestion(raw);
    if (this.questions.has(question.id)) fail('E_INVALID', `议题编号重复：${question.id}`);
    this.questions.set(question.id, question);
    return question;
  }

  addRecusal(raw) {
    const recusal = normalizeRecusal(raw);
    this.recusals.push(recusal);
    return recusal;
  }

  _addCorrection(correction) {
    const normalized = {
      id: requireString(correction.id, '更正编号'),
      rollId: correction.rollId ?? null,
      person: requireString(correction.person, '更正主体'),
      accounts: unique(correction.accounts.map((account) => requireString(account, '更正账号'))),
      at: requireInteger(correction.at, '更正确认时间'),
    };
    const existing = this.corrections.find((item) => item.id === normalized.id);
    if (existing === undefined) {
      this.corrections.push(normalized);
      this.corrections.sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
    } else {
      existing.person = normalized.person;
      existing.accounts = normalized.accounts;
      existing.at = normalized.at;
    }
    this.now = Math.max(this.now, normalized.at);
    this._accountCache.clear();
    return normalized;
  }

  // ── 主体与资格 ──────────────────────────────────────────────────────────────

  _roundKey(issue, round) {
    return `${issue}:${round}`;
  }

  _newRound(question, round, opensAt) {
    return {
      key: this._roundKey(question.id, round),
      issue: question.id,
      question,
      round,
      status: 'open',
      opensAt,
      closesAt: null,
      closedAt: null,
      conclusion: null,
      score: null,
      pending: false,
      pendingReason: null,
      pendingCorrection: null,
      reopenReason: null,
      reopenAt: null,
      reopenedRound: null,
      snapshot: null,
    };
  }

  _question(issue) {
    const question = this.questions.get(issue);
    if (question === undefined) fail('E_UNKNOWN_ISSUE', `没有议题 ${issue}`);
    return question;
  }

  _round(issue, round) {
    const question = this._question(issue);
    const resolvedRound = round ?? this._latestRoundNumber(issue) ?? question.round;
    const key = this._roundKey(issue, resolvedRound);
    const record = this.rounds.get(key);
    if (record === undefined) fail('E_UNKNOWN_ROUND', `没有议题 ${issue} 的第 ${resolvedRound} 轮`);
    return record;
  }

  _latestRoundNumber(issue) {
    let latest;
    for (const round of this.rounds.values()) {
      if (round.issue === issue && (latest === undefined || round.round > latest)) latest = round.round;
    }
    return latest;
  }

  _resolveIdentity(account, at = this.now, { strict = true, merge = false } = {}) {
    const cacheKey = `${account}|${at}|${strict}|${merge}`;
    if (this._accountCache.has(cacheKey)) return this._accountCache.get(cacheKey);

    const direct = this.rolls.filter((roll) => roll.accounts.includes(account));
    if (direct.length === 0) {
      if (strict) fail('E_UNKNOWN_ACCOUNT', `名册中没有账号 ${account}`);
      return null;
    }

    const accounts = new Set([account]);
    const linkedRolls = new Set(direct.filter((roll) => !roll.isCorrection));
    const seedRolls = [...linkedRolls];
    // 合并主体只依据已在当下生效的更正；未确认前两条名册不能互认。
    const corrections = merge ? this.corrections.filter((correction) => correction.at <= at) : [];
    let changed = true;
    while (changed) {
      changed = false;
      for (const roll of this.rolls) {
        if (roll.isCorrection) continue;
        if (roll.accounts.some((item) => accounts.has(item))) {
          linkedRolls.add(roll);
          for (const item of roll.accounts) {
            if (!accounts.has(item)) {
              accounts.add(item);
              changed = true;
            }
          }
        }
      }
      for (const correction of corrections) {
        if (correction.accounts.some((item) => accounts.has(item))) {
          for (const item of correction.accounts) {
            if (!accounts.has(item)) {
              accounts.add(item);
              changed = true;
            }
          }
        }
      }
    }

    const mergeRolls = new Set();
    for (const correction of corrections) {
      for (const roll of this.rolls) {
        if (!roll.isCorrection && roll.accounts.some((item) => correction.accounts.includes(item))) mergeRolls.add(roll);
      }
    }

    const applicable = corrections
      .filter((correction) => correction.accounts.some((item) => accounts.has(item)))
      .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));

    let person;
    if (applicable.length > 0) {
      const latestAt = applicable[applicable.length - 1].at;
      const latestPeople = unique(applicable
        .filter((correction) => correction.at === latestAt)
        .map((correction) => correction.person));
      if (latestPeople.length !== 1) {
        if (strict) fail('E_AMBIGUOUS_IDENTITY', `账号 ${account} 的主体更正互相冲突`);
        return null;
      }
      person = latestPeople[0];
    } else {
      const rollPeople = unique(seedRolls.map((roll) => roll.person));
      if (rollPeople.length === 0) {
        // 账号只出现在合并证据里，按证据记录的主体认定。
        person = unique(direct.map((roll) => roll.person))[0];
        if (person === undefined) {
          if (strict) fail('E_AMBIGUOUS_IDENTITY', `账号 ${account} 没有可用主体`);
          return null;
        }
      } else if (rollPeople.length !== 1) {
        if (strict) fail('E_AMBIGUOUS_IDENTITY', `账号 ${account} 对应多个未经确认的主体`);
        return null;
      } else {
        person = rollPeople[0];
      }
    }

    const committees = unique([...linkedRolls, ...mergeRolls]
      .map((roll) => roll.committee)
      .filter((committee) => committee !== null && committee !== undefined));
    const result = {
      person,
      accounts: [...accounts].sort(),
      committees,
      rolls: unique([...linkedRolls, ...mergeRolls].map((roll) => roll.id)).sort(),
    };
    this._accountCache.set(cacheKey, result);
    return result;
  }

  _eligiblePeople(question, at = this.now) {
    const people = new Map();
    for (const roll of this.rolls) {
      if (roll.committee !== question.committee) continue;
      for (const account of roll.accounts) {
        const identity = this._resolveIdentity(account, at, { strict: false, merge: true });
        if (identity === null) continue;
        if (!identity.committees.includes(question.committee)) continue;
        if (!people.has(identity.person)) {
          people.set(identity.person, { person: identity.person, accounts: new Set(), rolls: new Set() });
        }
        const entry = people.get(identity.person);
        for (const item of identity.accounts) entry.accounts.add(item);
        for (const item of identity.rolls) entry.rolls.add(item);
      }
    }
    return [...people.values()].map((entry) => ({
      person: entry.person,
      accounts: [...entry.accounts].sort(),
      rolls: [...entry.rolls].sort(),
    }));
  }

  _recusalFor(person, question, at) {
    return this.recusals.find((recusal) => (
      recusal.person === person
      && recusalMatches(recusal, question)
      && recusalActive(recusal, at)
    )) ?? null;
  }

  _mergeCorrectionFor(accounts, at) {
    const relevant = this.corrections
      .filter((correction) => (
        correction.at <= at
        && accounts.every((account) => correction.accounts.includes(account))
      ))
      .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
    return relevant[0] ?? null;
  }

  // ── 投票 ────────────────────────────────────────────────────────────────────

  _assertOpenWindow(round, at) {
    if (round.status !== 'open') fail('E_ROUND_CLOSED', `议题 ${round.issue} 第 ${round.round} 轮不在投票中`);
    if (at < round.opensAt) fail('E_OUTSIDE_WINDOW', `投票尚未开始（${round.opensAt}）`);
    if (round.closesAt !== null && at >= round.closesAt) {
      fail('E_OUTSIDE_WINDOW', `投票已在 ${round.closesAt} 封票`);
    }
  }

  cast({ issue, round, account, option = null, at = this.now } = {}) {
    requireString(issue, '议题');
    requireString(account, '账号');
    const record = this._round(issue, round);
    requireInteger(at, '投票时间');
    this._assertOpenWindow(record, at);
    const question = record.question;

    const identity = this._resolveIdentity(account, at, { merge: true });
    if (!identity.committees.includes(question.committee)) {
      fail('E_NOT_ELIGIBLE', `账号 ${account} 不属于委员会 ${question.committee}`);
    }
    if (this._recusalFor(identity.person, question, at) !== null) {
      fail('E_RECUSED', `${identity.person} 须回避议题 ${question.id}`);
    }

    const existing = this.ballots.filter((ballot) => (
      ballot.roundKey === record.key
      && ballot.at <= at
      && this._samePerson(ballot.account, identity.person, at)
    ));

    if (existing.length > 0) {
      const withinWindow = existing.filter((ballot) => ballot.at === at);
      if (this._replacementFor(existing, identity, at) === null) {
        const reference = latestBallot(withinWindow.length > 0 ? withinWindow : existing);
        return { status: 'already_voted', voted: true, receipt: reference.receipt, at: reference.at };
      }
    }

    const ballot = this._acceptBallot({ record, question, account, option, at, identity, historical: false });
    this.now = Math.max(this.now, at);
    return { status: 'accepted', voted: true, receipt: ballot.receipt, at };
  }

  _replacementFor(existing, identity, at) {
    // 只有“更正前用两个不同账号各投一票”这一种情况允许经确认的本人补投一次。
    if (distinctAccountsOf(existing).length < 2) return null;
    const correction = this._mergeCorrectionFor(distinctAccountsOf(existing), at);
    if (correction === null || correction.person !== identity.person) return null;
    if (existing.some((ballot) => ballot.at >= correction.at && ballot.at <= at)) return null;
    return correction;
  }

  // 重传只确认身份，不覆盖已受理的选票；只有更正后本人尚未补投时才收下新票。
  resubmit({ issue, round, account, option = null, at = this.now } = {}) {
    requireString(account, '账号');
    const record = this._round(issue, round);
    const identity = this._resolveIdentity(account, at, { merge: true });
    const existing = this.ballots.filter((ballot) => (
      ballot.roundKey === record.key
      && this._samePerson(ballot.account, identity.person, at)
    ));
    if (existing.length === 0) {
      return this.cast({ issue, round, account, option, at });
    }
    const needsReplacement = this._replacementFor(existing, identity, at) !== null;
    if (needsReplacement) {
      return this.cast({ issue, round, account, option, at });
    }
    return this.memberStatus({ issue, round, account });
  }

  _acceptBallot({ record, question, account, option, at, identity, historical }) {
    this._sequence += 1;
    const id = `ballot:${record.key}:${this._sequence}`;
    const receipt = this._receipt(record, account, this._sequence);
    const recordEntry = {
      id,
      roundKey: record.key,
      issue: record.issue,
      round: record.round,
      account,
      option: option ?? null,
      at,
      person: identity.person,
      receipt,
      historical,
      // 历史票据按受理时的名册解读，之后的更正不能改写它属于哪个账号。
      identityAccounts: unique([...(identity.accounts ?? []), account]).sort(),
    };
    this.ballots.push(recordEntry);
    // 历史事件不重复产生受理事件；重传也不另生成票据。
    if (!historical) {
      this.events.push({
        kind: 'ballot_accepted',
        id,
        issue: record.issue,
        round: record.round,
        account,
        at,
        receipt,
      });
    }
    return recordEntry;
  }

  _receipt(record, account, sequence) {
    return `accepted-${createHash('sha256')
      .update(`${this.receiptSalt}|${record.key}|${account}|${sequence}`)
      .digest('hex')
      .slice(0, 16)}`;
  }

  _recordHistoricalBallot(event) {
    if (event === null || typeof event !== 'object') fail('E_INVALID', '历史票据必须是对象');
    const at = requireInteger(event.at, `${event.id} 的受理时间`);
    const topic = requireString(event.topic, `${event.id} 的议题主题`);
    const voterRef = requireString(event.voter_ref ?? event.account, `${event.id} 的投票账号`);
    const roundNumber = requireInteger(event.round ?? 1, `${event.id} 的轮次`, 1);
    const question = [...this.questions.values()].find((item) => item.topic === topic);
    if (question === undefined) fail('E_UNKNOWN_TOPIC', `没有主题 ${topic} 的议题`);
    const key = this._roundKey(question.id, roundNumber);
    let record = this.rounds.get(key);
    if (record === undefined) {
      record = this._newRound(question, roundNumber, question.opensAt);
      this.rounds.set(key, record);
    }
    if (record.closedAt !== null && at >= record.closedAt) {
      fail('E_OUTSIDE_WINDOW', `${event.id} 发生在封票之后`);
    }
    if (at < record.opensAt) fail('E_OUTSIDE_WINDOW', `${event.id} 发生在投票开始之前`);

    let identity = null;
    try {
      identity = this._resolveIdentity(voterRef, at, { merge: true });
    } catch (error) {
      if (!(error instanceof BallotError)) throw error;
    }
    if (identity === null) identity = { person: null, accounts: [voterRef], committees: [], rolls: [] };

    // 同一账号同一轮的历史重传只保留一次，不重复计入。
    if (this.ballots.some((ballot) => ballot.roundKey === key && ballot.account === voterRef)) return;

    this._acceptBallot({
      record,
      question,
      account: voterRef,
      option: event.option ?? event.choice ?? event.selection ?? null,
      at,
      identity,
      historical: true,
    });
  }

  // ── 计票 ────────────────────────────────────────────────────────────────────

  _scoreRound(round, asOf) {
    const question = round.question;
    const inWindow = (ballot) => (
      ballot.at >= round.opensAt && (round.closedAt === null || ballot.at < round.closedAt)
    );
    const items = this.ballots
      .filter((ballot) => ballot.roundKey === round.key)
      .map((ballot) => {
        let identity = null;
        let identityError = null;
        // 身份按计票时点认定；是否在投票时段内另由票据时间判断。
        try {
          identity = this._resolveIdentity(ballot.account, asOf, { merge: true });
        } catch (error) {
          if (!(error instanceof BallotError)) throw error;
          identityError = error.code;
        }
        const reason = inWindow(ballot) ? null : 'outside_window';
        return { ballot, identity, identityError, reason };
      });

    const groups = new Map();
    for (const item of items) {
      const key = item.identity?.person ?? `unknown:${item.ballot.account}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }

    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const accounts = unique(group.map((item) => item.ballot.account));
      if (accounts.length === 1) {
        const ordered = [...group].sort((left, right) => (
          left.ballot.at - right.ballot.at || left.ballot.id.localeCompare(right.ballot.id)
        ));
        for (const item of ordered.slice(1)) item.reason = 'duplicate_submission';
        continue;
      }

      const correction = this._mergeCorrectionFor(accounts, asOf);
      const ordered = [...group].sort((left, right) => (
        left.ballot.at - right.ballot.at || left.ballot.id.localeCompare(right.ballot.id)
      ));
      if (correction === null) {
        // 同一主体未经合并就使用多个账号投票：无法确认哪一张是本人所投，全部不计。
        for (const item of ordered) item.reason = 'duplicate_identity';
        continue;
      }

      // 更正确认前两个账号各投一张，两张都暂不计；确认后的补投才算本人选票。
      const after = ordered.filter((item) => item.ballot.at >= correction.at);
      for (const item of ordered) item.reason = 'duplicate_identity';
      if (after.length === 0) continue;
      if (unique(after.map((item) => item.ballot.account)).length > 1) continue;
      after[0].reason = null;
      for (const item of after.slice(1)) item.reason = 'duplicate_submission';
    }

    for (const item of items) {
      if (item.reason !== null) continue;
      if (item.identity === null) {
        item.reason = item.identityError === 'E_AMBIGUOUS_IDENTITY' ? 'ambiguous_identity' : 'unknown_identity';
        continue;
      }
      if (!item.identity.committees.includes(question.committee)) {
        item.reason = 'not_eligible';
        continue;
      }
      if (
        this._recusalFor(item.identity.person, question, item.ballot.at) !== null
        || this._recusalFor(item.identity.person, question, asOf) !== null
      ) {
        item.reason = 'recused';
      }
    }

    const counted = items.filter((item) => item.reason === null);
    const optionCounts = new Map();
    for (const item of counted) {
      if (item.ballot.option === null || item.ballot.option === undefined) continue;
      const label = String(item.ballot.option);
      optionCounts.set(label, (optionCounts.get(label) ?? 0) + 1);
    }
    const options = Object.fromEntries([...optionCounts.entries()].sort(([left], [right]) => left.localeCompare(right)));
    const thresholdMet = counted.length >= question.minimumParticipation;

    let outcome;
    let selected;
    if (!thresholdMet) {
      outcome = 'quorum_not_met';
    } else if (optionCounts.size === 0) {
      outcome = 'no_choice';
    } else {
      const highest = Math.max(...optionCounts.values());
      const leaders = [...optionCounts.entries()]
        .filter(([, count]) => count === highest)
        .map(([label]) => label)
        .sort();
      if (leaders.length > 1) {
        outcome = 'tie';
      } else {
        outcome = 'adopted';
        selected = leaders[0];
      }
    }

    const eligiblePeople = this._eligiblePeople(question, asOf);
    return {
      counted: counted.length,
      required: question.minimumParticipation,
      thresholdMet,
      options,
      outcome,
      ...(selected === undefined ? {} : { selected }),
      disputed: items
        .filter((item) => item.reason !== null)
        .map((item) => ({
          eventId: item.ballot.id,
          account: item.ballot.account,
          person: item.identity?.person ?? null,
          at: item.ballot.at,
          reason: item.reason,
        })),
      eligible: {
        persons: eligiblePeople.map((entry) => entry.person).sort(),
        accounts: unique(eligiblePeople.flatMap((entry) => entry.accounts)).sort(),
        seats: eligiblePeople.length,
      },
      participants: unique(items
        .filter((item) => item.reason === null)
        .map((item) => item.identity.person)).length,
    };
  }

  _conclusion(round, score) {
    return {
      issue: round.issue,
      round: round.round,
      status: 'published',
      closedAt: round.closedAt,
      counted: score.counted,
      required: score.required,
      thresholdMet: score.thresholdMet,
      options: { ...score.options },
      outcome: score.outcome,
      ...(score.selected === undefined ? {} : { selected: score.selected }),
    };
  }

  _electionId(round) {
    return `election:${round.key}:${round.closedAt ?? round.opensAt}`;
  }

  closeRound(issue, { round, at = this.now } = {}) {
    const record = this._round(issue, round);
    if (record.status !== 'open') fail('E_ROUND_CLOSED', `议题 ${issue} 第 ${record.round} 轮已经封票`);
    requireInteger(at, '封票时间');
    if (at < record.opensAt) fail('E_OUTSIDE_WINDOW', '封票时间早于投票开始时间');
    if (this.ballots.some((ballot) => ballot.roundKey === record.key && ballot.at >= at)) {
      fail('E_OUTSIDE_WINDOW', '封票时间之前存在尚未受理的票据');
    }

    record.closesAt = at;
    record.closedAt = at;
    record.status = 'closed';
    record.score = this._scoreRound(record, at);
    record.conclusion = this._conclusion(record, record.score);
    record.snapshot = {
      issue: record.issue,
      round: record.round,
      closedAt: at,
      electionId: this._electionId(record),
      eligibility: { ...record.score.eligible },
      required: record.score.required,
      participants: record.score.participants,
      qualificationIssues: this._qualificationIssues(record, at),
      disputed: record.score.disputed.map((item) => ({ ...item })),
    };
    this.events.push({
      kind: 'close_round',
      id: `close:${record.key}`,
      issue: record.issue,
      round: record.round,
      at,
      conclusion: structuredClone(record.conclusion),
      eligibility: structuredClone(record.snapshot.eligibility),
    });
    this.now = Math.max(this.now, at);
    return this.publicView(issue, record.round);
  }

  // ── 封票后的更正与重开 ──────────────────────────────────────────────────────

  correctIdentity({ id, rollId, accounts, person, at, confirmedAt } = {}) {
    const roll = rollId === undefined ? null : this.rolls.find((item) => item.id === rollId) ?? null;
    const correctedAccounts = accounts ?? roll?.accounts;
    if (!Array.isArray(correctedAccounts) || correctedAccounts.length < 2) {
      fail('E_INVALID', '主体更正至少需要两个账号');
    }
    const correctedPerson = person ?? roll?.person;
    const effectiveAt = confirmedAt ?? at ?? this.now;
    const accountKey = unique(correctedAccounts).sort().join('|');
    const existing = this.corrections.find((item) => (
      item.rollId !== null && item.rollId === rollId && [...item.accounts].sort().join('|') === accountKey
    ));
    const corrected = this._addCorrection({
      id: existing?.id ?? id ?? `correction:${correctedPerson}:${effectiveAt}`,
      rollId: rollId ?? null,
      person: correctedPerson,
      accounts: correctedAccounts,
      at: effectiveAt,
    });
    this.now = Math.max(this.now, effectiveAt);
    this._accountCache.clear();

    const pendingRounds = [];
    for (const round of this.rounds.values()) {
      if (round.pending || round.status !== 'closed') continue;
      if (this._roundAffectedBy(round, corrected)) pendingRounds.push(round);
    }
    return {
      correction: { ...corrected },
      pendingRounds: pendingRounds.map((round) => ({ issue: round.issue, round: round.round })),
      affectedIssues: unique(pendingRounds.map((round) => round.issue)),
    };
  }

  _roundAffectedBy(round, correction) {
    const originalScore = round.score;
    if (originalScore === null) return false;
    // 只有封票前已受理、且更正会改变其主体的票据才可能影响结论。
    const closedAt = round.closedAt ?? correction.at;
    const hasBallot = this.ballots.some((ballot) => (
      ballot.roundKey === round.key
      && ballot.at < closedAt
      && (
        correction.accounts.includes(ballot.account)
        || this._resolvesTo(ballot.account, closedAt, correction.person)
      )
    ));
    if (!hasBallot) return false;

    // 用封票时刻的票据重算，但按更正确认后的主体重新认定身份。
    const rescored = this._scoreRound(round, Math.max(correction.at, closedAt));
    // 更正后未计入的选票（包括两账号各投一张的旧票）要留作争议记录。
    const disputed = rescored.disputed.length > 0 ? rescored.disputed : round.snapshot?.disputed ?? [];
    const original = orginalSummary(originalScore);
    const replacement = orginalSummary(rescored);
    if (JSON.stringify(original) === JSON.stringify(replacement)) {
      round.pendingDisputed = disputed.map((item) => ({ ...item }));
      return false;
    }

    round.pending = true;
    round.pendingReason = 'identity_correction';
    round.pendingAt = correction.at;
    round.pendingCorrection = {
      id: correction.id,
      person: correction.person,
      accounts: [...correction.accounts],
      at: correction.at,
    };
    round.rescored = {
      counted: rescored.counted,
      required: rescored.required,
      thresholdMet: rescored.thresholdMet,
      options: { ...rescored.options },
      outcome: rescored.outcome,
      ...(rescored.selected === undefined ? {} : { selected: rescored.selected }),
    };
    round.pendingDisputed = rescored.disputed.map((item) => ({ ...item }));
    round.latestScore = rescored;
    this.events.push({
      kind: 'late_identity_correction',
      id: `pending:${round.key}:${correction.id}`,
      issue: round.issue,
      round: round.round,
      at: correction.at,
      correction: structuredClone(round.pendingCorrection),
      reason: 'identity_correction',
    });
    return true;
  }

  _resolvesTo(account, at, person) {
    try {
      return this._resolveIdentity(account, at, { strict: false, merge: true })?.person === person;
    } catch {
      return false;
    }
  }

  _samePerson(account, person, at) {
    // 已确认的合并（不论在 at 之前还是之后确认）与未确认的同册账号都指向同一人；
    // 只有更正生效后的主体才通过 merge 解析，未确认时仍以名册账号为准。
    if (this._resolvesTo(account, at, person)) return true;
    try {
      return this._resolveIdentity(account, at, { strict: false })?.person === person;
    } catch {
      return false;
    }
  }

  reopenRound(issue, { round, at = this.now, reason } = {}) {
    const record = this._round(issue, round);
    if (record.status !== 'closed') fail('E_ROUND_NOT_CLOSED', `议题 ${issue} 第 ${record.round} 轮尚未封票`);
    if (!record.pending) fail('E_NOT_PENDING', `议题 ${issue} 第 ${record.round} 轮不在待复议状态`);
    requireString(reason, '重开理由');
    requireInteger(at, '重开时间');
    if (at < (record.closedAt ?? 0)) fail('E_INVALID', '重开时间不能早于封票时间');

    const nextRound = (this._latestRoundNumber(issue) ?? record.round) + 1;
    record.status = 'reopened';
    record.pending = false;
    record.reopenReason = reason;
    record.reopenAt = at;
    record.reopenedRound = nextRound;
    const nextRecord = this._newRound(record.question, nextRound, at);
    this.rounds.set(nextRecord.key, nextRecord);
    this.events.push({
      kind: 'reopen_round',
      id: `reopen:${record.key}:${nextRound}`,
      issue,
      fromRound: record.round,
      round: nextRound,
      at,
      reason,
    });
    this.now = Math.max(this.now, at);
    return this.publicView(issue, nextRound);
  }

  // ── 视图 ────────────────────────────────────────────────────────────────────

  _publicStatus(round) {
    if (round.status === 'open') return 'open';
    if (round.status === 'reopened') return 'reopened';
    return round.pending ? 'pending_reconsideration' : 'published';
  }

  publicView(issue, round) {
    const record = this._round(issue, round);
    const status = this._publicStatus(record);
    // 公开视图永远不包含个人选择；计票中只给参与人数。
    if (status === 'open') {
      return {
        issue,
        round: record.round,
        status: 'open',
        participants: this._participants(record),
      };
    }
    if (status === 'pending_reconsideration') {
      return {
        issue,
        round: record.round,
        status,
        original: structuredClone(record.conclusion),
        pendingReconsideration: true,
      };
    }
    if (status === 'reopened') {
      return {
        issue,
        round: record.round,
        status,
        original: structuredClone(record.conclusion),
        pendingReconsideration: false,
        reopenedRound: record.reopenedRound,
      };
    }
    return {
      ...structuredClone(record.conclusion),
      status,
    };
  }

  _participants(round) {
    if (round.status === 'closed') return round.conclusion?.counted ?? 0;
    return this._scoreRound(round, this.now).counted;
  }

  _qualificationIssues(round, at = this.now) {
    const question = round.question;
    const issues = [];
    const ballots = this.ballots.filter((ballot) => ballot.roundKey === round.key);
    const score = this._scoreRound(round, at);
    const countedPersons = new Set(
      ballots
        .filter((ballot) => !score.disputed.some((item) => item.eventId === ballot.id))
        .map((ballot) => this._resolveIdentity(ballot.account, at, { strict: false, merge: true })?.person)
        .filter((person) => person !== undefined && person !== null),
    );
    const groups = new Map();
    for (const ballot of ballots) {
      const identity = this._resolveIdentity(ballot.account, at, { strict: false, merge: true });
      const person = identity?.person ?? null;
      const key = person ?? `unknown:${ballot.account}`;
      if (!groups.has(key)) groups.set(key, { person, accounts: new Set(), ballots: 0 });
      const group = groups.get(key);
      group.accounts.add(ballot.account);
      group.ballots += 1;
    }
    for (const group of groups.values()) {
      if (group.person === null) {
        issues.push({ type: 'unknown_identity', accounts: [...group.accounts].sort() });
        continue;
      }
      if (group.accounts.size > 1 && !countedPersons.has(group.person)) {
        const correction = this._mergeCorrectionFor([...group.accounts], at);
        issues.push({
          type: 'duplicate_identity',
          person: group.person,
          accounts: [...group.accounts].sort(),
          ballots: group.ballots,
          action: 'resubmission_required',
          ...(correction === null ? {} : { confirmedAt: correction.at }),
        });
      }
    }
    for (const person of this._eligiblePeople(question, at)) {
      if (this._recusalFor(person.person, question, at) !== null) {
        issues.push({
          type: 'recusal',
          person: person.person,
          accounts: person.accounts,
          action: 'excluded_from_vote',
        });
      }
    }
    return issues;
  }

  hostView(issue, round) {
    const record = this._round(issue, round);
    const question = record.question;
    const at = this.now;
    const eligible = this._eligiblePeople(question, at);
    const available = eligible.filter((entry) => this._recusalFor(entry.person, question, at) === null);
    const participants = this._participants(record);
    const status = this._publicStatus(record);
    const view = {
      issue,
      round: record.round,
      status,
      seatsAvailable: available.length,
      seatsTotal: eligible.length,
      participants,
      required: question.minimumParticipation,
      votesNeeded: Math.max(0, question.minimumParticipation - participants),
      qualificationIssues: this._qualificationIssues(record, at),
    };
    if (record.status === 'closed') {
      view.thresholdMet = record.conclusion.thresholdMet;
      view.pendingReconsideration = record.pending;
    }
    return view;
  }

  _uniqueCorrections() {
    const seen = new Set();
    return this.corrections.filter((correction) => {
      const key = [correction.person, [...correction.accounts].sort().join('|'), correction.at].join('#');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  secretaryView() {
    const at = this.now;
    const people = new Map();
    for (const roll of this.rolls) {
      let identity = null;
      try {
        identity = this._resolveIdentity(roll.accounts[0], at);
      } catch (error) {
        if (!(error instanceof BallotError)) throw error;
      }
      const person = identity?.person ?? roll.person;
      if (!people.has(person)) {
        people.set(person, {
          person,
          accounts: new Set(),
          committees: new Set(),
          sources: new Set(),
          corrections: [],
        });
      }
      const entry = people.get(person);
      for (const account of roll.accounts) entry.accounts.add(account);
      if (roll.committee !== null && roll.committee !== undefined) entry.committees.add(roll.committee);
      entry.sources.add(roll.id);
    }
    // 名册是按账号写的；合并更正后把两个来源归入同一主体，同一更正只记一次。
    for (const uniqueCorrection of this._uniqueCorrections()) {
      const owners = [...people.values()].filter((entry) => (
        uniqueCorrection.accounts.some((account) => entry.accounts.has(account))
      ));
      const primary = people.get(uniqueCorrection.person) ?? owners[0];
      const merged = {
        person: uniqueCorrection.person,
        accounts: new Set(),
        committees: new Set(),
        sources: new Set(),
        corrections: [],
      };
      for (const entry of new Set([...owners, ...(primary === undefined ? [] : [primary])])) {
        for (const account of entry.accounts) merged.accounts.add(account);
        for (const committee of entry.committees) merged.committees.add(committee);
        for (const source of entry.sources) merged.sources.add(source);
        people.delete(entry.person);
      }
      for (const account of uniqueCorrection.accounts) merged.accounts.add(account);
      merged.corrections.push({
        id: uniqueCorrection.id,
        rollId: uniqueCorrection.rollId,
        accounts: [...uniqueCorrection.accounts].sort(),
        at: uniqueCorrection.at,
      });
      people.set(uniqueCorrection.person, merged);
    }
    return {
      members: [...people.values()].map((entry) => ({
        person: entry.person,
        accounts: [...entry.accounts].sort(),
        committees: [...entry.committees].sort(),
        sources: [...entry.sources].sort(),
        corrections: entry.corrections,
      })).sort((left, right) => left.person.localeCompare(right.person)),
      corrections: this._uniqueCorrections().map((correction) => ({
        id: correction.id,
        rollId: correction.rollId,
        person: correction.person,
        accounts: [...correction.accounts],
        at: correction.at,
      })),
    };
  }

  memberStatus({ issue, round, account } = {}) {
    requireString(account, '账号');
    const identity = this._resolveIdentity(account, this.now, { merge: true });
    const record = this._round(issue, round);
    const mine = this.ballots.filter((ballot) => (
      ballot.roundKey === record.key
      && this._samePerson(ballot.account, identity.person, this.now)
    ));
    if (mine.length === 0) {
      return { status: 'not_voted', voted: false };
    }

    const score = this._scoreRound(record, this.now);
    const disputed = new Map(score.disputed.map((item) => [item.eventId, item.reason]));
    const counted = mine.filter((ballot) => !disputed.has(ballot.id));
    if (counted.length > 0) {
      return { status: 'voted', voted: true, receipt: latestBallot(counted).receipt };
    }

    const reason = disputed.get(mine[0].id);
    if (record.status === 'closed') return { status: 'not_included', voted: false, reason };
    if (reason === 'duplicate_identity') {
      return { status: 'resubmission_required', voted: false, reason };
    }
    return { status: 'not_counted', voted: false, reason };
  }

  audit(issue) {
    this._question(issue);
    const rounds = [...this.rounds.values()]
      .filter((round) => round.issue === issue)
      .sort((left, right) => left.round - right.round)
      .map((round) => ({
        round: round.round,
        status: this._publicStatus(round),
        opensAt: round.opensAt,
        closesAt: round.closesAt,
        conclusion: round.conclusion === null ? null : structuredClone(round.conclusion),
        pendingReconsideration: round.pending,
        pendingReason: round.pendingReason,
        pendingCorrection: round.pendingCorrection === null ? null : structuredClone(round.pendingCorrection),
        eligibilityAtClose: round.snapshot === null ? null : structuredClone(round.snapshot.eligibility),
        required: round.snapshot?.required ?? round.question.minimumParticipation,
        participantsAtClose: round.snapshot?.participants ?? null,
        qualificationIssues: round.snapshot === null ? [] : structuredClone(round.snapshot.qualificationIssues),
        disputed: round.snapshot === null
          ? []
          : structuredClone(round.pending ? round.pendingDisputed : round.snapshot.disputed),
        reopenReason: round.reopenReason,
        reopenAt: round.reopenAt,
        reopenedRound: round.reopenedRound,
      }));
    return { issue, rounds };
  }

  publicAudit(issue) {
    this._question(issue);
    return {
      issue,
      rounds: [...this.rounds.values()]
        .filter((round) => round.issue === issue)
        .sort((left, right) => left.round - right.round)
        .map((round) => ({
          round: round.round,
          status: this._publicStatus(round),
          result: round.conclusion === null ? null : publicSummary(round.conclusion),
          pendingReconsideration: round.pending,
          reopenedRound: round.reopenedRound,
        })),
    };
  }
}

module.exports = { Ballot, BallotError, createBallot: (options) => new Ballot(options) };
