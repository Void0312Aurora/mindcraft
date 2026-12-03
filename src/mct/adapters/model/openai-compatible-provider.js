// OpenAI-compatible HTTP provider boundary for ModelGateway.
// It performs JSON transport only; schema parsing/staleness remain in ModelGateway.
import { decisionInstruction, splitDecisionContext } from '../../runtime/navigation-context.js';

function text(value, field, fallback = null) {
    const result = value === undefined || value === null ? '' : String(value).trim();
    if (!result) {
        if (fallback !== null) return fallback;
        throw new TypeError(`${field} must be a non-empty string.`);
    }
    return result;
}

function endpoint(baseUrl, path) {
    const base = text(baseUrl, 'baseUrl').replace(/\/+$/, '');
    return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

function contentOf(response) {
    return response?.choices?.[0]?.message?.content
        ?? response?.choices?.[0]?.text
        ?? response?.output_text
        ?? response?.output?.[0]?.content?.[0]?.text
        ?? response?.decision
        ?? response;
}

export function createOpenAICompatibleProvider({
    baseUrl,
    apiKey = null,
    model = null,
    headers = {},
    fetchImpl = globalThis.fetch,
    path = '/chat/completions',
    temperature = 0,
    extra = {},
} = {}) {
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function.');
    const url = endpoint(baseUrl, path);
    const key = apiKey === null || apiKey === undefined ? null : String(apiKey);
    return {
        async generate(payload = {}, { signal } = {}) {
            const split = splitDecisionContext(payload.context ?? payload);
            const body = {
                model: model ?? payload.model ?? 'default',
                messages: [
                    { role: 'system', content: payload.instruction ?? decisionInstruction(split.contract, 'Return one JSON decision object.') },
                    { role: 'user', content: JSON.stringify(split.context) },
                ],
                response_format: { type: 'json_object' },
                temperature,
                ...extra,
            };
            const cap = payload.generation?.maxTokens;
            if (cap !== undefined) {
                if (!Number.isSafeInteger(cap) || cap < 1) throw Object.assign(new Error('generation.maxTokens must be a positive integer.'), { code: 'INVALID_OUTPUT_BUDGET' });
                const configured = body.max_tokens;
                body.max_tokens = Number.isSafeInteger(configured) && configured > 0 ? Math.min(configured, cap) : cap;
            }
            const response = await fetchImpl(url, {
                method: 'POST',
                headers: {
                    accept: 'application/json',
                    'content-type': 'application/json',
                    ...(key ? { authorization: `Bearer ${key}` } : {}),
                    ...headers,
                },
                body: JSON.stringify(body),
                signal,
            });
            const rawText = await response.text();
            let raw;
            try { raw = rawText ? JSON.parse(rawText) : null; } catch { raw = rawText; }
            if (!response.ok) {
                const error = new Error(`model HTTP ${response.status}`);
                error.code = 'MODEL_HTTP_ERROR';
                error.status = response.status;
                error.body = typeof raw === 'string' ? raw.slice(0, 1024) : raw;
                throw error;
            }
            if (raw?.choices?.[0]?.finish_reason === 'length') throw Object.assign(new Error('Model response reached the output token limit.'), { code: 'MODEL_OUTPUT_LIMIT', finishReason: 'length', usage: raw.usage ?? null });
            return {
                output: contentOf(raw),
                usage: raw?.usage ?? null,
                provider: 'openai-compatible',
                model: raw?.model ?? model ?? null,
                requestId: raw?.id ?? null,
            };
        },
    };
}

export default createOpenAICompatibleProvider;
