import { copy, exactKeys, finite, freeze, jsonValue, normalizeParticipants, own, text, vector, issue } from './common.js';

const TYPES = Object.freeze(['inventory', 'position', 'health', 'food', 'block']);
const OPTIONS = ['id', 'type', 'subject', 'dimension'];
const fields = {
    inventory: ['item', 'min', 'max', 'maxDamage'], position: ['target', 'radius'],
    health: ['min', 'max'], food: ['min', 'max'], block: ['position', 'block'],
};
const dimensionName = value => text(value, 'criterion.dimension').replace(/^minecraft:/, '');
const blockName = value => {
    const normalized = text(value, 'criterion.item/block').replace(/^minecraft:/, '');
    if (!normalized || !/^[a-z0-9_./:-]+$/.test(normalized)) throw issue('INVALID_GOAL_CONTRACT', 'item/block must be a concrete namespaced identifier.');
    return normalized;
};

export function normalizeCriteria(criteria, { participants, defaultSubject = null, prefix = 'criterion' } = {}) {
    const members = normalizeParticipants(participants);
    prefix = text(prefix, 'criteria.prefix', 128);
    if (!Array.isArray(criteria) || criteria.length > 128) throw issue('INVALID_GOAL_CONTRACT', 'criteria must be a bounded array.');
    jsonValue(criteria, 'criteria');
    const ids = new Set();
    const result = criteria.map((input, index) => {
        if (!TYPES.includes(input?.type)) throw issue('INVALID_GOAL_CONTRACT', `criteria[${index}].type is unsupported.`);
        exactKeys(input, [...OPTIONS, ...fields[input.type]], `criteria[${index}]`);
        const id = text(input.id ?? `${prefix}:${index}`, 'criterion.id');
        if (ids.has(id)) throw issue('INVALID_GOAL_CONTRACT', 'criterion IDs must be unique.');
        ids.add(id);
        const subject = text(input.subject ?? defaultSubject, 'criterion.subject');
        if (!['each', 'any', 'aggregate', ...members].includes(subject)) throw issue('INVALID_GOAL_CONTRACT', 'criterion.subject is not a participant.');
        if (subject === 'aggregate' && input.type !== 'inventory') throw issue('INVALID_GOAL_CONTRACT', 'aggregate is supported for inventory counts only.');
        const dimension = dimensionName(input.dimension);
        if (!dimension || !/^[a-z0-9_./:-]+$/.test(dimension)) throw issue('INVALID_GOAL_CONTRACT', 'criterion.dimension must be an explicit dimension identifier.');
        const result = { id, type: input.type, subject, dimension };
        if (input.type === 'inventory' || input.type === 'health' || input.type === 'food') {
            const count = input.type === 'inventory';
            if (count) result.item = blockName(input.item);
            if (!own(input, 'min') && !own(input, 'max')) {
                if (!count) throw issue('INVALID_GOAL_CONTRACT', `${input.type} needs min or max.`);
                result.min = 1;
            }
            if (own(input, 'min')) result.min = finite(input.min, 'criterion.min', { min: 0, max: count ? 1000000000 : 1000000, integer: count });
            if (own(input, 'max')) result.max = finite(input.max, 'criterion.max', { min: 0, max: count ? 1000000000 : 1000000, integer: count });
            if (result.min !== undefined && result.max !== undefined && result.min > result.max) throw issue('INVALID_GOAL_CONTRACT', 'criterion min exceeds max.');
            if (own(input, 'maxDamage')) result.maxDamage = finite(input.maxDamage, 'criterion.maxDamage', { min: 0, max: 1000000000, integer: true });
        } else if (input.type === 'position') {
            result.target = vector(input.target, 'criterion.target');
            result.radius = finite(input.radius ?? 0, 'criterion.radius', { min: 0, max: 30000000 });
        } else {
            result.position = vector(input.position, 'criterion.position');
            if (!Object.values(result.position).every(Number.isSafeInteger)) throw issue('INVALID_GOAL_CONTRACT', 'block position must use integer coordinates.');
            result.block = blockName(input.block);
        }
        return result;
    });
    return freeze(result);
}

export function normalizeGoalContract(input) {
    jsonValue(input, 'goal');
    exactKeys(input, ['id', 'objective', 'participants', 'acceptance', 'constraints', 'maxAgeMs'], 'goal');
    const participants = normalizeParticipants(input.participants);
    const acceptance = normalizeCriteria(input.acceptance, { participants, prefix: 'acceptance' });
    if (!acceptance.length) throw issue('INVALID_GOAL_CONTRACT', 'A root goal needs at least one acceptance criterion.');
    const constraints = normalizeCriteria(input.constraints ?? [], { participants, prefix: 'constraint' });
    const ids = [...acceptance, ...constraints].map(row => row.id);
    if (new Set(ids).size !== ids.length) throw issue('INVALID_GOAL_CONTRACT', 'acceptance and constraint IDs must be globally unique.');
    return freeze({ id: text(input.id, 'goal.id'), objective: text(input.objective, 'goal.objective', 4096),
        participants: copy(participants), acceptance: copy(acceptance), constraints: copy(constraints),
        maxAgeMs: finite(input.maxAgeMs ?? 5000, 'goal.maxAgeMs', { min: 1, max: 300000, integer: true }) });
}
export const GOAL_PREDICATE_TYPES = TYPES;
