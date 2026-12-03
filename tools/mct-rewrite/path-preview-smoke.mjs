import assert from 'node:assert/strict';
import { previewMineflayerPath } from '../../src/mct/adapters/minecraft/path-preview.js';
function botFor(status) {
    return {
        entity: { position: { x: 0, y: 100, z: 0 } },
        pathfinder: {
            movements: { name: 'shared-movements' },
            getPathFromTo() {
                let done = false;
                return {
                    next() {
                        if (done) return { done: true };
                        done = true;
                        return { done: false, value: { result: { status, cost: 4, path: [{ x: 0, y: 100, z: 0 }, { x: -8, y: 101, z: 8 }] } } };
                    },
                    return() { return { done: true }; },
                };
            },
            GoalNear: class GoalNear {},
        },
        mctGoalNear: class GoalNear {},
    };
}
const success = await previewMineflayerPath({ bot: botFor('success'), target: { x: -8, y: 101, z: 8 }, timeoutMs: 100 });
assert.equal(success.status, 'reachable');
assert.equal(success.path.length, 2);
const failed = await previewMineflayerPath({ bot: botFor('timeout'), target: { x: -8, y: 101, z: 8 }, timeoutMs: 100 });
assert.equal(failed.status, 'blocked');
const emptyBot = botFor('success');
emptyBot.pathfinder.getPathFromTo = () => {
    let yielded = false;
    return { next: () => yielded ? { done: true } : (yielded = true, { done: false, value: { result: { status: 'success', path: [] } } }), return: () => ({ done: true }) };
};
const alreadyThere = await previewMineflayerPath({ bot: emptyBot, target: { x: 0.5, y: 100, z: 0.5 }, range: 1 });
assert.equal(alreadyThere.status, 'reachable');
assert.equal(alreadyThere.alreadyWithinRange, true);
assert.deepEqual(alreadyThere.path, [], 'no synthetic movement or path is invented');
assert.deepEqual(alreadyThere.endpoint, { x: 0, y: 100, z: 0 });
const broadRange = await previewMineflayerPath({ bot: emptyBot, target: { x: -58, y: 100, z: 0 }, range: 64 });
assert.equal(broadRange.status, 'reachable');
assert.equal(broadRange.endpointDistance, 58);
const inconsistentEmpty = await previewMineflayerPath({ bot: emptyBot, target: { x: -58, y: 100, z: 0 }, range: 2 });
assert.equal(inconsistentEmpty.status, 'blocked', 'a provider success alone still does not prove the endpoint is within range');
const preabort = new AbortController();
preabort.abort();
assert.equal((await previewMineflayerPath({ bot: botFor('success'), target: { x: -8, y: 101, z: 8 }, signal: preabort.signal })).status, 'cancelled');
const abort = new AbortController();
let released = false;
const partialBot = botFor('partial');
partialBot.pathfinder.getPathFromTo = () => ({
    next() { abort.abort(); return { done: false, value: { result: { status: 'partial', path: [] } } }; },
    return() { released = true; return { done: true }; },
});
assert.equal((await previewMineflayerPath({ bot: partialBot, target: { x: -8, y: 101, z: 8 }, signal: abort.signal })).status, 'cancelled');
assert.equal(released, true);
console.log(JSON.stringify({ ok: true, success: success.status, successPoints: success.path.length, failure: failed.status, cancellationReleasesGenerator: true }));
