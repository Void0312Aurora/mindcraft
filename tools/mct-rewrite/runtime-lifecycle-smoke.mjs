import assert from 'node:assert/strict';
import { EventQueue, RuntimeReducer, createInitialRuntimeState } from '../../src/mct/runtime/index.js';

const queue = new EventQueue();
const reducer = new RuntimeReducer(createInitialRuntimeState());
assert.throws(() => reducer.reduce(queue.push('runtime.resumed', {})), /cannot apply runtime\.resumed/);
reducer.reduce(queue.push('runtime.started', { generation: 1, revision: 1 }));
assert.equal(reducer.getState().status, 'running');
assert.throws(() => reducer.reduce(queue.push('runtime.started', { generation: 2, revision: 2 })), /cannot apply runtime\.started/);
reducer.reduce(queue.push('runtime.stop_requested', { generation: 2, revision: 2 }));
reducer.reduce(queue.push('runtime.stopped', { revision: 3 }));
assert.equal(reducer.getState().status, 'stopped');
console.log(JSON.stringify({ ok: true, status: reducer.getState().status }));
