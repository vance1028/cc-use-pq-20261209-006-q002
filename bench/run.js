import { Worker } from 'node:worker_threads';
import { BenchError, need } from '../lib/proof.js';

const INIT_MS = 2500;
const STEP_MS = 750;
const RUN_MS = 12_000;

class BoardSession {
  #pending;
  #worker;
  #broken;

  constructor() {
    this.#worker = new Worker(new URL('./worker.js', import.meta.url), {
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
    });
    this.#worker.on('message', value => this.#answer(value));
    this.#worker.on('error', error =>
      this.#fail(new BenchError('WORKER_FAULT', '工位执行线程失效：' + error.message)),
    );
    this.#worker.on('exit', () =>
      this.#fail(new BenchError('WORKER_EXIT', '工位执行线程已结束')),
    );
  }

  #answer(value) {
    if (!this.#pending) return;
    if (value.type === 'failure') {
      this.#fail(new BenchError(value.detail.error, value.detail.message, value.detail.at));
      return;
    }
    const { expected, number, resolve } = this.#pending;
    if (value.type !== expected || (number !== undefined && value.number !== number)) {
      this.#fail(new BenchError('WORKER_PROTOCOL', '工位响应与当前操作不符'));
      return;
    }
    clearTimeout(this.#pending.timer);
    this.#pending = undefined;
    resolve(value);
  }

  #fail(error) {
    this.#broken ??= error;
    if (this.#pending) {
      clearTimeout(this.#pending.timer);
      const reject = this.#pending.reject;
      this.#pending = undefined;
      reject(this.#broken);
    }
  }

  ask(message, expected, budget) {
    if (this.#broken) return Promise.reject(this.#broken);
    need(!this.#pending, 'WORKER_PROTOCOL', '工位同时只能执行一帧');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#fail(new BenchError('FIRMWARE_TIMEOUT', '固件未在本帧的工位预算内返还控制'));
      }, budget);
      this.#pending = { expected, number: message.number, timer, resolve, reject };
      try {
        this.#worker.postMessage(message);
      } catch (error) {
        this.#fail(error);
      }
    });
  }

  async close() {
    await this.#worker.terminate();
  }
}

export async function operate(image, scenario, { stepMs = STEP_MS } = {}) {
  need(Number.isInteger(stepMs) && stepMs >= 50 && stepMs <= STEP_MS, 'BENCH_BUDGET', '帧预算超出允许区间');
  const board = new BoardSession();
  const rows = [];
  let stop = null;
  try {
    await board.ask({
      type: 'initialize',
      bytes: image.bytes,
      metadata: image.metadata,
      slots: scenario.slots,
    }, 'ready', INIT_MS);
    const deadline = performance.now() + RUN_MS;
    for (const [number, frame] of scenario.frames.entries()) {
      const remain = Math.floor(deadline - performance.now());
      if (remain <= 0) {
        stop = { tick: frame.tick, error: 'BENCH_TIMEOUT' };
        break;
      }
      try {
        const response = await board.ask({ type: 'step', number, frame }, 'frame', Math.min(remain, stepMs));
        rows.push(response.row);
        if (response.row.fault) {
          stop = { tick: frame.tick, error: response.row.fault.error };
          break;
        }
      } catch (error) {
        if (error.code !== 'FIRMWARE_TIMEOUT') throw error;
        stop = { tick: frame.tick, error: error.code };
        break;
      }
    }
  } finally {
    await board.close();
  }
  return { rows, stop };
}
