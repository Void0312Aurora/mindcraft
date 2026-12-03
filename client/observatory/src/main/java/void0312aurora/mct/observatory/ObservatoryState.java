package void0312aurora.mct.observatory;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import net.minecraft.world.phys.Vec3;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Client-thread projection of bounded, passive telemetry. No game controls. */
final class ObservatoryState {
   static final int MAX_POINTS = 512;
   static final int MAX_EVENTS = 256;
   final Map<String, Trace> traces = new LinkedHashMap<>();
   final List<JsonObject> events = new ArrayList<>();
   final Map<String, JsonObject> rootContracts = new LinkedHashMap<>();
   String runId = "";
   String selectedAgent = "";
   int sequence;
   int revision;
   int droppedEvents;

   void clear() {
      traces.clear();
      events.clear();
      rootContracts.clear();
      runId = "";
      selectedAgent = "";
      sequence = 0;
      droppedEvents = 0;
      revision++;
   }

   void apply(JsonObject root) {
      String incomingRun = string(root, "run_id", "");
      if (incomingRun.isBlank() || !root.has("events") || !root.get("events").isJsonArray()) throw new IllegalArgumentException("invalid snapshot: run_id and events are required");
      if (!incomingRun.equals(runId)) {
         clear();
         runId = incomingRun;
      }
      droppedEvents += integer(root, "dropped_events", 0);
      if (root.has("events") && root.get("events").isJsonArray()) {
         for (JsonElement item : root.getAsJsonArray("events")) {
            if (!item.isJsonObject()) continue;
            JsonObject event = normalizeEvent(item.getAsJsonObject());
            if (!incomingRun.equals(string(event, "run_id", incomingRun))) continue;
            if (integer(event, "sequence", 0) <= sequence) continue;
            sequence = integer(event, "sequence", sequence);
             events.add(event.deepCopy());
             while (events.size() > MAX_EVENTS) events.remove(0);
             if (applyRootEvent(event)) continue;
            String agent = string(event, "agent_id", "");
            if (agent.isBlank()) continue;
            Trace trace = traces.computeIfAbsent(agent, Trace::new);
            if (selectedAgent.isBlank()) selectedAgent = agent;
            applyEvent(trace, event);
         }
      }
      // A paginated response's global sequence is not an applied event cursor.
      if (!root.has("next_sequence") || root.get("next_sequence").isJsonNull()) sequence = Math.max(sequence, integer(root, "sequence", sequence));
      revision++;
   }

   private static JsonObject normalizeEvent(JsonObject raw) {
      JsonObject current = raw.deepCopy();
      JsonObject payload = object(current, "payload");
      String agent = firstText(current, "agent_id", "agentId");
      String source = string(current, "source", "mct.transport");
      JsonObject state = new JsonObject();
      for (int depth = 0; depth < 8; depth++) {
         if (payload.has("agent_id") || payload.has("agentId")) {
            String nestedAgent = firstText(payload, "agent_id", "agentId");
            if (!nestedAgent.isBlank()) agent = nestedAgent;
         }
         if (payload.has("state") && payload.get("state").isJsonObject()) state = payload.getAsJsonObject("state");
          if (!payload.has("event") || !payload.get("event").isJsonObject() || !payload.getAsJsonObject("event").has("payload")) break;
         current = payload.getAsJsonObject("event").deepCopy();
         payload = object(current, "payload");
         String nestedSource = string(current, "source", "");
         if (!nestedSource.isBlank()) source = nestedSource;
      }
      String kind = string(current, "kind", string(current, "type", "unknown"));
      while (kind.startsWith("runtime.")) kind = kind.substring("runtime.".length());
      while (kind.startsWith("collaboration.")) kind = kind.substring("collaboration.".length());
       JsonObject eventPayload = object(current, "payload").deepCopy();
       if (state.has("life")) eventPayload.add("observerLife", state.get("life").deepCopy());
      String observationAgent = firstText(object(eventPayload, "observation"), "agent_id", "agentId");
      if (!observationAgent.isBlank()) agent = observationAgent;
      if (agent.isBlank()) agent = firstText(state, "agent_id", "agentId");
      if (agent.isBlank()) agent = firstText(eventPayload, "owner", "actor");
      current.addProperty("kind", kind);
      current.addProperty("type", kind);
      current.addProperty("source", source);
      current.add("payload", eventPayload);
      if (!agent.isBlank()) current.addProperty("agent_id", agent);
      if (raw.has("run_id")) current.add("run_id", raw.get("run_id"));
      if (raw.has("sequence")) current.add("sequence", raw.get("sequence"));
      if (raw.has("id")) current.add("id", raw.get("id"));
       return current;
    }

   private boolean applyRootEvent(JsonObject event) {
      String kind = string(event, "kind", ""); JsonObject payload = object(event, "payload");
      if (kind.equals("goal.opened")) {
         JsonObject view = object(payload, "goal"), contract = view.has("contract") ? object(view, "contract") : view;
         String id = firstText(contract, "id", "goalId");
         if (id.isBlank()) return true;
         rootContracts.put(id, contract.deepCopy());
         if (contract.has("participants") && contract.get("participants").isJsonArray()) for (JsonElement participant : contract.getAsJsonArray("participants")) {
            if (!participant.isJsonPrimitive()) continue;
            Trace trace = traces.computeIfAbsent(participant.getAsString(), Trace::new);
            if (selectedAgent.isBlank()) selectedAgent = trace.agent;
            applyTypedRoot(trace, contract, event);
         }
         return true;
      }
      if (kind.equals("goal.verification.completed") || kind.equals("autonomy.goal.group.finished")) {
         String id = firstText(payload, "goalId", "goal_id");
         JsonObject verdict = object(payload, kind.equals("goal.verification.completed") ? "result" : "verification");
         if (id.isBlank()) id = string(verdict, "goalId", "");
         for (Trace trace : traces.values()) if (!id.isBlank() && id.equals(trace.rootGoalId)) {
            if (kind.equals("autonomy.goal.group.finished")) {
               String status = string(payload, "status", "unknown");
               setRootOutcome(trace, status.equals("succeeded") && !booleanValue(verdict, "verified", false) ? "not_verified" : status);
            }
            else { trace.rootState = booleanValue(verdict, "verified", false) ? "verified_current" : "not_verified"; trace.rootVerification = verdict.toString(); }
         }
         return true;
      }
      return false;
   }

   private void applyTypedRoot(Trace trace, JsonObject contract, JsonObject event) {
      if (contract.has("contract")) contract = object(contract, "contract");
      String id = firstText(contract, "id", "goalId"); if (id.isBlank()) return;
      // Death invalidates visual bindings without changing the immutable Root.
      // An identical contract can be cached only while its display is intact.
      boolean displayBound = !trace.awaitingNavigationGoal && id.equals(trace.navigationGoalId)
         && !trace.targetDescription.equals("unknown")
         && trace.goals.stream().filter(marker -> marker.id.equals(id)).count() == trace.rootPositionCount
         && (trace.rootPositionCount != 1 || trace.goal != null);
      if (id.equals(trace.rootGoalId) && contract.toString().equals(trace.rootContract) && displayBound) return;
      boolean changedRoot = !id.equals(trace.rootGoalId);
      if (changedRoot) { for (Goal old : trace.goals) if (old.status.equals("travelling")) old.status = "superseded"; trace.planned.clear(); trace.rootState = "opened"; }
      trace.rootGoalId = id; trace.navigationGoalId = id; trace.awaitingNavigationGoal = false; trace.rootContract = contract.toString();
      trace.goals.removeIf(item -> item.id.equals(id)); trace.goal = null;
      List<Goal> markers = new ArrayList<>(); int criteria = 0;
      for (String field : List.of("acceptance", "constraints")) if (contract.has(field) && contract.get(field).isJsonArray()) for (JsonElement element : contract.getAsJsonArray(field)) {
         if (!element.isJsonObject()) continue; criteria++; JsonObject criterion = element.getAsJsonObject();
         String subject = string(criterion, "subject", "");
         if (!string(criterion, "type", "").equals("position") || !(subject.equals(trace.agent) || subject.equals("each") || subject.equals("any"))) continue;
         Vec3 point = point(object(criterion, "target")); if (point == null) continue;
         Goal marker = new Goal(id, point, string(criterion, "dimension", ""), string(event, "id", ""));
         marker.subject = subject; marker.criterionId = string(criterion, "id", "position"); markers.add(marker);
      }
      trace.rootCriteriaCount = criteria; trace.rootPositionCount = markers.size(); trace.goals.addAll(markers);
      if (markers.size() == 1) trace.goal = markers.get(0);
      trace.targetDescription = markers.isEmpty() ? "Root " + id + " | " + criteria + " typed criteria (no position for " + trace.agent + ")" : markers.size() == 1 ? "Root " + id + " | " + markers.get(0).subject + ":" + markers.get(0).criterionId : "Root " + id + " | " + markers.size() + " position criteria for " + trace.agent;
   }

   private static void setRootOutcome(Trace trace, String status) {
      trace.rootState = status; trace.planned.clear();
      String markerStatus = status.equals("succeeded") ? "arrived" : status.equals("cancelled") ? "interrupted" : status;
      for (Goal marker : trace.goals) if (marker.id.equals(trace.rootGoalId)) marker.status = markerStatus;
   }

   private static void applyLife(Trace trace, JsonObject life) {
      if (life.size() == 0) return;
      trace.life = life.deepCopy(); trace.lifePhase = string(life, "phase", trace.lifePhase);
      trace.lifeEpoch = integer(life, "lifeEpoch", trace.lifeEpoch); trace.deathCount = integer(life, "deathCount", trace.deathCount); trace.respawnCount = integer(life, "respawnCount", trace.respawnCount);
   }

   private static String firstText(JsonObject object, String... keys) {
      for (String key : keys) {
         String value = string(object, key, "");
         if (!value.isBlank()) return value;
      }
      return "";
   }

   private void applyEvent(Trace trace, JsonObject event) {
      String kind = string(event, "kind", "unknown");
      String dimension = string(event, "dimension", "");
       JsonObject payload = object(event, "payload");
       applyLife(trace, object(payload, "observerLife"));
      trace.entityId = string(event, "entity_id", trace.entityId);
      trace.latestKind = kind;
      trace.source = string(event, "source", "unknown");
      if (applyUnifiedEvent(trace, event, kind, payload)) return;
      // Legacy navigation/telemetry events remain readable for historical runs.
      // A death starts a new observed life. Keep the Trace object (and the raw
      // event history) so the agent remains selectable, but remove all visual
      // geometry and targets from the previous life. The next position sample
      // therefore starts a fresh trail instead of joining across respawn.
       if (kind.equals("world.death") || kind.equals("agent.killed")) {
          trace.health = number(payload, "health", trace.health);
         trace.observed.clear();
         trace.planned.clear();
         trace.goals.clear();
         trace.position = null;
         trace.goal = null;
         trace.navigationGoalId = "";
         trace.targetDescription = "unknown";
         trace.navigation = "idle";
         trace.awaitingNavigationGoal = true;
         trace.observedSegment++;
         return;
      }
      if (kind.equals("agent.position_sample") || kind.equals("agent.state_snapshot")) {
         JsonObject gameplay = object(payload, "gameplay");
         JsonObject action = object(payload, "action");
         double sampleHealth = number(payload, "health", number(gameplay, "health", Double.NaN));
         // A death can be followed by one or more buffered samples from the
         // death location. Do not let a zero-health sample recreate a visible
         // point from the old life; the first positive-health sample is the
         // respawn point and may start the new life.
         if (trace.awaitingNavigationGoal && Double.isFinite(sampleHealth) && sampleHealth <= 0) return;
         JsonObject positionObject = payload.has("position") ? payload : gameplay;
         Vec3 point = point(object(positionObject, "position"));
         if (point != null) {
            String pointDimension = string(payload, "dimension", string(gameplay, "dimension", dimension));
            boolean discontinuity = booleanValue(payload, "segment_break", false)
               || (trace.position != null && (!sameDimension(trace.dimension, pointDimension)
               || trace.position.distanceTo(point) >= 32));
            if (discontinuity) trace.observedSegment++;
            trace.position = point;
            trace.dimension = pointDimension;
            if (kind.equals("agent.position_sample")) {
               Sample previous = trace.observed.isEmpty() ? null : trace.observed.get(trace.observed.size() - 1);
               if (previous == null || previous.segment != trace.observedSegment || previous.point.distanceToSqr(point) > 1.0E-8D)
                  trace.observed.add(new Sample(pointDimension, point, trace.observedSegment));
               while (trace.observed.size() > MAX_POINTS) trace.observed.remove(0);
            }
         }
         if (Double.isFinite(sampleHealth)) trace.health = sampleHealth;
          trace.hunger = number(payload, "food", number(payload, "hunger", number(gameplay, "food", number(gameplay, "hunger", trace.hunger))));
          for (String field : List.of("oxygenLevel", "airSupply", "inWater", "submerged", "feetLiquid", "headLiquid", "liquidSamples")) if (payload.has(field)) trace.bodyFacts.add(field, payload.get(field).deepCopy());
          trace.oxygenLevel = number(trace.bodyFacts, "oxygenLevel", Double.NaN); trace.airSupply = number(trace.bodyFacts, "airSupply", Double.NaN);
         trace.timeOfDay = number(gameplay, "timeOfDay", trace.timeOfDay);
         trace.worldTick = integer(event, "world_tick", trace.worldTick);
         if (payload.has("action") && payload.get("action").isJsonPrimitive()) trace.action = string(payload, "action", "idle");
         else if (action.has("current")) trace.action = string(action, "current", "idle");
      } else if (kind.equals("navigation.goal_set")) {
         trace.awaitingNavigationGoal = false;
         if (trace.goal != null && trace.goal.status.equals("travelling")) trace.goal.status = "superseded";
         trace.planned.clear();
         JsonObject goal = object(payload, "goal");
         trace.navigationGoalId = string(event, "goal_id", "");
         Vec3 target = point(goal);
         trace.targetDescription = string(goal, "mode", "").equals("area")
            ? "area x=" + number(goal, "x", Double.NaN) + ", z=" + number(goal, "z", Double.NaN)
               + ", r=" + Math.sqrt(number(goal, "rangeSq", 0)) + " (any Y)" : "unknown";
         trace.goal = target == null ? null : new Goal(string(event, "goal_id", ""), target,
            dimension, string(event, "id", ""));
         if (trace.goal != null) {
            trace.goals.add(trace.goal);
            while (trace.goals.size() > 8) trace.goals.remove(0);
         }
         trace.navigation = "travelling";
      } else if (kind.equals("navigation.path_update")) {
         if (!currentGoal(trace, event)) return;
         trace.planned.clear();
         if (payload.has("route") && payload.get("route").isJsonArray()) {
            for (JsonElement p : payload.getAsJsonArray("route")) {
               if (!p.isJsonObject()) continue;
               Vec3 point = point(p.getAsJsonObject());
               if (point != null && trace.planned.size() < MAX_POINTS) trace.planned.add(new Sample(dimension, point, 0));
            }
         }
         String status = string(payload, "status", "unknown");
         if (status.equals("noPath") || status.equals("timeout")) setGoalStatus(trace, event, "failed");
         else trace.navigation = "travelling";
      } else if (kind.equals("navigation.goal_reached")) {
         if (!currentGoal(trace, event)) return;
         setGoalStatus(trace, event, "arrived");
         trace.planned.clear();
      } else if (kind.equals("navigation.path_reset") || kind.equals("navigation.path_stopped")) {
         if (!currentGoal(trace, event)) return;
         trace.planned.clear();
         trace.navigation = kind.endsWith("reset") ? "replanning" : "stopped";
      } else if (kind.equals("decision.completed")) {
         // A chat-only reply (command: null) keeps the last issued command.
         if (payload.has("command") && payload.get("command").isJsonPrimitive()) trace.command = payload.get("command").getAsString();
         else if (!payload.has("command")) trace.command = "unrecorded";
         trace.decision = string(payload, "text", "text not recorded");
         trace.decisionSource = string(event, "source", "unknown");
      } else if (kind.equals("action.started")) {
         trace.action = string(payload, "label", "action");
         trace.actionState = "running";
      } else if (kind.startsWith("action.")) {
         trace.actionState = kind.substring("action.".length());
         if (kind.equals("action.completed") && payload.has("success") && !payload.get("success").getAsBoolean()) trace.actionState = "failed";
         trace.result = string(payload, "message", string(payload, "error", trace.actionState));
         if (trace.actionState.equals("interrupted") || trace.actionState.equals("failed")) {
            setGoalStatus(trace, event, trace.actionState);
            trace.planned.clear();
         }
      }
   }

    private boolean applyUnifiedEvent(Trace trace, JsonObject event, String kind, JsonObject payload) {
       if (kind.equals("bootstrap.life_changed")) { applyLife(trace, object(payload, "life")); return true; }
       if (applyAutonomyEvent(trace, event, kind, payload)) return true;
      if (kind.equals("observation.recorded")) {
         JsonObject observation = object(payload, "observation");
         JsonObject value = object(observation, "payload").deepCopy();
         for (var entry : object(observation, "value").entrySet()) value.add(entry.getKey(), entry.getValue().deepCopy());
         String observationKind = string(observation, "kind", string(observation, "type", ""));
         trace.observationCount++;
          if (observationKind.equals("death") || string(value, "event", "").equals("death")) {
             JsonObject synthetic = event.deepCopy();
             synthetic.addProperty("kind", "world.death");
             synthetic.add("payload", value);
            applyEvent(trace, synthetic);
          } else if (value.has("position") || value.has("health") || value.has("food") || value.has("hunger") || value.has("oxygenLevel") || value.has("airSupply") || value.has("gameplay")) {
            JsonObject synthetic = event.deepCopy();
            synthetic.addProperty("kind", value.has("position") ? "agent.position_sample" : "agent.state_snapshot");
            synthetic.add("payload", value);
            if (value.has("dimension")) synthetic.add("dimension", value.get("dimension"));
            if (observation.has("worldTick")) synthetic.add("world_tick", observation.get("worldTick"));
            applyEvent(trace, synthetic);
         }
         return true;
      }
      if (kind.equals("belief.updated")) {
         trace.belief = payload.has("beliefs") ? payload.get("beliefs").toString() : payload.toString();
         trace.beliefState = "updated";
         return true;
      }
      if (kind.equals("decision.made") || kind.equals("decision.accepted")) {
         trace.decision = payload.has("decision") ? payload.get("decision").toString() : payload.toString();
         trace.decisionSource = trace.source;
         return true;
      }
      if (kind.equals("intent.created") || kind.equals("intent.admitted")) {
         JsonObject intent = object(payload, "intent");
         trace.intentId = firstText(intent, "id", "intentId");
         if (trace.intentId.isBlank()) trace.intentId = firstText(payload, "intentId", "id");
         trace.intentState = kind.endsWith("admitted") ? "admitted" : "created";
         return true;
      }
      if (kind.startsWith("task_lease.") || kind.startsWith("task.lease_") || kind.startsWith("task.lease.")) {
          if (kind.endsWith("released") || kind.endsWith("expired")) trace.leaseId = "";
          else trace.leaseId = firstText(payload, "leaseId", "lease_id");
          return true;
       }
       if (kind.startsWith("task.")) {
         JsonObject task = object(payload, "task");
         trace.taskId = firstText(payload, "taskId", "task_id");
         if (trace.taskId.isBlank()) trace.taskId = firstText(task, "id", "taskId");
         trace.taskState = firstText(payload, "status", "state");
         if (trace.taskState.isBlank()) trace.taskState = taskStateFor(kind);
         trace.leaseId = firstText(payload, "leaseId", "lease_id");
         if (kind.equals("task.verified")) {
            trace.taskState = "verified";
            trace.verificationState = "verified";
            trace.leaseId = "";
         }
         return true;
      }
      if (kind.equals("evidence.recorded") || kind.equals("evidence.received")) {
         trace.evidenceState = payload.has("evidence") ? evidenceState(payload.get("evidence")) : "recorded";
         return true;
      }
      if (kind.equals("verification.completed")) {
         JsonObject verification = object(payload, "verification");
         trace.verificationState = string(verification, "status", string(verification, "verified", "completed"));
         if (trace.verificationState.equals("true") || trace.verificationState.equals("passed") || booleanValue(verification, "verified", false) || booleanValue(verification, "passed", false)) trace.verificationState = "verified";
         trace.taskState = trace.verificationState.equals("verified") ? "verified" : trace.taskState;
         return true;
      }
      if (kind.equals("action.started") || kind.equals("action.completed") || kind.equals("action.failed")) {
         JsonObject action = object(payload, "action");
         String capability = firstText(action, "capability", "kind", "type");
          if (!capability.isBlank()) trace.action = capability;
         if (trace.action.isBlank()) trace.action = kind.substring("action.".length());
         trace.actionState = kind.substring("action.".length());
         String intent = firstText(action, "intentId", "intent_id");
          if (intent.isBlank()) intent = firstText(payload, "intentId", "intent_id");
          if (!intent.isBlank()) trace.intentId = intent;
         String task = firstText(action, "taskId", "task_id");
          if (!task.isBlank()) trace.taskId = task;
          if (kind.equals("action.completed") && trace.action.equals("navigate")) trace.planned.clear();
         if (kind.equals("action.completed")) trace.result = payload.has("result") ? payload.get("result").toString() : "completed";
         if (kind.equals("action.failed")) trace.result = firstText(payload, "error", "reason");
         return true;
      }
      return false;
   }

    private boolean applyAutonomyEvent(Trace trace, JsonObject event, String kind, JsonObject payload) {
        if (!kind.startsWith("autonomy.")) return false;
        if (kind.startsWith("autonomy.goal.")) return applyGoalAutonomyEvent(trace, event, kind.substring("autonomy.goal.".length()), payload);
       JsonObject goal = object(payload, "goal");
       if (goal.size() == 0) goal = object(object(payload, "context"), "goal");
       String id = firstText(payload, "goalId", "goal_id");
       if (id.isBlank()) id = firstText(goal, "id", "goalId");
       if (kind.equals("autonomy.started") || kind.equals("autonomy.context")) {
          if (!id.isBlank() && !id.equals(trace.navigationGoalId)) {
             if (trace.goal != null && trace.goal.status.equals("travelling")) trace.goal.status = "superseded";
             trace.navigationGoalId = id;
             trace.awaitingNavigationGoal = false;
             trace.planned.clear();
             JsonObject target = object(goal, "target");
             double x = number(target, "x", Double.NaN), z = number(target, "z", Double.NaN);
             double y = number(target, "y", Double.NaN);
             boolean anyY = !Double.isFinite(y);
             trace.targetDescription = anyY ? "area x=" + x + ", z=" + z + ", r=" + number(goal, "radius", Double.NaN) + " (any Y)" : "x=" + x + ", y=" + y + ", z=" + z;
             // An any-Y area has no single 3D marker. Retain its status and
             // horizontal description without inventing a target altitude.
             Vec3 marker = !anyY && Double.isFinite(x) && Double.isFinite(z) ? new Vec3(x, y, z) : null;
             trace.goal = Double.isFinite(x) && Double.isFinite(z)
                ? new Goal(id, marker, string(goal, "dimension", trace.dimension), string(event, "id", "")) : null;
             if (trace.goal != null) { trace.goals.add(trace.goal); while (trace.goals.size() > 8) trace.goals.remove(0); }
             trace.navigation = "travelling";
          }
        return true;
     }

        // An old preview or finalizer must never alter a replacement goal.
       if (!id.isBlank() && !id.equals(trace.navigationGoalId)) return true;
       if (trace.awaitingNavigationGoal) return true;
       JsonObject result = object(payload, "result");
       if (kind.equals("autonomy.preview")) {
          if (trace.goal != null && !trace.goal.status.equals("travelling")) return true;
          trace.planned.clear();
          JsonObject preview = object(result, "preview");
          if (string(result, "status", "").equals("reachable") && preview.has("path") && preview.get("path").isJsonArray()) {
             for (JsonElement item : preview.getAsJsonArray("path")) {
                if (!item.isJsonObject()) continue;
                Vec3 point = point(item.getAsJsonObject());
                if (point != null && trace.planned.size() < MAX_POINTS) trace.planned.add(new Sample(trace.dimension, point, 0));
             }
          }
          trace.navigation = "preview_" + string(result, "status", "unknown");
       } else if (kind.equals("autonomy.decision")) {
          trace.decision = object(payload, "decision").toString();
          trace.decisionSource = trace.source;
       } else if (kind.equals("autonomy.tool_result")) {
          JsonObject choice = object(payload, "choice");
          if (string(choice, "kind", "").equals("navigate")) {
             trace.action = "navigate";
             trace.actionState = string(result, "status", trace.actionState);
             trace.result = result.toString();
             trace.planned.clear();
          }
       } else if (kind.equals("autonomy.finished")) {
          String status = string(payload, "status", "unknown");
          String outcome = status.equals("succeeded") ? "arrived" : status.equals("cancelled") ? "interrupted" : status.equals("stopped") ? "stopped" : "failed";
          if (trace.goal != null) trace.goal.status = outcome;
          trace.navigation = outcome;
          trace.planned.clear();
       }
       return true;
    }

   private boolean applyGoalAutonomyEvent(Trace trace, JsonObject event, String kind, JsonObject payload) {
      JsonObject context = object(payload, "context"), contract = object(context, "goal");
      if (contract.size() == 0) contract = object(payload, "goal");
      if (contract.has("contract")) contract = object(contract, "contract");
      String id = firstText(payload, "goalId", "goal_id"); if (id.isBlank()) id = firstText(contract, "id", "goalId");
      if (kind.equals("started") || kind.equals("context")) {
         if (contract.size() == 0 && rootContracts.containsKey(id)) contract = rootContracts.get(id);
         if (contract.size() > 0) applyTypedRoot(trace, contract, event);
         else if (!id.isBlank()) { trace.rootGoalId = id; trace.navigationGoalId = id; trace.targetDescription = "Root " + id; }
         trace.sessionState = "running";
         if (List.of("unknown", "opened", "paused").contains(trace.rootState)) trace.rootState = "running";
         if (kind.equals("started")) trace.sessionReason = "";
         applyLife(trace, object(context, "life"));
         JsonObject self = object(context, "self");
         if (self.size() > 0) { JsonObject synthetic = event.deepCopy(); synthetic.addProperty("kind", self.has("position") ? "agent.position_sample" : "agent.state_snapshot"); synthetic.add("payload", self); applyEvent(trace, synthetic); }
         return true;
      }
      if (!id.isBlank() && !trace.rootGoalId.isBlank() && !id.equals(trace.rootGoalId)) return true;
      JsonObject result = object(payload, "result");
      if (kind.equals("preview")) {
         // Only an explicit subsequent context/start can rebind a Root after
         // death. A queued preview alone must not revive old-life geometry.
         if (trace.awaitingNavigationGoal || !trace.rootGoalId.equals(trace.navigationGoalId)) return true;
         if (List.of("succeeded", "failed", "cancelled", "stopped", "budget_exhausted").contains(trace.rootState)) return true;
         trace.planned.clear(); JsonObject preview = object(result, "preview"); if (preview.size() == 0) preview = result;
         if (string(result, "status", "").equals("reachable") && preview.has("path") && preview.get("path").isJsonArray()) for (JsonElement item : preview.getAsJsonArray("path")) {
            if (item.isJsonObject()) { Vec3 point = point(item.getAsJsonObject()); if (point != null && trace.planned.size() < MAX_POINTS) trace.planned.add(new Sample(trace.dimension, point, 0)); }
         }
         trace.navigation = "preview_" + string(result, "status", "unknown");
      } else if (kind.equals("decision")) {
         trace.decision = object(payload, "decision").toString(); trace.decisionSource = trace.source; applyChoice(trace, object(object(payload, "decision"), "choice"));
      } else if (kind.equals("tool_result") || kind.equals("action")) {
         JsonObject selected = object(payload, "choice"); applyChoice(trace, selected); trace.result = result.toString(); trace.actionState = string(result, "status", trace.actionState);
         if (string(selected, "kind", "").equals("navigate") || string(payload, "capability", "").equals("navigate")) trace.planned.clear();
      } else if (kind.equals("verification")) {
         trace.rootVerification = result.toString(); trace.rootState = booleanValue(result, "verified", false) ? "verified_current" : "not_verified";
      } else if (kind.equals("model_failed")) {
         trace.sessionState = string(payload, "status", "model_unavailable"); trace.sessionReason = string(payload, "reason", "unknown");
      } else if (kind.equals("finished")) {
         trace.sessionState = string(payload, "status", "unknown"); trace.sessionReason = string(payload, "reason", ""); trace.planned.clear();
         if (trace.sessionState.equals("succeeded") && !trace.rootState.equals("succeeded")) trace.rootState = "candidate_verified";
      }
      return true;
   }

   private static void applyChoice(Trace trace, JsonObject choice) {
      String kind = string(choice, "kind", string(choice, "capability", "")); if (!kind.isBlank()) trace.action = kind;
      JsonObject ref = object(choice, "taskRef"); if (ref.size() == 0) ref = object(object(choice, "input"), "ref");
      if (ref.has("taskId")) trace.taskId = string(ref, "taskId", trace.taskId);
      if (ref.has("planId")) trace.planId = string(ref, "planId", trace.planId);
      trace.choiceInput = object(choice, "input").toString();
   }

    private static String taskStateFor(String kind) {
      if (kind.equals("task.created")) return "created";
      if (kind.equals("task.ready")) return "ready";
      if (kind.equals("task.claimed") || kind.equals("task_lease.acquired")) return "claimed";
      if (kind.equals("task.started")) return "started";
      if (kind.equals("task.evidence")) return "evidence";
      if (kind.endsWith("released")) return "lease_released";
      if (kind.endsWith("failed")) return "failed";
      if (kind.endsWith("cancelled")) return "cancelled";
      return kind;
   }

   private static String evidenceState(JsonElement evidence) {
      if (evidence.isJsonArray() && evidence.getAsJsonArray().size() > 0) return evidenceState(evidence.getAsJsonArray().get(0));
      if (evidence.isJsonObject()) {
         JsonObject item = evidence.getAsJsonObject();
         String trust = firstText(item, "trust", "kind", "type");
         return trust.isBlank() ? "recorded" : trust;
      }
      return "recorded";
   }

   private static void setGoalStatus(Trace trace, JsonObject event, String status) {
      // An action with no goal_id never set a target; it must not relabel an older, settled goal.
      if (!string(event, "goal_id", "").isBlank() && currentGoal(trace, event)) {
         if (trace.goal != null) trace.goal.status = status;
         trace.navigation = status;
      }
   }

   private static boolean currentGoal(Trace trace, JsonObject event) {
      if (trace.awaitingNavigationGoal) return false;
      String id = string(event, "goal_id", "");
      return id.isBlank() || trace.navigationGoalId.isBlank() || id.equals(trace.navigationGoalId);
   }

   Trace selected() { return traces.get(selectedAgent); }

   List<Trace> allTraces() { return List.copyOf(traces.values()); }

   void selectNext() {
      List<String> ids = new ArrayList<>(traces.keySet());
      if (ids.isEmpty()) return;
      selectedAgent = ids.get((ids.indexOf(selectedAgent) + 1) % ids.size());
      revision++;
   }

   static String string(JsonObject o, String key, String fallback) {
      return o.has(key) && o.get(key).isJsonPrimitive() ? o.get(key).getAsString() : fallback;
   }

   static JsonObject object(JsonObject o, String key) {
      return o.has(key) && o.get(key).isJsonObject() ? o.getAsJsonObject(key) : new JsonObject();
   }

   static int integer(JsonObject o, String key, int fallback) {
      double value = number(o, key, fallback);
      return (int) value;
   }

   static double number(JsonObject o, String key, double fallback) {
      try {
         double value = o.has(key) && !o.get(key).isJsonNull() ? o.get(key).getAsDouble() : fallback;
         return Double.isFinite(value) ? value : fallback;
      } catch (RuntimeException ignored) { return fallback; }
   }

   static boolean booleanValue(JsonObject o, String key, boolean fallback) {
      try { return o.has(key) ? o.get(key).getAsBoolean() : fallback; }
      catch (RuntimeException ignored) { return fallback; }
   }

   static Vec3 point(JsonObject o) {
      double x = number(o, "x", Double.NaN), y = number(o, "y", Double.NaN), z = number(o, "z", Double.NaN);
      return Double.isFinite(x) && Double.isFinite(y) && Double.isFinite(z) ? new Vec3(x, y, z) : null;
   }

   static String normalizeDimension(String d) { return d.startsWith("minecraft:") ? d.substring(10) : d; }
   static boolean sameDimension(String a, String b) { return a.isBlank() || normalizeDimension(a).equals(normalizeDimension(b)); }
   static List<Vec3> pointsFor(List<Sample> samples, String dimension) {
      List<Vec3> result = new ArrayList<>();
      for (Sample s : samples) if (sameDimension(s.dimension, dimension)) result.add(s.point);
      return result;
   }

   static List<List<Vec3>> observedSegmentsFor(List<Sample> samples, String dimension) {
      List<List<Vec3>> result = new ArrayList<>();
      int current = Integer.MIN_VALUE;
      for (Sample sample : samples) {
         if (!sameDimension(sample.dimension, dimension)) continue;
         if (sample.segment != current) { result.add(new ArrayList<>()); current = sample.segment; }
         result.get(result.size() - 1).add(sample.point);
      }
      return result;
   }

   record Sample(String dimension, Vec3 point, int segment) {
      Sample(String dimension, Vec3 point) { this(dimension, point, 0); }
   }
    static final class Goal {
      final String id, dimension, eventId;
      final Vec3 position;
       String status = "travelling";
       String subject = "", criterionId = "";
      Goal(String id, Vec3 position, String dimension, String eventId) {
         this.id = id; this.position = position; this.dimension = dimension; this.eventId = eventId;
      }
   }
   static final class Trace {
      final String agent;
      final int color;
      final List<Sample> observed = new ArrayList<>(), planned = new ArrayList<>();
      final List<Goal> goals = new ArrayList<>();
      String entityId, dimension = "", latestKind = "", source = "", action = "idle", navigation = "idle";
      String actionState = "idle", command = "none", decision = "", decisionSource = "", result = "";
       String intentId = "", intentState = "", taskId = "", taskState = "", leaseId = "";
        String evidenceState = "", verificationState = "", beliefState = "", belief = "";
        String rootGoalId = "", rootState = "unknown", rootContract = "", rootVerification = "", sessionState = "unknown", sessionReason = "", planId = "", choiceInput = "";
        String lifePhase = "unknown";
        JsonObject life = new JsonObject(), bodyFacts = new JsonObject();
        int lifeEpoch, deathCount, respawnCount, rootCriteriaCount, rootPositionCount;
        double oxygenLevel = Double.NaN, airSupply = Double.NaN;
       int observationCount;
      String navigationGoalId = "", targetDescription = "unknown";
      Vec3 position;
      double health = Double.NaN, hunger = Double.NaN;
      double timeOfDay = Double.NaN;
      int worldTick;
      int observedSegment;
      boolean awaitingNavigationGoal;
      Goal goal;
      Trace(String agent) {
         this.agent = agent;
         entityId = agent;
         color = switch (agent) {
            case "MCT_A", "MCT_SCRIPT_A" -> 0x25D9D0;
            case "MCT_B" -> 0xF6B93B;
            case "MCT_C" -> 0xB58CFF;
            default -> 0x55CCFF;
         };
      }
   }
}
