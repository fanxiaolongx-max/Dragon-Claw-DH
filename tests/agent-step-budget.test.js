import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.LOCAL_DEV_MEMORY = '1';
process.env.LOG_LEVEL = 'silent';

const { createStepBudget, budgetConfig, stopNotice, DEFAULT_SOFT_STEPS, DEFAULT_HARD_STEPS } = await import('../src/agent/step-budget.js');
const { runAgent } = await import('../src/agent/loop.js');

test('步数预算：默认值与环境变量', () => {
    assert.deepEqual(budgetConfig(), { soft: DEFAULT_SOFT_STEPS, hard: DEFAULT_HARD_STEPS, tokenBudget: 0 });
    assert.deepEqual(budgetConfig({ soft: 10, hard: 5 }), { soft: 10, hard: 10, tokenBudget: 0 });
    process.env.DH_AGENT_MAX_STEPS = '12';
    try { assert.equal(budgetConfig().soft, 12); } finally { delete process.env.DH_AGENT_MAX_STEPS; }
});

test('步数预算：仍在推进时延长，重复调用先提醒再停下，连续失败同理', () => {
    const budget = createStepBudget({ soft: 8, hard: 40 });
    for (let step = 1; step <= 6; step += 1) {
        assert.equal(budget.beforeStep(step), null);
        budget.recordStep(step, [{ name: 'query', args: { n: step }, content: `r${step}` }]);
    }
    const extended = budget.beforeStep(7);
    assert.equal(extended.extended, 20);
    assert.equal(budget.limit, 28);

    const stuck = createStepBudget({ soft: 30 });
    const same = [{ name: 'query', args: { sql: 'x' }, content: 'same' }];
    assert.deepEqual(stuck.recordStep(1, same), {});
    assert.deepEqual(stuck.recordStep(2, same), {});
    assert.equal(stuck.recordStep(3, same).nudgeKind, 'repeat');
    assert.deepEqual(stuck.recordStep(4, same), {});
    assert.equal(stuck.recordStep(5, same).stop.reason, 'repeat');

    const failing = createStepBudget({ soft: 30 });
    let verdict = {};
    for (let i = 1; i <= 10; i += 1) verdict = failing.recordStep(i, [{ name: 'query', args: { i }, content: 'err', isError: true }]);
    assert.equal(verdict.stop.reason, 'errors');

    // 没有进展就不延长，改为提醒收尾
    const idle = createStepBudget({ soft: 8, hard: 40 });
    for (let step = 1; step <= 6; step += 1) idle.recordStep(step, [{ name: 'query', args: {}, content: `r${step}` }]);
    assert.match(idle.beforeStep(7).warn, /还剩 2 步/);
    assert.equal(idle.limit, 8);
    assert.match(stopNotice({ reason: 'limit', steps: 28, toolCallCount: 40, base: 8, limit: 28 }), /从 8 步自动延长到 28 步/);
});

function startScriptedModel(nextRound) {
    const bodies = [];
    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        bodies.push(body);
        const round = nextRound(body, bodies.length);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
        if (round.text) send({ choices: [{ delta: { content: round.text } }] });
        (round.toolCalls || []).forEach((call, index) => send({ choices: [{ delta: { tool_calls: [{ index, id: `c${bodies.length}_${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] } }] }));
        send({ choices: [{ delta: {}, finish_reason: round.toolCalls ? 'tool_calls' : 'stop' }] });
        send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } });
        res.write('data: [DONE]\n\n');
        res.end();
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ bodies, port: server.address().port, close: () => new Promise((r) => server.close(r)) })));
}

const run = (port, extra = {}) => runAgent({
    settings: { apiBaseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm' },
    identity: { username: 'u1', displayName: 'User 1', isAdmin: true, isSuper: true, identified: true },
    history: [{ role: 'user', content: '算一下' }],
    ...extra,
});

test('runAgent：原地打转时提醒、停下并不带工具总结', async () => {
    const srv = await startScriptedModel((body) => (body.tools?.length
        ? { toolCalls: [{ name: 'calculate', args: { expression: '1+1' } }] }
        : { text: '已算出 2，后面不用再算。' }));
    const events = [];
    try {
        const result = await run(srv.port, { emit: (e) => events.push(e) });
        assert.equal(result.stopReason, 'repeat');
        assert.equal(result.toolCallCount, 5);
        assert.ok(events.some((e) => e.type === 'status' && /重复调用/.test(e.status)));
        const nudged = srv.bodies[3].messages.some((m) => m.role === 'user' && /第 3 次用相同参数调用/.test(String(m.content)));
        assert.ok(nudged, '第 3 次相同结果后应提醒模型换思路');
        assert.equal(srv.bodies.at(-1).tools?.length || 0, 0, '停下后的总结不带工具');
        assert.match(result.text, /已算出 2/);
        assert.match(result.text, /本轮提前停下/);
    } finally {
        await srv.close();
    }
});

test('runAgent：仍在推进时自动延长步数', async () => {
    Object.assign(process.env, { DH_AGENT_MAX_STEPS: '4', DH_AGENT_MAX_STEPS_HARD: '6' });
    const srv = await startScriptedModel((body, n) => (body.tools?.length
        ? { toolCalls: [{ name: 'calculate', args: { expression: `${n}+1` } }, { name: 'calculate', args: { expression: `${n}+2` } }] }
        : { text: '阶段结论。' }));
    const events = [];
    try {
        const result = await run(srv.port, { emit: (e) => events.push(e) });
        assert.equal(result.stepLimit, 6);
        assert.equal(result.stopReason, 'limit');
        assert.ok(events.some((e) => e.type === 'status' && /自动延长到 6 步/.test(e.status)));
        assert.match(result.text, /从 4 步自动延长到 6 步/);
    } finally {
        delete process.env.DH_AGENT_MAX_STEPS;
        delete process.env.DH_AGENT_MAX_STEPS_HARD;
        await srv.close();
    }
});
