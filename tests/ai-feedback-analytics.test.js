import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockBaseServer } from './helpers/mock-base.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

test('base edition: setMessageFeedback reason persistence & getFeedbackAnalytics multi-dimensional aggregation', async () => {
    const mock = await startMockBaseServer();
    Object.assign(process.env, {
        LOCAL_DEV_MEMORY: '0',
        LOG_LEVEL: 'silent',
        BASE_QUERY_URL: `${mock.baseUrl}/query`,
        BASE_EXECUTE_URL: `${mock.baseUrl}/execute`,
        APP_SCHEMA: 'fb-analytics-test',
        APP_UUID: 'fb-analytics-test',
        APP_DATASOURCE_ID: '2',
    });

    try {
        const { saveSession, appendMessage, listMessages, setMessageFeedback, getFeedbackAnalytics } = await import('../src/services/ai-service.js');

        const s1 = await saveSession({
            id: `fb_test_s1_${Date.now()}`,
            ownerId: 'user_alpha',
            title: 'SLA 查询',
            metadata: { pagePath: '/', pageTitle: '主对话工作台' },
        });
        await appendMessage(s1.id, 'user', '本月 SLA 异常有哪些？');
        await appendMessage(s1.id, 'model', '当前未发现异常', { model_name: 'DeepSeek-Base' });
        await appendMessage(s1.id, 'user', '再核对一下细节');
        await appendMessage(s1.id, 'model', '详细清单如下', { model_name: 'DeepSeek-Base' });

        const s2 = await saveSession({
            id: `fb_test_s2_${Date.now()}`,
            ownerId: 'user_beta',
            title: '月报分析',
            metadata: { pagePath: '/monthly', pageTitle: '月报页面' },
        });
        await appendMessage(s2.id, 'user', '生成月报趋势');
        await appendMessage(s2.id, 'model', '趋势数据不准确', { model_name: 'Claude-Base' });

        const m1List = await listMessages(s1.id);
        const m2List = await listMessages(s2.id);
        const ai1 = m1List.filter((m) => m.role === 'model')[0];
        const ai2 = m1List.filter((m) => m.role === 'model')[1];
        const ai3 = m2List.filter((m) => m.role === 'model')[0];

        const res1 = await setMessageFeedback(s1.id, ai1.id, 'down', 'inaccurate', 'user_alpha');
        assert.equal(res1.rating, 'down');
        assert.equal(res1.reason, 'inaccurate');

        const res2 = await setMessageFeedback(s1.id, ai2.id, 'up', 'should_clear', 'user_alpha');
        assert.equal(res2.rating, 'up');
        assert.equal(res2.reason, '');

        await setMessageFeedback(s2.id, ai3.id, 'down', 'off_topic', 'user_beta');

        const all = await getFeedbackAnalytics({ days: 30, owner: null });
        assert.ok(all.summary.total >= 3);
        assert.ok(all.byModel.some((m) => m.model === 'DeepSeek-Base' && m.up >= 1 && m.down >= 1));
        assert.ok(all.byReason.some((r) => r.reason === 'inaccurate' && r.count >= 1));
        assert.ok(all.byScene.some((sc) => sc.pagePath === '/monthly'));

        const mine = await getFeedbackAnalytics({ days: 30, owner: 'user_alpha' });
        assert.equal(mine.summary.scope, 'mine');
        assert.equal(mine.summary.total, 2);
        assert.equal(mine.summary.up, 1);
        assert.equal(mine.summary.down, 1);
        assert.equal(mine.summary.positiveRate, 50);
        const sample1 = mine.samples.find((x) => x.id === String(ai1.id));
        assert.equal(sample1.question, '本月 SLA 异常有哪些？');
        assert.equal(sample1.reason, 'inaccurate');
    } finally {
        await mock.close();
    }
});

test('base edition frontend contract: dislike guide and requirements analytics entry', () => {
    const dcJs = fs.readFileSync(path.join(ROOT, 'static/js/home/dragon-claw.js'), 'utf8');
    const reqHtml = fs.readFileSync(path.join(ROOT, 'static/requirements.html'), 'utf8');
    const reqAnalyticsJs = fs.readFileSync(path.join(ROOT, 'static/js/shared/requirements-feedback-analytics.js'), 'utf8');
    assert.match(dcJs, /renderFeedbackGuide/);
    assert.match(dcJs, /data-dc-fb-reason/);
    assert.match(dcJs, /data-dc-fb-report/);
    assert.match(reqHtml, /id="reqFbEntry"/);
    assert.match(reqHtml, /id="reqFbModal"/);
    assert.match(reqHtml, /requirements-feedback-analytics\.js/);
    assert.match(reqAnalyticsJs, /\/api\/ai\/feedback\/analytics/);
});
