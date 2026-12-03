package void0312aurora.mct.observatory;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import net.minecraft.world.phys.Vec3;

import java.util.List;

/** Regression for restart with a lower cursor and terminated/stale plans. */
public final class ObservatoryStateSmoke {
    public static void main(String[] args) throws Exception {
        autonomyRegression();
        unifiedGoalRegression();
        sameRootRespawnRegression();
        receiptRegression();
       String fixturePath = System.getenv("MCT_OBSERVATORY_FIXTURE");
       if (fixturePath != null && !fixturePath.isBlank()) productionFixture(fixturePath);
      ObservatoryState s = new ObservatoryState();
      ObservatoryState unified = new ObservatoryState();
       unified.apply(snapshot("unified", 1, "{sequence:1,id:'outer-intent',kind:'runtime.intent.admitted',payload:{agentId:'MCT_A',event:{type:'intent.admitted',payload:{intent:{id:'intent:u'}}}}}"));
       unified.apply(snapshot("unified", 2, "{sequence:2,id:'outer-observation',kind:'observation.recorded',payload:{agentId:'MCT_A',event:{type:'observation.recorded',payload:{observation:{id:'obs:u',agentId:'MCT_A',kind:'self_state',value:{position:{x:3,y:64,z:4}}}}}}}"));
       unified.apply(snapshot("unified", 3, "{sequence:3,id:'outer-task',kind:'collaboration.task.verified',payload:{agentId:'MCT_A',event:{type:'collaboration.task.verified',payload:{taskId:'task:u',status:'verified',leaseId:null}}}}"));
       check(unified.selected().intentId.equals("intent:u") && unified.selected().taskState.equals("verified") && unified.selected().verificationState.equals("verified"), "unified intent/task verification envelope projects to trace");
       check(unified.selected().observed.size() == 1 && unified.selected().position.x == 3, "unified observation envelope projects to observed trail");
       ObservatoryState multi = new ObservatoryState();
      multi.apply(snapshot("multi", 1, "{sequence:1,agent_id:'MCT_A',kind:'agent.position_sample',payload:{position:{x:1,y:2,z:3}}}"));
      multi.apply(snapshot("multi", 2, "{sequence:2,agent_id:'MCT_B',kind:'agent.position_sample',payload:{position:{x:4,y:5,z:6}}}"));
      multi.apply(snapshot("multi", 3, "{sequence:3,agent_id:'MCT_C',kind:'agent.position_sample',payload:{position:{x:7,y:8,z:9}}}"));
      check(multi.allTraces().size() == 3 && multi.selectedAgent.equals("MCT_A"), "world rendering gets all known traces while HUD selection stays independent");
      s.apply(snapshot("old", 900, "{sequence:900,agent_id:'OLD',kind:'agent.position_sample',payload:{position:{x:1,y:2,z:3}}}"));
      s.apply(snapshot("new", 1, "{sequence:1,agent_id:'MCT_A',kind:'navigation.goal_set',goal_id:'g1',payload:{goal:{x:10,y:65,z:20}}}"));
      check(s.sequence == 1 && s.traces.size() == 1 && !s.traces.containsKey("OLD"), "new run must replace old cursor, agents and history");
      check(s.events.size() == 1 && s.selectedAgent.equals("MCT_A"), "selection and event history must reset with run");
      s.apply(snapshot("new", 2, "{sequence:2,agent_id:'MCT_A',kind:'navigation.path_update',goal_id:'g1',payload:{route:[{x:1,y:65,z:2},{x:10,y:65,z:20}]}}"));
      check(s.selected().planned.size() == 2, "current plan available");
      s.apply(snapshot("new", 3, "{sequence:3,agent_id:'MCT_A',kind:'action.interrupted',goal_id:'g1',payload:{}}"));
      check(s.selected().planned.isEmpty() && s.selected().goal.status.equals("interrupted"), "interruption clears current future route");
      s.apply(snapshot("new", 4, "{sequence:4,agent_id:'MCT_A',kind:'navigation.goal_set',goal_id:'g2',payload:{goal:{x:12,y:65,z:22}}}"));
      check(s.selected().goal.id.equals("g2") && s.selected().goals.get(0).status.equals("interrupted"), "replacement goal preserves old outcome");
      s.apply(snapshot("new", 5, "{sequence:5,agent_id:'MCT_A',kind:'navigation.goal_reached',goal_id:'g1',payload:{}}"));
      check(s.selected().goal.status.equals("travelling"), "late completion of old goal must not complete new goal");
      s.apply(snapshot("new", 6, "{sequence:6,agent_id:'MCT_A',kind:'navigation.goal_reached',goal_id:'g2',payload:{}}"));
      check(s.selected().goal.status.equals("arrived"), "matching goal completes");
      s.apply(snapshot("new", 7, "{sequence:7,agent_id:'MCT_A',kind:'agent.state_snapshot',world_tick:12345,payload:{gameplay:{position:{x:12,y:65,z:22},dimension:'minecraft:overworld',health:17,hunger:9,timeOfDay:13000},action:{current:'Thinking',kind:'thinking'}}}"));
      check(s.selected().health == 17 && s.selected().hunger == 9 && s.selected().action.equals("Thinking"), "nested full state must update HUD fields: health=" + s.selected().health + ", hunger=" + s.selected().hunger + ", action=" + s.selected().action);
      check(s.selected().worldTick == 12345 && s.selected().timeOfDay == 13000, "world tick and time of day stay distinct");
      s.apply(snapshot("new", 8, "{sequence:8,agent_id:'MCT_A',kind:'agent.position_sample',payload:{position:{x:12,y:65,z:22}}}"));
      s.apply(snapshot("new", 9, "{sequence:9,agent_id:'MCT_A',kind:'agent.position_sample',payload:{position:{x:60,y:80,z:22},segment_break:true}}"));
      check(ObservatoryState.observedSegmentsFor(s.selected().observed, "overworld").size() == 2, "teleport or discontinuity must split observed trail");
      var clippedByClient = TrailGeometryRenderer.visibleSegmentsFor(List.of(
         new ObservatoryState.Sample("overworld", new Vec3(0, 65, 0)),
         new ObservatoryState.Sample("overworld", new Vec3(48, 65, 0))), "overworld", new Vec3(8, 65, 8), 1, p -> true);
      double clientMaxX = clippedByClient.stream().flatMap(List::stream).mapToDouble(point -> point.x).max().orElseThrow();
      check(clientMaxX < 32, "trail must stop at client render-distance chunk boundary: " + clientMaxX);
      var clippedByServer = TrailGeometryRenderer.visibleSegmentsFor(List.of(
         new ObservatoryState.Sample("overworld", new Vec3(0, 65, 0)),
         new ObservatoryState.Sample("overworld", new Vec3(48, 65, 0))), "overworld", new Vec3(8, 65, 8), 8,
         p -> p.x < 24);
      double serverMaxX = clippedByServer.stream().flatMap(List::stream).mapToDouble(point -> point.x).max().orElseThrow();
      check(serverMaxX < 24, "trail must stop at chunks not loaded by the server: " + serverMaxX);
      s.apply(snapshot("new", 9, "{sequence:9,agent_id:'MCT_A',kind:'navigation.goal_reached',goal_id:'g2',payload:{}}"));
      check(s.events.size() == 9, "repeated delta must not duplicate event history");
      s.apply(snapshot("new", 10, "{sequence:10,agent_id:'MCT_A',kind:'decision.completed',payload:{text:'!goToCoordinates(1,65,2,1)',command:'!goToCoordinates'}}"));
      s.apply(snapshot("new", 11, "{sequence:11,agent_id:'MCT_A',kind:'decision.completed',payload:{text:'Arrived.',command:null}}"));
      check(s.selected().command.equals("!goToCoordinates"), "chat-only reply must keep the last command: " + s.selected().command);
      String before = s.selected().goal.status;
      s.apply(snapshot("new", 12, "{sequence:12,agent_id:'MCT_A',kind:'action.failed',payload:{success:false}}"));
      check(s.selected().goal.status.equals(before), "an action without a goal must not relabel the previous goal: " + s.selected().goal.status);
      s.apply(snapshot("new", 13, "{sequence:13,agent_id:'MCT_A',kind:'navigation.goal_set',goal_id:'area1',payload:{goal:{mode:'area',x:100,z:20,rangeSq:144}}}"));
      check(s.selected().goal == null && s.selected().targetDescription.contains("any Y"), "area target must not invent a spatial height marker");
      s.apply(snapshot("new", 14, "{sequence:14,agent_id:'MCT_A',kind:'navigation.path_update',goal_id:'area1',payload:{status:'partial',route:[{x:60,y:80,z:22}]}}"));
      check(s.selected().planned.size() == 1 && s.selected().planned.get(0).point().y == 80, "area route keeps actual path height");
      s.apply(snapshot("new", 15, "{sequence:15,agent_id:'MCT_A',kind:'navigation.goal_reached',goal_id:'g2',payload:{}}"));
      check(s.selected().navigation.equals("travelling"), "late point arrival must not finish a newer area");
      s.apply(snapshot("new", 16, "{sequence:16,agent_id:'MCT_A',kind:'navigation.goal_reached',goal_id:'area1',payload:{}}"));
      check(s.selected().navigation.equals("arrived") && s.selected().planned.isEmpty(), "area arrival updates state without a 3D marker");
      s.apply(snapshot("new", 17, "{sequence:17,agent_id:'MCT_B',kind:'agent.position_sample',payload:{position:{x:20,y:65,z:20}}}"));
      s.apply(snapshot("new", 18, "{sequence:18,agent_id:'MCT_A',kind:'world.death',payload:{}}"));
      check(s.traces.size() == 2 && s.traces.containsKey("MCT_A") && s.traces.containsKey("MCT_B"),
         "death keeps the agent trace selectable");
      check(s.selected().observed.isEmpty() && s.selected().goals.isEmpty() && s.selected().position == null,
         "death hides the deceased agent's previous trail and targets");
      s.apply(snapshot("new", 19, "{sequence:19,agent_id:'MCT_A',kind:'agent.state_snapshot',payload:{gameplay:{position:{x:60,y:80,z:22},health:0}}}"));
      check(s.selected().observed.isEmpty() && s.selected().position == null, "buffered zero-health death sample stays hidden");
      s.apply(snapshot("new", 20, "{sequence:20,agent_id:'MCT_A',kind:'agent.position_sample',payload:{position:{x:0,y:101,z:32},health:20}}"));
      check(s.selected().observed.size() == 1 && s.selected().observed.get(0).point().x == 0,
         "respawn starts a fresh trail");
      check(s.traces.get("MCT_B").observed.size() == 1, "death only clears the deceased agent");
      s.apply(snapshot("new", 21, "{sequence:21,agent_id:'MCT_A',kind:'navigation.path_update',goal_id:'area1',payload:{route:[{x:60,y:80,z:22}]}}"));
      check(s.selected().planned.isEmpty(), "late route from before death cannot restore cleared geometry");
      s.apply(snapshot("new", 22, "{sequence:22,agent_id:'MCT_A',kind:'navigation.goal_set',goal_id:'life2',payload:{goal:{x:10,y:101,z:32}}}"));
      s.apply(snapshot("new", 23, "{sequence:23,agent_id:'MCT_A',kind:'navigation.path_update',goal_id:'life2',payload:{route:[{x:0,y:101,z:32},{x:10,y:101,z:32}]}}"));
      check(s.selected().planned.size() == 2 && s.selected().goals.size() == 1, "new life can show a new route and target");
      s.apply(snapshot("new", 24, "{sequence:24,agent_id:'MCT_A',kind:'world.death',payload:{}}"));
      check(s.selected().observed.isEmpty() && s.selected().planned.isEmpty() && s.selected().goals.isEmpty()
         && s.selected().goal == null && s.selected().position == null, "repeated deaths do not accumulate geometry");
      check(s.events.stream().filter(e -> ObservatoryState.string(e, "kind", "").equals("world.death")).count() == 2,
         "death events remain available for inspection");
      System.out.println("Observatory state smoke: PASS (multi-agent rendering input, run reset, isolation, interruption, goal correlation, view clipping, deduplication, command retention, goal-less failure, death cleanup, stale-route rejection, respawn)");
   }
   private static void autonomyRegression() {
       ObservatoryState state = new ObservatoryState();
       state.apply(snapshot("autonomy", 1, "{sequence:1,agent_id:'MCT_LiveLLM',kind:'observation.recorded',payload:{observation:{kind:'world_event',payload:{event:'move',position:{x:-5.5,y:100,z:35.5},health:20,food:19,dimension:'minecraft:overworld'}}}}"));
       check(state.selected().health == 20 && state.selected().hunger == 19 && state.selected().observed.size() == 1, "payload-only world events update body position, health and food");
       state.apply(snapshot("autonomy", 2, "{sequence:2,agent_id:'MCT_LiveLLM',kind:'autonomy.started',payload:{goal:{id:'goal:a',target:{x:-64,y:null,z:32},radius:4,dimension:'overworld'}}}"));
       check(state.selected().goal != null && state.selected().goal.position == null && state.selected().targetDescription.contains("any Y"), "autonomy goal preserves an any-Y area and status without inventing a 3D point");
       check(ObservatoryMarkers.visibleGoals(state.selected(), "overworld").isEmpty(), "any-Y area has no invented point marker");
       StringBuilder path = new StringBuilder();
       for (int index = 0; index < 61; index++) { if (index > 0) path.append(','); path.append("{x:").append(-5 - index).append(",y:98,z:32}"); }
       state.apply(snapshot("autonomy", 3, "{sequence:3,agent_id:'MCT_LiveLLM',kind:'autonomy.preview',payload:{goalId:'goal:a',result:{status:'reachable',preview:{path:[" + path + "]}}}}"));
       check(state.selected().planned.size() == 61 && state.selected().goal.status.equals("travelling"), "all 61 real preview points survive; preview alone does not imply arrival");
       state.apply(snapshot("autonomy", 4, "{sequence:4,agent_id:'MCT_LiveLLM',kind:'autonomy.preview',payload:{goalId:'goal:old',result:{status:'reachable',preview:{path:[]}}}}"));
       check(state.selected().planned.size() == 61, "late preview from another goal is ignored");
       state.apply(snapshot("autonomy", 5, "{sequence:5,agent_id:'MCT_LiveLLM',kind:'evidence.recorded',payload:{evidence:{id:'e:1',kind:'world_state',trust:'observed'}}}"));
       state.apply(snapshot("autonomy", 6, "{sequence:6,agent_id:'MCT_LiveLLM',kind:'verification.completed',payload:{verification:{status:'passed',verified:true,evidenceIds:['e:1']}}}"));
       state.apply(snapshot("autonomy", 7, "{sequence:7,agent_id:'MCT_LiveLLM',kind:'task.verified',payload:{taskId:'task:a',status:'verified'}}"));
       state.apply(snapshot("autonomy", 8, "{sequence:8,agent_id:'MCT_LiveLLM',kind:'task.lease.released',payload:{leaseId:'lease:a'}}"));
       check(state.selected().taskState.equals("verified") && state.selected().verificationState.equals("verified") && state.selected().leaseId.isBlank(), "lease release preserves independent verified task state");
       state.apply(snapshot("autonomy", 9, "{sequence:9,agent_id:'MCT_LiveLLM',kind:'autonomy.finished',payload:{goal:{id:'goal:a'},status:'succeeded'}}"));
       check(state.selected().goal.status.equals("arrived") && state.selected().planned.isEmpty() && state.selected().evidenceState.equals("observed"), "completed goal keeps observed evidence and clears future geometry");
       state.apply(snapshot("autonomy", 10, "{sequence:10,agent_id:'MCT_LiveLLM',kind:'autonomy.preview',payload:{goalId:'goal:a',result:{status:'reachable',preview:{path:[" + path + "]}}}}"));
       check(state.selected().planned.isEmpty() && state.selected().goal.status.equals("arrived"), "late preview cannot revive a settled goal");
       System.out.println("Autonomy observation/area goal/61-point preview/verification/late-event smoke: PASS");
    }

    private static void productionFixture(String file) throws Exception {
       JsonObject root = JsonParser.parseString(java.nio.file.Files.readString(java.nio.file.Path.of(file))).getAsJsonObject();
       ObservatoryState state = new ObservatoryState();
       int maxPlanned = 0;
       for (var event : root.getAsJsonArray("events")) {
          JsonObject single = new JsonObject();
          single.add("run_id", root.get("run_id"));
          com.google.gson.JsonArray events = new com.google.gson.JsonArray();
          events.add(event);
          single.add("events", events);
          single.addProperty("sequence", event.getAsJsonObject().get("sequence").getAsInt());
          state.apply(single);
          if (state.selected() != null) maxPlanned = Math.max(maxPlanned, state.selected().planned.size());
       }
       var trace = state.selected();
       check(trace != null && Double.isFinite(trace.health) && Double.isFinite(trace.hunger), "production snapshot has real health/food facts");
       check(!trace.observed.isEmpty(), "production snapshot has an observed trail");
       check(maxPlanned > 16, "production path crosses the old 16-item clipping limit");
       check(trace.goal != null && trace.goal.status.equals("arrived"), "production goal is arrived");
       check(trace.verificationState.equals("verified") && trace.taskState.equals("verified"), "production independent task verification survives");
       check(trace.planned.isEmpty(), "production future geometry clears at completion");
        System.out.println("Production projection fixture: PASS health=" + trace.health + " food=" + trace.hunger + " actual=" + trace.observed.size() + " maxPlanned=" + maxPlanned + " goal=" + trace.goal.status + " task=" + trace.taskState + " verify=" + trace.verificationState);
     }

    private static void unifiedGoalRegression() {
       ObservatoryState state = new ObservatoryState();
       String root = "{id:'root:team',objective:'per-participant rendezvous',participants:['A','B'],acceptance:[{id:'a1',type:'position',subject:'A',dimension:'overworld',target:{x:10,y:64,z:11},radius:1},{id:'a2',type:'position',subject:'A',dimension:'overworld',target:{x:12,y:64,z:13},radius:1},{id:'b',type:'position',subject:'B',dimension:'nether',target:{x:20,y:65,z:21},radius:2}],constraints:[{id:'health',type:'health',subject:'each',dimension:'overworld',min:1}]}";
       state.apply(snapshot("typed", 1, "{sequence:1,kind:'goal.opened',payload:{goalId:'root:team',goal:{contract:" + root + "}}}"));
       check(state.traces.size() == 2, "global root opening creates exact participant traces before model calls");
       var a = state.traces.get("A"); var b = state.traces.get("B");
       check(a.rootPositionCount == 2 && a.goal == null && a.targetDescription.contains("2 position criteria"), "multiple own-position predicates stay multiple, with no invented single target");
       check(ObservatoryMarkers.visibleGoals(a, "overworld").size() == 2 && ObservatoryMarkers.visibleGoals(a, "nether").isEmpty(), "A markers respect criterion subject and dimension");
       check(b.rootPositionCount == 1 && b.goal.position.x == 20 && b.goal.dimension.equals("nether"), "B selects only B's exact typed position");
       state.apply(snapshot("typed", 2, "{sequence:2,agent_id:'A',kind:'runtime.autonomy.goal.context',payload:{event:{type:'autonomy.goal.context',payload:{context:{goal:" + root + ",self:{position:{x:1,y:64,z:2},health:20,food:18,dimension:'overworld',oxygenLevel:0,airSupply:null,inWater:true,submerged:null}}}}}}"));
       check(a.position.x == 1 && a.health == 20 && a.oxygenLevel == 0 && Double.isNaN(a.airSupply), "unified goal context self is passive exact body data, including zero oxygen and unknown raw air");
       check(a.bodyFacts.get("submerged").isJsonNull(), "unknown submerged is not converted to false");
       state.apply(snapshot("typed", 3, "{sequence:3,agent_id:'A',kind:'autonomy.goal.decision',payload:{decision:{intentId:'i1',choice:{kind:'navigate',taskRef:{runId:'typed',planId:'plan:p',taskId:'task:t'},input:{target:{x:10,y:64,z:11},range:1}}}}}"));
       check(a.taskId.equals("task:t") && a.planId.equals("plan:p") && a.choiceInput.contains("target") && a.decision.contains("taskRef"), "new model choice.input and TaskRef remain inspectable");
       state.apply(snapshot("typed", 4, "{sequence:4,agent_id:'A',kind:'autonomy.goal.preview',payload:{goalId:'root:team',result:{status:'reachable',preview:{path:[{x:1,y:64,z:2},{x:10,y:64,z:11}]}}}}"));
       check(a.planned.size() == 2 && a.goals.get(0).status.equals("travelling"), "preview is visible but does not verify Root");
       state.apply(snapshot("typed", 5, "{sequence:5,agent_id:'A',kind:'autonomy.goal.finished',payload:{goalId:'root:team',status:'succeeded'}}"));
       check(a.rootState.equals("candidate_verified") && a.goals.stream().noneMatch(goal -> goal.status.equals("arrived")), "one controller success is provisional rather than group arrival");
       state.apply(snapshot("typed", 6, "{sequence:6,kind:'autonomy.goal.group.finished',payload:{goalId:'root:team',participants:['A','B'],status:'succeeded',verification:{verified:false}}}"));
       check(a.rootState.equals("not_verified") && b.rootState.equals("not_verified"), "group succeeded text without final verified proof is not shown as success");
       state.apply(snapshot("typed", 7, "{sequence:7,kind:'autonomy.goal.group.finished',payload:{goalId:'root:team',participants:['A','B'],status:'succeeded',verification:{verified:true}}}"));
       check(a.rootState.equals("succeeded") && b.rootState.equals("succeeded") && a.goals.stream().allMatch(goal -> goal.status.equals("arrived")), "verified group final fans out to all matching participant markers");
       state.apply(snapshot("typed", 8, "{sequence:8,agent_id:'B',kind:'autonomy.goal.finished',payload:{goalId:'root:team',status:'cancelled',reason:'root_candidate_verified'}}"));
       check(b.rootState.equals("succeeded") && b.goal.status.equals("arrived") && b.sessionState.equals("cancelled"), "late individual cancellation never overrides final Root arrival");
       state.apply(snapshot("typed", 9, "{sequence:9,agent_id:'B',kind:'bootstrap.life_changed',payload:{life:{lifeEpoch:2,phase:'respawning',deathCount:1,respawnCount:1,eventSequence:2,lastDeath:{kind:'death',health:0},lastRespawn:{kind:'respawn'}},event:{kind:'respawn',observationId:'obs:respawn'}}}"));
       state.apply(snapshot("typed", 10, "{sequence:10,agent_id:'B',kind:'observation.recorded',payload:{observation:{kind:'self_state',value:{health:20,food:20,oxygenLevel:null,airSupply:0,inWater:null,submerged:false}}}}"));
       check(b.health == 20 && b.deathCount == 1 && b.respawnCount == 1 && b.lifeEpoch == 2 && b.lifePhase.equals("respawning"), "new health never erases durable life counters or manufactures another respawn");
       check(Double.isNaN(b.oxygenLevel) && b.airSupply == 0 && b.bodyFacts.get("inWater").isJsonNull(), "oxygen unknown, air zero and water unknown remain distinct");
       state.apply(snapshot("typed", 11, "{sequence:11,kind:'goal.opened',payload:{goal:{contract:{id:'root:inventory',participants:['A'],acceptance:[{type:'inventory',subject:'A',item:'stone',min:1,dimension:'overworld'}]}}}}"));
       check(a.goal == null && a.rootPositionCount == 0 && a.targetDescription.contains("no position"), "inventory-only Root does not invent a navigation marker");
       ObservatoryState each = new ObservatoryState();
       each.apply(snapshot("each", 1, "{sequence:1,kind:'goal.opened',payload:{goal:{contract:{id:'root:each',participants:['A','B'],acceptance:[{id:'meet',type:'position',subject:'each',dimension:'overworld',target:{x:5,y:64,z:6},radius:1}]}}}}"));
       check(each.traces.get("A").goal.position.equals(each.traces.get("B").goal.position) && each.traces.get("A").goal.subject.equals("each"), "each-subject applies the explicit same target without inventing assignments");
       System.out.println("Unified goal subject/multiple-position/candidate-vs-final/input/TaskRef/lifecycle projection: PASS");
    }

    private static void sameRootRespawnRegression() {
       ObservatoryState state = new ObservatoryState();
       String root = "{id:'root:respawn',participants:['A'],acceptance:[{id:'meet',type:'position',subject:'each',dimension:'overworld',target:{x:8,y:64,z:9},radius:1}],constraints:[]}";
       String oldPreview = "{goalId:'root:respawn',result:{status:'reachable',preview:{path:[{x:1,y:64,z:2},{x:8,y:64,z:9}]}}}";
       state.apply(snapshot("respawn-root", 1, "{sequence:1,kind:'goal.opened',payload:{goal:{contract:" + root + "}}}"));
       state.apply(snapshot("respawn-root", 2, "{sequence:2,agent_id:'A',kind:'autonomy.goal.context',payload:{context:{goal:" + root + ",goalId:'root:respawn',agentId:'A'}}}"));
       state.apply(snapshot("respawn-root", 3, "{sequence:3,agent_id:'A',kind:'autonomy.goal.preview',payload:" + oldPreview + "}"));
       var trace = state.traces.get("A");
       var originalMarker = trace.goal;
       check(trace.planned.size() == 2 && trace.goal != null, "pre-death Root has an explicit marker and preview");
       state.apply(snapshot("respawn-root", 4, "{sequence:4,agent_id:'A',kind:'world.death',payload:{health:0}}"));
       check(trace.goal == null && trace.goals.isEmpty() && trace.planned.isEmpty() && trace.awaitingNavigationGoal, "death clears geometry without replacing the immutable Root");
       state.apply(snapshot("respawn-root", 5, "{sequence:5,agent_id:'A',kind:'autonomy.goal.preview',payload:" + oldPreview + "}"));
       check(trace.planned.isEmpty() && trace.goal == null, "queued old-life unified preview cannot revive geometry before explicit Root rebind");
       state.apply(snapshot("respawn-root", 6, "{sequence:6,agent_id:'A',kind:'observation.recorded',payload:{observation:{kind:'self_state',value:{position:{x:20,y:64,z:20},health:20,food:20,dimension:'overworld'}}}}"));
       check(trace.goal == null && trace.planned.isEmpty(), "new self facts alone do not recreate a route or Root target");
       state.apply(snapshot("respawn-root", 7, "{sequence:7,agent_id:'A',kind:'autonomy.goal.context',payload:{context:{goal:" + root + ",goalId:'root:respawn',agentId:'A'}}}"));
       check(trace.goal != null && trace.goal != originalMarker && trace.goal.position.equals(new Vec3(8,64,9)) && trace.goals.size() == 1, "same raw contract without context.self restores the explicit typed marker after death");
       check(!trace.awaitingNavigationGoal && trace.navigationGoalId.equals("root:respawn") && !trace.targetDescription.equals("unknown") && trace.rootState.equals("running"), "same Root context restores the binding and HUD description without claiming success");
       check(trace.planned.isEmpty(), "rebound same Root never reuses the old preview path");
       state.apply(snapshot("respawn-root", 8, "{sequence:8,agent_id:'A',kind:'autonomy.goal.preview',payload:{goalId:'root:respawn',result:{status:'reachable',preview:{path:[{x:20,y:64,z:20},{x:8,y:64,z:9}]}}}}"));
       check(trace.planned.size() == 2 && trace.planned.get(0).point().x == 20, "only a subsequent new preview restores the planned path");
       var reboundMarker = trace.goal;
       state.apply(snapshot("respawn-root", 9, "{sequence:9,agent_id:'A',kind:'autonomy.goal.context',payload:{context:{goal:" + root + "}}}"));
       check(trace.goal == reboundMarker && trace.goals.size() == 1 && trace.planned.size() == 2, "ordinary repeated context keeps an intact same-Root display without duplicate markers or path loss");
       state.apply(snapshot("respawn-root", 10, "{sequence:10,agent_id:'A',kind:'world.death',payload:{health:0}}"));
       state.apply(snapshot("respawn-root", 11, "{sequence:11,agent_id:'A',kind:'autonomy.goal.context',payload:{context:{goal:{contract:" + root + "},goalId:'root:respawn'}}}"));
       check(trace.goal != null && trace.goals.size() == 1 && trace.targetDescription.contains("each:meet") && trace.planned.isEmpty(), "wrapped Root view also restores the same display, never old geometry");
       System.out.println("Same Root death/respawn/raw-and-wrapped context rebind / stale-preview isolation: PASS");
    }

    private static void receiptRegression() throws Exception {
       ObservatoryState state = new ObservatoryState();
       ObservatoryReceipt initial = ObservatoryReceipt.capture(state);
       state.apply(snapshot("receipt-run", 2, "{sequence:1,agent_id:'A',kind:'observation.recorded',payload:{}},{sequence:2,agent_id:'B',kind:'observation.recorded',payload:{}}"));
       ObservatoryReceipt applied = ObservatoryReceipt.capture(state);
       var connection = new java.net.HttpURLConnection(new java.net.URL("http://127.0.0.1:1/snapshot")) {
          public void disconnect() {} public boolean usingProxy() { return false; } public void connect() {}
       };
       applied.attach(connection);
       check(connection.getRequestProperty("X-MCT-Observer").equals("observatory-client"), "observer identity is explicit");
       check(connection.getRequestProperty("X-MCT-Applied-Run").equals("receipt-run") && connection.getRequestProperty("X-MCT-Applied-Agents").equals("2") && connection.getRequestProperty("X-MCT-Applied-Agent-Ids").equals("A,B") && connection.getRequestProperty("X-MCT-Applied-Sequence").equals("2"), "next poll ACK identifies the run, exact participants and applied sequence");
       check(initial.runId().isBlank() && initial.agentCount().equals("0"), "first poll cannot claim a snapshot not yet applied");
       boolean rejected = false; try { state.apply(new JsonObject()); } catch (IllegalArgumentException expected) { rejected = true; }
       check(rejected && state.runId.equals("receipt-run") && state.sequence == 2, "empty HTTP200 body is rejected without changing applied identity");
       JsonObject page = snapshot("receipt-run", 100, "{sequence:3,agent_id:'A',kind:'task.created',payload:{}}"); page.addProperty("next_sequence", 4); state.apply(page);
       check(state.sequence == 3, "ACK cursor does not skip unapplied paginated events to the server's global sequence");
       state.clear(); check(applied.runId().equals("receipt-run") && applied.agentIds().equals("A,B"), "network worker receipt is immutable after client-thread state changes");
       System.out.println("Applied snapshot receipt / empty-200 rejection / page cursor: PASS");
    }

    private static JsonObject snapshot(String run, int sequence, String event) {
      return JsonParser.parseString("{run_id:'" + run + "',sequence:" + sequence + ",events:[" + event + "]}").getAsJsonObject();
   }
   private static void check(boolean condition, String message) { if (!condition) throw new AssertionError(message); }
}
