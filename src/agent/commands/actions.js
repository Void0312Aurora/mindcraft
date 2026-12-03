import * as skills from '../library/skills.js';
import settings from '../settings.js';
import convoManager from '../conversation.js';
import { parseCheck, checkNames, checkInPrompt } from '../tasks/goal_checks.js';
import { proposeEndGoal, endGoalByVote, voteWithCheck, closeOwnVote } from '../tasks/goal_vote.js';
import { createVote } from '../mindserver_proxy.js';
import { planActions } from './plans.js';
import { coordinationActions } from './coordination.js';
import { cancelNavigation } from '../library/navigation.js';


function runAsAction (actionFn, resume = false, timeout = -1) {
    let actionLabel = null;  // Will be set on first use
    
    const wrappedAction = async function (agent, ...args) {
        // Set actionLabel only once, when the action is first created
        if (!actionLabel) {
            const actionObj = actionsList.find(a => a.perform === wrappedAction);
            actionLabel = actionObj.name.substring(1); // Remove the ! prefix
        }

        const actionFnWithAgent = async () => {
            return await actionFn(agent, ...args);
        };
        const code_return = await agent.actions.runAction(`action:${actionLabel}`, actionFnWithAgent, { timeout, resume });
        if (code_return.interrupted && !code_return.timedout)
            return;
        return code_return.message;
    }

    return wrappedAction;
}

export const actionsList = [
    ...planActions,
    ...coordinationActions,
    {
        name: '!newAction',
        description: 'Perform new and unknown custom behaviors that are not available as a command.', 
        params: {
            'prompt': { type: 'string', description: 'A natural language prompt to guide code generation. Make a detailed step-by-step plan.' }
        },
        perform: async function(agent, prompt) {
            // just ignore prompt - it is now in context in chat history
            if (!settings.allow_insecure_coding) { 
                agent.openChat('newAction is disabled. Enable with allow_insecure_coding=true in settings.js');
                return "newAction not allowed! Code writing is disabled in settings. Notify the user.";
            }
            let result = "";
            const actionFn = async () => {
                try {
                    result = await agent.coder.generateCode(agent.history);
                } catch (e) {
                    result = 'Error generating code: ' + e.toString();
                }
            };
            await agent.actions.runAction('action:newAction', actionFn, {timeout: settings.code_timeout_mins});
            return result;
        }
    },
    {
        name: '!stop',
        description: 'Force stop current actions. When changing a navigation decision, state why and what you intend next so the interruption remains explainable.',
        params: {
            reason: { type: 'string', optional: true, description: 'Why you chose to stop; default is unstated.' },
            next_intent: { type: 'string', optional: true, description: 'What you intend to do next; default is unstated. This does not execute a new action.' },
        },
        perform: async function (agent, reason = '', next_intent = '') {
            cancelNavigation(agent.bot, reason, next_intent);
            await agent.actions.stop();
            agent.clearBotLogs();
            agent.actions.cancelResume();
            agent.bot.emit('idle');
            let msg = 'Agent stopped.';
            if (agent.self_prompter.isActive())
                msg += ' Self-prompting still active.';
            return msg;
        }
    },
    {
        name: '!stfu',
        description: 'Stop all chatting and self prompting, but continue current action.',
        perform: async function (agent) {
            agent.openChat('Shutting up.');
            agent.shutUp();
            return;
        }
    },
    {
        name: '!restart',
        description: 'Restart the agent process.',
        perform: async function (agent) {
            agent.cleanKill();
        }
    },
    {
        name: '!clearChat',
        description: 'Clear the chat history.',
        perform: async function (agent) {
            agent.history.clear();
            return agent.name + "'s chat history was cleared, starting new conversation from scratch.";
        }
    },
    {
        name: '!goToPlayer',
        description: 'Go to the given player.',
        params: {
            'player_name': {type: 'string', description: 'The name of the player to go to.'},
            'closeness': {type: 'float', description: 'How close to get to the player.', domain: [0, Infinity]}
        },
        perform: runAsAction(async (agent, player_name, closeness) => {
            return await skills.goToPlayer(agent.bot, player_name, closeness);
        })
    },
    {
        name: '!followPlayer',
        description: 'Endlessly follow the given player.',
        params: {
            'player_name': {type: 'string', description: 'name of the player to follow.'},
            'follow_dist': {type: 'float', description: 'The distance to follow from.', domain: [0, Infinity]}
        },
        perform: runAsAction(async (agent, player_name, follow_dist) => {
            return await skills.followPlayer(agent.bot, player_name, follow_dist);
        }, true)
    },
    {
        name: '!goToCoordinates',
        description: 'Navigate to a target using a movement policy YOU choose. Coordinates identify standing blocks. Use mode "area" for horizontal travel/rendezvous when terrain height is unknown; y is then ignored. Use "position" for a specific height. Policy never escalates automatically after an unfinished preview. Read navigation progress in !stats before deciding to stop/retry.',
        params: {
            'x': {type: 'float', description: 'The x coordinate.', domain: [-Infinity, Infinity]},
            'y': {type: 'float', description: 'The y coordinate.', domain: [-64, 320]},
            'z': {type: 'float', description: 'The z coordinate.', domain: [-Infinity, Infinity]},
            'closeness': {type: 'float', description: 'Radius in standing blocks; 0 means occupying the target block.', domain: [0, Infinity]},
            'mode': {type: 'string', optional: true, description: '"position" (default): 3D radius; "area": horizontal x/z radius with no height constraint.'},
            'policy': {type: 'string', optional: true, description: '"walk" (default): no digging/placing; "dig": allow harvesting with available tools; "build": allow placing; "dig_build": allow both. Choose based on your own observations, tools and materials.'}
        },
        perform: runAsAction(async (agent, x, y, z, closeness, mode = 'position', policy = 'walk') => {
            return await skills.goToPosition(agent.bot, x, y, z, closeness, mode, policy);
        })
    },
    {
        name: '!searchForBlock',
        description: 'Find and go to the nearest block of a given type in a given range.',
        params: {
            'type': { type: 'BlockName', description: 'The block type to go to.' },
            'search_range': { type: 'float', description: 'The range to search for the block. Minimum 32.', domain: [10, 512] }
        },
        perform: runAsAction(async (agent, block_type, range) => {
            if (range < 32) {
                skills.log(agent.bot, `Minimum search range is 32.`);
                range = 32;
            }
            return await skills.goToNearestBlock(agent.bot, block_type, 4, range);
        })
    },
    {
        name: '!searchForEntity',
        description: 'Find and go to the nearest entity of a given type in a given range.',
        params: {
            'type': { type: 'string', description: 'The type of entity to go to.' },
            'search_range': { type: 'float', description: 'The range to search for the entity.', domain: [32, 512] }
        },
        perform: runAsAction(async (agent, entity_type, range) => {
            return await skills.goToNearestEntity(agent.bot, entity_type, 4, range);
        })
    },
    {
        name: '!moveAway',
        description: 'Move away from the current location in any direction by a given distance.',
        params: {'distance': { type: 'float', description: 'The distance to move away.', domain: [0, Infinity] }},
        perform: runAsAction(async (agent, distance) => {
            return await skills.moveAway(agent.bot, distance);
        })
    },
    {
        name: '!rememberHere',
        description: 'Save the current location with a given name.',
        params: {'name': { type: 'string', description: 'The name to remember the location as.' }},
        perform: async function (agent, name) {
            const pos = agent.bot.entity.position;
            agent.memory_bank.rememberPlace(name, pos.x, pos.y, pos.z);
            return `Location saved as "${name}".`;
        }
    },
    {
        name: '!goToRememberedPlace',
        description: 'Go to a saved location.',
        params: {'name': { type: 'string', description: 'The name of the location to go to.' }},
        perform: runAsAction(async (agent, name) => {
            const pos = agent.memory_bank.recallPlace(name);
            if (!pos) {
            skills.log(agent.bot, `No location named "${name}" saved.`);
            return;
            }
            return await skills.goToPosition(agent.bot, pos[0], pos[1], pos[2], 1);
        })
    },
    {
        name: '!givePlayer',
        description: 'Drop the specified item near the given player for them to pick up. This is a ground drop, not a direct inventory transfer; another nearby player may pick it up first.',
        params: { 
            'player_name': { type: 'string', description: 'The name of the player to give the item to.' }, 
            'item_name': { type: 'ItemName', description: 'The name of the item to give.' },
            'num': { type: 'int', description: 'The number of items to give.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, player_name, item_name, num) => {
            return await skills.giveToPlayer(agent.bot, item_name, player_name, num);
        })
    },
    {
        name: '!consume',
        description: 'Eat/drink the given item.',
        params: {'item_name': { type: 'ItemName', description: 'The name of the item to consume.' }},
        perform: runAsAction(async (agent, item_name) => {
            return await skills.consume(agent.bot, item_name);
        })
    },
    {
        name: '!equip',
        description: 'Equip the given item.',
        params: {'item_name': { type: 'ItemName', description: 'The name of the item to equip.' }},
        perform: runAsAction(async (agent, item_name) => {
            return await skills.equip(agent.bot, item_name);
        })
    },
    {
        name: '!putInChest',
        description: 'Put the given item in the nearest chest.',
        params: {
            'item_name': { type: 'ItemName', description: 'The name of the item to put in the chest.' },
            'num': { type: 'int', description: 'The number of items to put in the chest.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, item_name, num) => {
            return await skills.putInChest(agent.bot, item_name, num);
        })
    },
    {
        name: '!takeFromChest',
        description: 'Take the given items from the nearest chest.',
        params: {
            'item_name': { type: 'ItemName', description: 'The name of the item to take.' },
            'num': { type: 'int', description: 'The number of items to take.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, item_name, num) => {
            return await skills.takeFromChest(agent.bot, item_name, num);
        })
    },
    {
        name: '!viewChest',
        description: 'View the items/counts of the nearest chest.',
        params: { },
        perform: runAsAction(async (agent) => {
            return await skills.viewChest(agent.bot);
        })
    },
    {
        name: '!discard',
        description: 'Discard the given item from the inventory.',
        params: {
            'item_name': { type: 'ItemName', description: 'The name of the item to discard.' },
            'num': { type: 'int', description: 'The number of items to discard.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, item_name, num) => {
            const start_loc = agent.bot.entity.position;
            await skills.moveAway(agent.bot, 5);
            await skills.discard(agent.bot, item_name, num);
            return await skills.goToPosition(agent.bot, start_loc.x, start_loc.y, start_loc.z, 0);
        })
    },
    {
        name: '!collectBlocks',
        description: 'Collect the nearest blocks of a given type.',
        params: {
            'type': { type: 'BlockName', description: 'The block type to collect.' },
            'num': { type: 'int', description: 'The number of blocks to collect.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, type, num) => {
            return await skills.collectBlock(agent.bot, type, num);
        }, false, 10) // 10 minute timeout
    },
    {
        name: '!craftRecipe',
        description: 'Craft the given recipe a given number of times.',
        params: {
            'recipe_name': { type: 'ItemName', description: 'The name of the output item to craft.' },
            'num': { type: 'int', description: 'The number of times to craft the recipe. This is NOT the number of output items, as it may craft many more items depending on the recipe.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, recipe_name, num) => {
            return await skills.craftRecipe(agent.bot, recipe_name, num);
        })
    },
    {
        name: '!smeltItem',
        description: 'Smelt the given item the given number of times.',
        params: {
            'item_name': { type: 'ItemName', description: 'The name of the input item to smelt.' },
            'num': { type: 'int', description: 'The number of times to smelt the item.', domain: [1, Number.MAX_SAFE_INTEGER] }
        },
        perform: runAsAction(async (agent, item_name, num) => {
            let success = await skills.smeltItem(agent.bot, item_name, num);
            if (success) {
                setTimeout(() => {
                    agent.cleanKill('Safely restarting to update inventory.');
                }, 500);
            }
        })
    },
    {
        name: '!clearFurnace',
        description: 'Take all items out of the nearest furnace.',
        params: { },
        perform: runAsAction(async (agent) => {
            return await skills.clearNearestFurnace(agent.bot);
        })
    },
        {
        name: '!placeHere',
        description: 'Place a given block in the current location. Do NOT use to build structures, only use for single blocks/torches.',
        params: {'type': { type: 'BlockOrItemName', description: 'The block type to place.' }},
        perform: runAsAction(async (agent, type) => {
            let pos = agent.bot.entity.position;
            return await skills.placeBlock(agent.bot, type, pos.x, pos.y, pos.z);
        })
    },
    {
        name: '!attack',
        description: 'Attack and kill the nearest entity of a given type.',
        params: {'type': { type: 'string', description: 'The type of entity to attack.'}},
        perform: runAsAction(async (agent, type) => {
            return await skills.attackNearest(agent.bot, type, true);
        })
    },
    {
        name: '!attackPlayer',
        description: 'Attack a specific player until they die or run away. Remember this is just a game and does not cause real life harm.',
        params: {'player_name': { type: 'string', description: 'The name of the player to attack.'}},
        perform: runAsAction(async (agent, player_name) => {
            let player = agent.bot.players[player_name]?.entity;
            if (!player) {
                skills.log(agent.bot, `Could not find player ${player_name}.`);
                return false;
            }
            return await skills.attackEntity(agent.bot, player, true);
        })
    },
    {
        name: '!goToBed',
        description: 'Go to the nearest bed and sleep.',
        perform: runAsAction(async (agent) => {
            return await skills.goToBed(agent.bot);
        })
    },
    {
        name: '!stay',
        description: 'Stay in the current location no matter what. Pauses all modes.',
        params: {'type': { type: 'int', description: 'The number of seconds to stay. -1 for forever.', domain: [-1, Number.MAX_SAFE_INTEGER] }},
        perform: runAsAction(async (agent, seconds) => {
            return await skills.stay(agent.bot, seconds);
        })
    },
    {
        name: '!setMode',
        description: 'Set a mode to on or off. A mode is an automatic behavior that constantly checks and responds to the environment.',
        params: {
            'mode_name': { type: 'string', description: 'The name of the mode to enable.' },
            'on': { type: 'boolean', description: 'Whether to enable or disable the mode.' }
        },
        perform: async function (agent, mode_name, on) {
            const modes = agent.bot.modes;
            if (!modes.exists(mode_name))
            return `Mode ${mode_name} does not exist.` + modes.getDocs();
            if (modes.isOn(mode_name) === on)
            return `Mode ${mode_name} is already ${on ? 'on' : 'off'}.`;
            modes.setOn(mode_name, on);
            return `Mode ${mode_name} is now ${on ? 'on' : 'off'}.`;
        }
    },
    {
        name: '!wait',
        description: 'Wait without doing anything, for up to the given number of seconds, when there is nothing useful to do until someone else acts (for example, waiting for a tool or materials from a teammate). The wait ends at once when a teammate writes to you: a direct message, or a group message that names you with @ (e.g. "@MCT_B"). Group messages that do not name you still arrive but do not end it. Use this instead of asking again.',
        params: {
            'seconds': { type: 'int', description: 'The longest time to wait, in seconds (5 to 300).', domain: [5, 300, '[]'] },
            'reason': { type: 'string', description: 'What you are waiting for, e.g. "pickaxe from MCT_C".' }
        },
        // Async run 14: MCT_B had no pickaxe for 166 s and, made to answer every
        // self-prompt step with a command, asked the team for it 33 times. Its
        // reasoning said it should wait but "must respond with a command".
        perform: runAsAction(async (agent, seconds, reason) => {
            const started = Date.now();
            agent.telemetry?.emit('agent.wait', { phase: 'start', seconds, reason });
            // standing still is the point: unstuck would take it for being stuck
            agent.bot.modes?.pause('unstuck');
            const by = await new Promise(resolve => {
                const timer = setTimeout(() => done(null), seconds * 1000);
                const poll = setInterval(() => { if (agent.bot.interrupt_code) done('stop'); }, 250);
                function done(who) {
                    clearTimeout(timer); clearInterval(poll);
                    convoManager.offAgentMessage(onMessage);
                    resolve(who);
                }
                // only input meant for this agent ends the wait (run 15: 4 of 12
                // waits were ended by group lines between two other agents)
                const onMessage = (sender, forMe) => { if (forMe) done(sender); };
                convoManager.onAgentMessage(onMessage);
            });
            const waited = Math.round((Date.now() - started) / 1000);
            agent.telemetry?.emit('agent.wait', { phase: 'end', seconds, reason, waited_s: waited, ended_by: by || 'timeout' });
            // an action's result is what it logged (ActionManager reads bot.output)
            if (by === 'stop') skills.log(agent.bot, `Wait stopped after ${waited} s.`);
            else if (by) skills.log(agent.bot, `Waited ${waited} s for ${reason}; ended because ${by} sent a message.`);
            else skills.log(agent.bot, `Waited ${waited} s for ${reason}; no one has written since. Check whether it has arrived, then wait again or do something else.`);
        })
    },
    {
        name: '!goal',
        description: 'Set a goal prompt to endlessly work towards with continuous self-prompting. A goal that ends with "[check: name@x,y,z]" gets that completion check (see !goalCheck).',
        params: {
            'selfPrompt': { type: 'string', description: 'The goal prompt.' },
        },
        perform: async function (agent, prompt) {
            // Conversations no longer pause self-prompting; they are answered in
            // turn between goal steps, so the goal starts right away.
            agent.self_prompter.start(prompt, checkInPrompt(prompt));
        }
    },
    {
        name: '!goalCheck',
        description: `Set the completion check of the current goal, as "name@x,y,z" (checks: ${checkNames().join(', ')}). While a check is set, !endGoal only ends the goal when the check passes.`,
        params: {
            'check': { type: 'string', description: 'The check and its site, e.g. "workshop@18,99,32".' },
        },
        perform: async function (agent, spec) {
            const check = parseCheck(spec);
            if (!check) return `Unknown check "${spec}". Use one of: ${checkNames().map(n => n + '@x,y,z').join(', ')}.`;
            agent.self_prompter.check = check;
            await agent.history.save().catch(error => console.error(`${agent.name}: saving the goal check failed:`, error));
            return `Goal check set: ${check.spec}. To end the goal, open a vote with !proposeEndGoal; once it passes, !endGoal ends it. Use !checkGoal to see where it stands.`;
        }
    },
    {
        name: '!endGoal',
        description: 'Call when you have accomplished your goal. It will stop self-prompting and the current action. If the goal has a completion check, it only works after an end-goal vote on it has passed (open one with !proposeEndGoal); otherwise it returns an error and the goal keeps running.',
        perform: async function (agent) {
            if (agent.self_prompter.check) return await endGoalByVote(agent);
            agent.self_prompter.stop();
            return 'Self-prompting stopped.';
        }
    },
    {
        name: '!proposeEndGoal',
        description: 'When you think the team goal is done: runs the goal check, and if it passes opens an end-goal vote for every agent with your yes in it. When the vote passes, each agent calls !endGoal.',
        perform: async function (agent) {
            return await proposeEndGoal(agent);
        }
    },
    {
        name: '!createVote',
        description: 'Ask the other agents to decide something together, for example a plan or who does what. Every agent in game votes. With no options it is a yes/no vote; with options separated by "|" (e.g. "north|south") each agent picks one. Rule: "unanimous", "majority" (yes/no only) or "plurality" (with options).',
        params: {
            'question': { type: 'string', description: 'What to decide.' },
            'options': { type: 'string', description: 'Choices separated by "|", or "" for yes/no.' },
            'rule': { type: 'string', description: '"unanimous", "majority" or "plurality".' },
        },
        perform: async function (agent, question, options, rule) {
            const opts = String(options || '').split('|').map(s => s.trim()).filter(Boolean);
            const res = await createVote({ question, options: opts.length ? opts : null, rule: String(rule || '').trim().toLowerCase() || (opts.length ? 'plurality' : 'majority') });
            if (res.error) return res.error;
            return `Opened ${res.vote.id} for ${res.vote.voters.join(', ')}. Cast your own ballot with !vote("${res.vote.id}", "...", "reason").`;
        }
    },
    {
        name: '!vote',
        description: 'Cast or change your ballot in a vote: "yes", "no", one of its options, or "abstain" if you cannot judge, with a short reason. A yes on an end-goal vote counts only if the goal check passes for you. Voting the same way again changes nothing.',
        params: {
            'vote_id': { type: 'string', description: 'The vote id, e.g. "vote-3".' },
            'choice': { type: 'string', description: '"yes", "no", one of the options, or "abstain".' },
            'reason': { type: 'string', description: 'Why, in a few words.' },
        },
        perform: async function (agent, id, choice, reason) {
            return await voteWithCheck(agent, id, choice, reason);
        }
    },
    {
        name: '!closeVote',
        description: 'Withdraw an open vote you opened, e.g. because the question no longer applies.',
        params: {
            'vote_id': { type: 'string', description: 'The vote id.' },
            'reason': { type: 'string', description: 'Why it is withdrawn.' },
        },
        perform: async function (agent, id, reason) {
            return await closeOwnVote(agent, id, reason);
        }
    },
    {
        name: '!showVillagerTrades',
        description: 'Show trades of a specified villager.',
        params: {'id': { type: 'int', description: 'The id number of the villager that you want to trade with.' }},
        perform: runAsAction(async (agent, id) => {
            return await skills.showVillagerTrades(agent.bot, id);
        })
    },
    {
        name: '!tradeWithVillager',
        description: 'Trade with a specified villager.',
        params: {
            'id': { type: 'int', description: 'The id number of the villager that you want to trade with.' },
            'index': { type: 'int', description: 'The index of the trade you want executed (1-indexed).', domain: [1, Number.MAX_SAFE_INTEGER] },
            'count': { type: 'int', description: 'How many times that trade should be executed.', domain: [1, Number.MAX_SAFE_INTEGER] },
        },
        perform: runAsAction(async (agent, id, index, count) => {
            return await skills.tradeWithVillager(agent.bot, id, index, count);
        })
    },
    {
        name: '!startConversation',
        description: 'Start a conversation with a bot. (FOR OTHER BOTS ONLY)',
        params: {
            'player_name': { type: 'string', description: 'The name of the player to send the message to.' },
            'message': { type: 'string', description: 'The message to send.' },
        },
        perform: async function (agent, player_name, message) {
            if (!convoManager.isOtherAgent(player_name))
                return player_name + ' is not a bot, cannot start conversation.';
            // Several conversations can be open at once; starting one no longer
            // ends the others.
            if (convoManager.inConversation(player_name))
                agent.history.add('system', 'You are already in conversation with ' + player_name + '. Don\'t use this command to talk to them.');
            convoManager.startConversation(player_name, message);
        }
    },
    {
        name: '!groupMessage',
        description: 'Send a message to every other bot in the game at once. Use for team updates and questions any teammate can answer. Put @ before a name (e.g. "@MCT_B, the pickaxe is ready") when the message is for that teammate: it wakes them if they are waiting (!wait). Use @all when it is for everyone. (FOR OTHER BOTS ONLY)',
        params: {
            'message': { type: 'string', description: 'The message to send to all other bots.' },
        },
        perform: async function (agent, message) {
            const others = convoManager.getInGameAgents().filter(n => n !== agent.name);
            if (others.length === 0)
                return 'No other bots are in the game.';
            convoManager.sendToGroup(message);
            return `Sent to ${others.join(', ')}.`;
        }
    },
    {
        name: '!endConversation',
        description: 'End the conversation with the given bot. (FOR OTHER BOTS ONLY)',
        params: {
            'player_name': { type: 'string', description: 'The name of the player to end the conversation with.' }
        },
        perform: async function (agent, player_name) {
            if (!convoManager.inConversation(player_name))
                return `Not in conversation with ${player_name}.`;
            convoManager.endConversation(player_name);
            return `Converstaion with ${player_name} ended.`;
        }
    },
    {
        name: '!lookAtPlayer',
        description: 'Look at a player or look in the same direction as the player.',
        params: {
            'player_name': { type: 'string', description: 'Name of the target player' },
            'direction': {
                type: 'string',
                description: 'How to look ("at": look at the player, "with": look in the same direction as the player)',
            }
        },
        perform: async function(agent, player_name, direction) {
            if (direction !== 'at' && direction !== 'with') {
                return "Invalid direction. Use 'at' or 'with'.";
            }
            let result = "";
            const actionFn = async () => {
                result = await agent.vision_interpreter.lookAtPlayer(player_name, direction);
            };
            await agent.actions.runAction('action:lookAtPlayer', actionFn);
            return result;
        }
    },
    {
        name: '!lookAtPosition',
        description: 'Look at specified coordinates.',
        params: {
            'x': { type: 'int', description: 'x coordinate' },
            'y': { type: 'int', description: 'y coordinate' },
            'z': { type: 'int', description: 'z coordinate' }
        },
        perform: async function(agent, x, y, z) {
            let result = "";
            const actionFn = async () => {
                result = await agent.vision_interpreter.lookAtPosition(x, y, z);
            };
            await agent.actions.runAction('action:lookAtPosition', actionFn);
            return result;
        }
    },
    {
        name: '!digDown',
        description: 'Digs down a specified distance. Will stop if it reaches lava, water, or a fall of >=4 blocks below the bot.',
        params: {'distance': { type: 'int', description: 'Distance to dig down', domain: [1, Number.MAX_SAFE_INTEGER] }},
        perform: runAsAction(async (agent, distance) => {
            return await skills.digDown(agent.bot, distance)
        })
    },
    {
        name: '!goToSurface',
        description: 'Find nearby exposed ground in locally loaded terrain, excluding tree leaves, and attempt to reach it. Failure is reported if no ground is known or the selected ground is unreachable.',
        params: { policy: {type: 'string', optional: true, description: '"walk" (default), "dig", "build", or "dig_build"; no automatic escalation.'} },
        perform: runAsAction(async (agent, policy = 'walk') => {
            return await skills.goToSurface(agent.bot, policy);
        })
    },
    {
        name: '!useOn',
        description: 'Use (right click) the given tool on the nearest target of the given type.',
        params: {
            'tool_name': { type: 'string', description: 'Name of the tool to use, or "hand" for no tool.' },
            'target': { type: 'string', description: 'The target as an entity type, block type, or "nothing" for no target.' }
        },
        perform: runAsAction(async (agent, tool_name, target) => {
            return await skills.useToolOn(agent.bot, tool_name, target);
        })
    },
];
