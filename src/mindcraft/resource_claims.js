// Short lived, server-side reservations for world resources and work targets.
// Agents still choose their own actions; the book only prevents two agents from
// starting the same local job at the same time.

function finite(value) {
    return Number.isFinite(Number(value)) ? Number(value) : null;
}

function positionOf(value) {
    const x = finite(value?.x);
    const y = finite(value?.y);
    const z = finite(value?.z);
    if (x === null || y === null || z === null) return null;
    return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function horizontalDistanceSq(a, b) {
    return (a.x - b.x) ** 2 + (a.z - b.z) ** 2;
}

function scopeOf(spec) {
    const group = String(spec.resource_group || spec.resource_type || spec.kind || 'resource').trim();
    return `${String(spec.dimension || 'overworld')}:${group}`;
}

export class ResourceClaimBook {
    constructor({ clock = () => Date.now(), defaultTtlMs = 90_000, maxTtlMs = 300_000 } = {}) {
        this.clock = clock;
        this.defaultTtlMs = defaultTtlMs;
        this.maxTtlMs = maxTtlMs;
        this.sequence = 0;
        this.claims = new Map();
    }

    cleanup(now = this.clock()) {
        for (const [token, claim] of this.claims) {
            if (claim.expires_at <= now) this.claims.delete(token);
        }
    }

    claim(spec = {}) {
        const owner = String(spec.owner || spec.agent_id || '').trim();
        const position = positionOf(spec.position);
        if (!owner || !position) return { granted: false, reason: 'invalid_claim' };

        const now = this.clock();
        this.cleanup(now);
        const ttlMs = Math.max(1_000, Math.min(this.maxTtlMs,
            Number.isFinite(Number(spec.ttl_ms)) ? Number(spec.ttl_ms) : this.defaultTtlMs));
        const scope = scopeOf(spec);
        const exclusionRadius = Math.max(0, Math.min(32,
            Number.isFinite(Number(spec.exclusion_radius)) ? Number(spec.exclusion_radius) : 0));
        const requestedKey = spec.key ? String(spec.key) : null;

        // A caller that is already working in this resource cluster may renew
        // its lease instead of accumulating one lease per log/ore block.
        for (const claim of this.claims.values()) {
            if (claim.owner !== owner || claim.scope !== scope) continue;
            const sameKey = requestedKey && claim.key === requestedKey;
            const sameCluster = horizontalDistanceSq(claim.position, position)
                <= Math.max(claim.exclusion_radius, exclusionRadius) ** 2;
            if (sameKey || sameCluster) {
                claim.expires_at = now + ttlMs;
                claim.position = position;
                claim.exclusion_radius = Math.max(claim.exclusion_radius, exclusionRadius);
                return { granted: true, token: claim.token, key: claim.key, renewed: true,
                    expires_at: claim.expires_at, exclusion_radius: claim.exclusion_radius };
            }
        }

        for (const claim of this.claims.values()) {
            if (claim.owner === owner || claim.scope !== scope) continue;
            const radius = Math.max(claim.exclusion_radius, exclusionRadius);
            if ((requestedKey && claim.key === requestedKey)
                || horizontalDistanceSq(claim.position, position) <= radius ** 2) {
                return { granted: false, reason: 'reserved', owner: claim.owner,
                    key: claim.key, scope, expires_at: claim.expires_at,
                    distance: Math.sqrt(horizontalDistanceSq(claim.position, position)) };
            }
        }

        const token = `resource-${++this.sequence}`;
        const key = requestedKey || `${scope}:${position.x},${position.y},${position.z}`;
        this.claims.set(token, {
            token, key, scope, owner, position, exclusion_radius: exclusionRadius,
            resource_type: String(spec.resource_type || spec.kind || 'resource'),
            created_at: now, expires_at: now + ttlMs,
        });
        return { granted: true, token, key, renewed: false,
            expires_at: now + ttlMs, exclusion_radius: exclusionRadius };
    }

    release(spec = {}) {
        const owner = String(spec.owner || spec.agent_id || '').trim();
        const token = spec.token ? String(spec.token) : null;
        const key = spec.key ? String(spec.key) : null;
        let released = 0;
        for (const [claimToken, claim] of this.claims) {
            if (owner && claim.owner !== owner) continue;
            if (token && claimToken !== token) continue;
            if (key && claim.key !== key) continue;
            this.claims.delete(claimToken);
            released++;
            if (token) break;
        }
        return { released };
    }

    renew(spec = {}) {
        const owner = String(spec.owner || spec.agent_id || '').trim();
        const token = spec.token ? String(spec.token) : '';
        const claim = this.claims.get(token);
        if (!claim || (owner && claim.owner !== owner))
            return { renewed: false, reason: 'not_found' };
        const now = this.clock();
        const ttlMs = Math.max(1_000, Math.min(this.maxTtlMs,
            Number.isFinite(Number(spec.ttl_ms)) ? Number(spec.ttl_ms) : this.defaultTtlMs));
        claim.expires_at = now + ttlMs;
        return { renewed: true, token, key: claim.key, expires_at: claim.expires_at };
    }

    releaseAgent(owner) {
        return this.release({ owner });
    }

    snapshot() {
        this.cleanup();
        return [...this.claims.values()].map(claim => ({
            token: claim.token, key: claim.key, scope: claim.scope, owner: claim.owner,
            position: { ...claim.position }, exclusion_radius: claim.exclusion_radius,
            resource_type: claim.resource_type, expires_at: claim.expires_at,
        }));
    }
}

