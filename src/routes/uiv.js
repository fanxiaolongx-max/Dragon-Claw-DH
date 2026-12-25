import fs from 'node:fs';
import path from 'node:path';
import { STATIC_DIR } from '../config.js';
import { resolveRequestIdentity } from '../core/identity.js';
import { ensureQuickStartSeeded } from '../services/onboarding-service.js';
import { isSuperUser, filterUivScriptsForUser, canAccessAllUivScripts } from '../services/distribution-service.js';
import {
    uivScriptOrigin,
    listCategories,
    addCategory,
    deleteCategory,
    listScripts,
    saveScripts,
    deleteScript,
    moveScriptCategory,
    renameScript,
    exportBackup,
    importBackup,
    getBatchScope,
    saveBatchScope,
    parseFetchSnippet,
    nameScriptWithAi,
    analyzeFetchWithAi,
    saveAutoImportDatasets,
    getAutoImportSession,
    getAutoImportDataset,
    setAutoImportStatus,
    deleteAutoImportSession,
} from '../services/uiv-service.js';

export async function uivRoutes(fastify) {
    fastify.get('/scripts', async (req, reply) => {
        await ensureQuickStartSeeded();
        reply.header('X-Data-Source', 'mysql');
        const identity = resolveRequestIdentity(req);
        const [allScripts, allCategories, canSeeAll] = await Promise.all([listScripts(), listCategories(), canAccessAllUivScripts(identity)]);
        const scripts = await filterUivScriptsForUser(allScripts, identity, uivScriptOrigin);
        const categories = (isSuperUser(identity) || canSeeAll)
            ? allCategories
            : [...new Set(scripts.map((s) => s.category || '默认分类'))];
        return { scripts, categories };
    });

    fastify.post('/scripts', async (req, reply) => {
        const items = req.body;
        const arr = Array.isArray(items) ? items : (Array.isArray(items?.items) ? items.items : null);
        if (!arr || !arr.length) return reply.code(400).send({ error: '参数错误：items 必须为非空数组' });
        const saved = await saveScripts(arr);
        return { success: true, count: saved.length };
    });

    fastify.delete('/scripts/:id', async (req) => {
        await deleteScript(req.params.id);
        return { success: true };
    });

    fastify.patch('/scripts/:id/category', async (req) => moveScriptCategory(req.params.id, req.body?.category));
    fastify.patch('/scripts/:id/rename', async (req) => renameScript(req.params.id, req.body?.name));

    fastify.get('/categories', async (req) => {
        await ensureQuickStartSeeded();
        const identity = resolveRequestIdentity(req);
        if (isSuperUser(identity) || await canAccessAllUivScripts(identity)) return listCategories();
        const visible = await filterUivScriptsForUser(await listScripts(), identity, uivScriptOrigin);
        return [...new Set(visible.map((s) => s.category || '默认分类'))];
    });
    fastify.post('/categories', async (req, reply) => {
        const categories = await addCategory(req.body?.name);
        return reply.code(201).send({ categories });
    });
    fastify.delete('/categories/:name', async (req) => ({ categories: await deleteCategory(req.params.name) }));

    fastify.get('/backup', async (req, reply) => {
        if (!isSuperUser(resolveRequestIdentity(req))) {
            return reply.code(403).send({ error: '只有超级管理员可以导出抓取脚本备份' });
        }
        return exportBackup();
    });
    fastify.post('/backup', async (req) => importBackup(req.body || {}));

    fastify.get('/batch-scope', async () => getBatchScope());
    fastify.post('/batch-scope', async (req) => saveBatchScope(req.body || {}));

    fastify.get('/extension-download', async (_req, reply) => {
        const filePath = path.join(STATIC_DIR, 'downloads', 'uivision-extension-9.6.1.zip');
        if (!fs.existsSync(filePath)) return reply.code(404).send({ error: '插件安装包未找到' });
        reply.header('Content-Type', 'application/zip');
        reply.header('Content-Disposition', 'attachment; filename="uivision-extension-9.6.1.zip"');
        return reply.send(fs.createReadStream(filePath));
    });

    fastify.post('/run-uivision-macro', async (_req, reply) => {
        return reply.code(501).send({
            code: 'WEB_LOCAL_BROWSER_DISABLED',
            error: '数字人云端 Web 版不支持从服务器拉起本地 Chrome / UI.Vision 跑宏，请在本地浏览器打开页面后使用扩展插件或控制台脚本抓取，再一键自动导入。',
        });
    });
}

export async function uivAiAdapterRoutes(fastify) {
    fastify.post('/parse-fetch', async (req, reply) => {
        try {
            const parsed = await parseFetchSnippet(req.body?.source);
            const sensitiveHeaderNames = Object.keys(parsed.headers || {}).filter((k) => /authorization|cookie|token|secret|api[-_]?key|csrf|xsrf/i.test(k));
            return { parsed, sensitiveHeaderNames };
        } catch (err) {
            return reply.code(400).send({ error: err.message || 'Copy as fetch 解析失败' });
        }
    });

    fastify.post('/name-script', async (req) => nameScriptWithAi(req.body || {}));
    fastify.post('/analyze', async (req) => analyzeFetchWithAi(req.body || {}));
}

export async function uivAutoImportRoutes(fastify) {
    const tokenOf = (req) => String(req.query?.token || req.body?.token || '');
    fastify.post('/:sessionId/datasets', async (req) => saveAutoImportDatasets(req.params.sessionId, req.body || {}, { token: tokenOf(req) }));
    fastify.delete('/:sessionId', async (req) => deleteAutoImportSession(req.params.sessionId, { token: tokenOf(req) }));
    fastify.get('/:sessionId', async (req, reply) => {
        const session = await getAutoImportSession(req.params.sessionId, { token: tokenOf(req), withRows: req.query?.rows !== '0' });
        if (!session) return reply.code(404).send({ error: '自动导入会话不存在或已过期' });
        reply.header('Cache-Control', 'no-store');
        return session;
    });
    fastify.get('/:sessionId/datasets/:datasetId', async (req, reply) => {
        const dataset = await getAutoImportDataset(req.params.sessionId, req.params.datasetId, { token: tokenOf(req) });
        if (!dataset) return reply.code(404).send({ error: '自动导入数据集不存在或已过期' });
        reply.header('Cache-Control', 'no-store');
        return dataset;
    });
    fastify.post('/:sessionId/status', async (req, reply) => {
        const result = await setAutoImportStatus(req.params.sessionId, req.body?.status, { token: String(req.query?.token || '') });
        return result || reply.code(404).send({ error: '自动导入会话不存在或已过期' });
    });
}
