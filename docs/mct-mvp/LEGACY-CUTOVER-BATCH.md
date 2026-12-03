# MCT Legacy Cutover Batch Plan

## Current invariant

`main.js` still points to legacy Mindcraft. Candidate new entry is [`main-mct.js`](../../main-mct.js), which uses:

```text
ProductionEntry
→ ProductionHost
→ ProductionLauncher
→ AgentRuntime
→ Socket Transport/Coordinator
```

No dual-write is introduced.

## Batch 0 · Replace entry

Preconditions:

- `production-entry-smoke` passes;
- real Minecraft capability matrix passes;
- ModelGateway HTTP provider integration passes;
- multi-agent RPC verification passes;
- actual model endpoint smoke is recorded;
- rollback copy of old `main.js` exists in git history.

Change:

```text
package.json start: node main-mct.js
```

`main-mct.js` requires `MCT_RUNTIME_CONFIG`; it does not import old settings or Mindcraft.

## Batch 1 · Delete old process/agent loop

Delete after entry replacement and one real run:

```text
src/process/agent_process.js
src/agent/agent.js
src/agent/action_manager.js
src/agent/self_prompter.js
src/agent/conversation.js
src/agent/modes.js
```

Before deletion, confirm no `src/mct` or `main-mct.js` import references.

## Batch 2 · Delete old planning/coordination sources

Delete after Transport/Coordinator RPC is the only Task/Lease/Barrier source:

```text
src/mindcraft/plans.js
src/mindcraft/votes.js
src/mindcraft/coordination/kernel.js
src/mindcraft/coordination/plan_adapter.js
```

Old coordination smoke scripts become historical fixtures; new smoke names remain the production contract.

## Batch 3 · Delete old MindServer bootstrap

Delete after ProductionHost is used by the real multi-agent run:

```text
src/mindcraft/mindcraft.js
src/mindcraft/mindserver.js
src/agent/mindserver_proxy.js
```

Keep only explicitly migrated static utilities that have no runtime ownership; otherwise delete them with the batch.

## Acceptance after each batch

```text
node tools/mct-rewrite/legacy-boundary-audit.mjs
node tools/mct-rewrite/production-entry-smoke.mjs
node tools/mct-rewrite/production-host-rpc-verification-smoke.mjs
npm test / project smoke suite
```

A batch is complete only when the new host starts, performs one real task, records observed evidence, verifies the Task, releases its lease, and exits cleanly.
