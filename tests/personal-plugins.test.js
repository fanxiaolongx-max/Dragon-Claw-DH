// 普通用户给已开放的插件改名、从自己的列表移除（只影响本人），工具市场可恢复；导入工具时由 AI 填写名称和简介。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startMockBaseServer } from './helpers/mock-base.js';

const mock = await startMockBaseServer();
Object.assign(process.env, {
    LOCAL_DEV_MEMORY: '0', LOG_LEVEL: 'silent',
    BASE_QUERY_URL: `${mock.baseUrl}/query`, BASE_EXECUTE_URL: `${mock.baseUrl}/execute`,
    APP_SCHEMA: 'personal-cap', APP_UUID: 'personal-cap', APP_DATASOURCE_ID: '2', DH_ADMIN_USERS: 'admin01',
});
delete process.env.DH_OPEN_ADMIN;
const { createServer } = await import('../src/server.js');
const { parseToolMetadata, prepareToolHtml } = await import('../src/services/tool-metadata-service.js');
const app = await createServer();
await app.listen({ port: 0, host: '127.0.0.1' });
const url = `http://127.0.0.1:${app.server.address().port}`;
test.after(async () => { await app.close(); await mock.close(); });

const call = async (user, method, path, body) => {
    const res = await fetch(url + path, { method, headers: { cookie: `iLearningXUserName=${user}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
};
const caps = async (user) => (await call(user, 'GET', '/api/home/capabilities')).body.groups.flatMap((g) => g.items);
const catalog = async (user) => (await call(user, 'GET', '/api/distribution/catalog')).body.items;

test('renaming or removing a shared plugin only affects the person who did it', async () => {
    const script = [{ id: 's-personal', name: '示例抓取', url: 'https://cap.example.invalid/api/list', method: 'GET', code: 'fetch("https://cap.example.invalid/api/list")' }];
    assert.ok((await call('admin01', 'POST', '/api/uiv/scripts', script)).status < 300);
    const cap = (await caps('admin01')).find((item) => item.id === 'float:https://cap.example.invalid');
    assert.ok(cap, 'the script gives a floating plugin');
    const change = (user, action, name) => call(user, 'PATCH', '/api/distribution/personal', { kind: 'cap', id: cap.id, action, name });

    await call('admin01', 'PATCH', '/api/distribution', { kind: 'cap', id: cap.id, sharedAccess: false });
    assert.equal((await change('bob', 'hide')).status, 404, '未开放的插件不能操作');
    assert.equal((await call('admin01', 'PATCH', '/api/distribution', { kind: 'cap', id: cap.id, sharedAccess: true })).status, 200);

    assert.equal((await change('admin01', 'hide')).status, 403);
    assert.equal((await change('bob', 'delete')).status, 400);
    assert.equal((await change('bob', 'rename', '  ')).status, 400);
    assert.equal((await change('bob', 'rename', '我的抓取')).status, 200);
    assert.equal((await caps('bob')).find((c) => c.id === cap.id).name, '我的抓取');
    assert.equal((await caps('eve')).find((c) => c.id === cap.id).name, cap.name);

    assert.equal((await change('bob', 'hide')).status, 200);
    assert.equal((await caps('bob')).some((c) => c.id === cap.id), false);
    assert.equal((await caps('eve')).some((c) => c.id === cap.id), true);
    assert.equal((await catalog('bob')).find((c) => c.id === cap.id).hidden, true, '工具市场里还能找到');
    assert.equal((await change('bob', 'unhide')).status, 200);
    assert.equal((await caps('bob')).find((c) => c.id === cap.id).name, '我的抓取', '恢复后保留改过的名字');
});

test('the tool market lists only tools shared with everyone', async () => {
    const slug = (await call('admin01', 'GET', '/api/custom-tools')).body.find((t) => t.builtIn).slug;
    assert.equal((await call('admin01', 'PATCH', `/api/custom-tools/${slug}/distribution`, { sharedAccess: true })).status, 200);
    const { tools } = (await call('bob', 'GET', '/api/custom-tools/market/platform')).body;
    const visible = new Set((await call('bob', 'GET', '/api/custom-tools')).body.map((t) => t.slug));
    assert.ok(tools.some((t) => t.slug === slug));
    assert.ok(tools.every((t) => visible.has(t.slug) && t.href && t.name));
});

test('AI fills in tool details, and an unavailable model only disables the auto-fill', async (t) => {
    const contentBase64 = Buffer.from('<h1>工时统计</h1>').toString('base64');
    const ask = () => call('bob', 'POST', '/api/custom-tools/ai-metadata', { fileName: 'a.html', contentBase64 });
    const off = await ask();
    assert.equal(off.status, 503);
    assert.equal(off.body.code, 'AI_METADATA_UNAVAILABLE');
    assert.equal((await call('bob', 'POST', '/api/custom-tools/ai-metadata', { contentBase64: '' })).status, 400);

    const content = '```json\n{"name":"工时统计","nameEn":"Work Hours","description":"统计工时","descriptionEn":"Counts hours","tags":["工时"]}\n```';
    const model = http.createServer((req, res) => { req.resume(); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] })); });
    await new Promise((resolve) => { model.listen(0, '127.0.0.1', resolve); });
    t.after(() => { model.closeAllConnections(); model.close(); });
    await call('admin01', 'POST', '/api/ai-settings/profiles', { name: 'MockLLM', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'test-key-000', model: 'test-model', activate: true });
    const on = await ask();
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.deepEqual([on.body.success, on.body.name, on.body.nameEn, on.body.tags], [true, '工时统计', 'Work Hours', ['工时']]);
});

test('tool HTML is stripped of styles, embedded images and secrets before it reaches the model', () => {
    const out = prepareToolHtml(Buffer.from('<style>a{}</style><img src="data:image/png;base64,AAAA"><script>const apiKey = "sk-123"</script>').toString('base64'));
    assert.doesNotMatch(out, /AAAA|sk-123|a\{\}/);
    assert.throws(() => parseToolMetadata('{"name":"只有中文"}'));
});
