// Runtime-neutral structured model gateway.
// Providers are injected callables/objects; this module never imports a model SDK,
// executes model text, or reaches the legacy Agent/Prompter stack.
import {
    ContractError,
    copy,
    ensureRecord,
    finiteNumber,
    isContract,
    isRecord,
    list,
    record,
    text,
} from '../../core/base.js';
import {
    createDecision,
    isDecision,
    validateDecision,
} from '../../core/contracts.js';
import { createId, validateId } from '../../core/ids.js';
import { decisionInstruction } from '../../runtime/navigation-context.js';

export const DECISION_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['intentId', 'choice'],
    properties: Object.freeze({
        intentId: { type: 'string', description: 'Stable ID of an intent present in DecisionContext.' },
        choice: { description: 'Structured action choice. This value is data, never executable text.' },
        rationale: { type: 'string' },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
        status: { type: 'string', enum: ['proposed', 'accepted', 'rejected', 'superseded'] },
        evidenceIds: { type: 'array', items: { type: 'string' } },
    }),
});

export const MODEL_REQUEST_KIND = 'decision';
export const GATEWAY_STATUSES = Object.freeze(['accepted', 'repair_required', 'stale']);

function clone(value) {
    return value === undefined ? undefined : copy(value);
}

function parseInteger(value, field, defaultValue) {
    return finiteNumber(value, field, { integer: true, min: 0, defaultValue });
}

function truncateString(value, maxLength) {
    if (typeof value !== 'string') return value;
    if (maxLength <= 0) return '';
    return value.length <= maxLength ? value : `${value.slice(0, Math.max(0, maxLength - 1))}…`;
}

function clipValue(value, { maxStringLength, maxDepth, depth = 0 } = {}) {
    if (typeof value === 'string') return truncateString(value, maxStringLength);
    if (value === null || typeof value !== 'object') return value;
    if (depth >= maxDepth) return '[clipped]';
    if (Array.isArray(value)) return value.map(item => clipValue(item, { maxStringLength, maxDepth, depth: depth + 1 }));
    const result = {};
    for (const [key, item] of Object.entries(value)) {
        result[key] = clipValue(item, { maxStringLength, maxDepth, depth: depth + 1 });
    }
    return result;
}

function intentIdFrom(value) {
    if (typeof value === 'string') return value;
    if (isRecord(value) && typeof value.id === 'string') return value.id;
    return null;
}

function collectIntentIds(context) {
    const ids = new Set();
    for (const value of [context.intentId, context.intent]) {
        const id = intentIdFrom(value);
        if (id) ids.add(id);
    }
    for (const value of context.intentIds ?? []) {
        const id = intentIdFrom(value);
        if (id) ids.add(id);
    }
    for (const value of context.intents ?? []) {
        const id = intentIdFrom(value);
        if (id) ids.add(id);
    }
    return ids;
}

function serializedLength(value) {
    try {
        return JSON.stringify(value).length;
    } catch {
        return Number.MAX_SAFE_INTEGER;
    }
}

const EXACT_FACT_FIELDS = new Set(['observations', 'requestedObservations', 'self']);
const MAX_EXACT_FACT_CHARS = 262144;
function exactFactValue(value, field) {
    if (serializedLength(value) > MAX_EXACT_FACT_CHARS) throw new ContractError('OBSERVATION_CONTEXT_TOO_LARGE', `${field} exceeds the bounded exact fact envelope.`, { path: field, maximum: MAX_EXACT_FACT_CHARS });
    const pending = [[value, 0]];
    while (pending.length) {
        const [node, depth] = pending.pop();
        if (!node || typeof node !== 'object') continue;
        if (depth > 64) throw new ContractError('OBSERVATION_CONTEXT_TOO_DEEP', `${field} exceeds the exact fact nesting bound.`, { path: field, maximum: 64 });
        for (const item of Object.values(node)) pending.push([item, depth + 1]);
    }
    return clone(value);
}

function fitContextChars(result, maxContextChars) {
    if (maxContextChars === null || serializedLength(result) <= maxContextChars) return result;
    const exactFacts = Object.fromEntries(Object.entries(result).filter(([key]) => EXACT_FACT_FIELDS.has(key)));
    if (Object.keys(exactFacts).length && serializedLength(exactFacts) > maxContextChars) throw new ContractError('OBSERVATION_CONTEXT_TOO_LARGE', 'Exact observed facts exceed the context envelope; no fact was silently shortened.', { maximum: maxContextChars });
    const arrays = Object.keys(result).filter(key => Array.isArray(result[key]) && !EXACT_FACT_FIELDS.has(key));
    while (serializedLength(result) > maxContextChars) {
        const key = arrays.find(candidate => result[candidate].length > 0);
        if (key) {
            result[key] = result[key].slice(0, -1);
            continue;
        }
        const strings = Object.keys(result).filter(key => typeof result[key] === 'string' && result[key].length > 0 && !EXACT_FACT_FIELDS.has(key));
        if (!strings.length) break;
        const stringKey = strings.sort((a, b) => result[b].length - result[a].length)[0];
        result[stringKey] = truncateString(result[stringKey], Math.max(0, Math.floor(result[stringKey].length / 2)));
    }
    if (serializedLength(result) > maxContextChars && [...EXACT_FACT_FIELDS].some(key => Object.hasOwn(result, key))) throw new ContractError('OBSERVATION_CONTEXT_TOO_LARGE', 'Exact observed facts do not fit the requested context envelope; no fact was silently shortened.', { maximum: maxContextChars });
    return result;
}

/**
 * Clip ordinary context before handing it to a provider. Top-level arrays are
 * bounded. Explicit observed fact fields retain selected records exactly,
 * with separate hard size/nesting bounds, rather than falsifying deep facts.
 */
export function clipDecisionContext(input = {}, {
    maxItems = 32,
    maxStringLength = 4096,
    maxDepth = 6,
    maxContextChars = null,
} = {}) {
    ensureRecord(input, 'context');
    const itemLimit = parseInteger(maxItems, 'maxItems', 32);
    const stringLimit = parseInteger(maxStringLength, 'maxStringLength', 4096);
    const depthLimit = parseInteger(maxDepth, 'maxDepth', 6);
    const contextLimit = maxContextChars === null || maxContextChars === undefined
        ? null : parseInteger(maxContextChars, 'maxContextChars', 0);
    const result = {};
    for (const [key, value] of Object.entries(input)) {
        if (EXACT_FACT_FIELDS.has(key)) {
            result[key] = exactFactValue(Array.isArray(value) ? value.slice(0, itemLimit) : value, key);
        } else if (Array.isArray(value)) {
            result[key] = value.slice(0, itemLimit).map(item => clipValue(item, {
                maxStringLength: stringLimit,
                maxDepth: depthLimit,
            }));
        } else {
            result[key] = clipValue(value, { maxStringLength: stringLimit, maxDepth: depthLimit });
        }
    }
    if (result.revision === undefined) result.revision = 0;
    result.revision = parseInteger(result.revision, 'revision', 0);
    return fitContextChars(result, contextLimit);
}

export function validateDecisionContext(input = {}) {
    const context = clipDecisionContext(input, {
        maxItems: Number.MAX_SAFE_INTEGER,
        maxStringLength: Number.MAX_SAFE_INTEGER,
        maxDepth: 64,
    });
    const intentIds = [...collectIntentIds(context)];
    for (const id of intentIds) validateId(id, 'intentId');
    return { ...context, intentIds };
}

export const isDecisionContext = value => {
    try {
        validateDecisionContext(value);
        return true;
    } catch {
        return false;
    }
};

function outputText(raw) {
    if (typeof raw !== 'string') return raw;
    const trimmed = raw.trim();
    const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    return fenced ? fenced[1].trim() : trimmed;
}

/** Parse JSON only; model output is never evaluated as JavaScript. */
export function parseDecisionOutput(raw) {
    let value = raw;
    if (isRecord(raw) && hasOutput(raw)) value = raw.output ?? raw.text ?? raw.content ?? raw.decision;
    value = outputText(value);
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch (error) {
            return { ok: false, code: 'INVALID_JSON', message: 'Provider output is not valid JSON.', cause: error.message };
        }
    }
    if (!isRecord(value) || Array.isArray(value)) {
        return { ok: false, code: 'INVALID_DECISION', message: 'Decision output must be a JSON object.' };
    }
    if (value.intentId === undefined || value.intentId === null || value.choice === undefined) {
        return { ok: false, code: 'SCHEMA_REQUIRED', message: 'Decision output requires intentId and choice.' };
    }
    try {
        const decision = validateDecision(value);
        if (decision.choice === null) return { ok: false, code: 'SCHEMA_REQUIRED', message: 'choice must not be null.' };
        return { ok: true, decision };
    } catch (error) {
        return { ok: false, code: error.code ?? 'SCHEMA_INVALID', message: error.message, path: error.path ?? null };
    }
}

function hasOutput(value) {
    return Object.prototype.hasOwnProperty.call(value, 'output')
        || Object.prototype.hasOwnProperty.call(value, 'text')
        || Object.prototype.hasOwnProperty.call(value, 'content')
        || Object.prototype.hasOwnProperty.call(value, 'decision');
}

function providerMethod(provider, mode = 'generate') {
    if (typeof provider === 'function') return provider;
    if (!provider || typeof provider !== 'object') throw new TypeError('provider must be a function or provider object.');
    const method = provider[mode] ?? provider.generate ?? provider.complete ?? provider.request;
    if (typeof method !== 'function') throw new TypeError(`provider must implement ${mode}() or generate().`);
    return method.bind(provider);
}

export function normalizeUsage(value, providerName = null) {
    if (!isRecord(value)) return { provider: providerName, inputTokens: null, outputTokens: null, totalTokens: null };
    const inputTokens = value.inputTokens ?? value.promptTokens ?? value.prompt_tokens ?? null;
    const outputTokens = value.outputTokens ?? value.completionTokens ?? value.completion_tokens ?? null;
    const totalTokens = value.totalTokens ?? value.total_tokens ?? (Number.isFinite(inputTokens) && Number.isFinite(outputTokens) ? inputTokens + outputTokens : null);
    return {
        provider: value.provider ?? providerName ?? null,
        model: value.model ?? null,
        inputTokens,
        outputTokens,
        totalTokens,
    };
}

function providerResponse(result) {
    if (isRecord(result)) {
        return {
            raw: result.output ?? result.text ?? result.content ?? result.decision ?? result,
            usage: result.usage,
            provider: result.provider ?? null,
            model: result.model ?? null,
        };
    }
    return { raw: result, usage: null, provider: null, model: null };
}

function contextKey(context) {
    return intentIdFrom(context.intentId) ?? intentIdFrom(context.intent) ?? String(context.agentId ?? 'default');
}

export class ModelGateway {
    constructor({ provider, repairProvider = null, now = () => Date.now(), maxItems = 32, maxStringLength = 4096, maxDepth = 6, maxContextChars = null, providerName = null } = {}) {
        if (provider === undefined || provider === null) throw new TypeError('provider is required.');
        if (typeof now !== 'function') throw new TypeError('now must be a function.');
        this.provider = provider;
        this.repairProvider = repairProvider;
        this.now = now;
        this.maxItems = maxItems;
        this.maxStringLength = maxStringLength;
        this.maxDepth = maxDepth;
        this.maxContextChars = maxContextChars;
        this.providerName = providerName;
        this.sequence = 0;
        this.latest = new Map();
    }

    clipContext(context) {
        return clipDecisionContext(context, {
            maxItems: this.maxItems,
            maxStringLength: this.maxStringLength,
            maxDepth: this.maxDepth,
            maxContextChars: this.maxContextChars,
        });
    }

    _begin(context, requestId = null) {
        const clipped = this.clipContext(context);
        const key = contextKey(clipped);
        const revision = parseInteger(clipped.revision, 'revision', 0);
        const request = {
            id: requestId === null ? createId('model-request') : validateId(requestId, 'requestId'),
            key,
            revision,
            sequence: ++this.sequence,
        };
        this.latest.set(key, request);
        return { clipped, request };
    }

    _isStale(request) {
        const latest = this.latest.get(request.key);
        return !latest || latest.sequence !== request.sequence || latest.revision !== request.revision;
    }

    _requestPayload(clipped, request, extra = {}) {
        return {
            kind: MODEL_REQUEST_KIND,
            requestId: request.id,
            revision: request.revision,
            context: clone(clipped),
            schema: DECISION_SCHEMA,
            instruction: decisionInstruction(clipped.contract),
            ...extra,
        };
    }

    async requestDecision(context = {}, { requestId = null, autoRepair = false, generation = {}, signal = null } = {}) {
        if (signal?.aborted) return { status: 'cancelled', stale: true };
        const { clipped, request } = this._begin(context, requestId);
        const method = providerMethod(this.provider, 'generate');
        const response = providerResponse(await method(this._requestPayload(clipped, request, { generation }), { signal }));
        const usage = normalizeUsage(response.usage, response.provider ?? this.providerName);
        if (response.model) usage.model = response.model;
        if (signal?.aborted) return { status: 'cancelled', stale: true, requestId: request.id, revision: request.revision, usage };
        if (this._isStale(request)) return { status: 'stale', stale: true, requestId: request.id, revision: request.revision, usage };
        const parsed = parseDecisionOutput(response.raw);
        if (!parsed.ok) {
            const result = {
                status: 'repair_required',
                repairRequired: true,
                stale: false,
                requestId: request.id,
                revision: request.revision,
                reason: parsed,
                usage,
                raw: clone(response.raw),
                context: clone(clipped),
            };
            return autoRepair ? this.repairDecision(result, { context: clipped, signal }) : result;
        }
        const knownIntentIds = collectIntentIds(clipped);
        if (knownIntentIds.size && !knownIntentIds.has(parsed.decision.intentId)) {
            const result = {
                status: 'repair_required',
                repairRequired: true,
                stale: false,
                requestId: request.id,
                revision: request.revision,
                reason: { code: 'UNKNOWN_INTENT', message: `Unknown intent: ${parsed.decision.intentId}.` },
                usage,
                raw: clone(response.raw),
                context: clone(clipped),
            };
            return autoRepair ? this.repairDecision(result, { context: clipped, signal }) : result;
        }
        return {
            status: 'accepted',
            repairRequired: false,
            stale: false,
            requestId: request.id,
            revision: request.revision,
            decision: parsed.decision,
            usage,
            raw: clone(response.raw),
            context: clone(clipped),
        };
    }

    async generateDecision(context = {}, options = {}) { return this.requestDecision(context, options); }
    async request(context = {}, options = {}) { return this.requestDecision(context, options); }

    async repairDecision(previous, { context = previous?.context ?? {}, requestId = null, repairProvider = null, signal = null } = {}) {
        if (signal?.aborted) return { status: 'cancelled', stale: true };
        if (!previous || previous.status !== 'repair_required') throw new TypeError('repairDecision requires a repair_required result.');
        const { clipped, request } = this._begin(context, requestId ?? previous.requestId);
        const provider = repairProvider ?? this.repairProvider ?? this.provider;
        const method = providerMethod(provider, 'repair');
        const payload = this._requestPayload(clipped, request, {
            mode: 'repair',
            invalidOutput: clone(previous.raw),
            error: clone(previous.reason),
        });
        const response = providerResponse(await method(payload, { signal }));
        const usage = normalizeUsage(response.usage, response.provider ?? this.providerName);
        if (response.model) usage.model = response.model;
        if (signal?.aborted) return { status: 'cancelled', stale: true, requestId: request.id, revision: request.revision, usage };
        if (this._isStale(request)) return { status: 'stale', stale: true, requestId: request.id, revision: request.revision, usage };
        const parsed = parseDecisionOutput(response.raw);
        if (!parsed.ok) return { status: 'repair_required', repairRequired: true, stale: false, requestId: request.id, revision: request.revision, reason: parsed, raw: clone(response.raw), usage, context: clone(clipped) };
        const knownIntentIds = collectIntentIds(clipped);
        if (knownIntentIds.size && !knownIntentIds.has(parsed.decision.intentId)) {
            return { status: 'repair_required', repairRequired: true, stale: false, requestId: request.id, revision: request.revision, reason: { code: 'UNKNOWN_INTENT', message: `Unknown intent: ${parsed.decision.intentId}.` }, raw: clone(response.raw), usage, context: clone(clipped) };
        }
        return { status: 'accepted', repairRequired: false, stale: false, requestId: request.id, revision: request.revision, decision: parsed.decision, usage, raw: clone(response.raw), context: clone(clipped) };
    }

    markRevision(contextOrKey, revision) {
        const key = typeof contextOrKey === 'string' ? contextOrKey : contextKey(this.clipContext(contextOrKey));
        const nextRevision = parseInteger(revision, 'revision', 0);
        const current = this.latest.get(key);
        if (!current || nextRevision > current.revision) this.latest.set(key, { key, revision: nextRevision, sequence: ++this.sequence, id: null });
        return nextRevision;
    }
}

export const StructuredModelGateway = ModelGateway;
