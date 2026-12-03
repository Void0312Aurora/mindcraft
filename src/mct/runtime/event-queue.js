import { createEvent, validateEvent } from '../core/events.js';

/**
 * Small synchronous FIFO for runtime events. The queue owns sequence numbers,
 * while the consumer decides when/how to reduce or publish events.
 */
export class EventQueue {
    constructor({ clock = Date } = {}) {
        this.clock = clock;
        this.items = [];
        this.sequence = 0;
        this.listeners = new Set();
    }

    get size() {
        return this.items.length;
    }

    get empty() {
        return this.items.length === 0;
    }

    subscribe(listener) {
        if (typeof listener !== 'function') throw new TypeError('listener must be a function.');
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    push(eventOrType, payload = {}, metadata = {}) {
        const candidate = typeof eventOrType === 'string'
            ? createEvent(eventOrType, payload, metadata)
            : validateEvent(eventOrType);
        const sequence = candidate.sequence === null || candidate.sequence === undefined
            ? this.sequence
            : candidate.sequence;
        this.sequence = Math.max(this.sequence, sequence + 1);
        const event = sequence === candidate.sequence
            ? candidate
            : { ...candidate, sequence };
        this.items.push(event);
        for (const listener of this.listeners) listener(event);
        return event;
    }

    enqueue(eventOrType, payload = {}, metadata = {}) {
        return this.push(eventOrType, payload, metadata);
    }

    peek() {
        return this.items[0] ?? null;
    }

    pop() {
        return this.items.shift() ?? null;
    }

    drain(consumer = null) {
        const consumed = [];
        while (this.items.length > 0) {
            const event = this.pop();
            consumed.push(event);
            if (consumer) consumer(event);
        }
        return consumed;
    }

    clear() {
        const removed = this.items.splice(0);
        return removed;
    }
}

export default EventQueue;
