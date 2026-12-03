// Pure post-run acceptance. No world/model/file access and no eval.
// Parse the server's complete Inventory SNBT, not text after an item-id marker.
export const STONE_SET_ITEMS = Object.freeze(['stone_sword', 'stone_pickaxe', 'stone_axe', 'stone_shovel', 'stone_hoe']);
export const STONE_SET_SNBT_LIMITS = Object.freeze({ maxBytes: 65536, maxDepth: 32, maxNodes: 8192, maxStringChars: 16384 });

class SnbtError extends Error {
    constructor(code, message, offset = 0) { super(message); this.code = code; this.offset = offset; }
}
function responseValue(raw, maxBytes = STONE_SET_SNBT_LIMITS.maxBytes) {
    if (typeof raw !== 'string') throw new SnbtError('SNBT_INPUT_TYPE', 'Expected the original server response string.');
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) throw new SnbtError('SNBT_BYTE_LIMIT', `Response exceeds ${maxBytes} bytes.`);
    const text = raw.trim();
    const marker = ' has the following entity data:';
    // An entity name is a prefix, never a reason to search arbitrary later text
    // for a list. Malformed/truncated/multi-response bodies remain errors.
    const index = text.indexOf(marker);
    if (index >= 1 && index <= 256 && !/[\r\n\[\]{}]/.test(text.slice(0, index))) return text.slice(index + marker.length).trim();
    return text;
}
function numberNode(token, offset) {
    let type, text = token, integer = false;
    if (/^[+-]?\d+[bBsSlL]$/.test(token)) {
        type = { b: 'byte', s: 'short', l: 'long' }[token.at(-1).toLowerCase()];
        text = token.slice(0, -1); integer = true;
    } else if (/^[+-]?\d+$/.test(token)) { type = 'int'; integer = true; }
    else if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[fFdD]$/.test(token)) {
        type = token.at(-1).toLowerCase() === 'f' ? 'float' : 'double'; text = token.slice(0, -1);
    } else if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(token)) type = 'double';
    else return null;
    if (integer) {
        const value = BigInt(text);
        const bounds = { byte: [-128n, 127n], short: [-32768n, 32767n], int: [-2147483648n, 2147483647n], long: [-9223372036854775808n, 9223372036854775807n] }[type];
        if (value < bounds[0] || value > bounds[1]) throw new SnbtError('SNBT_NUMBER_RANGE', `Out-of-range ${type} literal.`, offset);
        return { kind: 'number', type, integer, value: value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null, raw: token };
    }
    const value = Number(text);
    if (!Number.isFinite(value)) throw new SnbtError('SNBT_NUMBER_RANGE', 'Non-finite numeric literal.', offset);
    if (type === 'float' && !Number.isFinite(Math.fround(value))) throw new SnbtError('SNBT_NUMBER_RANGE', 'Out-of-range float literal.', offset);
    return { kind: 'number', type, integer, value, raw: token };
}
function parseSnbt(text) {
    let cursor = 0, nodes = 0;
    const limits = STONE_SET_SNBT_LIMITS;
    const fail = (code, message) => { throw new SnbtError(code, message, cursor); };
    const whitespace = () => { while (cursor < text.length && /\s/.test(text[cursor])) cursor++; };
    const expect = char => { whitespace(); if (text[cursor] !== char) fail('SNBT_SYNTAX', `Expected ${char}.`); cursor++; };
    const quoted = () => {
        const quote = text[cursor++]; let result = '';
        while (cursor < text.length) {
            let char = text[cursor++];
            if (char === quote) return result;
            if (char === '\\') {
                if (cursor >= text.length) fail('SNBT_TRUNCATED', 'Incomplete string escape.');
                char = text[cursor++];
                if (char !== quote && char !== '\\') fail('SNBT_ESCAPE', 'Invalid SNBT string escape.');
            }
            if (char.charCodeAt(0) < 32) fail('SNBT_STRING_CONTROL', 'Unescaped control character in a string.');
            result += char;
            if (result.length > limits.maxStringChars) fail('SNBT_STRING_LIMIT', 'String exceeds the configured character budget.');
        }
        fail('SNBT_TRUNCATED', 'Unterminated quoted string.');
    };
    const token = () => { const start = cursor; while (cursor < text.length && /[A-Za-z0-9_.+\-]/.test(text[cursor])) cursor++; if (start === cursor) fail('SNBT_SYNTAX', 'Expected an unquoted token.'); return text.slice(start, cursor); };
    const nodeType = node => node.kind === 'number' ? node.type : node.kind === 'boolean' ? 'byte' : node.kind === 'typed_array' ? node.type + '_array' : node.kind;
    const value = depth => {
        whitespace();
        if (depth > limits.maxDepth) fail('SNBT_DEPTH_LIMIT', 'SNBT nesting exceeds the configured depth budget.');
        if (++nodes > limits.maxNodes) fail('SNBT_NODE_LIMIT', 'SNBT value count exceeds the configured node budget.');
        if (cursor >= text.length) fail('SNBT_TRUNCATED', 'Expected a value.');
        if (text[cursor] === '{') {
            cursor++; whitespace(); const fields = Object.create(null);
            if (text[cursor] === '}') { cursor++; return { kind: 'compound', value: fields }; }
            while (true) {
                whitespace();
                const key = text[cursor] === '"' || text[cursor] === "'" ? quoted() : token();
                if (Object.hasOwn(fields, key)) fail('SNBT_DUPLICATE_KEY', `Ambiguous duplicate compound key: ${key.slice(0, 80)}`);
                expect(':'); fields[key] = value(depth + 1); whitespace();
                if (text[cursor] === '}') { cursor++; break; }
                expect(','); whitespace();
                if (text[cursor] === '}') fail('SNBT_SYNTAX', 'Trailing compound comma.');
            }
            return { kind: 'compound', value: fields };
        }
        if (text[cursor] === '[') {
            cursor++; whitespace(); let arrayType = null;
            if (/[BIL]/.test(text[cursor] ?? '') && text[cursor + 1] === ';') { arrayType = text[cursor]; cursor += 2; whitespace(); }
            const elements = []; let elementType = null;
            if (text[cursor] === ']') { cursor++; return { kind: arrayType ? 'typed_array' : 'list', type: arrayType, value: elements }; }
            while (true) {
                const entry = value(depth + 1), type = nodeType(entry);
                if (arrayType && (entry.kind !== 'number' || !entry.integer || type !== { B: 'byte', I: 'int', L: 'long' }[arrayType])) fail('SNBT_ARRAY_TYPE', 'Typed array contains a mismatched numeric type.');
                if (!arrayType && elementType !== null && type !== elementType) fail('SNBT_LIST_TYPE', 'NBT lists must contain one tag type.');
                elementType = type; elements.push(entry); whitespace();
                if (text[cursor] === ']') { cursor++; break; }
                expect(','); whitespace();
                if (text[cursor] === ']') fail('SNBT_SYNTAX', 'Trailing list comma.');
            }
            return { kind: arrayType ? 'typed_array' : 'list', type: arrayType, value: elements };
        }
        if (text[cursor] === '"' || text[cursor] === "'") return { kind: 'string', value: quoted() };
        const start = cursor, literal = token();
        if (literal === 'true' || literal === 'false') return { kind: 'boolean', value: literal === 'true' };
        return numberNode(literal, start) ?? { kind: 'string', value: literal };
    };
    const root = value(0); whitespace();
    if (cursor !== text.length) fail('SNBT_TRAILING_DATA', 'Unexpected data after the SNBT value.');
    return root;
}
const integerValue = node => node?.kind === 'number' && node.integer && Number.isSafeInteger(node.value) ? node.value : null;
const stringValue = node => node?.kind === 'string' ? node.value : null;

/** Parse only, preserving original item boundaries and never searching nested id fields. */
export function parseInventorySnbt(inventorySnbt) {
    try {
        const root = parseSnbt(responseValue(inventorySnbt));
        if (root.kind !== 'list') throw new SnbtError('INVENTORY_NOT_LIST', 'Inventory must be a complete untyped SNBT list.');
        const inventory = [];
        for (const [index, entry] of root.value.entries()) {
            if (entry.kind !== 'compound') throw new SnbtError('INVENTORY_ITEM_TYPE', `Inventory entry ${index} is not an item compound.`);
            const fields = entry.value, id = stringValue(fields.id), count = integerValue(fields.Count);
            if (id === null || !/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(id)) throw new SnbtError('INVENTORY_ID_UNKNOWN', `Inventory entry ${index} has no valid top-level item id.`);
            if (count === null || count < 1) throw new SnbtError('INVENTORY_COUNT_UNKNOWN', `Inventory entry ${index} has no positive integer Count.`);
            if (fields.tag !== undefined && fields.tag.kind !== 'compound') throw new SnbtError('INVENTORY_TAG_TYPE', `Inventory entry ${index} has a non-compound tag.`);
            inventory.push({ index, id, count, damage: integerValue(fields.tag?.value?.Damage), damagePresent: fields.tag?.value?.Damage !== undefined });
        }
        return { status: 'known', inventory, failures: [] };
    } catch (error) {
        return { status: 'unknown', inventory: null, failures: [{ code: error.code ?? 'SNBT_PARSE_ERROR', field: 'inventorySnbt', message: error.message, offset: error.offset ?? null }] };
    }
}
function parseHealth(healthResponse) {
    try {
        const root = parseSnbt(responseValue(healthResponse, 1024));
        if (root.kind !== 'number' || !Number.isFinite(root.value)) throw new SnbtError('HEALTH_UNKNOWN', 'Health response is not a finite numeric tag.');
        return { known: true, value: root.value, failures: [] };
    } catch (error) { return { known: false, value: null, failures: [{ code: error.code ?? 'HEALTH_UNKNOWN', field: 'healthResponse', message: error.message, offset: error.offset ?? null }] }; }
}

/** Strict independent post-run acceptance; caller retains the original raw evidence. */
export function evaluateStoneSet({ inventorySnbt, healthResponse, stats, initialEmpty } = {}) {
    const parsed = parseInventorySnbt(inventorySnbt), health = parseHealth(healthResponse);
    const failures = [...parsed.failures, ...health.failures]; let unknown = parsed.status === 'unknown' || !health.known;
    const fail = (code, field, message, item = undefined) => failures.push({ code, field, ...(item ? { item } : {}), message });
    if (initialEmpty !== true) {
        if (initialEmpty !== false) unknown = true;
        fail(initialEmpty === false ? 'INITIAL_NOT_EMPTY' : 'INITIAL_EMPTY_UNKNOWN', 'initialEmpty', 'Initial empty inventory must have been independently established.');
    }
    if (health.known && health.value <= 0) fail('PLAYER_NOT_ALIVE', 'healthResponse', 'Player health must be positive.');
    const tools = STONE_SET_ITEMS.map(item => {
        const matching = parsed.inventory?.filter(entry => entry.id === 'minecraft:' + item) ?? [];
        const count = parsed.status === 'known' ? matching.reduce((sum, entry) => sum + entry.count, 0) : null;
        const damages = matching.map(entry => entry.damage);
        if (count !== null && count !== 1) fail(count === 0 ? 'TOOL_MISSING' : 'TOOL_COUNT_NOT_ONE', 'inventorySnbt', 'Exactly one tool must be simultaneously present.', item);
        for (const entry of matching) {
            if (entry.damage === null) { unknown = true; fail(entry.damagePresent ? 'DAMAGE_NOT_INTEGER' : 'DAMAGE_MISSING', 'inventorySnbt', 'Tool tag.Damage must be an explicit safe integer.', item); }
            else if (entry.damage < 0 || entry.damage > 130) fail('DAMAGE_OUT_OF_RANGE', 'inventorySnbt', 'Tool damage must be between 0 and 130 inclusive.', item);
        }
        return { item, id: 'minecraft:' + item, count, occurrences: parsed.status === 'known' ? matching.length : null, damage: matching.length === 1 ? matching[0].damage : null, damages };
    });
    const checkedStats = STONE_SET_ITEMS.map(item => {
        const matching = Array.isArray(stats) ? stats.filter(entry => entry && typeof entry === 'object' && (entry.item === item || entry.item === 'minecraft:' + item)) : [];
        const delta = matching.length === 1 && Number.isSafeInteger(matching[0].delta) ? matching[0].delta : null;
        if (delta === null) { unknown = true; fail('CRAFTED_STAT_UNKNOWN', 'stats', 'Exactly one integer crafted-stat delta is required per tool.', item); }
        else if (delta < 1) fail('CRAFTED_STAT_NOT_INCREASED', 'stats', 'Crafted-stat delta must be at least one.', item);
        return { item, delta, known: delta !== null };
    });
    const verified = failures.length === 0;
    return { verified, status: verified ? 'verified' : unknown ? 'unknown' : 'failed', initialEmpty: initialEmpty === true, inventoryStatus: parsed.status, health: { known: health.known, value: health.value }, tools, stats: checkedStats, failures, limits: { ...STONE_SET_SNBT_LIMITS } };
}

export default evaluateStoneSet;
