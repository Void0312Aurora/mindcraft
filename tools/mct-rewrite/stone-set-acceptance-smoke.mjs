import assert from 'node:assert/strict';
import { evaluateStoneSet, parseInventorySnbt, STONE_SET_ITEMS, STONE_SET_SNBT_LIMITS } from './stone-set-acceptance.mjs';

// Pure fixture strings only. No original run file, world or model is touched.
const prefix = text => 'MCT_StoneSet has the following entity data: ' + text;
const stats = STONE_SET_ITEMS.map(item => ({ item, delta: 1 }));
const item = (name, damage = 0, count = 1) => `{Slot: 0b, id: "minecraft:${name}", Count: ${count}b, tag: {Damage: ${damage}}}`;
const inventory = (change = () => null) => prefix('[' + STONE_SET_ITEMS.map((name, index) => change(name, index) ?? item(name)).join(', ') + ']');
const fixture = overrides => ({ inventorySnbt: inventory(), healthResponse: prefix('20.0f'), stats: stats.map(row => ({ ...row })), initialEmpty: true, ...overrides });
let checks = 0;
function scenario(name, run) { run(); checks++; console.log('PASS ' + name); }
function reject(input, code, status = null) {
    const result = evaluateStoneSet(fixture(input));
    assert.equal(result.verified, false);
    if (status) assert.equal(result.status, status);
    assert(result.failures.some(failure => failure.code === code), `${code}: ${JSON.stringify(result.failures)}`);
    return result;
}
scenario('canonical server response verifies every tool, quantity, damage, health and crafted delta', () => {
    const result = evaluateStoneSet(fixture());
    assert.equal(result.verified, true);
    assert.equal(result.status, 'verified');
    assert.equal(result.health.value, 20);
    assert.equal(result.tools.length, 5);
    assert(result.tools.every(tool => tool.count === 1 && tool.damage === 0));
    assert.deepEqual(result.failures, []);
});
scenario('all field orders work with nested compounds, lists and numeric suffixes', () => {
    const snbt = inventory((name, index) => index % 2 === 0
        ? `{tag:{extra:{Damage:999, names:['a','b'], bytes:[B;1b,-2b], ints:[I;1,-2], longs:[L;1L,9223372036854775807L]},Damage:0s},Count:1b,id:'minecraft:${name}',Slot:${index}b}`
        : `{Count:1b,Slot:${index}b,tag:{Damage:130L,number:1.25d},id:"minecraft:${name}"}`);
    const result = evaluateStoneSet(fixture({ inventorySnbt: snbt, healthResponse: prefix('1.5F') }));
    assert.equal(result.verified, true);
    assert.deepEqual(result.tools.map(tool => tool.damage), [0, 130, 0, 130, 0]);
});
scenario('quoted braces, escaped quotes and backslashes cannot end an item', () => {
    const description = JSON.stringify('braces } ] { [ and "quoted" and \\slash; id: "minecraft:stone_axe"');
    const snbt = inventory(name => `{tag:{display:{Name:${description},Lore:[${description}]},Damage:0},id:"minecraft:${name}",Count:1b}`);
    const result = evaluateStoneSet(fixture({ inventorySnbt: snbt }));
    assert.equal(result.verified, true);
    assert(result.tools.every(tool => tool.occurrences === 1));
});
scenario('bare SNBT list and numeric scalar health are accepted', () => {
    assert.equal(evaluateStoneSet(fixture({ inventorySnbt: inventory().split('data: ')[1], healthResponse: '1f' })).verified, true);
});
scenario('tool damage 130 is usable; damage 131 and negative damage fail', () => {
    assert.equal(evaluateStoneSet(fixture({ inventorySnbt: inventory(name => item(name, 130)) })).verified, true);
    reject({ inventorySnbt: inventory((name, index) => index === 0 ? item(name, 131) : null) }, 'DAMAGE_OUT_OF_RANGE', 'failed');
    reject({ inventorySnbt: inventory((name, index) => index === 0 ? item(name, -1) : null) }, 'DAMAGE_OUT_OF_RANGE', 'failed');
});
scenario('missing and nonnumeric damage are unknown, never assumed zero', () => {
    for (const tag of ['', ',tag:{}', ',tag:{Nested:{Damage:0}}']) reject({ inventorySnbt: inventory((name, index) => index === 0 ? `{id:"minecraft:${name}",Count:1b${tag}}` : null) }, 'DAMAGE_MISSING', 'unknown');
    for (const damage of ['"0"', 'NaN', '0.0f', '{}', '[0]']) reject({ inventorySnbt: inventory((name, index) => index === 0 ? `{id:"minecraft:${name}",Count:1b,tag:{Damage:${damage}}}` : null) }, 'DAMAGE_NOT_INTEGER', 'unknown');
});
scenario('duplicate tool entries and aggregate Count greater than one fail', () => {
    const duplicate = prefix('[' + [...STONE_SET_ITEMS.map(name => item(name)), item('stone_axe')].join(',') + ']');
    const result = reject({ inventorySnbt: duplicate }, 'TOOL_COUNT_NOT_ONE', 'failed');
    assert.equal(result.tools.find(tool => tool.item === 'stone_axe').count, 2);
    reject({ inventorySnbt: inventory((name, index) => index === 0 ? item(name, 0, 2) : null) }, 'TOOL_COUNT_NOT_ONE', 'failed');
});
scenario('a complete inventory missing one target fails, unrelated nested ids do not substitute', () => {
    const snbt = prefix('[' + [...STONE_SET_ITEMS.slice(1).map(name => item(name)), '{id:"minecraft:stick",Count:1b,tag:{id:"minecraft:stone_sword",Damage:0}}'].join(',') + ']');
    const result = reject({ inventorySnbt: snbt }, 'TOOL_MISSING', 'failed');
    assert.equal(result.tools.find(tool => tool.item === 'stone_sword').count, 0);
});
scenario('missing or invalid top-level id/Count/tag produces unknown', () => {
    for (const first of ['{Count:1b,tag:{Damage:0}}', '{id:"minecraft:stone_sword",tag:{Damage:0}}', '{id:"minecraft:stone_sword",Count:"1",tag:{Damage:0}}', '{id:"minecraft:stone_sword",Count:1b,tag:"bad"}']) {
        const result = evaluateStoneSet(fixture({ inventorySnbt: prefix('[' + [first, ...STONE_SET_ITEMS.slice(1).map(name => item(name))].join(',') + ']') }));
        assert.equal(result.status, 'unknown'); assert.equal(result.verified, false);
    }
});
scenario('truncated strings, containers, invalid escapes, duplicate keys and trailing data are unknown', () => {
    for (const text of [inventory().slice(0, -1), '[{id:"minecraft:stone_sword', '[{id:"minecraft:stone_sword",Count:1b,tag:{Damage:0}}', '[{id:"bad\\q",Count:1b}]', '[{id:"minecraft:stone_sword",id:"minecraft:stone_axe",Count:1b}]', inventory() + ' trailing', '[{id:"minecraft:stone_sword",Count:1b,}]']) {
        const result = evaluateStoneSet(fixture({ inventorySnbt: text }));
        assert.equal(result.status, 'unknown'); assert.equal(result.verified, false);
    }
});
scenario('mixed list types and invalid typed array suffixes are unknown', () => {
    for (const extra of ['[1,"two"]', '[B;1]', '[I;1L]', '[L;1b]']) {
        const result = evaluateStoneSet(fixture({ inventorySnbt: inventory((name, index) => index === 0 ? `{id:"minecraft:${name}",Count:1b,tag:{Damage:0,extra:${extra}}}` : null) }));
        assert.equal(result.status, 'unknown'); assert.equal(result.verified, false);
    }
});
scenario('byte/depth/node/string budgets return unknown', () => {
    reject({ inventorySnbt: '[' + ' '.repeat(STONE_SET_SNBT_LIMITS.maxBytes) + ']' }, 'SNBT_BYTE_LIMIT', 'unknown');
    const deep = '{nest:'.repeat(STONE_SET_SNBT_LIMITS.maxDepth + 2) + '0' + '}'.repeat(STONE_SET_SNBT_LIMITS.maxDepth + 2);
    reject({ inventorySnbt: inventory((name, index) => index === 0 ? `{id:"minecraft:${name}",Count:1b,tag:{Damage:0,extra:${deep}}}` : null) }, 'SNBT_DEPTH_LIMIT', 'unknown');
    const wide = '[' + Array(STONE_SET_SNBT_LIMITS.maxNodes + 1).fill('0').join(',') + ']';
    reject({ inventorySnbt: wide }, 'SNBT_NODE_LIMIT', 'unknown');
    const text = 'x'.repeat(STONE_SET_SNBT_LIMITS.maxStringChars + 1);
    reject({ inventorySnbt: inventory((name, index) => index === 0 ? `{id:"minecraft:${name}",Count:1b,tag:{Damage:0,extra:"${text}"}}` : null) }, 'SNBT_STRING_LIMIT', 'unknown');
});
scenario('numeric overflow and malformed root types cannot verify', () => {
    reject({ inventorySnbt: inventory((name, index) => index === 0 ? `{id:"minecraft:${name}",Count:128b,tag:{Damage:0}}` : null) }, 'SNBT_NUMBER_RANGE', 'unknown');
    reject({ inventorySnbt: '{}' }, 'INVENTORY_NOT_LIST', 'unknown');
    reject({ inventorySnbt: null }, 'SNBT_INPUT_TYPE', 'unknown');
    reject({ inventorySnbt: '[B;1b]' }, 'INVENTORY_NOT_LIST', 'unknown');
});
scenario('health must be known and positive, not an error containing a number', () => {
    reject({ healthResponse: prefix('0.0f') }, 'PLAYER_NOT_ALIVE', 'failed');
    reject({ healthResponse: prefix('-1f') }, 'PLAYER_NOT_ALIVE', 'failed');
    for (const value of [null, 'No entity was found', 'Error 20', prefix('NaNf'), prefix('20f trailing')]) {
        const result = evaluateStoneSet(fixture({ healthResponse: value }));
        assert.equal(result.status, 'unknown'); assert.equal(result.verified, false);
    }
});
scenario('all five crafted deltas are required exactly once and must be integers', () => {
    reject({ stats: stats.slice(1) }, 'CRAFTED_STAT_UNKNOWN', 'unknown');
    reject({ stats: [...stats, { item: 'stone_axe', delta: 1 }] }, 'CRAFTED_STAT_UNKNOWN', 'unknown');
    for (const delta of [null, '1', 1.5, NaN, Infinity]) reject({ stats: stats.map((row, index) => index ? row : { ...row, delta }) }, 'CRAFTED_STAT_UNKNOWN', 'unknown');
    reject({ stats: stats.map((row, index) => index ? row : { ...row, delta: 0 }) }, 'CRAFTED_STAT_NOT_INCREASED', 'failed');
    assert.equal(evaluateStoneSet(fixture({ stats: stats.map(row => ({ ...row, item: 'minecraft:' + row.item, delta: 2 })) })).verified, true);
});
scenario('initial empty state is strict, and input evidence is never mutated', () => {
    reject({ initialEmpty: false }, 'INITIAL_NOT_EMPTY', 'failed');
    reject({ initialEmpty: undefined }, 'INITIAL_EMPTY_UNKNOWN', 'unknown');
    reject({ initialEmpty: 'true' }, 'INITIAL_EMPTY_UNKNOWN', 'unknown');
    const evidence = fixture(), before = JSON.stringify(evidence);
    evaluateStoneSet(evidence);
    assert.equal(JSON.stringify(evidence), before);
    assert.equal(parseInventorySnbt(inventory()).inventory.length, 5);
});
console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, checks, originalRunModified: false }));
