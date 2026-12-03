// Mechanical wire compaction only. This module never chooses a route, removes
// terrain samples, scores a plan, or summarizes the model's reasoning.
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const own = (value, key) => Object.prototype.hasOwnProperty.call(value ?? {}, key);
const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export function packTable(records = []) {
    const keys = [...new Set(records.flatMap(row => Object.keys(row)))];
    const constants = {};
    const columns = [];
    for (const key of keys) {
        if (records.length && records.every(row => own(row, key) && equal(row[key], records[0][key]))) constants[key] = clone(records[0][key]);
        else columns.push(key);
    }
    const missing = [];
    const rows = records.map((record, index) => columns.map((key, column) => {
        if (!own(record, key)) { missing.push([index, column]); return null; }
        return clone(record[key]);
    }));
    return { count: records.length, columns, constants, rows, ...(missing.length ? { missing } : {}) };
}

export function unpackTable(table) {
    const missing = new Set((table.missing ?? []).map(([row, column]) => `${row}:${column}`));
    return table.rows.map((row, index) => {
        const record = clone(table.constants);
        table.columns.forEach((key, column) => {
            if (!missing.has(`${index}:${column}`)) record[key] = clone(row[column]);
        });
        return record;
    });
}

export function packTerrainNetwork(network) {
    if (!network) return null;
    const { cells = [], edges = [], ...metadata } = network;
    const indices = new Map(cells.map((cell, index) => [`${cell.x},${cell.z}`, index]));
    const endpoint = value => Array.isArray(value) && value.length === 2 && indices.has(`${value[0]},${value[1]}`)
        ? indices.get(`${value[0]},${value[1]}`) : clone(value);
    return {
        ...clone(metadata),
        encoding: 'mct-terrain/table-v1',
        semantics: 'Each table row uses columns plus constants. Cell y is ground height; foot y is y+1. Edge from/to integers refer to zero-based cell rows; coordinate arrays remain literal. Every sampled cell and edge is included. Unknown is not passable evidence. Optional missing pairs distinguish absent properties from null.',
        cellTable: packTable(cells),
        edgeTable: packTable(edges.map(edge => ({ ...edge, ...(own(edge, 'from') ? { from: endpoint(edge.from) } : {}), ...(own(edge, 'to') ? { to: endpoint(edge.to) } : {}) }))),
    };
}

export function unpackTerrainNetwork(packed) {
    if (!packed) return null;
    const { encoding, semantics, cellTable, edgeTable, ...metadata } = packed;
    if (encoding !== 'mct-terrain/table-v1') throw new TypeError('unknown terrain encoding');
    const cells = unpackTable(cellTable);
    const endpoint = value => Number.isInteger(value) && cells[value] ? [cells[value].x, cells[value].z] : clone(value);
    const edges = unpackTable(edgeTable).map(edge => ({ ...edge, ...(own(edge, 'from') ? { from: endpoint(edge.from) } : {}), ...(own(edge, 'to') ? { to: endpoint(edge.to) } : {}) }));
    return { ...metadata, cells, edges };
}

// Observation adapters expose both payload and value for wire compatibility.
// Retain one exact copy only when the two are equal; unrelated fields survive.
export function compactObservations(observations = []) {
    return observations.map(source => {
        const observation = clone(source);
        if (own(observation, 'payload') && own(observation, 'value') && equal(observation.payload, observation.value)) {
            delete observation.payload;
            observation.payloadAlias = 'value';
        }
        return observation;
    });
}

// Preserve model choices, errors and factual results verbatim. Historical
// rationale/transport IDs remain available in the append-only event record;
// the model's durable note is retained separately, unchanged.
export function compactDecisionHistory(records = []) {
    return records.map(({ decisionId, choice, result }) => ({ decisionId, choice: clone(choice), result: clone(result) }));
}

export function packIdList(ids = []) {
    if (!Array.isArray(ids) || ids.length < 2 || !ids.every(id => typeof id === 'string')) return clone(ids);
    let prefix = ids[0];
    for (const id of ids.slice(1)) {
        let length = 0;
        while (length < prefix.length && length < id.length && prefix[length] === id[length]) length++;
        prefix = prefix.slice(0, length);
    }
    if (prefix.length < 16) return clone(ids);
    let suffix = ids[0].slice(prefix.length);
    for (const id of ids.slice(1)) {
        const remainder = id.slice(prefix.length);
        let length = 0;
        while (length < suffix.length && length < remainder.length && suffix[suffix.length - 1 - length] === remainder[remainder.length - 1 - length]) length++;
        suffix = length ? suffix.slice(-length) : '';
    }
    return { encoding: 'prefix-list-v1', prefix, ...(suffix ? { suffix } : {}), suffixes: ids.map(id => suffix ? id.slice(prefix.length, -suffix.length) : id.slice(prefix.length)) };
}

export function unpackIdList(value) {
    return value?.encoding === 'prefix-list-v1' ? value.suffixes.map(middle => value.prefix + middle + (value.suffix ?? '')) : clone(value);
}

export function compactBeliefs(beliefs = {}) {
    return Object.fromEntries(Object.entries(beliefs).map(([key, source]) => {
        const belief = clone(source);
        for (const field of ['sourceObservationIds', 'conflicts']) if (Array.isArray(belief[field])) belief[field] = packIdList(belief[field]);
        return [key, belief];
    }));
}

// Decision-sufficient projection: keep fact value and freshness/conflict
// semantics while moving full provenance arrays to the append-only record.
export function summarizeBeliefs(beliefs = {}) {
    return Object.fromEntries(Object.entries(beliefs).map(([key, source]) => {
        const belief = clone(source);
        const sourceIds = Array.isArray(belief.sourceObservationIds) ? belief.sourceObservationIds : [];
        const conflicts = Array.isArray(belief.conflicts) ? belief.conflicts : [];
        return [key, {
            key: belief.key ?? key,
            name: belief.name ?? key,
            predicate: belief.predicate ?? null,
            value: belief.value,
            status: belief.status ?? 'unknown',
            accepted: belief.accepted ?? null,
            ageMs: belief.ageMs ?? null,
            freshness: belief.freshness ?? null,
            freshnessMs: belief.freshnessMs ?? null,
            confidence: belief.confidence ?? null,
            observedAt: belief.observedAt ?? null,
            validUntil: belief.validUntil ?? null,
            sourceCount: sourceIds.length,
            conflictCount: conflicts.length,
            latestSourceObservationId: sourceIds.at(-1) ?? belief.sourceEventId ?? null,
            sourceEventId: belief.sourceEventId ?? null,
        }];
    }));
}

export function contractRevision(contract) {
    const text = JSON.stringify(contract ?? null);
    let hash = 2166136261;
    for (let index = 0; index < text.length; index++) { hash ^= text.charCodeAt(index); hash = Math.imul(hash, 16777619); }
    return `mct-contract-v2-${(hash >>> 0).toString(16)}`;
}

export function splitDecisionContext(context = {}) {
    const source = clone(context);
    const contract = source?.contract ?? null;
    if (source && typeof source === 'object') delete source.contract;
    return { context: source, contract };
}

export function decisionInstruction(contract, fallback = 'Return one JSON decision object matching schema. Do not return executable code or prose.') {
    if (!contract) return fallback;
    const body = { contractRevision: contract.contractRevision ?? null, tools: contract.tools ?? null, toolLimits: contract.toolLimits ?? null, limits: contract.limits ?? null, dataEncoding: contract.dataEncoding ?? null };
    return `${contract.instructions ?? fallback}\nNavigation contract (JSON): ${JSON.stringify(body)}`;
}

export function navigationContextMetrics(context) {
    const length = value => JSON.stringify(value ?? null).length;
    const dynamic = clone(context);
    if (dynamic && typeof dynamic === 'object') delete dynamic.contract;
    return {
        characters: length(context),
        dynamicCharacters: length(dynamic),
        terrainCharacters: length(context.terrain),
        observationCharacters: length(context.observations),
        beliefCharacters: length(context.beliefs),
        historyCharacters: length(context.history) + length(context.failureDecisionIds),
        staticContractCharacters: length(context.contract),
        terrainCellCount: context.terrain?.cellTable?.count ?? context.terrain?.cells?.length ?? 0,
        terrainEdgeCount: context.terrain?.edgeTable?.count ?? context.terrain?.edges?.length ?? 0,
        encoding: context.terrain?.encoding ?? null,
    };
}
