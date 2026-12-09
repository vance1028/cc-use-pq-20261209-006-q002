import { STATUS } from '../bench/scenario.js';

class Lane {
  #usable;
  #issued = new Map();
  #disputed;

  judge(input, tick, radio) {
    const { revision, status, expires } = input;
    if (!radio) return { disposition: 'not-delivered', revision };
    const prior = this.#issued.get(revision);
    if (prior && (prior.status !== status || prior.expires !== expires)) {
      if (!this.#usable || revision >= this.#usable.revision) this.#disputed = revision;
      return { disposition: 'conflict', revision };
    }
    if (prior) return { disposition: 'repeat', revision };
    this.#issued.set(revision, input);
    if ((this.#usable && revision < this.#usable.revision)
      || (this.#disputed && revision <= this.#disputed)) return { disposition: 'older', revision };
    if (expires <= tick) return { disposition: 'expired-arrival', revision };
    this.#usable = input;
    this.#disputed = undefined;
    return { disposition: 'accepted', revision };
  }

  requirement(tick, radio) {
    if (this.#disputed) {
      return { status: STATUS.unknown, revision: 0, reason: 'bulletin-conflict' };
    }
    if (!this.#usable) {
      return { status: STATUS.unknown, revision: 0, reason: 'no-confirmed-bulletin' };
    }
    if (this.#usable.expires <= tick) {
      return { status: STATUS.unknown, revision: 0, reason: 'bulletin-expired' };
    }
    return {
      status: this.#usable.status,
      revision: this.#usable.revision,
      reason: radio ? 'confirmed-bulletin' : 'last-confirmed-offline',
    };
  }
}

export class ShiftPolicy {
  #radio = true;
  #manual = false;
  #lane = new Lane();

  accept(frame) {
    if (frame.radio !== undefined) this.#radio = frame.radio;
    if (frame.manual !== undefined) this.#manual = frame.manual;
    let bulletin = { disposition: 'idle' };
    if (frame.bulletin) {
      bulletin = this.#lane.judge(frame.bulletin, frame.tick, this.#radio);
    }
    const requirement = this.#manual
      ? { status: STATUS.closed, revision: 0, reason: 'manual-closure' }
      : this.#lane.requirement(frame.tick, this.#radio);
    return { ...requirement, bulletin, radio: this.#radio, manual: this.#manual };
  }
}

export class SessionPolicy {
  #radio = true;
  #manual = false;
  #sessions;
  #lanes = new Map();

  constructor(sessions) {
    this.#sessions = sessions;
    for (const session of sessions) this.#lanes.set(session.id, new Lane());
  }

  servingAt(tick) {
    return this.#sessions
      .filter(session => session.opens <= tick && tick < session.closes)
      .map(session => session.id);
  }

  accept(frame) {
    if (frame.radio !== undefined) this.#radio = frame.radio;
    if (frame.manual !== undefined) this.#manual = frame.manual;
    const serving = this.servingAt(frame.tick);
    let bulletin = { disposition: 'idle' };
    if (frame.bulletin) {
      bulletin = this.#route(frame.bulletin, frame.tick, serving);
    }
    return {
      ...this.#requirement(frame.tick, serving),
      bulletin,
      radio: this.#radio,
      manual: this.#manual,
      serving,
      session: serving.length === 1 ? serving[0] : null,
    };
  }

  #route(input, tick, serving) {
    const declared = input.session ?? null;
    const evidence = { revision: input.revision, status: input.status, session: declared };
    if (!this.#radio) return { disposition: 'not-delivered', ...evidence, lane: null };
    if (declared !== null) {
      const lane = this.#lanes.get(declared);
      const judged = lane.judge(input, tick, true);
      let { disposition } = judged;
      if (disposition === 'accepted') {
        const session = this.#sessions.find(item => item.id === declared);
        if (tick < session.opens) disposition = 'preview';
        else if (tick >= session.closes) disposition = 'session-ended';
      }
      return { ...judged, disposition, ...evidence, lane: declared };
    }
    if (serving.length === 0) return { disposition: 'no-serving-session', ...evidence, lane: null };
    if (serving.length > 1) {
      return { disposition: 'ambiguous-scope', ...evidence, lane: null, candidates: serving };
    }
    const lane = serving[0];
    const judged = this.#lanes.get(lane).judge(input, tick, true);
    return { ...judged, ...evidence, lane };
  }

  #requirement(tick, serving) {
    if (this.#manual) {
      return { status: STATUS.closed, revision: 0, reason: 'manual-closure' };
    }
    if (serving.length === 0) {
      return { status: STATUS.closed, revision: 0, reason: 'no-serving-session' };
    }
    const requirements = serving.map(id => ({ session: id, ...this.#lanes.get(id).requirement(tick, this.#radio) }));
    if (requirements.length === 1) {
      const only = requirements[0];
      return { status: only.status, revision: only.revision, reason: only.reason };
    }
    const first = requirements[0];
    const agreed = requirements.every(item => item.status === first.status
      && item.revision === first.revision && item.reason === first.reason);
    if (agreed) return { status: first.status, revision: first.revision, reason: first.reason };
    return { status: STATUS.unknown, revision: 0, reason: 'shared-session-scope', contenders: requirements };
  }
}

export function expectations(scenario) {
  const policy = scenario.sessions ? new SessionPolicy(scenario.sessions) : new ShiftPolicy();
  return scenario.frames.map(frame => ({ tick: frame.tick, ...policy.accept(frame) }));
}
