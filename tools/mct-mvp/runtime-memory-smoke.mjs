// Passive diagnostics: no server, Minecraft connection, model, or heap dump.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { AgentTelemetry } from '../../src/observability/agent_telemetry.js';

process.env.MCT_TELEMETRY = '1';
const bot = new EventEmitter();
Object.assign(bot, { username: 'Memory_Smoke', entities: {}, output: 'abc', time: {} });
const agent = { name: bot.username, bot, history: { turns: [{ role: 'user', content: 'hello' }], budget_tokens: 1000 } };
const telemetry = new AgentTelemetry(agent);
const events = [];
telemetry.emit = (kind, payload) => events.push({ kind, payload });
telemetry.attach();
try {
    telemetry.samplePosition();
    const memory = events.find(e => e.kind === 'runtime.memory')?.payload;
    assert.equal(memory.pid, process.pid);
    assert.ok(memory.heap_used_bytes > 0);
    assert.ok(memory.heap_limit_bytes > 0);
    assert.equal(memory.history_chars, 5);
    assert.equal(memory.history_turns, 1);
    assert.equal(memory.bot_output_chars, 3);
    assert.equal(events.filter(e => e.kind === 'agent.position_sample').length, 0);
    telemetry.samplePosition();
    assert.equal(events.filter(e => e.kind === 'runtime.memory').length, 1, 'stationary/no-position memory sampling must be throttled');
    const context = {}; context.circular = context;
    bot.emit('path_update', { status: 'partial', visitedNodes: 12, generatedNodes: 40, time: 41, path: [], context });
    const path = events.find(e => e.kind === 'navigation.path_update')?.payload;
    assert.equal(path.visited_nodes, 12);
    assert.equal(path.generated_nodes, 40);
    assert.equal(path.action_node, null);
    assert.doesNotThrow(() => JSON.stringify(path), 'search context must never be retained or serialized');
} finally {
    telemetry.detach();
}
console.log('runtime memory smoke: 11 assertions passed');
