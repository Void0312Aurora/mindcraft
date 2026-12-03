import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { isGroundLevelWoodTarget, woodClusterFor, workCellKey } from '../../src/agent/library/skills.js';

const bot = { entity: { position: new Vec3(0.5, 64, 0.5) } };
const block = (name, y) => ({ name, position: new Vec3(0, y, 0) });

assert.equal(isGroundLevelWoodTarget(bot, block('oak_log', 64), 64), true,
    'the base log is a valid target');
assert.equal(isGroundLevelWoodTarget(bot, block('oak_log', 65), 64), true,
    'the second trunk log remains a valid target');
assert.equal(isGroundLevelWoodTarget(bot, block('oak_log', 66), 64), false,
    'the third log is not treated as a reason to climb the crown');
assert.equal(isGroundLevelWoodTarget(bot, block('oak_leaves', 66), 64), true,
    'the height guard only applies to wood targets');
assert.equal(isGroundLevelWoodTarget(bot, block('stone', 90), 64), true,
    'non-wood collection keeps its normal target semantics');
assert.equal(isGroundLevelWoodTarget(bot, block('oak_log', 66), 66), true,
    'a caller can explicitly set a new ground level after a real elevation change');

const treeBlocks = new Map([
    ['10,64,10', 'oak_log'], ['10,65,10', 'oak_log'], ['10,66,10', 'oak_log'],
    ['11,66,10', 'oak_log'], ['12,66,10', 'oak_log'],
    ['20,64,10', 'oak_log'], ['20,65,10', 'oak_log'],
]);
const treeBot = {
    blockAt(position) {
        const name = treeBlocks.get(`${position.x},${position.y},${position.z}`) || 'air';
        return { name, position: new Vec3(position.x, position.y, position.z) };
    },
};
const lower = { name: 'oak_log', position: new Vec3(10, 64, 10) };
const upper = { name: 'oak_log', position: new Vec3(11, 66, 10) };
const otherTree = { name: 'oak_log', position: new Vec3(20, 64, 10) };
const lowerCluster = woodClusterFor(treeBot, lower);
const upperCluster = woodClusterFor(treeBot, upper);
const otherCluster = woodClusterFor(treeBot, otherTree);
assert.equal(lowerCluster.key, 'tree:10,64,10', 'tree identity is anchored at the lowest connected log');
assert.equal(upperCluster.key, lowerCluster.key, 'all connected logs share one tree identity');
assert.notEqual(otherCluster.key, lowerCluster.key, 'separate trunks get separate tree identities');
assert.equal(workCellKey({ x: 4, y: 70, z: -2 }), 'cell:4,70,-2',
    'work targets use an exact physical cell key');

console.log(JSON.stringify({ ok: true, checks: 10 }));
