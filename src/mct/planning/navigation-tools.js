// Read-only navigation tools. The caller/LLM owns route and recovery choices.
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const positive = value => finite(value) && value > 0;
const count = value => Number.isSafeInteger(value) && value > 0;
const positionOf = value => {
    const point = value?.position ?? value?.pos ?? value;
    return object(point) && ['x', 'y', 'z'].every(key => finite(point[key]))
        ? { x: point.x, y: point.y, z: point.z } : null;
};

function copy(value, limit = 1024, depth = 0) {
    if (depth > 10) return '[truncated]';
    if (typeof value === 'string') return value.slice(0, 8192);
    if (Array.isArray(value)) return value.slice(0, limit).map(item => copy(item, limit, depth + 1));
    if (object(value)) return Object.fromEntries(Object.entries(value).slice(0, 128)
        .filter(([key, item]) => key !== 'signal' && typeof item !== 'function')
        .map(([key, item]) => [key, copy(item, limit, depth + 1)]));
    return value;
}

const failure = (status, code, message, extra = {}) => ({
    ok: false, status, reason: code.toLowerCase(), error: { code, message }, ...extra,
});

function invalid(code, field, received, allowed, message, details = {}) {
    return failure('invalid_input', code, message, {
        error: { code, message, field, received: received === undefined ? null : copy(received), allowed, details },
    });
}

function errorResult(error) {
    const code = String(error?.code ?? '').toUpperCase();
    if (error?.name === 'AbortError' || ['ABORTED', 'CANCELLED'].includes(code)) return failure('cancelled', 'CANCELLED', 'Tool call cancelled.');
    if (['TIMEOUT', 'TIMED_OUT', 'ETIMEDOUT'].includes(code)) return failure('timeout', 'TIMEOUT', 'Tool timed out; world reachability is undetermined.');
    return failure('failed', code || 'ADAPTER_FAILED', String(error?.message ?? error ?? 'Adapter failed.').slice(0, 1024));
}

// Late results are consumed but never returned or committed after cancellation.
function invoke(operation, { signal, timeoutMs = null } = {}) {
    if (signal?.aborted) return Promise.resolve(failure('cancelled', 'CANCELLED', 'Tool call cancelled.'));
    return new Promise(resolve => {
        let settled = false;
        let timer = null;
        const controller = new AbortController();
        const finish = result => {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            signal?.removeEventListener?.('abort', onAbort);
            resolve(result);
        };
        const onAbort = () => {
            finish(failure('cancelled', 'CANCELLED', 'Tool call cancelled.'));
            controller.abort(signal?.reason);
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        if (signal?.aborted) return onAbort();
        if (timeoutMs !== null) timer = setTimeout(() => {
            finish(failure('timeout', 'TIMEOUT', 'Preview budget expired; world reachability is undetermined.'));
            controller.abort('preview_timeout');
        }, timeoutMs);
        Promise.resolve().then(() => settled ? undefined : operation(controller.signal)).then(
            value => finish({ ok: true, value }), error => finish(errorResult(error)),
        );
    });
}

function unwrap(raw) {
    if (raw?.ok === false) {
        const result = errorResult(raw.error ?? { code: raw.status, message: raw.reason });
        if (['cancelled', 'timeout', 'unknown', 'unavailable', 'information_required', 'invalid_input'].includes(raw.status)) result.status = raw.status;
        return { failure: result };
    }
    return { value: raw?.ok === true && raw.value !== undefined ? raw.value : raw };
}

const methodOf = (adapter, names) => {
    const name = names.find(key => typeof adapter?.[key] === 'function');
    return name ? adapter[name].bind(adapter) : null;
};

export class NavigationTools {
    constructor({ worldAdapter, now = () => Date.now(), maxQueryArea = 65536, maxCells = 1024, previewTimeoutMs = 5000, maxPreviewTimeoutMs = 10000 } = {}) {
        if (!object(worldAdapter)) throw new TypeError('worldAdapter is required.');
        if (typeof now !== 'function') throw new TypeError('now must be a function.');
        if (!positive(maxQueryArea) || !count(maxCells) || !positive(previewTimeoutMs) || !positive(maxPreviewTimeoutMs)
            || previewTimeoutMs > maxPreviewTimeoutMs || maxPreviewTimeoutMs > 2147483647) throw new TypeError('Invalid navigation tool budgets.');
        Object.assign(this, { worldAdapter, now, maxQueryArea, maxCells, previewTimeoutMs, maxPreviewTimeoutMs });
        this.latestNetwork = null;
        this.querySequence = 0;
    }

    describeLimits() {
        return {
            route_preview: {
                timeoutMs: { default: this.previewTimeoutMs, minimumExclusive: 0, maximum: this.maxPreviewTimeoutMs, unit: 'ms' },
                range: { default: 1, minimumExclusive: 0, maximum: 64, unit: 'blocks', meaning: 'arrival radius around target, NOT maximum travel distance; omit for default. For the final goal use a radius no larger than goal.radius.' },
                tolerance: { default: 16, minimumExclusive: 0, maximum: 64, unit: 'horizontal blocks' },
                target: { x: 'finite number', z: 'finite number', y: 'finite foot-height number OR null; null is valid and requires queried surface facts' },
                note: 'Preview timeout is distinct from the outer toolTimeoutMs budget; no input is silently clamped.',
            },
            terrain_query: {
                maxQueryArea: this.maxQueryArea,
                maxCells: this.maxCells,
                resolution: { default: 4, minimum: 1, unit: 'blocks' },
                gridCountFormula: '(floor((maxX-minX)/resolution)+1)*(floor((maxZ-minZ)/resolution)+1)',
                scanCellLimit: this.maxCells * 16,
                bbox: 'finite minX<maxX and minZ<maxZ; choose region and precision yourself',
            },
        };
    }

    async observe(input = {}, { signal } = {}) {
        const fail = (status, code, message) => failure(status, code, message, { observations: [], position: null, dimension: null });
        if (signal?.aborted) return fail('cancelled', 'CANCELLED', 'Observation cancelled.');
        if (!object(input)) return fail('invalid_input', 'INVALID_INPUT', 'Observation input must be an object.');
        const maxItems = input.maxItems ?? Math.min(64, this.maxCells);
        if (!count(maxItems) || maxItems > this.maxCells || (input.radius !== undefined && !positive(input.radius))
            || (input.center !== undefined && !positionOf(input.center))) return fail('invalid_input', 'INVALID_INPUT', 'Invalid observation bounds.');
        const method = methodOf(this.worldAdapter, ['observe', 'snapshot', 'collectSnapshot', 'read']);
        if (!method) return fail('unavailable', 'OBSERVATION_UNAVAILABLE', 'World adapter has no observation method.');
        const result = await invoke(combined => method({ ...copy(input), maxItems, signal: combined }, { signal: combined }), { signal });
        if (!result.ok) return { ...result, observations: [], position: null, dimension: null };
        if (signal?.aborted) return fail('cancelled', 'CANCELLED', 'Observation cancelled.');
        const unwrapped = unwrap(result.value);
        if (unwrapped.failure) return { ...unwrapped.failure, observations: [], position: null, dimension: null };
        const value = unwrapped.value;
        const rows = Array.isArray(value) ? value : Array.isArray(value?.observations) ? value.observations : value ? [value] : [];
        const observations = rows.slice(0, maxItems).map(row => copy(row, maxItems));
        let position = positionOf(value);
        let dimension = typeof value?.dimension === 'string' ? value.dimension : null;
        const preferred = [...observations].reverse().filter(row => ['self_state', 'position'].includes(row?.kind ?? row?.type));
        for (const row of [...preferred, ...observations]) {
            const payload = row?.payload ?? row?.value ?? row?.data ?? row;
            position ??= positionOf(payload);
            dimension ??= typeof payload?.dimension === 'string' ? payload.dimension : null;
        }
        return { ok: true, status: 'observed', observations, position, dimension, observedAt: this.now(), truncated: rows.length > maxItems };
    }

    _queryInput(input) {
        if (!object(input)) return failure('invalid_input', 'INVALID_INPUT', 'Terrain input must be an object.');
        let bbox = input.bbox;
        if (bbox === undefined && object(input.center) && finite(input.center.x) && finite(input.center.z) && positive(input.radius)) {
            bbox = { minX: input.center.x - input.radius, maxX: input.center.x + input.radius, minZ: input.center.z - input.radius, maxZ: input.center.z + input.radius };
        }
        if (!object(bbox) || !['minX', 'maxX', 'minZ', 'maxZ'].every(key => finite(bbox[key]))
            || bbox.minX >= bbox.maxX || bbox.minZ >= bbox.maxZ) return invalid('INVALID_BBOX', 'bbox', bbox, this.describeLimits().terrain_query.bbox, 'Provide finite ordered bbox bounds or center and positive radius.');
        const area = (bbox.maxX - bbox.minX) * (bbox.maxZ - bbox.minZ);
        if (!positive(area) || area > this.maxQueryArea) return invalid('QUERY_AREA_EXCEEDED', 'bbox', bbox, { maxArea: this.maxQueryArea }, 'Terrain query exceeds the area budget.', { area });
        const resolution = input.resolution === undefined ? 4 : input.resolution;
        const scanStep = input.scanStep === undefined ? resolution : input.scanStep;
        const maxCells = input.maxCells === undefined ? this.maxCells : input.maxCells;
        for (const [field, value] of [['resolution', resolution], ['scanStep', scanStep]]) {
            if (!positive(value) || value < 1) return invalid('INVALID_QUERY_BUDGET', field, value, { minimum: 1 }, `${field} must be a finite number of at least 1.`);
        }
        if (!count(maxCells) || maxCells > this.maxCells) return invalid('INVALID_QUERY_BUDGET', 'maxCells', maxCells, { minimum: 1, maximum: this.maxCells, integer: true }, 'maxCells exceeds the configured query limit.');
        if (input.maxSlope !== undefined && !positive(input.maxSlope)) return invalid('INVALID_QUERY_BUDGET', 'maxSlope', input.maxSlope, 'finite number greater than 0', 'maxSlope must be a positive number.');
        const size = step => (Math.floor((bbox.maxX - bbox.minX) / step) + 1) * (Math.floor((bbox.maxZ - bbox.minZ) / step) + 1);
        const estimatedCells = size(resolution);
        const estimatedScanCells = size(scanStep);
        if (!Number.isSafeInteger(estimatedCells) || estimatedCells > maxCells || !Number.isSafeInteger(estimatedScanCells) || estimatedScanCells > maxCells * 16) {
            return invalid('QUERY_CELL_BUDGET_EXCEEDED', 'bbox/resolution', { bbox, resolution, scanStep }, { maxCells, maxScanCells: maxCells * 16 }, 'Terrain grid or scan exceeds the cell budget; choose query bounds or precision within these limits.', { estimatedCells, estimatedScanCells, formula: this.describeLimits().terrain_query.gridCountFormula });
        }
        return { ok: true, request: { bbox: { minX: bbox.minX, maxX: bbox.maxX, minZ: bbox.minZ, maxZ: bbox.maxZ }, resolution, scanStep, maxCells, ...(input.maxSlope === undefined ? {} : { maxSlope: input.maxSlope }) } };
    }

    async terrainQuery(input = {}, { signal } = {}) {
        if (signal?.aborted) return failure('cancelled', 'CANCELLED', 'Terrain query cancelled.');
        const validated = this._queryInput(input);
        if (!validated.ok) return validated;
        const sequence = ++this.querySequence;
        this.latestNetwork = null;
        const method = methodOf(this.worldAdapter, ['terrainQuery', 'surfaceQuery', 'querySurface']);
        if (!method) return failure('unavailable', 'TERRAIN_QUERY_UNAVAILABLE', 'World adapter has no terrain query method.');
        const result = await invoke(combined => method({ ...validated.request, signal: combined }, { signal: combined }), { signal });
        if (!result.ok) return result;
        if (signal?.aborted) return failure('cancelled', 'CANCELLED', 'Terrain query cancelled.');
        if (sequence !== this.querySequence) return failure('stale', 'STALE_QUERY', 'A newer terrain query superseded this result.');
        const unwrapped = unwrap(result.value);
        if (unwrapped.failure) return unwrapped.failure;
        const raw = unwrapped.value?.network ?? unwrapped.value;
        if (!object(raw) || !Array.isArray(raw.cells)) return failure('failed', 'INVALID_NETWORK', 'Adapter must return a surface network with cells.');
        const { bbox, maxCells } = validated.request;
        const cells = raw.cells.filter(cell => object(cell) && finite(cell.x) && finite(cell.z)
            && cell.x >= bbox.minX && cell.x <= bbox.maxX && cell.z >= bbox.minZ && cell.z <= bbox.maxZ).slice(0, maxCells).map(cell => ({
            ...copy(cell, 16), loaded: cell.loaded === true, unknown: cell.unknown === true || cell.loaded !== true || !finite(cell.y),
        }));
        const edges = Array.isArray(raw.edges) ? raw.edges.slice(0, maxCells * 4).map(edge => copy(edge, 16)) : [];
        const network = {
            kind: 'surface_network', revision: raw.revision ?? null, bbox: { ...bbox }, resolution: validated.request.resolution, cells, edges,
            stats: { cellCount: cells.length, edgeCount: edges.length, unknownCount: cells.filter(cell => cell.unknown).length, loadedRatio: cells.length ? cells.filter(cell => cell.loaded).length / cells.length : 0 },
            truncated: raw.truncated === true || raw.cells.length > cells.length || (raw.edges?.length ?? 0) > edges.length,
        };
        this.latestNetwork = copy(network, this.maxCells * 4);
        return { ok: true, status: 'queried', network: copy(network, this.maxCells * 4), queriedAt: this.now() };
    }

    async preview(input = {}, { signal } = {}) {
        if (signal?.aborted) return failure('cancelled', 'CANCELLED', 'Preview cancelled.');
        const target = input?.target;
        if (!object(input) || !object(target)) return invalid('INVALID_TARGET', 'target', target, 'object with finite x/z and numeric or null y', 'Provide a target object.');
        for (const key of ['x', 'z']) if (!finite(target[key])) return invalid('INVALID_TARGET', `target.${key}`, target[key], 'finite number', `target.${key} must be a finite number.`);
        if (target.y !== null && target.y !== undefined && !finite(target.y)) return invalid('INVALID_TARGET', 'target.y', target.y, 'finite foot-height number or null', 'null Y is valid; other Y values must be finite numbers.');
        const range = input.range === undefined ? 1 : input.range;
        const timeoutMs = input.timeoutMs === undefined ? this.previewTimeoutMs : input.timeoutMs;
        const tolerance = target.tolerance === undefined ? 16 : target.tolerance;
        if (!positive(timeoutMs) || timeoutMs > this.maxPreviewTimeoutMs) return invalid('INVALID_PREVIEW_BUDGET', 'timeoutMs', timeoutMs, this.describeLimits().route_preview.timeoutMs, `Preview timeoutMs must be greater than 0 and at most ${this.maxPreviewTimeoutMs} ms; y=null is unrelated to this error.`);
        if (!positive(range) || range > 64) return invalid('INVALID_PREVIEW_BUDGET', 'range', range, this.describeLimits().route_preview.range, 'Preview range must be greater than 0 and at most 64 blocks.');
        if (!positive(tolerance) || tolerance > 64) return invalid('INVALID_PREVIEW_BUDGET', 'target.tolerance', tolerance, this.describeLimits().route_preview.tolerance, 'Surface tolerance must be greater than 0 and at most 64 horizontal blocks.');
        if (input.position !== undefined && !positionOf(input.position)) return invalid('INVALID_PREVIEW_BUDGET', 'position', input.position, '{x:number,y:number,z:number}', 'Preview position requires three finite numbers.');
        const requested = { x: target.x, y: target.y ?? null, z: target.z, tolerance };
        let resolved = positionOf(target);
        let surface = null;
        if (requested.y === null) {
            if (!this.latestNetwork) return failure('information_required', 'TERRAIN_QUERY_REQUIRED', 'Query a surface network before resolving y=null.', { requested, target: null, resolved: null, range });
            let nearest = null;
            for (const cell of this.latestNetwork.cells) {
                if (cell.loaded !== true || cell.unknown === true || cell.passable !== true || cell.headClear === false
                    || !['x', 'y', 'z'].every(key => finite(cell[key]))) continue;
                // Surface cell.y is ground. Convert exactly once; explicit y already denotes feet.
                const feet = { x: cell.x + 0.5, y: cell.y + 1, z: cell.z + 0.5 };
                const distance = Math.hypot(feet.x - requested.x, feet.z - requested.z);
                if (distance <= tolerance && (!nearest || distance < nearest.distance)) nearest = { cell, feet, distance };
            }
            if (!nearest) return failure('unknown', 'SURFACE_UNRESOLVED', 'No loaded standable surface was observed within tolerance; more information is required.', { requested, target: null, resolved: null, range, networkRevision: this.latestNetwork.revision });
            resolved = nearest.feet;
            surface = { ...copy(nearest.cell, 16), horizontalOffset: nearest.distance, networkRevision: this.latestNetwork.revision };
        }
        const metadata = { requested, target: resolved, resolved: { ...resolved }, range, timeoutMs, surface };
        const method = methodOf(this.worldAdapter, ['previewNavigation']);
        if (!method) return failure('unavailable', 'PATH_PREVIEW_UNAVAILABLE', 'World adapter has no real navigation preview method.', metadata);
        const result = await invoke(combined => method({ target: { ...resolved }, range, timeoutMs, ...(input.position === undefined ? {} : { position: positionOf(input.position) }), signal: combined }, { signal: combined }), { signal, timeoutMs });
        if (!result.ok) return { ...result, ...metadata };
        if (signal?.aborted) return { ...failure('cancelled', 'CANCELLED', 'Preview cancelled.'), ...metadata };
        const unwrapped = unwrap(result.value);
        if (unwrapped.failure) return { ...unwrapped.failure, ...metadata };
        const raw = unwrapped.value;
        if (!object(raw) || typeof raw.status !== 'string') return failure('failed', 'INVALID_PREVIEW', 'Adapter must return a real dry-run result.', metadata);
        const preview = copy(raw, Math.max(32, this.maxCells * 4));
        const timedOut = ['timeout', 'timed_out'].includes(raw.status) || raw.pathfinderStatus === 'timeout' || raw.reason === 'pathfinder_timeout';
        const status = timedOut ? 'timeout' : ['reachable', 'blocked', 'unknown', 'unavailable', 'cancelled'].includes(raw.status) ? raw.status : 'unknown';
        return { ok: status === 'reachable', status, ...metadata, preview, reason: timedOut ? 'pathfinder_timeout' : raw.reason ?? null, previewedAt: this.now(), truncated: Array.isArray(raw.path) && raw.path.length > preview.path.length };
    }
}

export default NavigationTools;
