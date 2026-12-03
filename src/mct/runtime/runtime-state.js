export const RUNTIME_STATES = Object.freeze([
    'idle',
    'running',
    'pause_requested',
    'paused',
    'stopping',
    'stopped',
    'faulted',
]);

const transitions = Object.freeze({
    'runtime.started': new Set(['idle', 'stopped', 'paused']),
    'runtime.pause_requested': new Set(['running']),
    'runtime.paused': new Set(['running', 'pause_requested']),
    'runtime.resumed': new Set(['paused']),
    'runtime.stop_requested': new Set(['idle', 'running', 'pause_requested', 'paused', 'faulted']),
    'runtime.stopped': new Set(['idle', 'running', 'pause_requested', 'paused', 'stopping', 'faulted']),
    'runtime.faulted': new Set(['idle', 'running', 'pause_requested', 'paused', 'stopping']),
});

/** Explicit lifecycle guard kept independent of any host or transport. */
export class RuntimeStateMachine {
    constructor(initialState = 'idle') {
        if (!RUNTIME_STATES.includes(initialState)) throw new TypeError(`Unknown runtime state: ${initialState}`);
        this.state = initialState;
    }

    can(eventType) {
        return transitions[eventType]?.has(this.state) ?? true;
    }

    assertCan(eventType) {
        if (!this.can(eventType)) {
            throw new Error(`Runtime cannot apply ${eventType} while ${this.state}.`);
        }
    }

    transition(eventType, { activeAction = false } = {}) {
        this.assertCan(eventType);
        switch (eventType) {
        case 'runtime.started':
            this.state = 'running';
            break;
        case 'runtime.pause_requested':
            this.state = activeAction ? 'pause_requested' : 'paused';
            break;
        case 'runtime.paused':
            this.state = 'paused';
            break;
        case 'runtime.resumed':
            this.state = 'running';
            break;
        case 'runtime.stop_requested':
            this.state = 'stopping';
            break;
        case 'runtime.stopped':
            this.state = 'stopped';
            break;
        case 'runtime.faulted':
            this.state = 'faulted';
            break;
        default:
            break;
        }
        return this.state;
    }
}

export default RuntimeStateMachine;
