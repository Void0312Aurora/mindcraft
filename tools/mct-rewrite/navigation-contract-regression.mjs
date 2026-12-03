import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createMineflayerCapabilityFacade } from '../../src/mct/adapters/minecraft/mineflayer-capability-facade.js';
import { RealCapabilityDrivers } from '../../src/mct/adapters/minecraft/real-capability-drivers.js';
import { CapabilityDriverBridge } from '../../src/mct/adapters/minecraft/capability-drivers.js';

class GoalNear {
    constructor(x, y, z, range) { Object.assign(this, { x, y, z, range }); }
}

const makePipeline = rawBot => {
    const facade = createMineflayerCapabilityFacade({ bot: rawBot, GoalNear });
    const real = new RealCapabilityDrivers({ bot: facade });
    const bridge = new CapabilityDriverBridge({ drivers: real.asDriverMap(), capabilities: ['navigate'] });
    return { facade, real, bridge };
};

const target = { x: 10, y: 64, z: -3 };
let receiverOk = false;
let gotoGoal = null;
const movingBot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    clearControlStates() {},
    pathfinder: {
        goto(goal) {
            receiverOk = this === movingBot.pathfinder;
            gotoGoal = goal;
            return new Promise(resolve => setTimeout(() => {
                movingBot.entity.position = { x: goal.x, y: goal.y, z: goal.z };
                resolve({ reached: true });
            }, 2));
        },
        stop() {},
    },
};
const success = makePipeline(movingBot);
const successResult = await success.bridge.execute({
    capability: 'navigate',
    intentId: 'intent:navigation-contract',
    taskId: 'task:navigation-contract',
    input: { target, range: 4, timeoutMs: 100, heartbeatMs: 10, metadata: { source: 'regression' } },
});
assert.equal(successResult.status, 'succeeded');
assert.equal(successResult.taskId, 'task:navigation-contract');
assert.equal(successResult.intentId, 'intent:navigation-contract');
assert.equal(receiverOk, true, 'goto must be called with the pathfinder receiver');
assert.deepEqual({ x: gotoGoal.x, y: gotoGoal.y, z: gotoGoal.z, range: gotoGoal.range }, { x: 10, y: 64, z: -3, range: 4 }, 'range must survive the complete driver pipeline');
assert.deepEqual(movingBot.entity.position, target, 'successful navigation must verify actual bot position');

const badPositionBot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    clearControlStates() {},
    pathfinder: { goto() { return Promise.resolve({ reached: true }); }, stop() {} },
};
const badPosition = makePipeline(badPositionBot);
const badPositionResult = await badPosition.bridge.execute({ capability: 'navigate', input: { target, range: 2, timeoutMs: 100 } });
assert.equal(badPositionResult.status, 'failed');
assert.ok(['CAPABILITY_FAILED', 'GOAL_NOT_REACHED'].includes(badPositionResult.error.code));
assert.ok(badPositionResult.error);

class FailingPathfinder extends EventEmitter {
    constructor(bot) { super(); this.bot = bot; this.stopCount = 0; this.nullGoalCount = 0; this.cancelled = false; }
    setGoal(goal) {
        if (goal === null) { this.nullGoalCount += 1; this.cancelled = true; return; }
        setTimeout(() => this.emit('path_failed', { code: 'PATH_FAILED', message: 'deterministic failure' }), 3);
        setTimeout(() => {
            if (!this.cancelled) this.bot.entity.position = { x: goal.x, y: goal.y, z: goal.z };
        }, 25);
        return undefined;
    }
    stop() { this.stopCount += 1; this.cancelled = true; }
}
const failingBot = { entity: { position: { x: 0, y: 64, z: 0 } }, clearControlStatesCount: 0, clearControlStates() { this.clearControlStatesCount += 1; } };
failingBot.pathfinder = new FailingPathfinder(failingBot);
const failing = makePipeline(failingBot);
const failedResult = await failing.bridge.execute({
    capability: 'navigate',
    taskId: 'task:failed-navigation',
    input: { target, range: 3, timeoutMs: 100 },
});
assert.equal(failedResult.status, 'failed');
assert.ok(['CAPABILITY_FAILED', 'GOAL_NOT_REACHED', 'PATH_FAILED'].includes(failedResult.error.code));
assert.ok(failingBot.pathfinder.stopCount >= 1, 'failed navigation must stop Pathfinder');
assert.ok(failingBot.pathfinder.nullGoalCount >= 1, 'failed navigation must clear the active goal');
assert.ok(failingBot.clearControlStatesCount >= 1, 'failed navigation must clear movement controls');
await new Promise(resolve => setTimeout(resolve, 40));
assert.deepEqual(failingBot.entity.position, { x: 0, y: 64, z: 0 }, 'failed navigation must not move after failure');

console.log(JSON.stringify({ ok: true, successStatus: successResult.status, failedStatus: failedResult.status, failedError: failedResult.error, goalRange: gotoGoal.range, cancellation: { stopCount: failingBot.pathfinder.stopCount, nullGoalCount: failingBot.pathfinder.nullGoalCount } }));
