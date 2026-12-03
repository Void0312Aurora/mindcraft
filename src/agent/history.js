import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'fs';
import { NPCData } from './npc/data.js';
import settings from './settings.js';


export class History {
    constructor(agent) {
        this.agent = agent;
        this.name = agent.name;
        this.memory_fp = `./bots/${this.name}/memory.json`;
        this.full_history_fp = undefined;

        mkdirSync(`./bots/${this.name}/histories`, { recursive: true });

        this.turns = [];

        // Natural language memory as a summary of recent messages + previous memory
        this.memory = '';

        // Maximum number of messages to keep in context before saving chunk to memory
        this.max_messages = settings.max_messages;

        // Number of messages to remove from current history and save into memory
        this.summary_chunk_size = 5;
        // chunking reduces expensive calls to promptMemSaving and appendFullHistory
        // and improves the quality of the memory summary

        // Token budget for the history (settings.context_budget_tokens). With a
        // budget, turns are only appended, never slid off one by one: a model with
        // prefix caching (DeepSeek) then re-reads the whole history from cache, and
        // only when the budget is reached is the older part folded into memory at
        // once. Async run 13 with max_messages 15: each agent saw the last 20-40 s,
        // the summary was its own model call 139 times out of 469, and no call
        // could hit the cache. Without a budget the max_messages window applies.
        this.budget_tokens = Number(settings.context_budget_tokens) || 0;
        this.compact_fraction = Number(settings.context_compact_fraction) || 0.5;
        this.memory_max_chars = Number(settings.memory_max_chars) || 500;
    }

    getHistory() { // expects an Examples object
        // Turns contain only role/content strings. A JSON round-trip here
        // duplicated the entire context on every decision and briefly held
        // both the serialized string and parsed copy, which amplified heap
        // pressure during long runs. Callers still receive a private array
        // and private turn objects, while immutable strings are shared.
        return this.turns.map(turn => ({ ...turn }));
    }

    // Rough token count of the turns: about 3.7 characters per token for this
    // mixed English/JSON text (DeepSeek usage against the logged run 13 prompts).
    tokenEstimate(turns = this.turns) {
        let chars = 0;
        for (const t of turns) chars += t.content.length + 8;
        return Math.ceil(chars / 3.7);
    }

    async summarizeMemories(turns) {
        console.log("Storing memories...");
        this.memory = await this.agent.prompter.promptMemSaving(turns);

        const max = this.memory_max_chars;
        if (this.memory.length > max) {
            this.memory = this.memory.slice(0, max);
            this.memory += `...(Memory truncated to ${max} chars. Compress it more next time)`;
        }

        console.log("Memory updated to: ", this.memory);
    }

    async appendFullHistory(to_store) {
        if (this.full_history_fp === undefined) {
            const string_timestamp = new Date().toLocaleString().replace(/[/:]/g, '-').replace(/ /g, '').replace(/,/g, '_');
            this.full_history_fp = `./bots/${this.name}/histories/${string_timestamp}.json`;
            writeFileSync(this.full_history_fp, '[]', 'utf8');
        }
        try {
            const data = readFileSync(this.full_history_fp, 'utf8');
            let full_history = JSON.parse(data);
            full_history.push(...to_store);
            writeFileSync(this.full_history_fp, JSON.stringify(full_history, null, 4), 'utf8');
        } catch (err) {
            console.error(`Error reading ${this.name}'s full history file: ${err.message}`);
        }
    }

    async add(name, content) {
        let role = 'assistant';
        if (name === 'system') {
            role = 'system';
        }
        else if (name !== this.name) {
            role = 'user';
            content = `${name}: ${content}`;
        }
        // A system notice identical to the turn before it adds nothing (async run
        // 13: the same reminders filled a quarter of every prompt).
        const last = this.turns[this.turns.length - 1];
        if (this.budget_tokens > 0 && role === 'system' && last?.role === 'system' && last.content === content)
            return;
        this.turns.push({role, content});

        if (this.budget_tokens > 0) {
            if (this.tokenEstimate() >= this.budget_tokens) await this.compact();
        }
        else if (this.turns.length >= this.max_messages) {
            let chunk = this.turns.splice(0, this.summary_chunk_size);
            while (this.turns.length > 0 && this.turns[0].role === 'assistant')
                chunk.push(this.turns.shift()); // remove until turns starts with system/user message

            await this.summarizeMemories(chunk);
            await this.appendFullHistory(chunk);
        }
    }

    // Fold the oldest part of the history (compact_fraction of its tokens) into
    // memory in one summary call. The cut moves forward past assistant turns, so
    // a command and its result are summarized together (run 13: a chunk ending at
    // a !vote made the memory say the vote was cast, though it had failed).
    async compact() {
        const target = this.tokenEstimate() * this.compact_fraction;
        let cut = 0, tokens = 0;
        while (cut < this.turns.length - 1 && tokens < target)
            tokens += this.tokenEstimate([this.turns[cut++]]);
        // the kept part does not start with a command or with the result right
        // after one; a stretch of self-prompting has other turns too (prompts)
        const isResult = i => this.turns[i].role === 'system' && this.turns[i - 1]?.role === 'assistant';
        const splitsCommand = i => this.turns[i].role === 'assistant' || isResult(i);
        while (cut < this.turns.length - 1 && splitsCommand(cut))
            tokens += this.tokenEstimate([this.turns[cut++]]);
        const chunk = this.turns.splice(0, cut);
        console.log(`Compacting history: ${chunk.length} turns (~${tokens} tokens) into memory, ${this.turns.length} kept.`);
        await this.summarizeMemories(chunk);
        await this.appendFullHistory(chunk);
    }

    async save() {
        try {
            const data = {
                memory: this.memory,
                turns: this.turns,
                self_prompting_state: this.agent.self_prompter.state,
                self_prompt: this.agent.self_prompter.isStopped() ? null : this.agent.self_prompter.prompt,
                // a restart must not drop the goal's completion check
                self_prompt_check: this.agent.self_prompter.isStopped() ? null : this.agent.self_prompter.check?.spec || null,
                self_prompt_started_at: this.agent.self_prompter.started_at || null,
                taskStart: this.agent.task.taskStartTime,
                last_sender: this.agent.last_sender,
                full_history_fp: this.full_history_fp || null
            };
            writeFileSync(this.memory_fp, JSON.stringify(data, null, 2));
            console.log('Saved memory to:', this.memory_fp);
        } catch (error) {
            console.error('Failed to save history:', error);
            throw error;
        }
    }

    load() {
        try {
            if (!existsSync(this.memory_fp)) {
                console.log('No memory file found.');
                return null;
            }
            const data = JSON.parse(readFileSync(this.memory_fp, 'utf8'));
            this.memory = data.memory || '';
            this.turns = data.turns || [];
            // the same history file again after a restart, so the next fold
            // keeps appending to one record of the run
            if (data.full_history_fp && existsSync(data.full_history_fp)) this.full_history_fp = data.full_history_fp;
            console.log('Loaded memory:', this.memory);
            return data;
        } catch (error) {
            console.error('Failed to load history:', error);
            throw error;
        }
    }

    clear() {
        this.turns = [];
        this.memory = '';
    }
}
