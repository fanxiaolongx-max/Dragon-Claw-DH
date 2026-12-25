import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockBaseServer } from './helpers/mock-base.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');

test('base ai routes & service: feedback, fork session and fork-messages work end-to-end', async () => {
    const mock = await startMockBaseServer();
    Object.assign(process.env, {
        LOCAL_DEV_MEMORY: '0',
        LOG_LEVEL: 'silent',
        BASE_QUERY_URL: `${mock.baseUrl}/query`,
        BASE_EXECUTE_URL: `${mock.baseUrl}/execute`,
        BASE_NOTIFY_URL: `${mock.baseUrl}/notify/send`,
        APP_SCHEMA: 'footer-fork-test',
        APP_UUID: 'footer-fork-test',
        APP_DATASOURCE_ID: '2',
    });
    const { createServer } = await import('../src/server.js');
    const { saveSession, appendMessage, listMessages } = await import('../src/services/ai-service.js');
    const app = await createServer();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const call = async (user, method, routePath, body) => {
        const res = await fetch(`${baseUrl}${routePath}`, {
            method,
            headers: {
                'x-dh-user': user,
                ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, data: await res.json().catch(() => null) };
    };

    try {
        const s = await saveSession({ ownerId: 'alice', title: '基座反馈与分支测试' });
        await appendMessage(s.id, 'user', '问题 1');
        await appendMessage(s.id, 'model', '回答 1', { model_name: 'qwen-test' });
        await appendMessage(s.id, 'user', '问题 2');
        await appendMessage(s.id, 'model', '回答 2', { model_name: 'qwen-test' });

        const msgs = await listMessages(s.id);
        assert.equal(msgs.length, 4);
        const firstAi = msgs[1];

        // 1. Feedback up -> down -> clear via HTTP API
        const upRes = await call('alice', 'POST', `/api/ai/sessions/${s.id}/messages/${firstAi.id}/feedback`, { rating: 'up' });
        assert.equal(upRes.status, 200);
        assert.equal(upRes.data.feedback, 'up');
        assert.equal((await listMessages(s.id))[1].feedback, 'up');

        // Foreign user cannot vote on private session
        const denyRes = await call('bob', 'POST', `/api/ai/sessions/${s.id}/messages/${firstAi.id}/feedback`, { rating: 'down' });
        assert.equal(denyRes.status, 404);

        const clearRes = await call('alice', 'POST', `/api/ai/sessions/${s.id}/messages/${firstAi.id}/feedback`, { rating: '' });
        assert.equal(clearRes.status, 200);
        assert.equal(clearRes.data.feedback, '');
        assert.equal((await listMessages(s.id))[1].feedback, undefined);

        // 2. Fork session up to first AI message
        await call('alice', 'POST', `/api/ai/sessions/${s.id}/messages/${firstAi.id}/feedback`, { rating: 'up' });
        const forkRes = await call('alice', 'POST', `/api/ai/sessions/${s.id}/fork`, { upToMessageId: String(firstAi.id), titleSuffix: '分支' });
        assert.equal(forkRes.status, 200);
        assert.ok(forkRes.data.sessionId && forkRes.data.sessionId !== s.id);
        assert.equal(forkRes.data.copiedCount, 2);
        assert.match(forkRes.data.title, /· 分支$/);

        const forkedMsgs = await listMessages(forkRes.data.sessionId);
        assert.equal(forkedMsgs.length, 2);
        assert.equal(forkedMsgs[1].content, '回答 1');
        assert.equal(forkedMsgs[1].feedback, undefined);

        // 3. Fork from external messages
        const extRes = await call('alice', 'POST', '/api/ai/sessions/fork-messages', {
            title: 'WeLink 讨论',
            messages: [
                { role: 'user', content: '同步进度' },
                { role: 'assistant', content: '已整理完成', modelName: 'deepseek' },
            ],
            titleSuffix: 'Branch',
        });
        assert.equal(extRes.status, 200);
        assert.equal(extRes.data.copiedCount, 2);
        assert.equal(extRes.data.title, 'WeLink 讨论 · Branch');
        const extMsgs = await listMessages(extRes.data.sessionId);
        assert.equal(extMsgs.length, 2);
        assert.equal(extMsgs[1].role, 'model');
    } finally {
        await app.close();
        await mock.close();
    }
});

test('base frontend contract: unified always-visible footer, relative time and compact sidebar timestamps', () => {
    const css = fs.readFileSync(path.join(root, 'static/css/dragon-claw.css'), 'utf8');
    const shellCss = fs.readFileSync(path.join(root, 'static/css/home-shell.css'), 'utf8');
    const dcJs = fs.readFileSync(path.join(root, 'static/js/home/dragon-claw.js'), 'utf8');
    const chatFilesJs = fs.readFileSync(path.join(root, 'static/js/shared/chat-files.js'), 'utf8');
    const sharedJs = fs.readFileSync(path.join(root, 'static/js/home/shared-conversations.js'), 'utf8');
    const routesJs = fs.readFileSync(path.join(root, 'src/routes/ai.js'), 'utf8');

    assert.match(css, /\.dc-msg-tools\s*\{[^}]*opacity:\s*0\.78/);
    assert.match(shellCss, /\.dc-msg-time/);
    assert.match(dcJs, /function formatRelativeMsgTime\(/);
    assert.match(dcJs, /function formatCompactSidebarTime\(/);
    assert.match(dcJs, /function forkFromMessage\(/);
    assert.match(dcJs, /function toggleMessageVote\(/);
    assert.match(dcJs, /data-dc-sidebar-time=/);
    assert.match(dcJs, /addUserCopy:/);
    assert.match(chatFilesJs, /requestAnimationFrame/);
    assert.match(sharedJs, /shcCmtObserved/);
    assert.match(routesJs, /\/sessions\/fork-messages/);
    assert.match(routesJs, /\/sessions\/:sessionId\/fork/);
    assert.match(routesJs, /\/messages\/:messageId\/feedback/);
});
