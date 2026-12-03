# Navigation / stuck investigation

## Evidence from `travel-20261101-11`

The dominant failure was not the `partial` status by itself. Many actions with a
partial one second preview later reached their local area. The repeatable failure
was:

1. The pathfinder produced a route whose next node could not be traversed.
2. `mineflayer-pathfinder` reset the path every about 3.5 seconds (`resetPath('stuck')`).
3. The bot remained at the same position while new partial routes were generated.
4. Mindcraft's `unstuck` mode interrupted the travel action and called `moveAway`.
5. `moveAway` used an unbounded `GoalInvert(GoalNear(...))` navigation.
6. If that navigation never resolved, the 10 second recovery timer called `cleanKill`.

For MCT_C the first episode lasted 52.56 seconds, had 13 stuck resets, and ended at
`(-149.65,98,59.50)` with zero recent progress. The recovery navigation then had
two further stuck resets before the process exited. After restart, the same position
and route produced another five stuck resets, followed by the same process exit.

This explains why a process restart did not repair the problem: the restart restored
the bot at the same world position with the same terrain and no new navigation
decision.

## Changes made

### Bounded recovery

`navigateToGoal` now accepts an optional `timeoutMs`. `moveAway` uses a six second
timeout and the `walk` policy. A failed recovery returns an action failure to the
agent and emits `navigation.recovery_failed`; it no longer kills the process.

### Intentional standing is not stuck

The unstuck mode now runs only when the bot has an active pathfinder goal, an active
path, or a target dig block. Crafting, waiting, inventory operations and similar
actions can keep the bot stationary without triggering movement recovery.

### Recovery cooldown and cleanup

After a recovery attempt, the unstuck counters are reset and a short cooldown is
applied. The recovery path is cleaned through the same navigation listener cleanup
as normal movement. The agent receives the failure and can choose a new target or
revise the plan.

### Next-run route diagnostics

`navigation.path_update` now retains bounded metadata for the first route node that
requires breaking, placing or jumping (`action_node`). This lets the next live run
distinguish a collision/physics failure from a missing-tool or block-edit failure
without retaining the full A* search context.

### Wood collection failure fixed

The `travel-20261101-12` evidence showed A's first `collectBlocks("spruce_log",16)`
ending after two logs because `mineflayer-pathfinder` treated an empty `partial`
route as arrival. `collectblock` then started digging before the target was
reachable. It also installed a new `Movements` object for each target, which
reset the active path and caused `diggingAborted` events. Failed targets were
then eligible for selection again.

The collection path now keeps one movement object for the whole action, treats an
empty partial route as unfinished, verifies that the target block disappeared,
and excludes failed coordinates from subsequent searches. The real short probe
against `ordinary-survival-1.20.1` collected one placed spruce log with zero
`diggingAborted` and zero `path_reset` events.

### Multi-agent duplicate targets

The earlier collection code selected only the nearest matching block. Without a
shared reservation, two agents could select two logs from the same tree, or the
same furnace, chest or entity, and converge on one local work area. That creates
extra collision, block updates and path resets even when each individual route
is valid.

MindServer now owns short resource/work leases. Wood uses a five-block horizontal
cluster, ore and entities use smaller radii, and all work cells share a common
work scope so different work types cannot occupy the same cell concurrently.
Collection renews its lease while digging; completion, failure, death, logout,
disconnect and expiry release it. Nearest-block/entity skills try additional
candidates after a denial, and interaction skills verify arrival before opening
a furnace/chest or activating a block.

The prior door helper was also module-global. Starting navigation for one bot
could clear the helper interval of another bot in a shared process. It is now
stored per bot. Ordinary navigation has a 45-second bound so a pathfinder that
keeps yielding partial routes cannot hold an action until the much longer action
timeout.

### Tree crown avoidance

`mineflayer-collectblock` uses `GoalLookAtBlock` for each selected log. If the
nearest remaining log is above the current standing level, the normal
`dig_build` movements can make that target look reachable by climbing or placing
blocks through the crown. Wood candidate selection now freezes the collection's
starting standing height and accepts only logs at or below it. After the lower
trunk is gone, elevated logs are reported and skipped so the next decision can
choose another tree.

## What remains unresolved

- The underlying route executor can still fail to traverse a valid-looking next
  node. The next diagnostic should record whether that node requires digging,
  placement, a jump, or a collision-free walk.
- Area travel now applies a surface terrain policy during both A* expansion and
  execution. A local cave-risk node or a drop beyond the configured baseline is
  excluded; an agent already underground may only use upward cave-risk nodes as
  an escape route. A live 800-block run is still needed to measure false positives
  on hills, houses and partially loaded chunks.
- Server `moved wrongly` warnings still need correlation with the exact path node
  and movement control state. They are not evidence of an OOM problem.

## Verification

- `npm run mct:navigation-smoke`: 19 checks passed, including bounded recovery and
  hard rejection of a cave pocket during route expansion.
- `npm run mct:resource-claims-smoke`: 11 checks passed for tree-cluster and work-cell leases.
- `npm run mct:resource-claims-server-smoke`: two Socket agents passed claim/deny/release
  and telemetry checks through MindServer.
- `npm run mct:wood-target-smoke`: six checks passed for the two-log height limit and
  explicit height changes.
- `npm run mct:agent-kill-smoke`: 7 checks passed; the unstuck recovery no longer
  causes a process kill when interrupted.
- `npm run mct:wait-smoke`: 9 checks passed.
- `npm run mct:context-smoke`: 12 checks passed.
- `npm run mct:runtime-memory-smoke`: 11 assertions passed.

These are offline/regression tests. A new Minecraft run is still required to verify
the behavior on the original terrain and to measure whether MCT_C can recover from
the specific `(-150,98,59)` obstruction without restarting.
