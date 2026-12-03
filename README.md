<h1 align="center">🧠mindcraft⛏️</h1>
<h1 align="center">
  <a href="https://trendshift.io/repositories/14816" target="_blank"><img src="https://trendshift.io/api/badge/repositories/14816" alt="mindcraft-bots%2Fmindcraft | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</h1>

<p align="center">Crafting minds for Minecraft with LLMs and <a href="https://prismarinejs.github.io/mineflayer/#/">Mineflayer!</a></p>

<p align="center">
  <a href="https://github.com/mindcraft-bots/mindcraft/blob/main/FAQ.md">FAQ</a> | 
  <a href="https://discord.gg/mp73p35dzC">Discord Support</a> | 
  <a href="https://www.youtube.com/watch?v=gRotoL8P8D8">Video Tutorial</a> | 
  <a href="https://kolbynottingham.com/mindcraft/">Blog Post</a> | 
  <a href="https://mindcraft-minecollab.github.io/index.html">Paper Website</a> | 
  <a href="https://github.com/mindcraft-bots/mindcraft/blob/main/minecollab.md">MineCollab</a>
</p>

## Current default: unified MCT goals

`npm start` runs [main-mct.js](<main-mct.js>), not the legacy agent entry. Navigation and resource work use the same `UnifiedGoalController`, one per participating agent. A run has one shared coordination Authority for local Runtime calls and network RPC. The LLM creates its own task DAG, chooses queries, routes, recipes, assignments and recovery; the host does not create a delivery task or a scripted strategy.

**The three architecture changes are implemented and exercised:** the default is no longer navigation-only; model-owned plans replace the automatic delivery task; and local/RPC execution shares one Authority. Real paid single-agent resource/navigation and a separate two-agent cooperation/rendezvous scenario passed independent world acceptance. The separate two-agent material-search/delivery attempts remain recorded failures, not claimed successes. See [the unified-goals report](<docs/mct-mvp/UNIFIED-GOALS-20261109.md>) for the exact scope, evidence, budgets and limitations.

### Run

Install dependencies with `npm install`, start a compatible Minecraft Java server, and configure its host, port, version, agent names and model credentials. The current integration evidence uses Java 1.20.1. The checked-in [production configuration](<config/mct-mvp/new-runtime-production.json>) has **no goal**: starting it connects and observes, without model decisions or an implicit task.

```powershell
# Default: connect the configured production runtime, with no autonomous goal.
npm start

# Explicit single-agent typed position goal (edit server/model/target first).
$env:MCT_RUNTIME_CONFIG = 'config/mct-mvp/new-runtime-autonomous.example.json'
npm start

# Explicit two-agent typed resource goal (edit server/model/participants first).
$env:MCT_RUNTIME_CONFIG = 'config/mct-mvp/new-runtime-unified.example.json'
npm start
```

On POSIX shells use `MCT_RUNTIME_CONFIG=config/mct-mvp/new-runtime-unified.example.json npm start`. Both [single-agent](<config/mct-mvp/new-runtime-autonomous.example.json>) and [multi-agent](<config/mct-mvp/new-runtime-unified.example.json>) examples are complete typed-goal configurations; they are not recorded successful task runs. Configured model profiles use the provider's normal credential configuration; HTTP providers may use `model.apiKeyEnv`.

### A goal is an immutable contract, not a boolean success flag

```json
{
  "id": "goal:team-stone",
  "objective": "Coordinate to hold four cobblestone in total",
  "participants": ["MCT_A", "MCT_B"],
  "acceptance": [
    { "id": "stone", "type": "inventory", "subject": "aggregate", "item": "cobblestone", "min": 4, "dimension": "overworld" }
  ],
  "constraints": [
    { "id": "health", "type": "health", "subject": "each", "min": 1, "dimension": "overworld" }
  ],
  "maxAgeMs": 5000
}
```

Only host composition opens the Root. Model tools may request `verify_goal` with `input: {}`; they do not submit replacement criteria, observations or a claimed verdict. Every predicate has an explicit subject and dimension. Supported types are `inventory`, `position`, `health`, `food` and `block`. Task acceptance, preconditions and holds use that same typed registry. Historical task completion stays recorded even if materials are later consumed; current holds and the Root are checked against fresh independent world facts.

### Host and lifecycle API

Use [production-entry.js](<src/mct/runtime/production-entry.js>) for composition and [production-host.js](<src/mct/runtime/production-host.js>) for lifecycle:

```js
import { createProductionEntry } from './src/mct/runtime/production-entry.js';

const entry = await createProductionEntry({ config });
await entry.host.start();
const done = entry.host.startGoal(rootContract); // or an already host-opened goal ID
await entry.host.pause('checkpoint');
await entry.host.resume();
const result = await entry.host.goalCompletion; // resume installs a new session Promise
await entry.host.stop();
```

The configuration accepts `agents: [{ agentId, minecraft, model?, runtime? }]` with shared base settings. Each participant has a launcher and controller; all share one Authority and Socket host. Pause retains the original controllers' notes/history/routes and existing plans, releases owned leases, and waits for physical SDK drain. Resume makes no automatic claim/retry/plan. Any participating bot disconnect stops the group. Root success requires stopping the other controllers, draining SDK work and an independent final Root check—not merely verified child tasks.

`GroupBudget` aggregates decisions, tokens, actions and active duration across the group. It serializes model reservations, propagates an output-token cap, deduplicates actual usage by request ID, and freezes later model calls when usage is unknown. Provider-side usage is recorded rather than guessed. Message ACKs are per recipient: `received` means fetched; `consumed` requires full message content to have reached an accepted actual model request. Truncated or unsent inbox entries remain unconsumed.

**Breaking migration:** old `AutonomousNavigationLoop` / `AutonomousTaskLoop`, `normalizeNavigationGoal`, `startNavigationGoal`, `stopNavigationGoal` and `navigationCompletion` are retired. Replace old `autonomy.goal.target/radius` with typed `acceptance`, and use `startGoal`, `stopGoal` and `goalCompletion`. `host.launcher` / `entry.launcher` remain first-agent observation aliases, not separate execution paths. Full protocol and migration examples are in [UNIFIED-GOALS-20261109](<docs/mct-mvp/UNIFIED-GOALS-20261109.md>).

### Verification status

- Final real Minecraft execution, **without an LLM**: [three deterministic integration scenarios passed](<run/evidence/run_unified-exec-2026-11-09T07-43-03-815Z-4753abaf/summary.json>) using the final implementation, including physical cancellation/drain and old-lease blocking.
- Paid single-agent resource/navigation: [passed](<run/evidence/run_unified-single-2026-11-09T07-01-27-041Z/summary.json>), with model-created four-task dependencies, recovery and plan revision, actual crafting, typed child verification and independently checked final inventory/arrival. 49 requests, 975196 returned tokens, 9 action attempts.
- Paid two-agent cooperation/navigation: [passed as a separate rendezvous scenario](<run/evidence/run_unified-multi-rendezvous-2026-11-09T07-40-36-038Z/summary.json>), with a shared committed plan, actually consumed messages, both agents moving, SDK drain and fresh final Root/server checks. A peer request canceled after candidate success returned no usage; known usage is a lower bound and the budget freezes further calls.
- Two-agent material search/delivery is **not claimed successful**: [non-thinking budget stop](<run/evidence/run_unified-multi-2026-11-09T07-08-41-928Z/summary.json>) and [thinking output-limit stop](<run/evidence/run_unified-multi-2026-11-09T07-16-28-428Z/summary.json>) retain their original failed criteria.
- Full final offline regression: [75 smoke scripts passed](<run/evidence/stone-set-regression-2026-11-09T07-47-50-275Z/regression-summary.json>). The [machine evidence summary](<run/evidence/full-unification-audit-20261109/completion-summary.json>) distinguishes world success, unknown billing usage, negative scenarios and [environment cleanup](<run/evidence/full-unification-audit-20261109/cleanup.json>).

Budget examples are explicit conservative caps, not promised completion costs. Thinking-model output and input accumulation can exhaust them; the successful single-agent run used a 1200000 total-token cap and 8192 output cap. No existing local profile or default no-goal production configuration was changed to silently enable a paid run.

To run focused offline checks:

```powershell
node tools/mct-rewrite/goal-rpc-unification-smoke.mjs
node tools/mct-rewrite/multiagent-inbox-smoke.mjs
node tools/mct-rewrite/multiagent-goal-host-smoke.mjs
node tools/mct-rewrite/production-autonomy-smoke.mjs
```

## Legacy Mindcraft interface and upstream documentation

The remaining upstream material is a **historical reference** for the original `main.js` / [settings.js](<settings.js>) interface. The legacy main entry has been retired from this checkout; follow the unified MCT commands above for current production use.

> [!Caution]
> Legacy coding mode can execute model-generated code. Its `allow_insecure_coding` option belongs to the legacy interface and is disabled by default; the unified goal tool registry does not expose arbitrary-code task predicates.

# Legacy Getting Started
## Requirements

- [Minecraft Java Edition](https://www.minecraft.net/en-us/store/minecraft-java-bedrock-edition-pc) (up to v1.21.11, recommend v1.21.6)
- [Node.js Installed](https://nodejs.org/) (Node v18 or v20 LTS recommended. Node v24+ may cause issues with native dependencies)
- At least one API key from a supported API provider. See [supported APIs](#model-customization). OpenAI is the default.

> [!Important]
> If installing node on windows, ensure you check `Automatically install the necessary tools`
>
> If you encounter `npm install` errors on macOS, see the [FAQ](FAQ.md#common-issues) for troubleshooting native module build issues

## Install and Run

1. Make sure you have the requirements above.

2. Download the [latest release](https://github.com/mindcraft-bots/mindcraft/releases/latest) and unzip it, or clone the repository.

3. Rename `keys.example.json` to `keys.json` and fill in your API keys (you only need one). The desired model is set in `andy.json` or other profiles. For other models refer to the table below.

4. In terminal/command prompt, run `npm install` from the installed directory

5. Start a minecraft world and open it to LAN on localhost port `55916`

6. In the original upstream checkout, `node main.js` launched the legacy interface. In this checkout that entry is retired; use the unified `npm start` / `MCT_RUNTIME_CONFIG` instructions above.

If you encounter issues, check the [FAQ](https://github.com/mindcraft-bots/mindcraft/blob/main/FAQ.md) or find support on [discord](https://discord.gg/mp73p35dzC). We are currently not very responsive to github issues. To run tasks please refer to [Minecollab Instructions](minecollab.md#installation)


# Configuration
## Model Customization

You can configure project details in `settings.js`. [See file.](settings.js)

You can configure the agent's name, model, and prompts in their profile like `andy.json`. The model can be specified with the `model` field, with values like `model: "gemini-2.5-pro"`. You will need the correct API key for the API provider you choose. See all supported APIs below.

<details>
<summary><strong>⭐ VIEW SUPPORTED APIs ⭐</strong></summary>

| API Name | Config Variable| Docs |
|------|------|------|
| `openai` | `OPENAI_API_KEY` | [docs](https://platform.openai.com/docs/models) |
| `google` | `GEMINI_API_KEY` | [docs](https://ai.google.dev/gemini-api/docs/models/gemini) |
| `anthropic` | `ANTHROPIC_API_KEY` | [docs](https://docs.anthropic.com/claude/docs/models-overview) |
| `xai` | `XAI_API_KEY` | [docs](https://docs.x.ai/docs) |
| `deepseek` | `DEEPSEEK_API_KEY` | [docs](https://api-docs.deepseek.com/) |
| `ollama` (local) | n/a | [docs](https://ollama.com/library) |
| `qwen` | `QWEN_API_KEY` | [Intl.](https://www.alibabacloud.com/help/en/model-studio/developer-reference/use-qwen-by-calling-api)/[cn](https://help.aliyun.com/zh/model-studio/getting-started/models) |
| `mistral` | `MISTRAL_API_KEY` | [docs](https://docs.mistral.ai/getting-started/models/models_overview/) |
| `replicate` | `REPLICATE_API_KEY` | [docs](https://replicate.com/collections/language-models) |
| `groq` (not grok) | `GROQCLOUD_API_KEY` | [docs](https://console.groq.com/docs/models) |
| `huggingface` | `HUGGINGFACE_API_KEY` | [docs](https://huggingface.co/models) |
| `novita` | `NOVITA_API_KEY` | [docs](https://novita.ai/model-api/product/llm-api?utm_source=github_mindcraft&utm_medium=github_readme&utm_campaign=link) |
| `openrouter` | `OPENROUTER_API_KEY` | [docs](https://openrouter.ai/models) |
| `hyperbolic` | `HYPERBOLIC_API_KEY` | [docs](https://docs.hyperbolic.xyz/docs/getting-started) |
| `vllm` | n/a | n/a |
| `cerebras` | `CEREBRAS_API_KEY` | [docs](https://inference-docs.cerebras.ai/introduction) |
| `mercury` | `MERCURY_API_KEY` | [docs](https://www.inceptionlabs.ai/) |

</details>

For more comprehensive model configuration and syntax, see [Model Specifications](#model-specifications).

For local models we support [ollama](https://ollama.com/) and we provide our own finetuned models for you to use. 
To install our models, install ollama and run the following terminal command:
```bash
ollama pull sweaterdog/andy-4:micro-q8_0 && ollama pull embeddinggemma
```

## Online Servers
To connect to online servers your bot will need an official Microsoft/Minecraft account. You can use your own personal one, but will need another account if you want to connect too and play with it. To connect, change these lines in `settings.js`:
```javascript
"host": "111.222.333.444",
"port": 55920,
"auth": "microsoft",

// rest is same...
```
> [!Important]
> The bot's name in the profile.json must exactly match the Minecraft profile name! Otherwise the bot will spam talk to itself.

To use different accounts, Mindcraft will connect with the account that the Minecraft launcher is currently using. You can switch accounts in the launcher, then run `node main.js`, then switch to your main account after the bot has connected.

## Tasks

Tasks automatically start the bot with a prompt and a goal item to acquire or blueprint to construct. To run a simple task that involves collecting 4 oak_logs run 

`node main.js --task_path tasks/basic/single_agent.json --task_id gather_oak_logs`

Here is an example task json format: 

```
{
    "gather_oak_logs": {
      "goal": "Collect at least four logs",
      "initial_inventory": {
        "0": {
          "wooden_axe": 1
        }
      },
      "agent_count": 1,
      "target": "oak_log",
      "number_of_target": 4,
      "type": "techtree",
      "max_depth": 1,
      "depth": 0,
      "timeout": 300,
      "blocked_actions": {
        "0": [],
        "1": []
      },
      "missing_items": [],
      "requires_ctable": false
    }
}
```

The `initial_inventory` is what the bot will have at the start of the episode, `target` refers to the target item and `number_of_target` refers to the number of target items the agent needs to collect to successfully complete the task. 

If you want more optimization and automatic launching of the minecraft world, you will need to follow the instructions in [Minecollab Instructions](minecollab.md#installation)

## Docker Container

If you intend to `allow_insecure_coding`, it is a good idea to run the app in a docker container to reduce risks of running unknown code. This is strongly recommended before connecting to remote servers, although still does not guarantee complete safety.

```bash
docker build -t mindcraft . && docker run --rm --add-host=host.docker.internal:host-gateway -p 8080:8080 -p 3000-3003:3000-3003 -e SETTINGS_JSON='{"auto_open_ui":false,"profiles":["./profiles/gemini.json"],"host":"host.docker.internal"}' --volume ./keys.json:/app/keys.json --name mindcraft mindcraft
```
or simply
```bash
docker-compose up --build
```

When running in docker, if you want the bot to join your local minecraft server, you have to use a special host address `host.docker.internal` to call your localhost from inside your docker container. Put this into your [settings.js](settings.js):

```javascript
"host": "host.docker.internal", // instead of "localhost", to join your local minecraft from inside the docker container
```

To connect to an unsupported minecraft version, you can try to use [viaproxy](services/viaproxy/README.md)

# Bot Profiles

Bot profiles are json files (such as `andy.json`) that define:

1. Bot backend LLMs to use for talking, coding, and embedding.
2. Prompts used to influence the bot's behavior.
3. Examples help the bot perform tasks.

## Model Specifications

LLM models can be specified simply as `"model": "gpt-5.4"`, or more specifically with `"{api}/{model}"`, like `"openrouter/google/gemini-2.5-pro"`. See all supported APIs [here](#model-customization).

The `model` field can be a string or an object. A model object must specify an `api`, and optionally a `model`, `url`, and additional `params`. You can also use different models/providers for chatting, coding, vision, embedding, and voice synthesis. See the example below.

```json
"model": {
  "api": "openai",
  "model": "gpt-5.4",
  "url": "https://api.openai.com/v1/",
  "params": {
    "max_tokens": 1000,
    "temperature": 1
  }
},
"code_model": {
  "api": "openai",
  "model": "gpt-5.4-mini",
  "url": "https://api.openai.com/v1/"
},
"vision_model": {
  "api": "openai",
  "model": "gpt-5.4",
  "url": "https://api.openai.com/v1/"
},
"embedding": {
  "api": "openai",
  "url": "https://api.openai.com/v1/",
  "model": "text-embedding-3-small"
},
"speak_model": "openai/tts-1/echo"
```

`model` is used for chat, `code_model` is used for newAction coding, `vision_model` is used for image interpretation, `embedding` is used to embed text for example selection, and `speak_model` is used for voice synthesis. `model` will be used by default for all other models if not specified. Not all APIs support embeddings, vision, or voice synthesis.

All apis have default models and urls, so those fields are optional. The `params` field is optional and can be used to specify additional parameters for the model. It accepts any key-value pairs supported by the api. Is not supported for embedding models.

## Embedding Models

Embedding models are used to embed and efficiently select relevant examples for conversation and coding.

Supported Embedding APIs: `openai`, `google`, `replicate`, `huggingface`, `novita`

If you try to use an unsupported model, then it will default to a simple word-overlap method. Expect reduced performance. We recommend using supported embedding APIs.

## Voice Synthesis Models

Voice synthesis models are used to narrate bot responses and specified with `speak_model`. This field is parsed differently than other models and only supports strings formatted as `"{api}/{model}/{voice}"`, like `"openai/tts-1/echo"`. We only support `openai` and `google` for voice synthesis.

## Specifying Profiles via Command Line

By default, the program will use the profiles specified in `settings.js`. You can specify one or more agent profiles using the `--profiles` argument: `node main.js --profiles ./profiles/andy.json ./profiles/jill.json`


# Contributing

We welcome contributions to the project! We are generally less responsive to github issues, and more responsive to pull requests. Join the [discord](https://discord.gg/mp73p35dzC) for more active support and direction.

While AI generated code is allowed, please vet it carefully. Submitting tons of sloppy code and documentation actively harms development.

## Patches

Some of the node modules that we depend on have bugs in them. To add a patch, change your local node module file and run `npx patch-package [package-name]`

## Development Team
Thanks to all who contributed to the project, especially the official development team: [@MaxRobinsonTheGreat](https://github.com/MaxRobinsonTheGreat), [@kolbytn](https://github.com/kolbytn), [@icwhite](https://github.com/icwhite), [@Sweaterdog](https://github.com/Sweaterdog), [@Ninot1Quyi](https://github.com/Ninot1Quyi), [@riqvip](https://github.com/riqvip), [@uukelele-scratch](https://github.com/uukelele-scratch), [@mrelmida](https://github.com/mrelmida)


## Citation:
This work is published in the paper [Collaborating Action by Action: A Multi-agent LLM Framework for Embodied Reasoning](https://arxiv.org/abs/2504.17950). Please use this citation if you use this project in your research:
```
@article{mindcraft2025,
  title = {Collaborating Action by Action: A Multi-agent LLM Framework for Embodied Reasoning},
  author = {White*, Isadora and Nottingham*, Kolby and Maniar, Ayush and Robinson, Max and Lillemark, Hansen and Maheshwari, Mehul and Qin, Lianhui and Ammanabrolu, Prithviraj},
  journal = {arXiv preprint arXiv:2504.17950},
  year = {2025},
  url = {https://arxiv.org/abs/2504.17950},
}
```

## Contributors

Thanks to everyone who has submitted issues on and off Github, made suggestions, and generally helped make this a better project.

![Contributors](https://contrib.rocks/image?repo=mindcraft-bots/mindcraft)
