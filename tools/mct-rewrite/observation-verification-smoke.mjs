import { BeliefReducer, ObservationStore } from '../../src/mct/observation/index.js';
import { EvidenceStore, VerificationPolicy } from '../../src/mct/verification/index.js';

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

const observationStore = new ObservationStore();
const first = observationStore.append({
    id: 'obs:player-position',
    type: 'world_state',
    subject: 'player:1',
    key: 'position',
    value: { x: 4, y: 65, z: -2 },
    observedAt: 1000,
    confidence: 0.95,
    source: 'sensor',
});
observationStore.append({
    id: 'obs:health',
    type: 'world_state',
    subject: 'player:1',
    key: 'health',
    value: 20,
    observedAt: 1000,
    confidence: 0.9,
    source: 'sensor',
});
assert(observationStore.size === 2, 'append should retain both observations');
assert(observationStore.assertInvariants() === true, 'append-only invariants should hold');
first.value.x = 99;
assert(observationStore.get(first.id).value.x === 4, 'returned observations must be defensive copies');

const beliefs = new BeliefReducer({ now: () => 1050, freshnessTtlMs: 1000, minimumConfidence: 0.8 }).reduce(observationStore);
assert(beliefs['player:1:position'].accepted === true, 'fresh high-confidence belief should be accepted');
assert(beliefs['player:1:position'].freshness > 0.9, 'freshness should be computed');

const evidenceStore = new EvidenceStore();
const reported = evidenceStore.append({
    id: 'evidence:reported-position',
    kind: 'reported',
    provenance: 'reported',
    value: { x: 4, y: 65, z: -2 },
    confidence: 0.99,
    source: 'agent-report',
});
const reportedResult = new VerificationPolicy({ now: () => 1050, minConfidence: 0.8, maxAgeMs: 1000 }).verify({
    claim: { type: 'world_state', value: { x: 4, y: 65, z: -2 }, evidenceIds: [reported.id] },
    worldState: { x: 4, y: 65, z: -2 },
    observations: observationStore,
    evidence: evidenceStore,
    context: { run: 'smoke' },
});
assert(reportedResult.verified === false, 'reported evidence alone must not verify');
assert(reportedResult.reasons.includes('reported_evidence_not_sufficient_alone'), 'reported-only reason must be auditable');

const direct = evidenceStore.appendObserved({
    id: 'evidence:direct-sensor',
    kind: 'world_state',
    provenance: 'direct_observation',
    trust: 'observed',
    observationIds: [first.id],
    value: { task_id: 'task:1', verified: true, position: { x: 4, y: 65, z: -2 } },
    confidence: 0.95,
    source: 'sensor',
    observedAt: 1000,
    complete: true,
});
const verifiedResult = new VerificationPolicy({ now: () => 1050, minConfidence: 0.8, maxAgeMs: 1000 }).verify({
    claim: { type: 'world_state', value: { x: 4, y: 65, z: -2 }, evidenceIds: [reported.id, direct.id] },
    worldState: { x: 4, y: 65, z: -2 },
    observations: observationStore,
    evidence: evidenceStore,
    context: { run: 'smoke' },
});
assert(verifiedResult.verified === true, 'direct independent evidence should verify world_state');
assert(verifiedResult.status === 'verified', 'verification status should be explicit');
assert(verifiedResult.audit.independentEvidenceCount === 1, 'audit should count independent evidence');
assert(Array.isArray(verifiedResult.checks) && verifiedResult.checks.length >= 5, 'result should include audit checks');

const taskCheck = new VerificationPolicy({ now: () => 1050, minConfidence: 0.8, maxAgeMs: 1000 }).check(
    { id: 'task:1', acceptance: [{ type: 'world_state', match: { task_id: 'task:1', verified: true } }] },
    evidenceStore,
    { observations: observationStore },
);
assert(taskCheck.verified === true, 'task world_state acceptance should verify');
assert(taskCheck.usedEvidenceIds.includes(direct.id), 'verification must audit used evidence ids');

console.log(JSON.stringify({
    ok: true,
    offline: true,
    realMinecraft: false,
    realLlmInvoked: false,
    observations: observationStore.size,
    beliefs: Object.keys(beliefs).length,
    reportedOnly: reportedResult.status,
    verified: verifiedResult.status,
}));
