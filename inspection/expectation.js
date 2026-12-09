import { STATUS } from '../bench/scenario.js';

export class ShiftPolicy {
  #radio = true;
  #manual = false;
  #usable;
  #issued = new Map();
  #disputed;

  accept(frame) {
    if (frame.radio !== undefined) this.#radio = frame.radio;
    if (frame.manual !== undefined) this.#manual = frame.manual;
    const input = frame.bulletin;
    let bulletin = { disposition: 'idle' };
    if (input) {
      bulletin = this.#judgeBulletin(input, frame.tick);
    }
    return { ...this.#requirement(frame.tick), bulletin, radio: this.#radio, manual: this.#manual };
  }

  #judgeBulletin(input, tick) {
    const { revision, status, expires } = input;
    if (!this.#radio) return { disposition: 'not-delivered', revision };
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

  #requirement(tick) {
    if (this.#manual) {
      return { status: STATUS.closed, revision: 0, reason: 'manual-closure' };
    }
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
      reason: this.#radio ? 'confirmed-bulletin' : 'last-confirmed-offline',
    };
  }
}

export function expectations(scenario) {
  const policy = new ShiftPolicy();
  return scenario.frames.map(frame => ({ tick: frame.tick, ...policy.accept(frame) }));
}
