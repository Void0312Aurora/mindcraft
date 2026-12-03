import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { isImmediateThreat } from '../../src/utils/mcdata.js';

const bot = {
    entity: { id: 1, position: new Vec3(0, 64, 0) },
    lastDamageTime: 0,
};
const zombie = (x, z, extra = {}) => ({
    id: 2,
    name: 'zombie',
    type: 'mob',
    position: new Vec3(x, 64, z),
    ...extra,
});

assert.equal(isImmediateThreat(bot, zombie(10, 0), 16), false, 'a distant, idle hostile is not an immediate threat');
assert.equal(isImmediateThreat(bot, zombie(3, 0), 16), true, 'a hostile within striking distance is a threat');
assert.equal(isImmediateThreat(bot, zombie(10, 0, { target: bot.entity }), 16), true, 'an entity targeting the bot is a threat');
bot.lastDamageTime = Date.now();
assert.equal(isImmediateThreat(bot, zombie(10, 0), 16), true, 'recent damage makes a nearby hostile actionable');
assert.equal(isImmediateThreat(bot, zombie(10, 0), 8), false, 'the mode search radius still limits the threat');
bot.lastDamageTime = 0;
assert.equal(isImmediateThreat(bot, { name: 'cow', type: 'mob', position: new Vec3(1, 64, 0) }, 16), false, 'passive mobs are ignored');
assert.equal(isImmediateThreat(bot, { name: 'enderman', type: 'mob', position: new Vec3(10, 64, 0) }, 16), false, 'a neutral enderman is ignored until provoked');
bot.lastDamageTime = Date.now();
assert.equal(isImmediateThreat(bot, { name: 'enderman', type: 'mob', position: new Vec3(10, 64, 0) }, 16), true, 'a provoked neutral mob remains actionable after damage');
const botWithoutId = { entity: { position: new Vec3(0, 64, 0) }, lastDamageTime: 0 };
assert.equal(isImmediateThreat(botWithoutId, { name: 'zombie', type: 'mob', position: new Vec3(10, 64, 0), targetId: undefined }, 16), false, 'missing entity ids do not make every mob look targeted');
console.log('mode threat tests: PASS');
