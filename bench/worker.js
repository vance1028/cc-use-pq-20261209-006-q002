import { parentPort } from 'node:worker_threads';
import { BenchError, describe, need } from '../lib/proof.js';
import { Station } from './ports.js';

let module;
let metadata;
let station;
let running;
let phase = 'empty';

function initialize(message) {
  need(phase === 'empty', 'BENCH_STATE', '工位重复初始化');
  module = new WebAssembly.Module(message.bytes);
  metadata = message.metadata;
  station = new Station(message.slots);
  phase = 'ready';
  return { type: 'ready' };
}

function execute(message) {
  need(phase === 'ready', 'BENCH_STATE', '工位未准备好');
  const { frame, number } = message;
  station.attach(frame, metadata);
  let fault = null;
  try {
    if (!running || frame.reboot) {
      running = undefined;
      running = new WebAssembly.Instance(module, station.imports(() => running?.exports.memory));
    }
    station.before(running.exports.memory);
    running.exports.step();
  } catch (error) {
    if (error instanceof BenchError) {
      fault = describe(error);
    } else if (error instanceof WebAssembly.RuntimeError) {
      fault = { error: 'WASM_TRAP', message: '固件执行遇到运行时陷阱' };
    } else {
      throw error;
    }
  }
  const row = station.finish(running?.exports.memory, fault);
  if (fault) phase = 'stopped';
  return { type: 'frame', number, row };
}

parentPort.on('message', message => {
  try {
    const response = message.type === 'initialize' ? initialize(message) : execute(message);
    parentPort.postMessage(response);
  } catch (error) {
    parentPort.postMessage({ type: 'failure', detail: describe(error) });
  }
});
