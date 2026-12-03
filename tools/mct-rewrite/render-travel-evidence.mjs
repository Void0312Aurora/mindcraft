// Artifact-only review. Never observes or controls a live bot, world or model.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
const directory = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Pass an existing short-travel evidence directory.');
const summary = JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8'));
const samples = (await readFile(join(directory, 'trajectory.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const events = (await readFile(join(directory, 'events.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const target = summary.rootContract?.acceptance?.[0]?.target;
if (!target) throw new Error('No frozen destination: cannot render a travel route.');
const points = [target, ...samples.flatMap(row => Object.values(row.agents).map(agent => agent.position).filter(Boolean))];
const minX = Math.min(...points.map(p => p.x)) - 10, maxX = Math.max(...points.map(p => p.x)) + 10;
const minZ = Math.min(...points.map(p => p.z)) - 10, maxZ = Math.max(...points.map(p => p.z)) + 10;
const scale = Math.min(950 / (maxX - minX), 420 / (maxZ - minZ)), px = x => 55 + (x - minX) * scale, py = z => 80 + (z - minZ) * scale;
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const colors = ['#1765cc', '#d75b15'];
const normalizeDimension = value => String(value ?? '').replace(/^minecraft:/, '');
const targetDimension = summary.rootContract.acceptance[0].dimension;
const deathEvents = events.filter(event => event.type === 'travel.passive_death');
const outcomeText = `${summary.success ? '本轮通过' : '本轮未通过'}；` + summary.agentIds.map((id, index) => `${index ? 'B' : 'A'} 死亡 ${summary.deaths?.[id] ?? '未知'} 次`).join('，') + '。';
const segments = {}, correctedMetrics = {};
for (const id of summary.agentIds) {
    const deaths = deathEvents.filter(event => event.agentId === id).map(event => event.at);
    let previous = null, current = [], life = 0, length = 0, closest = null, largestGap = 0;
    const discontinuities = [], chunks = [];
    for (const sample of samples) {
        const row = sample.agents[id];
        if (previous) largestGap = Math.max(largestGap, sample.at - previous.at);
        if (!row?.position || normalizeDimension(row.dimension) !== targetDimension || row.health <= 0) {
            if (current.length) chunks.push(current); current = []; previous = null; continue;
        }
        const p = row.position, prior = previous?.row.position;
        const died = previous && deaths.some(at => at > previous.at && at <= sample.at);
        const jump = prior && Math.hypot(p.x - prior.x, p.y - prior.y, p.z - prior.z);
        if (died || jump >= 32) {
            if (current.length) chunks.push(current); current = [];
            discontinuities.push({ at: sample.at, distance: jump, deathBetweenSamples: Boolean(died), from: prior, to: p }); life++;
        } else if (jump) length += jump;
        const remaining = Math.hypot(p.x - target.x, p.y - target.y, p.z - target.z);
        closest = closest === null ? remaining : Math.min(closest, remaining);
        current.push({ at: sample.at, position: p, health: row.health, life }); previous = { at: sample.at, row };
    }
    if (current.length) chunks.push(current);
    segments[id] = chunks;
    correctedMetrics[id] = { closestAliveSameDimensionDistance: closest, sampledPolylineExcludingLargeJumps: length,
        discontinuities, largestObservedSampleIntervalMs: largestGap, deathEvents: deaths.map(at => ({ at, iso: new Date(at).toISOString() })),
        note: 'Respawn/zero-health/foreign-dimension points are not joined. Still sampled diagnostics, not exact walked distance.' };
}
const svg = ['<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="620" viewBox="0 0 1080 620">', '<rect width="1080" height="620" fill="#f6f8fb"/>',
    '<text x="25" y="30" font-family="sans-serif" font-size="20" fill="#172535">Two-agent 200-block trial — observed X/Z tracks</text>',
    `<text x="25" y="53" font-family="sans-serif" font-size="13" fill="#536476">${escape(summary.runId)} | world=${escape(summary.result?.status ?? 'unknown')} | accepted=${summary.success}</text>`];
for (let x = Math.ceil(minX / 25) * 25; x <= maxX; x += 25) svg.push(`<path d="M ${px(x)} 70 V 525" stroke="#dce3ec"/><text x="${px(x)}" y="545" font-family="sans-serif" font-size="11">${x}</text>`);
for (let z = Math.ceil(minZ / 25) * 25; z <= maxZ; z += 25) svg.push(`<path d="M 50 ${py(z)} H 1030" stroke="#dce3ec"/><text x="10" y="${py(z)}" font-family="sans-serif" font-size="11">${z}</text>`);
svg.push(`<circle cx="${px(target.x)}" cy="${py(target.z)}" r="${summary.rootContract.acceptance[0].radius * scale}" fill="#2d9c5930" stroke="#2d9c59"/>`, `<text x="${px(target.x) + 8}" y="${py(target.z) - 12}" font-family="sans-serif" font-size="12">Destination</text>`);
for (const [index, id] of summary.agentIds.entries()) {
    const commands = segments[id].map(segment => segment.map((row, i) => `${i ? 'L' : 'M'}${px(row.position.x).toFixed(2)} ${py(row.position.z).toFixed(2)}`).join(' ')).join(' ');
    svg.push(`<path d="${commands}" fill="none" stroke="${colors[index]}" stroke-width="2.5" opacity="0.8"/>`);
    const start = summary.initialWorld[id]?.position, end = summary.finalWorld[id]?.position;
    if (start) svg.push(`<circle cx="${px(start.x)}" cy="${py(start.z)}" r="4" fill="${colors[index]}"/>`);
    if (end) svg.push(`<rect x="${px(end.x) - 4}" y="${py(end.z) - 4}" width="8" height="8" fill="${colors[index]}"/>`);
    svg.push(`<text x="25" y="${575 + 19 * index}" font-family="sans-serif" font-size="13" fill="${colors[index]}">${escape(id)} — circle=start, square=final server position</text>`);
}
svg.push('<text x="530" y="600" font-family="sans-serif" font-size="11" fill="#536476">Passive samples, not terrain or trusted root evidence. X right / Z down.</text>', '</svg>');
await writeFile(join(directory, 'trajectory.svg'), svg.join('\n') + '\n');
const replayData = JSON.stringify({ ids: summary.agentIds, samples, target, radius: summary.rootContract.acceptance[0].radius, deaths: deathEvents, minX, maxX, minZ, maxZ }).replaceAll('<', '\\u003c');
await writeFile(join(directory, 'replay.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>双 Agent 200 格测试回放</title>
<style>body{font:16px system-ui;max-width:1100px;margin:28px auto;color:#203347;background:#f6f8fb}canvas{width:100%;background:white;border:1px solid #dce3ec}input{width:75%}button{padding:8px 18px}#facts{white-space:pre-wrap;background:#fff;padding:14px}small{color:#536476}</style>
<h1>双 Agent 200 格测试：轨迹回放</h1><p>${escape(outcomeText)}这里读取本轮实际采样，供拖动查看位置、氧气和生命阶段；不是游戏内实时面板。</p>
<canvas id="map" width="1060" height="470"></canvas><p><button id="play">播放</button> <input id="time" type="range" min="0" max="${samples.length - 1}" value="0"> <span id="clock"></span></p><div id="facts"></div>
<small>蓝色=A，橙色=B，绿色圆环=终点。死亡、零生命、维度变化或大幅跳变处断线，避免把复活画成走路。水平俯视图不含地形；原始日志与最终服务器读取另行保存。</small>
<script>const d=${replayData};const c=document.getElementById('map'),g=c.getContext('2d'),slider=document.getElementById('time'),clock=document.getElementById('clock'),facts=document.getElementById('facts');let timer=null;
const scale=Math.min(960/(d.maxX-d.minX),370/(d.maxZ-d.minZ)),px=x=>45+(x-d.minX)*scale,py=z=>45+(z-d.minZ)*scale,col=['#1765cc','#d75b15'];
function render(){const n=+slider.value,s=d.samples[n];g.clearRect(0,0,c.width,c.height);g.strokeStyle='#dce3ec';g.fillStyle='#536476';g.font='12px system-ui';for(let x=Math.ceil(d.minX/25)*25;x<=d.maxX;x+=25){g.beginPath();g.moveTo(px(x),20);g.lineTo(px(x),435);g.stroke();g.fillText(x,px(x),455)}for(let z=Math.ceil(d.minZ/25)*25;z<=d.maxZ;z+=25){g.beginPath();g.moveTo(30,py(z));g.lineTo(1035,py(z));g.stroke();g.fillText(z,4,py(z))}g.beginPath();g.arc(px(d.target.x),py(d.target.z),d.radius*scale,0,Math.PI*2);g.fillStyle='#2d9c5940';g.fill();g.strokeStyle='#2d9c59';g.stroke();g.fillText('终点',px(d.target.x)+10,py(d.target.z)-10);
d.ids.forEach((id,k)=>{g.beginPath();g.strokeStyle=col[k];g.lineWidth=2.5;let prev=null;for(let i=0;i<=n;i++){const row=d.samples[i].agents[id],p=row?.position;if(!p||row.health<=0){prev=null;continue}const jump=prev&&Math.hypot(p.x-prev.p.x,p.y-prev.p.y,p.z-prev.p.z),death=prev&&d.deaths.some(e=>e.agentId===id&&e.at>prev.at&&e.at<=d.samples[i].at);if(prev&&prev.dim===row.dimension&&jump<32&&!death)g.lineTo(px(p.x),py(p.z));else g.moveTo(px(p.x),py(p.z));prev={p,dim:row.dimension,at:d.samples[i].at}}g.stroke();const p=s.agents[id]?.position;if(p){g.beginPath();g.arc(px(p.x),py(p.z),5,0,Math.PI*2);g.fillStyle=col[k];g.fill();g.fillText(k?'B':'A',px(p.x)+8,py(p.z)-5)}});
const elapsed=(s.at-d.samples[0].at)/1000;clock.textContent=Math.floor(elapsed/60)+':'+String(Math.floor(elapsed%60)).padStart(2,'0');facts.textContent=d.ids.map((id,k)=>{const r=s.agents[id],p=r?.position,dead=d.deaths.filter(e=>e.agentId===id&&e.at<=s.at).length;return (k?'B':'A')+' '+id+' | 生命 '+r?.health+' | 氧气 '+(r?.oxygenLevel??'未知')+' | 入水 '+(r?.inWater??'未知')+' | 阶段 '+(r?.life?.phase??'未知')+' #'+(r?.life?.lifeEpoch??'?')+' | 死亡 '+dead+' | 坐标 '+(p?[p.x,p.y,p.z].map(v=>v.toFixed(1)).join(', '):'未知')+' | 距终点 '+(p?Math.hypot(p.x-d.target.x,p.y-d.target.y,p.z-d.target.z).toFixed(1):'未知')}).join('\\n')}
slider.oninput=render;document.getElementById('play').onclick=()=>{if(timer){clearInterval(timer);timer=null;return}timer=setInterval(()=>{slider.value=(+slider.value+2)%(d.samples.length);render()},80)};render();</script></html>`);
const histogram = (rows, key) => rows.reduce((result, row) => { const item = key(row); result[item] = (result[item] ?? 0) + 1; return result; }, {});
const decisionCounts = histogram(summary.decisions, row => `${row.agentId}:${row.decision.choice.kind}`);
const errorCounts = histogram(summary.feedbackErrors, row => row.result?.error?.code ?? row.result?.reason ?? row.result?.status ?? 'unknown');
const reachedActions = summary.actions.map(row => ({ agentId: row.agentId, capability: row.capability, taskRef: row.taskRef, ok: row.result?.ok, reason: row.result?.error?.code ?? null }));
const review = { runId: summary.runId, source: 'post-run artifact analysis only', success: summary.success, verdict: summary.verdict,
    audit: { summaryRecorderFailure: summary.recorderFailure ?? null, summaryCleanupError: summary.cleanupError ?? null, hostStopped: summary.hostStopped === true,
        rawEventLines: events.length, trajectoryLines: samples.length, serializedWorldProof: summary.result?.verification?.verified === true, independentServerProof: summary.independentAcceptance?.verified === true },
    decisionCounts, errorCounts, reachedActions, originalTrajectoryMetrics: summary.trajectory, correctedMetrics, groupSeparation: summary.groupSeparation, cooperativeEvidence: summary.coordinationObserved, deaths: summary.deaths, budget: summary.result?.budget };
review.acceptanceRechecked = summary.success === true && review.audit.hostStopped && !review.audit.summaryRecorderFailure && !review.audit.summaryCleanupError && review.audit.serializedWorldProof && review.audit.independentServerProof;
await writeFile(join(directory, 'review.json'), JSON.stringify(review, null, 2) + '\n');
console.log(JSON.stringify({ directory, success: summary.success, acceptanceRechecked: review.acceptanceRechecked, decisionCounts, errorCounts, audit: review.audit, correctedMetrics, groupSeparation: summary.groupSeparation, budget: summary.result?.budget }));
