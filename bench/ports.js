import { BenchError, digest, need } from '../lib/proof.js';
import { MAX_REVISION, PORT, STATUS_NAME } from './scenario.js';

export const MAX_ACTIVITY = 64;
const MAX_PENDING = 32;

function validStatus(value) {
  return Number.isInteger(value) && Object.hasOwn(STATUS_NAME, value);
}

function checkSlot(slot) {
  need(Number.isInteger(slot) && slot >= 0 && slot < 4, 'FIRMWARE_SLOT', '固件访问超出定义的非易失槽位', slot);
}

export class Station {
  #radio = true;
  #manual = false;
  #bulletin;
  #active = { request: null, status: 0, revision: 0 };
  #pending = [];
  #requestId = 0;
  #slots;
  #epoch = 0;
  #context;

  constructor(slots) {
    this.#slots = [...slots];
  }

  attach(frame, image) {
    need(!this.#context, 'BENCH_STATE', '上一帧尚在执行');
    if (frame.reboot) {
      this.#epoch += 1;
      this.#pending = [];
      this.#bulletin = undefined;
    }
    if (frame.radio !== undefined) this.#radio = frame.radio;
    if (frame.manual !== undefined) this.#manual = frame.manual;
    const delivered = !!frame.bulletin && this.#radio;
    if (delivered) this.#bulletin = frame.bulletin;
    const previous = this.#pending.map(item => item.request);
    this.#context = {
      frame, image, delivered, previous, bus: [], requested: [],
      before: { ...this.#active },
      slotBefore: [...this.#slots],
      memoryBefore: null,
    };
  }

  #record(effect) {
    const context = this.#context;
    need(context, 'BENCH_STATE', '固件帧未启动');
    need(context.bus.length < MAX_ACTIVITY, 'FIRMWARE_ACTIVITY', '单帧宿主访问超出限制');
    context.bus.push(effect);
  }

  #read(port) {
    const bulletin = this.#radio ? this.#bulletin : undefined;
    let value;
    switch (port) {
      case PORT.network: value = Number(this.#radio); break;
      case PORT.revision: value = bulletin?.revision ?? 0; break;
      case PORT.bulletin: value = bulletin?.status ?? 0; break;
      case PORT.lease: value = bulletin?.expires ?? 0; break;
      case PORT.manual: value = Number(this.#manual); break;
      case PORT.tick: value = this.#context.frame.tick; break;
      case PORT.active: value = this.#active.status; break;
      case PORT.ack: value = Number(this.#active.request !== null); break;
      default: throw new BenchError('FIRMWARE_PORT', '固件读取未知端口', port);
    }
    this.#record({ type: 'read', port, value });
    return value;
  }

  #send(status, revision) {
    need(validStatus(status), 'FIRMWARE_STATUS', '输出状态未定义', status);
    need(revision >= 0 && revision <= MAX_REVISION, 'FIRMWARE_REVISION', '输出通知版号不合规', revision);
    need(this.#pending.length < MAX_PENDING, 'FIRMWARE_QUEUE', '显示请求队列已满');
    const request = this.#requestId + 1;
    const item = { request, status, revision, epoch: this.#epoch, tick: this.#context.frame.tick };
    this.#record({ type: 'send', ...item });
    this.#requestId = request;
    this.#pending.push(item);
    this.#context.requested.push(item);
    return request;
  }

  #fetch(slot) {
    checkSlot(slot);
    const value = this.#slots[slot];
    this.#record({ type: 'fetch', slot, value });
    return value;
  }

  #save(slot, value) {
    checkSlot(slot);
    const accepted = this.#context.frame.flash === 'writable';
    this.#record({ type: 'save', slot, value, accepted });
    if (accepted) this.#slots[slot] = value;
    return Number(accepted);
  }

  sample(offset, length, tag, memory) {
    const { image, frame } = this.#context;
    const start = image.window.offset;
    const end = start + image.window.length;
    need(Number.isInteger(offset) && offset >= start && length >= 1 && offset + length <= end,
      'FIRMWARE_WINDOW', '固件采样超出声明观察区间', offset);
    const panelMemory = memory();
    need(panelMemory instanceof WebAssembly.Memory && offset + length <= panelMemory.buffer.byteLength,
      'FIRMWARE_MEMORY', '固件不存在完整的可读观察区间');
    const value = frame.observe ? Buffer.from(new Uint8Array(panelMemory.buffer, offset, length)).toString('hex') : null;
    this.#record({ type: 'mark', offset, length, tag, bytes: value });
    return Number(frame.observe);
  }

  imports(memory) {
    return {
      panel: {
        read: port => this.#read(port),
        send: (status, revision) => this.#send(status, revision),
        fetch: slot => this.#fetch(slot),
        save: (slot, value) => this.#save(slot, value),
        mark: (offset, length, tag) => this.sample(offset, length, tag, memory),
      },
    };
  }

  #screen(context) {
    const { ack } = context.frame;
    if (ack === 'none') return { kind: 'none' };
    const index = ack === 'previous'
      ? this.#pending.findIndex(item => context.previous.includes(item.request))
      : this.#pending.length - 1;
    if (index < 0) return { kind: 'empty' };
    const item = this.#pending[index];
    this.#pending.splice(index, 1);
    if (ack === 'rejected') return { kind: 'rejected', request: item.request };
    if (this.#active.request !== null && item.request < this.#active.request) {
      return { kind: 'stale', request: item.request };
    }
    this.#active = { request: item.request, status: item.status, revision: item.revision };
    if (ack === 'current') {
      this.#pending = this.#pending.filter(pending => pending.request > item.request);
    }
    return { kind: 'applied', request: item.request };
  }

  snapshot(memory) {
    if (!this.#context.frame.observe) return null;
    const { offset, length } = this.#context.image.window;
    const data = Buffer.from(new Uint8Array(memory.buffer, offset, length));
    return { offset, bytes: data.toString('hex'), sha256: digest(data) };
  }

  before(memory) {
    this.#context.memoryBefore = this.snapshot(memory);
  }

  finish(memory, fault = null) {
    const context = this.#context;
    const screen = fault ? { kind: 'unobserved' } : this.#screen(context);
    const row = {
      tick: context.frame.tick,
      epoch: this.#epoch,
      radio: this.#radio,
      delivered: context.delivered,
      manual: this.#manual,
      reboot: !!context.frame.reboot,
      screenBefore: context.before,
      screenAfter: { ...this.#active },
      acknowledgement: screen,
      pending: this.#pending.map(item => item.request),
      requests: context.requested,
      bus: context.bus,
      slots: { before: context.slotBefore, after: [...this.#slots], writable: context.frame.flash === 'writable' },
      memory: { before: context.memoryBefore, after: memory ? this.snapshot(memory) : null },
      fault,
    };
    this.#context = undefined;
    return row;
  }
}
