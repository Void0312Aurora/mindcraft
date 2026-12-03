import { previewRoute, applyRouteEdit } from './surface-route-preview.js';
import { validateSurfaceRouteDecision } from './surface-route-decision.js';

export class SurfaceRouteController {
    constructor({ bootstrap, terrainQuery, routePreview = previewRoute, maxWaypoints = 64 } = {}) {
        if (!bootstrap || typeof bootstrap.decide !== 'function') throw new TypeError('bootstrap.decide is required');
        if (typeof terrainQuery !== 'function') throw new TypeError('terrainQuery is required');
        this.bootstrap = bootstrap;
        this.terrainQuery = terrainQuery;
        this.routePreview = routePreview;
        this.maxWaypoints = maxWaypoints;
        this.network = null;
        this.waypoints = [];
        this.revision = null;
    }

    async query(request) {
        this.network = await this.terrainQuery(request);
        this.revision = this.network?.revision ?? this.revision;
        return this.network;
    }

    async plan({ goal, observations = [], beliefs = [], query = {}, failure = null, currentPosition = null, routePreview = null } = {}) {
        if (!this.network) await this.query(query);
        const context = { goal, observations, beliefs, terrain: this.network, routePreview, currentPosition, failure, revision: this.revision };
        const response = await this.bootstrap.decide(context);
        if (response.status && response.status !== 'accepted') return { ok: false, phase: 'decision', response, context };
        const decision = response.decision ?? response;
        const validated = validateSurfaceRouteDecision(decision, { revision: this.revision, maxWaypoints: this.maxWaypoints });
        if (!validated.ok) return { ok: false, phase: 'decision', validation: validated, decision, context };
        if (validated.kind === 'terrain_query') return { ok: true, kind: validated.kind, query: validated, decision, context };
        if (validated.kind === 'route_edit') this.waypoints = applyRouteEdit(this.waypoints, validated.operations, { maxWaypoints: this.maxWaypoints });
        else this.waypoints = validated.waypoints;
        const preview = this.routePreview(this.network, { position: context.currentPosition, waypoints: this.waypoints });
        return { ok: true, kind: validated.kind, decision, validation: validated, waypoints: this.waypoints, preview, context };
    }

    preview(position = null) { return this.routePreview(this.network, { position, waypoints: this.waypoints }); }
}

export function createSurfaceRouteController(options) { return new SurfaceRouteController(options); }
export default SurfaceRouteController;
