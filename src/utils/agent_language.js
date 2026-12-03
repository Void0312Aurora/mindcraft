import settings from '../agent/settings.js';

function usesChinese() {
    return /^(zh(?:[-_].*)?|chinese|简体中文|中文)$/i.test(String(settings.response_language || '').trim());
}

// This is a generation instruction, independent of the legacy Google
// translation setting. Both normal and cache-friendly turns use it.
export function responseLanguageInstruction() {
    const language = String(settings.response_language || '').trim();
    if (!language) return '';
    const target = usesChinese() ? '简体中文' : language;
    return `交流语言要求：所有面向玩家或队友的自然语言均使用${target}，包括普通发言、团队消息、私聊、计划目标与分工、会面说明、投票理由、进度和失败说明。` +
        '直接以该语言表达，不要先输出英文再附译文。命令名称、参数键名、枚举值、物品/实体 ID、agent 名称、@提及、坐标和可执行代码语法保持原样；命令中的自然语言消息与理由仍使用上述语言。' +
        '继续遵守原有命令和代码输出格式；需要沉默时仍只回复制表符。生成代码时，面向玩家的日志使用上述语言。';
}

const narration = new Map([
    ["I'm on fire!", '我着火了！'],
    ["Placed some water, ahhhh that's better!", '已经放水灭火了。'],
    ["Found some water, ahhhh that's better!", '已经找到水，正在脱离火焰。'],
    ["I'm dying!", '我快撑不住了！'],
    ["I'm stuck!", '我被卡住了，正在尝试脱困。'],
    ["I'm free.", '已经脱困了。'],
    ['Picking up item!', '正在拾取掉落物。'],
    ['Shutting up.', '我会暂时保持安静。'],
    ['newAction is disabled. Enable with allow_insecure_coding=true in settings.js',
        'newAction 当前未启用；需要在 settings.js 中设置 allow_insecure_coding=true。'],
]);

const entities = {
    zombie: '僵尸', skeleton: '骷髅', creeper: '苦力怕', spider: '蜘蛛',
    cave_spider: '洞穴蜘蛛', enderman: '末影人', drowned: '溺尸', husk: '尸壳',
    stray: '流浪者', witch: '女巫', phantom: '幻翼', slime: '史莱姆',
    wolf: '狼', sheep: '羊', cow: '牛', pig: '猪', chicken: '鸡',
    rabbit: '兔子', llama: '羊驼', mooshroom: '哞菇',
};

// Only fixed application-authored narration is localized here. Model prose
// is generated in Chinese, and command payloads are never machine-translated.
export function localizeAgentChat(message) {
    if (!usesChinese()) return message;
    if (narration.has(message)) return narration.get(message);
    const entityName = value => entities[value.replaceAll(' ', '_')] || value;
    let match = message.match(/^Fighting (.+)!$/);
    if (match) return `正在应对${entityName(match[1])}！`;
    match = message.match(/^Hunting (.+)!$/);
    if (match) return `正在捕猎${entityName(match[1])}。`;
    match = message.match(/^Aaa! A (.+)!$/);
    if (match) return `附近有${entityName(match[1])}，正在躲避！`;
    match = message.match(/^Hello world! I am (.+)$/);
    if (match) return `大家好，我是 ${match[1]}。`;
    match = message.match(/^Agent did not use command in the last (\d+) auto-prompts\. Stopping auto-prompting\.$/);
    if (match) return `连续 ${match[1]} 次自主回复未使用命令，已停止自主提示。`;
    return message.replace(/^\(To everyone\) /, '（发给全队） ')
        .replace(/^\(To ([^)]+)\) /, '（发给 $1） ');
}
