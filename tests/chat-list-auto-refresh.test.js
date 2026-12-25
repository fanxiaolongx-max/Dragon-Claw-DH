import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const dcJs = fs.readFileSync(path.join(ROOT, 'static/js/home/dragon-claw.js'), 'utf8');

test('base edition sidebar sync merges finished new sessions and wires visibility/focus refresh', async () => {
    const start = dcJs.indexOf('function chatListRowsDiffer(prev, next)');
    const end = dcJs.indexOf('setInterval(() => { syncChatList(); }, 3000);', start);
    assert.ok(start >= 0 && end > start);
    const syncBlock = dcJs.slice(start, end);

    let renderCount = 0;
    let serverResponse = {
        items: [
            { id: 'NEW_DONE', title: '其他端新对话', origin: '', busy: false, updatedAt: '2026-12-25T10:10:00Z' },
            { id: 'OLD_1', title: '已有对话', origin: '', busy: false, updatedAt: '2026-12-25T09:00:00Z' }
        ]
    };
    const chatList = {
        loaded: true,
        query: '',
        archivedView: false,
        seq: 1,
        serverCount: 1,
        hasMore: false,
        deleting: new Set(),
        cached: [],
        items: [{ id: 'OLD_1', title: '已有对话', origin: '', busy: false, updatedAt: '2026-12-25T09:00:00Z' }]
    };
    const sandbox = {
        Date, Map, Set, Math, Array, Boolean, String,
        CHAT_PAGE: 40,
        IDLE_SYNC_MS: 10000,
        busyPollAt: 0,
        busyPollInflight: false,
        chatList,
        state: { sessionId: 'OLD_1' },
        document: { visibilityState: 'visible' },
        window: { HomeToolFrame: { isOpen: () => false } },
        authHeaders: () => ({}),
        sidebarChatDate: item => item.updatedAt || '',
        renderChatList: () => { renderCount++; },
        showToast: () => {},
        tx: k => k,
        fetch: async () => ({ ok: true, json: async () => serverResponse })
    };

    const { syncChatList } = vm.runInNewContext(`${syncBlock}\n;({ syncChatList });`, sandbox);
    await syncChatList({ force: true });
    assert.equal(renderCount, 1);
    assert.equal(chatList.items[0].id, 'NEW_DONE');
    assert.equal(chatList.items.length, 2);

    // No-op when unchanged
    await syncChatList({ force: true });
    assert.equal(renderCount, 1);

    assert.match(dcJs, /document\.addEventListener\('visibilitychange', syncOnReturn\)/);
    assert.match(dcJs, /window\.addEventListener\('focus', syncOnReturn\)/);
});
