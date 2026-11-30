// 共享对话评论（基座版）：成员对整条消息或选中文字评论，所有成员看到同一份；前后端指纹算法一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { startMockBaseServer } from './helpers/mock-base.js';

test('共享对话评论：成员评论、所有人可见、只能删自己的（发起者可删任何人的）', async () => {
    const mock = await startMockBaseServer();
    Object.assign(process.env, {
        LOCAL_DEV_MEMORY: '0', LOG_LEVEL: 'silent',
        BASE_QUERY_URL: `${mock.baseUrl}/query`, BASE_EXECUTE_URL: `${mock.baseUrl}/execute`, BASE_NOTIFY_URL: `${mock.baseUrl}/notify/send`,
        APP_SCHEMA: 'comment-test', APP_UUID: 'comment-test', APP_DATASOURCE_ID: '2',
    });
    delete process.env.DH_OPEN_ADMIN;
    delete process.env.DH_ADMIN_USERS;
    const { createServer } = await import('../src/server.js');
    const app = await createServer();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${app.server.address().port}`;
    const call = async (user, method, path, body, name = '') => {
        const headers = { ...(user ? { 'x-dh-user': user } : {}), ...(name ? { 'x-dh-displayname': encodeURIComponent(name) } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) };
        const res = await fetch(`${url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        const text = await res.text();
        let data = null;
        try { data = JSON.parse(text); } catch { data = text; }
        return { status: res.status, data };
    };
    try {
        await call('a00000001', 'GET', '/api/auth/me', undefined, '张三');
        await call('b00000002', 'GET', '/api/auth/me', undefined, '李四');
        await call('c00000003', 'GET', '/api/auth/me', undefined, '王五');
        const first = await call('a00000001', 'POST', '/api/ai/chat', { sessionId: '', messages: [{ role: 'user', content: '接口配置怎么梳理' }] });
        const sessionId = first.data?.sessionId;
        assert.ok(sessionId);
        const invited = await call('a00000001', 'POST', `/api/shared-conversations/session/${sessionId}/invite`, { title: '配置评审', usernames: ['b00000002'] });
        assert.equal(invited.status, 200);
        const inbox = await call('b00000002', 'GET', '/api/shared-conversations/inbox');
        await call('b00000002', 'POST', `/api/shared-conversations/invites/${inbox.data.items[0].shareId}/respond`, { action: 'accept' });

        // 没加入的人看不到
        assert.equal((await call('c00000003', 'GET', `/api/shared-conversations/session/${sessionId}/comments`)).status, 404);
        const view = await call('b00000002', 'GET', `/api/shared-conversations/session/${sessionId}/comments`);
        assert.equal(view.status, 200);
        assert.ok(view.data.anchors.length >= 1);
        const anchor = view.data.anchors[0].anchor;

        const quoted = await call('b00000002', 'POST', `/api/shared-conversations/session/${sessionId}/comments`, { anchor, quote: '接口配置', prefix: '', suffix: '怎么', start: 0, body: '先按模块分', author: 'a00000001' });
        assert.equal(quoted.status, 200);
        assert.equal(quoted.data.comment.author, 'b00000002', '作者永远是当前工号');
        assert.equal(quoted.data.comment.name, '李四');
        assert.equal((await call('b00000002', 'POST', `/api/shared-conversations/session/${sessionId}/comments`, { anchor, body: ' ' })).status, 400);
        assert.equal((await call('b00000002', 'POST', `/api/shared-conversations/session/${sessionId}/comments`, { anchor: 'bad', body: 'x' })).status, 400);
        const own = await call('a00000001', 'POST', `/api/shared-conversations/session/${sessionId}/comments`, { anchor, body: '同意' });

        const seen = await call('a00000001', 'GET', `/api/shared-conversations/session/${sessionId}/comments`);
        assert.deepEqual(seen.data.comments.map((c) => [c.name, c.quote, c.body]), [['李四', '接口配置', '先按模块分'], ['张三', '', '同意']]);
        assert.equal(seen.data.comments[0].canDelete, true, '发起者可以删任何人的评论');
        assert.equal((await call('b00000002', 'DELETE', `/api/shared-conversations/session/${sessionId}/comments/${own.data.comment.id}`)).status, 403);
        assert.equal((await call('a00000001', 'DELETE', `/api/shared-conversations/session/${sessionId}/comments/${quoted.data.comment.id}`)).status, 200);
        assert.deepEqual((await call('b00000002', 'GET', `/api/shared-conversations/session/${sessionId}/comments`)).data.comments.map((c) => c.body), ['同意']);

        // 在线观看：两人都打开实时连接 → 都在列表里；一人关掉 → 另一人收到更新
        const open = async (user) => {
            const controller = new AbortController();
            const res = await fetch(`${url}/api/shared-conversations/session/${sessionId}/live`, { headers: { 'x-dh-user': user }, signal: controller.signal });
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            const queue = [];
            let buffer = '';
            const next = async (predicate) => {
                for (;;) {
                    while (queue.length) { const event = queue.shift(); if (predicate(event)) return event; }
                    const { value, done } = await reader.read();
                    if (done) throw new Error('stream ended');
                    buffer += decoder.decode(value, { stream: true });
                    const lines = buffer.split('\n');
                    buffer = lines.pop();
                    for (const line of lines) if (line.trim()) queue.push(JSON.parse(line));
                }
            };
            return { next, close: () => controller.abort() };
        };
        const zhang = await open('a00000001');
        await zhang.next((e) => e.type === 'presence' && e.viewers.length === 1);
        const li = await open('b00000002');
        const both = await li.next((e) => e.type === 'presence' && e.viewers.length === 2);
        assert.deepEqual(both.viewers.map((v) => v.name).sort(), ['张三', '李四']);
        await zhang.next((e) => e.type === 'presence' && e.viewers.length === 2);
        zhang.close();
        const alone = await li.next((e) => e.type === 'presence' && e.viewers.length === 1);
        assert.equal(alone.viewers[0].name, '李四');
        li.close();
    } finally {
        await app.close();
        await mock.close();
    }
});

// 放在后面：comment-service 会连带加载配置，必须在上面的用例设置好基座地址之后再导入
test('前后端的消息指纹一致，附件链接目标不同不影响', async () => {
    const { fingerprint, anchorsFor } = await import('../src/services/comment-service.js');
    const source = fs.readFileSync(new URL('../static/js/home/shared-conversations.js', import.meta.url), 'utf8');
    const begin = source.indexOf('    function normalizeForAnchor(text) {');
    const end = source.indexOf('    const cmtThread', begin);
    const context = {};
    vm.runInNewContext(`${source.slice(begin, end)}\nthis.fingerprint = fingerprint;`, context);
    for (const [role, text] of [['user', '看看 [spec.md](</a/b/spec.md>) 继续'], ['model', '## 结论\n- set interfaces xe-0/0/1']]) {
        assert.equal(context.fingerprint(role, text), fingerprint(role, text));
    }
    assert.equal(fingerprint('assistant', 'x'), fingerprint('model', 'x'), 'AI 回答的角色名不同也算同一类');
    const anchors = anchorsFor([{ id: 1, role: 'user', content: '继续' }, { id: 2, role: 'user', content: '继续' }]);
    assert.match(anchors[1].anchor, /\.2$/);
});
