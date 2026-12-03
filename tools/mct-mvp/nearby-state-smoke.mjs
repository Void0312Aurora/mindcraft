import assert from 'node:assert/strict';
import { partitionNearbyPlayers } from '../../src/agent/library/nearby.js';
import { getNearbyPlayerNames } from '../../src/agent/library/world.js';
import { Vec3 } from 'vec3';

const state = partitionNearbyPlayers(['MCT_B', 'MCT_Human'], 'MCT_A', ['MCT_A', 'MCT_B', 'MCT_C']);
assert.deepEqual(state.nearbyBots, ['MCT_B']);
assert.deepEqual(state.nearbyHumans, ['MCT_Human']);
assert.deepEqual(state.onlineBots, ['MCT_B', 'MCT_C']);

const separated = partitionNearbyPlayers([], 'MCT_A', ['MCT_A', 'MCT_B', 'MCT_C']);
assert.deepEqual(separated.nearbyBots, []);
assert.deepEqual(separated.onlineBots, ['MCT_B', 'MCT_C']);
const bot = {
    username: 'MCT_A', entity: { position: new Vec3(0, 64, 0) },
    entities: {
        1: { type: 'player', username: 'MCT_B', position: new Vec3(4, 64, 0) },
        2: { type: 'player', username: 'MCT_C', position: new Vec3(500, 64, 0) },
    },
};
const local = partitionNearbyPlayers(getNearbyPlayerNames(bot), bot.username, ['MCT_A', 'MCT_B', 'MCT_C']);
assert.deepEqual(local.nearbyBots, ['MCT_B']);
assert.deepEqual(local.onlineBots, ['MCT_B', 'MCT_C']);
console.log('nearby state smoke: 7 checks passed');
