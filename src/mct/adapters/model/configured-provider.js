// Configured model boundary for the unified MCT runtime.
// The runtime only sees ModelGateway's structured provider contract. Existing
// model implementations are loaded here, at the outer adapter boundary, and
// never leak into AgentRuntime or the domain layer.

import { copy, isRecord } from '../../core/base.js';
import { decisionInstruction, splitDecisionContext } from '../../runtime/navigation-context.js';

function clone(value) {
    return value === undefined ? undefined : copy(value);
}

function validateGeneration(payload, options = {}) {
    if (options.signal?.aborted) throw Object.assign(new Error('model request cancelled'), { code: 'CANCELLED' });
    const cap = payload?.generation?.maxTokens;
    if (cap !== undefined && (!Number.isSafeInteger(cap) || cap < 1)) throw Object.assign(new Error('generation.maxTokens must be a positive integer.'), { code: 'INVALID_OUTPUT_BUDGET' });
}

function providerMethod(provider) {
    if (typeof provider === 'function') return provider;
    if (!provider || typeof provider !== 'object') throw new TypeError('provider must be a function or object.');
    const method = provider.generate ?? provider.complete ?? provider.request;
    if (typeof method !== 'function') throw new TypeError('provider must implement generate(), complete(), or request().');
    return method.bind(provider);
}

function contextPrompt(payload) {
    const split = splitDecisionContext(payload?.context ?? payload);
    const context = split.context;
    return JSON.stringify({
        kind: payload?.kind ?? 'decision',
        requestId: payload?.requestId ?? null,
        revision: payload?.revision ?? 0,
        context,
        schema: payload?.schema ?? null,
        contractRevision: split.contract?.contractRevision ?? null,
    });
}

/**
 * Adapt a configured model object to the JSON-only ModelGateway provider port.
 * A model may implement generate/complete/request directly, or the legacy
 * model object may expose sendRequest(turns, systemMessage); that conversion
 * remains isolated to this outer adapter.
 */
export function createConfiguredModelProvider({
    provider = null,
    model = null,
    profile = null,
    systemInstruction = 'Return only one JSON decision object. Do not return prose or executable code.',
    modelLoader = null,
} = {}) {
    if (provider !== null) {
        const method = providerMethod(provider);
        return {
            async generate(payload, options = {}) {
                validateGeneration(payload, options);
                return method(clone(payload), options);
            },
        };
    }

    let modelValue = model;
    let loadPromise = null;
    const load = async () => {
        if (modelValue) return modelValue;
        if (typeof modelLoader === 'function') {
            modelValue = await modelLoader(clone(profile));
            return modelValue;
        }
        if (!isRecord(profile)) throw new TypeError('model or profile is required when provider is omitted.');
        // Dynamic import keeps the core/runtime graph free of model SDK imports.
        const module = await import('../../../models/_model_map.js');
        const configured = clone(profile);
        const selected = module.selectAPI(configured);
        modelValue = module.createModel(selected);
        return modelValue;
    };

    return {
        async generate(payload, options = {}) {
            validateGeneration(payload, options);
            if (!loadPromise) loadPromise = load();
            const configuredModel = await loadPromise;
            if (options.signal?.aborted) throw Object.assign(new Error('model request cancelled'), { code: 'CANCELLED' });
            if (configuredModel && typeof configuredModel.generate === 'function') {
                return configuredModel.generate(clone(payload), options);
            }
            if (configuredModel && typeof configuredModel.complete === 'function') {
                return configuredModel.complete(clone(payload), options);
            }
            if (configuredModel && typeof configuredModel.request === 'function') {
                return configuredModel.request(clone(payload), options);
            }
            if (!configuredModel || typeof configuredModel.sendRequest !== 'function') {
                throw new TypeError('configured model must implement generate/complete/request/sendRequest.');
            }
            let output;
            try {
                const contract = splitDecisionContext(payload?.context ?? payload).contract;
                output = await configuredModel.sendRequest([
                    { role: 'user', content: contextPrompt(payload) },
                ], payload?.instruction ?? decisionInstruction(contract, systemInstruction), '***', { ...options, generation: clone(payload?.generation ?? {}) });
            } catch (error) {
                // A completed but truncated response still consumed tokens.
                // Propagate only accounting metadata, never execute partial text.
                const usage = typeof configuredModel.takeUsage === 'function' ? configuredModel.takeUsage() : null;
                if (usage && error && typeof error === 'object' && !error.usage) error.usage = usage;
                throw error;
            }
            return {
                output,
                usage: typeof configuredModel.takeUsage === 'function' ? configuredModel.takeUsage() : null,
                provider: profile?.api ?? 'configured',
                model: profile?.model ?? configuredModel.model_name ?? null,
            };
        },
    };
}

export default createConfiguredModelProvider;
