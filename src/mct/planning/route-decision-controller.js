import { buildRouteGraph, selectRoute } from './terrain-route-graph.js';
import { routeDecisionContext, validateRouteDecision } from './route-decision.js';

export class TerrainRouteDecisionController {
    constructor({ bootstrap, planner = null, maxQueryArea = 128 * 128, constraints = {} } = {}) {
        if (!bootstrap || typeof bootstrap.decide !== 'function') throw new TypeError('bootstrap.decide is required');
        this.bootstrap = bootstrap;
        this.planner = planner;
        this.maxQueryArea = maxQueryArea;
        this.constraints = { ...constraints };
        this.revision = 0;
        this.failureHistory = [];
    }

    async decide({ routePlan, goal = null, observations = [], beliefs = [], failure = null } = {}) {
        if (failure) this.failureHistory.push({ ...failure, at: Date.now() });
        const graph = buildRouteGraph(routePlan, { constraints: this.constraints });
        const context = routeDecisionContext({ graph, revision: this.revision, maxQueryArea: this.maxQueryArea });
        const decision = await this.bootstrap.decide({
            goal,
            observations,
            beliefs,
            candidates: context.candidates,
            routeGraph: graph,
            failureHistory: this.failureHistory.slice(-8),
            revision: this.revision,
        });
        const validated = validateRouteDecision(decision, context);
        if (!validated.ok) return { ok: false, validation: validated, decision, graph };
        if (validated.kind === 'terrain_query') return { ok: true, kind: validated.kind, validation: validated, decision, graph };
        const selected = selectRoute(graph, { candidateId: validated.candidateId, constraints: validated.constraints });
        if (!selected.ok) return { ok: false, validation: selected, decision, graph };
        this.revision += 1;
        return { ok: true, kind: validated.kind, validation: validated, selected, decision, graph, revision: this.revision };
    }

    invalidate(failure) {
        this.failureHistory.push({ ...failure, at: Date.now() });
        this.revision += 1;
        return { revision: this.revision, failureCount: this.failureHistory.length };
    }
}

export function createTerrainRouteDecisionController(options) { return new TerrainRouteDecisionController(options); }
export default TerrainRouteDecisionController;
