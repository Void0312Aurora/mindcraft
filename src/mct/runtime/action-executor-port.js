import { copy } from '../core/base.js';
import { CapabilityContext, CancellationToken, ExecutionPort, assertExecutionPort } from './execution-contract.js';

function actionIdOf(action) {
    return action?.actionId ?? action?.id ?? null;
}

function normalizeExecutorResult(result, action, context) {
    const nested = result?.status === 'succeeded' && result?.result && typeof result.result === 'object'
        ? result.result
        : null;
    if (!nested || (nested.ok !== false && (typeof nested.status !== 'string' || nested.status === 'succeeded'))) return result;
    return {
        ...copy(nested),
        actionId: nested.actionId ?? result.actionId ?? actionIdOf(action),
        capability: nested.capability ?? result.capability ?? action?.capability ?? action?.kind,
        generation: nested.generation ?? context.generation,
        revision: nested.revision ?? context.revision,
    };
}

/** ExecutionPort adapter that gives an existing ActionExecutor the shared context contract. */
export class ActionExecutorPort extends ExecutionPort {
    constructor({ executor } = {}) {
        assertExecutionPort(executor, 'executor');
        super({
            execute: () => { throw new Error('ActionExecutorPort is not initialized.'); },
            cancel: () => ({ ok: false, status: 'rejected', error: { code: 'PORT_NOT_INITIALIZED', message: 'action executor port is not initialized' } }),
            capabilities: typeof executor.capabilities === 'function'
                ? executor.capabilities()
                : (Array.isArray(executor.capabilities) ? executor.capabilities : []),
        });
        this.executeHandler = (action, context) => this._execute(action, context);
        this.cancelHandler = request => this._cancel(request);
        this.executor = executor;
        this.active = null;
    }

    _context(action, input = {}) {
        if (input instanceof CapabilityContext) return input;
        return new CapabilityContext({
            ...input,
            action: input.action ?? action,
            cancellationToken: input.cancellationToken instanceof CancellationToken
                ? input.cancellationToken
                : new CancellationToken(),
        });
    }

    _execute(action, inputContext = {}) {
        const context = this._context(action, inputContext);
        const actionId = actionIdOf(action);
        const record = {
            action: copy(action),
            actionId,
            context,
            cancelResult: null,
            settled: false,
        };
        this.active = record;
        if (typeof this.executor.setEpoch === 'function') {
            this.executor.setEpoch({ generation: context.generation, revision: context.revision });
        }
        const unsubscribe = context.cancellationToken.onCancel(reason => {
            if (record.settled) return;
            record.cancelResult = this.executor.cancel?.({ actionId, reason }) ?? null;
        });
        const result = Promise.resolve(this.executor.execute(action, context.toExecutionContext()))
            .then(value => normalizeExecutorResult(value, action, context))
            .finally(() => {
                record.settled = true;
                unsubscribe();
                if (this.active === record) this.active = null;
            });
        record.promise = result;
        return result;
    }

    _cancel(request = {}) {
        const record = this.active;
        if (!record || (request.actionId && request.actionId !== record.actionId)) {
            return this.executor.cancel?.(request) ?? { ok: false, status: 'rejected', error: { code: 'ACTION_NOT_ACTIVE', message: 'action is not active' } };
        }
        const reason = request.reason ?? 'cancelled';
        record.context.cancel(reason);
        return record.cancelResult ?? this.executor.cancel?.(request) ?? { ok: false, status: 'rejected', error: { code: 'CANCEL_UNSUPPORTED', message: 'executor has no cancel handler' } };
    }

    get activeAction() {
        return this.active ? copy(this.active.action) : null;
    }
}

export function createActionExecutorPort(options) {
    return new ActionExecutorPort(options);
}

export default ActionExecutorPort;
