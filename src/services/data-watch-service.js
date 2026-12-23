// 数据巡检：按可配置的周期检查业务库每张表的行数，发现突增、突降、变空、从空变有数、表新增 / 消失、查询开始报错时，
// 同一轮的所有变化聚合成一条消息发给管理员（基座 Web 版的管理员即超级管理员）。
// 数据收集：把业务库每张表的前 N 行连同字段结构收下来；没有数据的表也收，并说明原因（真的没数据 / 无权限 / 表不存在 / 超时 / 视图出错…）。
//
// 只读：业务库只发 SELECT / information_schema 查询（经 base-adapter 的只读守卫）。结果全部存应用库的统一记录表 biz_records：
//   dw_run      每轮巡检（各表行数、异常清单）
//   dw_collect  每次收集的概要；dw_sample 每张表的样例行与字段（按收集批次分组，只保留最近几批）
// 多实例：执行前在键值表里抢一个带过期时间的租约，同一时间只有一个实例在跑。
import crypto from 'node:crypto';
import { kvGet, kvSet, hasBusinessDatasource, deleteRows, sqlVal } from '../dao/scoped.js';
import { listRecords, getRecord, putRecord, trimRecords } from './record-store.js';
import * as client from './netcare/base-adapter.js';
import { listAdmins } from '../core/access.js';
import { pushAlert } from './alert-service.js';
import { pushLog } from '../core/log-ring.js';

const SETTINGS_KEY = 'data_watch_settings';
const STATE_KEY = 'data_watch_state';
const LEASE_KEY = 'data_watch_lease';
const RUN_KIND = 'dw_run';
const COLLECT_KIND = 'dw_collect';
const SAMPLE_KIND = 'dw_sample';
const KEEP_RUNS = 120;
const KEEP_COLLECTIONS = 3;
const LEASE_MS = 30 * 60_000;
const CELL_CHARS = 300;
const SAMPLE_BYTES = 160_000;

export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    intervalMinutes: 360,
    collectIntervalMinutes: 1440,
    collectRows: 20,
    linkIntervalMinutes: 5,
    changeRatio: 0.3,
    minAbsChange: 100,
    staleDays: 3,
    concurrency: 4,
    countMode: 'exact',
    exclude: [],
    notify: true,
});

const DAY_MS = 86_400_000;
const SENTINEL_VALUES = new Set(['SNULL', 'NULL', '源为空', 'SOURCE IS NULL', 'Unknown', 'UNKNOWN', '-999999', 'N/A']);
const TIME_COL_PRIORITY = ['_dh_update_time', 'update_time', 'updated_at', 'last_update_date', 'insert_time', 'etl_time', 'period_date', 'stat_date', 'period_month', 'create_time', 'created_at'];

function parseTimeMs(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number') {
        if (value > 1e11 && value < 4e12) return value;
        return null;
    }
    const text = String(value).trim();
    if (!text) return null;
    // YYYY-MM-DD HH:mm:ss(.fff) or ISO
    const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(text)
        ? text.replace(/\s+/, 'T').replace(/\.\d+$/, '')
        : /^\d{4}-\d{2}$/.test(text)
            ? `${text}-01T00:00:00`
            : text;
    if (!/^20\d{2}[-/]/.test(normalized)) return null;
    const ms = Date.parse(normalized);
    if (!Number.isFinite(ms)) return null;
    const year = new Date(ms).getUTCFullYear();
    return year >= 2000 && year <= 2100 ? ms : null;
}

function newestIso(...candidates) {
    let bestMs = null;
    let bestText = '';
    for (const c of candidates) {
        const ms = parseTimeMs(c);
        if (ms !== null && (bestMs === null || ms > bestMs)) {
            bestMs = ms;
            bestText = new Date(ms).toISOString();
        }
    }
    return bestText;
}

const clamp = (value, min, max, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const iso = (ms) => (ms ? new Date(Number(ms)).toISOString() : null);
const shortHash = (text) => crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 16);
const pick = (row, key) => {
    if (!row) return undefined;
    if (key in row) return row[key];
    const found = Object.keys(row).find((name) => name.toLowerCase() === key.toLowerCase());
    return found ? row[found] : undefined;
};

export function normalizeSettings(input = {}) {
    const src = { ...DEFAULT_SETTINGS, ...(input && typeof input === 'object' ? input : {}) };
    const list = (value) => (Array.isArray(value) ? value : String(value || '').split(/[\s,，;；]+/))
        .map((x) => String(x || '').trim()).filter(Boolean).slice(0, 50);
    return {
        enabled: src.enabled !== false,
        intervalMinutes: Math.round(clamp(src.intervalMinutes, 15, 10080, DEFAULT_SETTINGS.intervalMinutes)),
        // 0 = 只手动收集
        collectIntervalMinutes: Number(src.collectIntervalMinutes) === 0 ? 0 : Math.round(clamp(src.collectIntervalMinutes, 60, 43200, DEFAULT_SETTINGS.collectIntervalMinutes)),
        collectRows: Math.round(clamp(src.collectRows, 1, 200, DEFAULT_SETTINGS.collectRows)),
        linkIntervalMinutes: Math.round(clamp(src.linkIntervalMinutes, 1, 1440, DEFAULT_SETTINGS.linkIntervalMinutes)),
        changeRatio: clamp(src.changeRatio, 0.01, 100, DEFAULT_SETTINGS.changeRatio),
        minAbsChange: Math.round(clamp(src.minAbsChange, 0, 1e12, DEFAULT_SETTINGS.minAbsChange)),
        staleDays: Number(src.staleDays) === 0 ? 0 : Math.round(clamp(src.staleDays, 1, 365, DEFAULT_SETTINGS.staleDays)),
        concurrency: Math.round(clamp(src.concurrency, 1, 8, DEFAULT_SETTINGS.concurrency)),
        countMode: src.countMode === 'estimate' ? 'estimate' : 'exact',
        exclude: list(src.exclude).slice(0, 100),
        notify: src.notify !== false,
    };
}

export async function getSettings() {
    return normalizeSettings(await kvGet(SETTINGS_KEY, null));
}

export async function saveSettings(input, actor = '') {
    const current = await getSettings();
    const next = normalizeSettings({ ...current, ...(input || {}) });
    await kvSet(SETTINGS_KEY, { ...next, updatedBy: actor, updatedAt: new Date().toISOString() });
    // 周期改了：下一次按新周期从上次执行时间算
    const state = await getState();
    await saveState({
        ...state,
        nextCheckAt: state.lastCheckAt ? state.lastCheckAt + next.intervalMinutes * 60_000 : Date.now() + 60_000,
        nextCollectAt: next.collectIntervalMinutes ? (state.lastCollectAt ? state.lastCollectAt + next.collectIntervalMinutes * 60_000 : Date.now() + 5 * 60_000) : null,
    });
    return next;
}

async function getState() {
    const state = await kvGet(STATE_KEY, null);
    return state && typeof state === 'object' ? state : {};
}
const saveState = (state) => kvSet(STATE_KEY, state);

// ── 租约：同一时间只有一个实例在跑巡检 / 收集 ──
const memoryProgress = new Map();
async function acquireLease(kind) {
    const now = Date.now();
    const lease = await kvGet(LEASE_KEY, null);
    if (lease && lease.until > now) return null;
    const token = crypto.randomUUID();
    await kvSet(LEASE_KEY, { token, kind, startedAt: now, until: now + LEASE_MS, done: 0, total: 0 });
    const check = await kvGet(LEASE_KEY, null);
    return check?.token === token ? token : null;
}
async function releaseLease(token) {
    const lease = await kvGet(LEASE_KEY, null);
    if (lease?.token === token) await kvSet(LEASE_KEY, { token: '', until: 0 });
    memoryProgress.delete(token);
}
async function reportProgress(token, kind, done, total) {
    memoryProgress.set(token, { kind, done, total });
    // 每 20 张表写一次，别的实例和页面也能看到进度
    if (done % 20 === 0 || done === total) {
        const lease = await kvGet(LEASE_KEY, null);
        if (lease?.token === token) await kvSet(LEASE_KEY, { ...lease, done, total, until: Date.now() + LEASE_MS });
    }
}
export async function runningJob() {
    const lease = await kvGet(LEASE_KEY, null);
    if (!lease || !(lease.until > Date.now()) || !lease.token) return null;
    const local = memoryProgress.get(lease.token);
    return { kind: lease.kind, startedAt: iso(lease.startedAt), done: local?.done ?? lease.done ?? 0, total: local?.total ?? lease.total ?? 0 };
}

async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            out[index] = await fn(items[index], index);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}

// ── 业务库清单 ──
// 业务库只有一个（平台注入的业务数据源）；巡检的是它里面实际存在的所有表，表键就是表名
export const schemasOf = () => [client.businessSchemaLabel()];
export const tableKey = (_schema, name) => name;

function excluded(name, patterns) {
    return patterns.some((p) => {
        if (p.startsWith('/') && p.endsWith('/') && p.length > 2) {
            try { return new RegExp(p.slice(1, -1), 'i').test(name); } catch { return false; }
        }
        const re = new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i');
        return re.test(name);
    });
}

/** 业务库里实际存在的表（含视图）：一条 information_schema 查询拿全 */
export async function inventory(settings) {
    const { rows } = await client.queryAll(`SELECT TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_ROWS AS est, UPDATE_TIME AS ut, TABLE_COMMENT AS comment FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${client.businessSchemaExpr()} ORDER BY TABLE_NAME`, { maxRows: 5000 });
    return rows.map((row) => {
        const schema = '';
        const name = String(pick(row, 'name') || '');
        return {
            key: tableKey(schema, name), schema, name,
            type: /VIEW/i.test(String(pick(row, 'type') || '')) ? 'view' : 'table',
            estRows: pick(row, 'est') === null || pick(row, 'est') === undefined ? null : Number(pick(row, 'est')) || 0,
            updateTime: pick(row, 'ut') ? String(pick(row, 'ut')) : '',
            comment: String(pick(row, 'comment') || ''),
        };
    }).filter((t) => t.name && !excluded(t.name, settings.exclude || []));
}

/** 把查询报错归成人能看懂的原因 */
export function classifyError(error, type = 'table') {
    const text = String(error?.message || error || '');
    if (error?.code === 'DH_BAD_IDENT') return { kind: 'unsupported_name', reason: '表名含特殊字符，巡检暂不支持' };
    if (/denied|privilege|not authori[sz]ed|permission|无权|没有权限|权限不足/i.test(text)) return { kind: 'permission', reason: '没有查询权限（数据源未授权这张表）' };
    if (/doesn'?t exist|does not exist|unknown table|不存在|no such table/i.test(text)) return { kind: 'missing', reason: '表不存在（可能刚被删除或改名）' };
    if (/timeout|timed out|超时|aborted|ETIMEDOUT/i.test(text)) return { kind: 'timeout', reason: '查询超时（表太大或数据库繁忙）' };
    if (type === 'view' || /view|definer|invalid/i.test(text)) return { kind: 'view_broken', reason: '视图无法执行（引用的表或定义有问题）' };
    if (/基座 API 请求失败|ECONNREFUSED|ENOTFOUND|network|fetch failed/i.test(text)) return { kind: 'unreachable', reason: '业务库连不上' };
    return { kind: 'error', reason: '查询报错' };
}

async function countTable(table) {
    const started = Date.now();
    try {
        const ref = client.businessTableRef(table.name);
        const { rows } = await client.queryPage(`SELECT COUNT(*) AS c FROM ${ref}`, { limit: 1 });
        return { count: Number(pick(rows[0], 'c')) || 0, ms: Date.now() - started };
    } catch (error) {
        const why = classifyError(error, table.type);
        // 大表精确 COUNT(*) 超时时优雅降级到 information_schema 估算行数，避免长期处于巡检盲区
        if (why.kind === 'timeout' && table.estRows !== null && table.estRows !== undefined) {
            return {
                count: table.estRows,
                ms: Date.now() - started,
                estimated: true,
                countFallback: true,
                countWarning: `精确计数超时，已回退估算行数（${table.estRows}）`,
            };
        }
        return { count: null, ms: Date.now() - started, errorKind: why.kind, error: `${why.reason}：${String(error.message || error).slice(0, 300)}` };
    }
}

// ── ETL 同步元数据联动（检测到业务库存在 ds_* 表时自动启用，不存在则静默跳过）──
async function inspectEtlHealth(tables, now = Date.now()) {
    const lowerToName = new Map(tables.map((t) => [t.name.toLowerCase(), t.name]));
    const hasTaskCfg = lowerToName.has('ds_sync_task_config');
    const hasHistory = lowerToName.has('ds_task_history');
    const hasSchedule = lowerToName.has('ds_schedule_config');
    const hasOrch = lowerToName.has('ds_orchestration_run');
    if (!hasTaskCfg && !hasHistory && !hasSchedule && !hasOrch) return null;

    const safeQuery = async (tableName, sql, limit = 300) => {
        try {
            const { rows } = await client.queryPage(sql, { limit });
            return rows || [];
        } catch {
            return [];
        }
    };

    const [taskRows, historyRows, scheduleRows, orchRows] = await Promise.all([
        hasTaskCfg ? safeQuery('ds_sync_task_config', `SELECT id, task_name, source_table, target_table, write_mode, enabled, updated_at FROM ${client.businessTableRef(lowerToName.get('ds_sync_task_config'))} LIMIT 500`, 500) : [],
        hasHistory ? safeQuery('ds_task_history', `SELECT id, task_config_id, task_type, source_table, target_table, write_mode, status, rows_synced, source_rows, duration_ms, error_msg, start_time, end_time FROM ${client.businessTableRef(lowerToName.get('ds_task_history'))} ORDER BY id DESC LIMIT 300`, 300) : [],
        hasSchedule ? safeQuery('ds_schedule_config', `SELECT id, schedule_name, task_config_id, cron_expression, enabled, last_run_time, next_run_time FROM ${client.businessTableRef(lowerToName.get('ds_schedule_config'))} LIMIT 200`, 200) : [],
        hasOrch ? safeQuery('ds_orchestration_run', `SELECT id, orchestration_id, trigger_type, status, error_msg, start_time, end_time FROM ${client.businessTableRef(lowerToName.get('ds_orchestration_run'))} ORDER BY id DESC LIMIT 30`, 30) : [],
    ]);

    const byTable = {};
    const ensure = (target) => {
        const k = String(target || '').trim().toLowerCase();
        if (!k || k === '-') return null;
        if (!byTable[k]) byTable[k] = { targetTable: String(target).trim(), taskName: '', sourceTable: '', writeMode: '', enabled: null, lastStatus: '', lastRunAt: '', lastSuccessAt: '', lastError: '', durationMs: null, rowsSynced: null, sourceRows: null, rowMismatch: false, schedule: null };
        return byTable[k];
    };

    const taskById = new Map();
    let enabledTasks = 0;
    let disabledTasks = 0;
    for (const r of taskRows) {
        const id = pick(r, 'id');
        const target = pick(r, 'target_table');
        const enabled = Number(pick(r, 'enabled')) === 1;
        if (enabled) enabledTasks += 1; else disabledTasks += 1;
        const entry = ensure(target);
        if (entry) {
            entry.taskName = String(pick(r, 'task_name') || entry.taskName);
            entry.sourceTable = String(pick(r, 'source_table') || entry.sourceTable);
            entry.writeMode = String(pick(r, 'write_mode') || entry.writeMode);
            entry.enabled = enabled;
        }
        if (id != null) taskById.set(String(id), { target: String(target || '').trim().toLowerCase(), taskName: String(pick(r, 'task_name') || '') });
    }

    for (const r of historyRows) {
        const taskType = String(pick(r, 'task_type') || '').toUpperCase();
        if (taskType === 'CLEANUP') continue;
        const target = pick(r, 'target_table');
        const entry = ensure(target);
        if (!entry) continue;
        const status = String(pick(r, 'status') || '').toUpperCase();
        const at = String(pick(r, 'end_time') || pick(r, 'start_time') || '');
        if (!entry.lastRunAt) {
            entry.lastStatus = status;
            entry.lastRunAt = at;
            entry.durationMs = pick(r, 'duration_ms') != null ? Number(pick(r, 'duration_ms')) : null;
            entry.rowsSynced = pick(r, 'rows_synced') != null ? Number(pick(r, 'rows_synced')) : null;
            entry.sourceRows = pick(r, 'source_rows') != null ? Number(pick(r, 'source_rows')) : null;
            entry.rowMismatch = entry.sourceRows > 0 && entry.rowsSynced != null && entry.rowsSynced !== entry.sourceRows;
            if (status !== 'SUCCESS' && pick(r, 'error_msg')) entry.lastError = String(pick(r, 'error_msg')).slice(0, 300);
        }
        if (status === 'SUCCESS' && !entry.lastSuccessAt && at) entry.lastSuccessAt = at;
    }

    const overdueSchedules = [];
    for (const r of scheduleRows) {
        const enabled = Number(pick(r, 'enabled')) === 1;
        const name = String(pick(r, 'schedule_name') || '').trim();
        const taskCfgId = pick(r, 'task_config_id');
        const lastRun = String(pick(r, 'last_run_time') || '');
        const nextRun = String(pick(r, 'next_run_time') || '');
        const cron = String(pick(r, 'cron_expression') || '');
        const nextMs = parseTimeMs(nextRun);
        const overdueHours = enabled && nextMs !== null && now - nextMs > 2 * 3_600_000
            ? Math.round((now - nextMs) / 3_600_000)
            : 0;
        const schedInfo = { name, cron, enabled, lastRunAt: lastRun, nextRunAt: nextRun, overdueHours };
        if (overdueHours > 0) overdueSchedules.push(schedInfo);
        const mapped = (taskCfgId != null && taskById.get(String(taskCfgId))?.target) || name.toLowerCase();
        const entry = ensure(mapped);
        if (entry) entry.schedule = schedInfo;
    }

    const failedTasks = Object.values(byTable)
        .filter((e) => e.lastStatus && e.lastStatus !== 'SUCCESS')
        .sort((a, b) => String(b.lastRunAt).localeCompare(String(a.lastRunAt)))
        .slice(0, 50);
    const mismatchTasks = Object.values(byTable).filter((e) => e.rowMismatch).slice(0, 50);
    const failedOrchestrations = orchRows
        .filter((r) => String(pick(r, 'status') || '').toUpperCase() !== 'SUCCESS')
        .slice(0, 20)
        .map((r) => ({
            id: pick(r, 'id'),
            orchestrationId: pick(r, 'orchestration_id'),
            status: String(pick(r, 'status') || ''),
            startTime: String(pick(r, 'start_time') || ''),
            error: String(pick(r, 'error_msg') || '').slice(0, 300),
        }));

    return {
        available: true,
        checkedAt: iso(now),
        stats: {
            tasks: taskRows.length,
            enabledTasks,
            disabledTasks,
            failedTasks: failedTasks.length,
            mismatchTasks: mismatchTasks.length,
            schedules: scheduleRows.length,
            overdueSchedules: overdueSchedules.length,
            failedOrchestrations: failedOrchestrations.length,
        },
        byTable,
        failedTasks,
        mismatchTasks,
        overdueSchedules: overdueSchedules.sort((a, b) => b.overdueHours - a.overdueHours).slice(0, 50),
        failedOrchestrations,
    };
}

// ── 轮换分区族识别（_0/_1、_01..12，支持双表都有数据时识别活跃主表）──
async function readPartitionRegistry(tables) {
    const hit = tables.find((t) => t.name.toLowerCase() === 't_df_latest_table_partition');
    if (!hit) return new Map();
    try {
        const { rows } = await client.queryPage(`SELECT base_table_name, latest_table_name, update_time FROM ${client.businessTableRef(hit.name)} LIMIT 500`, { limit: 500 });
        const map = new Map();
        for (const r of rows || []) {
            const base = String(pick(r, 'base_table_name') || '').trim().toLowerCase();
            const latest = String(pick(r, 'latest_table_name') || '').trim().toLowerCase();
            if (base && latest) map.set(base, { latest, updateTime: String(pick(r, 'update_time') || '') });
        }
        return map;
    } catch {
        return new Map();
    }
}

export function analyzePartitions(results, registryMap = new Map()) {
    const groups = new Map();
    for (const r of results || []) {
        const m = /^(.*?)_(\d{1,2})$/.exec(r.name || r.key);
        if (!m) continue;
        const base = m[1];
        if (!groups.has(base)) groups.set(base, []);
        groups.get(base).push(r);
    }
    const byKey = new Map();
    const families = [];
    for (const [family, members] of groups) {
        if (members.length < 2) continue;
        const reg = registryMap.get(family.toLowerCase());
        const withData = members.filter((m) => (m.count || 0) > 0);
        let active = null;
        let reason = '';
        if (reg) {
            active = members.find((m) => m.name.toLowerCase() === reg.latest) || null;
            if (active) reason = '分区登记表指定';
        }
        if (!active && withData.length === 1) {
            active = withData[0];
            reason = '唯一有数据分区';
        }
        if (!active && withData.length > 1) {
            const sorted = [...withData].sort((a, b) => {
                const ta = parseTimeMs(a.freshnessAt || a.updateTime) || 0;
                const tb = parseTimeMs(b.freshnessAt || b.updateTime) || 0;
                if (tb !== ta) return tb - ta;
                return (b.count || 0) - (a.count || 0) || b.name.localeCompare(a.name);
            });
            active = sorted[0];
            const t0 = parseTimeMs(sorted[0].freshnessAt || sorted[0].updateTime) || 0;
            const t1 = parseTimeMs(sorted[1].freshnessAt || sorted[1].updateTime) || 0;
            reason = t0 > t1 ? '最新更新时间领先' : '行数较多（双活分区）';
        }
        const dualActive = withData.length > 1;
        const activeKey = active?.key || '';
        const familyEntry = {
            family,
            dualActive,
            activeKey,
            reason,
            members: members.map((m) => {
                const role = !activeKey ? 'empty' : m.key === activeKey ? 'active' : (m.count || 0) > 0 ? 'standby_dual' : 'standby';
                const diffRows = active && m.key !== activeKey && active.count != null && m.count != null ? m.count - active.count : 0;
                const info = { family, role, activeKey, dualActive, reason, diffRows, siblings: members.map((x) => x.key).filter((k) => k !== m.key) };
                byKey.set(m.key, info);
                return { key: m.key, count: m.count, freshnessAt: m.freshnessAt || '', role, diffRows };
            }),
        };
        families.push(familyEntry);
    }
    return { byKey, families: families.sort((a, b) => Number(b.dualActive) - Number(a.dualActive) || a.family.localeCompare(b.family)) };
}

// ── 异常判定 ──
const pct = (from, to) => (from ? Math.round(((to - from) / from) * 1000) / 10 : null);

/** 对比本轮与上一轮：返回异常清单（同一轮多处变化在调用方聚合成一条通知） */
export function detectAnomalies(results, previous, settings, { now = Date.now() } = {}) {
    if (!previous) return [];
    const prevMap = new Map((previous.results || []).map((r) => [r.key, r]));
    const nowKeys = new Set(results.map((r) => r.key));
    const staleThreshold = Number(settings?.staleDays) || 0;
    const out = [];
    for (const r of results) {
        const p = prevMap.get(r.key);
        if (!p) { out.push({ key: r.key, type: 'new_table', severity: 'info', count: r.count, text: `新出现的表${r.count != null ? `（${r.count} 行）` : ''}` }); continue; }
        if (r.count == null) {
            if (p.count != null) out.push({ key: r.key, type: 'error', severity: 'error', prev: p.count, text: `开始查询失败：${r.error || ''}`.slice(0, 200) });
            continue;
        }
        let flaggedRow = false;
        if (p.count != null) {
            const diff = r.count - p.count;
            if (p.count > 0 && r.count === 0) { out.push({ key: r.key, type: 'emptied', severity: 'error', prev: p.count, count: 0, delta: diff, text: `数据被清空：${p.count} → 0` }); flaggedRow = true; }
            else if (p.count === 0 && r.count > 0) { out.push({ key: r.key, type: 'filled', severity: 'info', prev: 0, count: r.count, delta: diff, text: `从空表变为有数据：0 → ${r.count}` }); flaggedRow = true; }
            else if (p.count > 0 && Math.abs(diff) >= settings.minAbsChange && Math.abs(diff) / p.count >= settings.changeRatio) {
                out.push({ key: r.key, type: diff > 0 ? 'spike' : 'drop', severity: diff > 0 ? 'warn' : 'error', prev: p.count, count: r.count, delta: diff, ratio: pct(p.count, r.count), text: `${diff > 0 ? '突增' : '突降'} ${pct(p.count, r.count)}%：${p.count} → ${r.count}` });
                flaggedRow = true;
            }
        }
        if (r.etl?.lastStatus && r.etl.lastStatus !== 'SUCCESS') {
            out.push({ key: r.key, type: 'sync_failed', severity: 'error', count: r.count, text: `同步任务失败（${r.etl.lastStatus}）：${r.etl.lastError || '请查看 ds_task_history'}`.slice(0, 220) });
        } else if (!flaggedRow && staleThreshold > 0 && (r.count || 0) > 0 && r.freshnessAt) {
            const freshMs = parseTimeMs(r.freshnessAt);
            const ageDays = freshMs !== null ? Math.floor((now - freshMs) / DAY_MS) : 0;
            if (ageDays >= staleThreshold) {
                out.push({ key: r.key, type: 'stale', severity: 'warn', count: r.count, staleDays: ageDays, freshnessAt: r.freshnessAt, text: `超过 ${ageDays} 天未更新（最近 ${r.freshnessAt.slice(0, 10)}）` });
            }
        }
    }
    for (const p of previous.results || []) {
        if (!nowKeys.has(p.key)) out.push({ key: p.key, type: 'removed', severity: 'error', prev: p.count, text: '表消失了（被删除、改名或不再授权）' });
    }
    const order = { error: 0, warn: 1, info: 2 };
    return out.sort((a, b) => order[a.severity] - order[b.severity] || Math.abs(b.delta || 0) - Math.abs(a.delta || 0));
}

export const ANOMALY_LABELS = { emptied: '变空', filled: '从空变有', spike: '突增', drop: '突降', new_table: '新表', removed: '表消失', error: '查询失败', stale: '停更', sync_failed: '同步失败', schema_changed: '结构变更' };

async function notifyAnomalies(run, anomalies) {
    const { env, stored } = await listAdmins();
    const admins = [...new Set([...(env || []), ...(stored || [])])];
    if (!admins.length || !anomalies.length) return 0;
    const counts = Object.entries(anomalies.reduce((acc, a) => ({ ...acc, [a.type]: (acc[a.type] || 0) + 1 }), {}))
        .map(([type, n]) => `${ANOMALY_LABELS[type] || type} ${n}`).join('、');
    const lines = anomalies.slice(0, 15).map((a) => `· ${a.key}：${a.text}`);
    if (anomalies.length > 15) lines.push(`…另有 ${anomalies.length - 15} 处，详见 数据探索 → 数据巡检`);
    return pushAlert(admins, {
        type: 'system',
        severity: anomalies.some((a) => a.severity === 'error') ? 'error' : 'warn',
        title: `数据巡检：${anomalies.length} 张表数据量异常（${counts}）`,
        message: lines.join('\n'),
        source: 'data-watch',
        objectType: 'data_watch_run',
        objectId: run.id,
        detail: { runId: run.id, finishedAt: run.finishedAt, anomalies: anomalies.slice(0, 100) },
    }, { allowDuplicate: true });
}

export async function latestRun({ withPayload = true } = {}) {
    const [head] = await listRecords(RUN_KIND, { limit: 1 });
    if (!head) return null;
    if (!withPayload) return head;
    const full = await getRecord(RUN_KIND, head.id);
    return full ? { ...full.payload, id: full.id, summary: full.summary } : null;
}

export async function listRuns(limit = 30) {
    return (await listRecords(RUN_KIND, { limit: Math.min(Number(limit) || 30, KEEP_RUNS) })).map((r) => ({ id: r.id, ...r.summary }));
}

export async function getRun(id) {
    const rec = await getRecord(RUN_KIND, id);
    return rec ? { id: rec.id, ...rec.summary, ...rec.payload } : null;
}

/** 某张表最近若干轮的行数（详情页画趋势） */
export async function countHistory(key, limit = 30) {
    const heads = await listRecords(RUN_KIND, { limit: Math.min(limit, KEEP_RUNS) });
    const out = [];
    for (const head of heads) {
        const rec = await getRecord(RUN_KIND, head.id);
        const hit = rec?.payload?.results?.find((r) => r.key === key);
        if (hit) out.push({ at: rec.summary?.finishedAt, count: hit.count, error: hit.error || '' });
    }
    return out.reverse();
}

const runListeners = new Set();
/** 每轮巡检结束后回调（派生表联动用：源表行数变了就重算） */
export function onRunFinished(fn) { runListeners.add(fn); return () => runListeners.delete(fn); }

/** 执行一轮行数巡检。trigger: schedule | manual */
export async function runCheck({ trigger = 'manual', actor = '' } = {}) {
    if (!hasBusinessDatasource()) throw client.dhError('DH_DISABLED', '还没有授权业务数据源，无法巡检', { statusCode: 409 });
    const token = await acquireLease('check');
    if (!token) throw client.dhError('DW_BUSY', '已有巡检或收集在进行，请稍后再试', { statusCode: 409 });
    const startedAt = Date.now();
    try {
        const settings = await getSettings();
        const [previous, lastCol] = await Promise.all([latestRun(), latestCollection().catch(() => null)]);
        const sampleRowsMeta = lastCol ? await collectionTables(lastCol.id).catch(() => []) : [];
        const sampleTimeByKey = new Map(sampleRowsMeta.filter((s) => s.maxDataTime).map((s) => [s.key, s.maxDataTime]));
        const tables = await inventory(settings);
        const [etlHealth, partitionRegistry] = await Promise.all([
            inspectEtlHealth(tables, startedAt),
            readPartitionRegistry(tables),
        ]);
        let done = 0;
        const results = await mapLimit(tables, settings.concurrency, async (table) => {
            const counted = settings.countMode === 'estimate'
                ? { count: table.estRows, ms: 0, estimated: true }
                : await countTable(table);
            await reportProgress(token, 'check', ++done, tables.length);
            const etl = etlHealth?.byTable?.[table.name.toLowerCase()] || null;
            const freshnessAt = newestIso(etl?.lastSuccessAt, table.updateTime, sampleTimeByKey.get(table.key));
            const freshMs = parseTimeMs(freshnessAt);
            const staleDays = freshMs !== null && (counted.count || 0) > 0 ? Math.max(0, Math.floor((startedAt - freshMs) / DAY_MS)) : null;
            return {
                key: table.key, name: table.name, type: table.type, estRows: table.estRows,
                updateTime: table.updateTime, comment: table.comment, ...counted,
                ...(freshnessAt ? { freshnessAt } : {}),
                ...(staleDays !== null ? { staleDays } : {}),
                ...(etl ? { etl } : {}),
            };
        });
        const partitions = analyzePartitions(results, partitionRegistry);
        for (const r of results) {
            const p = partitions.byKey.get(r.key);
            if (p) r.partition = p;
        }
        const anomalies = detectAnomalies(results, previous, settings, { now: startedAt });
        const finishedAt = Date.now();
        const id = `run_${new Date(startedAt).toISOString().replace(/\D/g, '').slice(0, 14)}_${shortHash(token).slice(0, 4)}`;
        const staleThreshold = Number(settings.staleDays) || 0;
        const staleCount = staleThreshold > 0 ? results.filter((r) => (r.count || 0) > 0 && r.staleDays !== null && r.staleDays >= staleThreshold).length : 0;
        const fallbackCount = results.filter((r) => r.countFallback).length;
        const summary = {
            startedAt: iso(startedAt), finishedAt: iso(finishedAt), durationMs: finishedAt - startedAt, trigger, actor,
            tables: results.length, ok: results.filter((r) => r.count != null).length,
            errors: results.filter((r) => r.count == null).length, empty: results.filter((r) => r.count === 0).length,
            stale: staleCount, countFallbacks: fallbackCount,
            etl: etlHealth ? etlHealth.stats : null,
            partitionFamilies: partitions.families.length,
            totalRows: results.reduce((s, r) => s + (r.count || 0), 0), anomalies: anomalies.length,
            anomalyTypes: anomalies.reduce((acc, a) => ({ ...acc, [a.type]: (acc[a.type] || 0) + 1 }), {}),
            countMode: settings.countMode, baseline: previous?.id || null,
        };
        await putRecord(RUN_KIND, { id, sortKey: iso(startedAt), name: `巡检 ${iso(startedAt)}`, summary, payload: { results, anomalies, etlHealth, partitions: partitions.families }, updatedBy: actor || 'system' });
        await trimRecords(RUN_KIND, KEEP_RUNS);
        const run = { id, ...summary };
        let notified = 0;
        if (anomalies.length && settings.notify) notified = await notifyAnomalies(run, anomalies).catch(() => 0);
        const state = await getState();
        await saveState({ ...state, lastCheckAt: finishedAt, nextCheckAt: finishedAt + settings.intervalMinutes * 60_000, lastCheckError: '' });
        for (const fn of runListeners) await Promise.resolve(fn({ run, results, previous })).catch((e) => pushLog({ level: 'WARN', category: 'DATA_WATCH', message: `巡检后续处理失败：${e.message}` }));
        pushLog({ level: anomalies.length ? 'WARN' : 'INFO', category: 'DATA_WATCH', message: `数据巡检完成：${results.length} 张表，${anomalies.length} 处异常，通知 ${notified} 人`, detail: { id, durationMs: summary.durationMs } });
        return { ...run, anomaliesList: anomalies, notified };
    } catch (error) {
        const state = await getState();
        const settings = await getSettings().catch(() => DEFAULT_SETTINGS);
        // 失败后过 30 分钟再试，不必等满一个周期
        await saveState({ ...state, lastCheckError: String(error.message || error).slice(0, 300), lastCheckErrorAt: Date.now(), nextCheckAt: Date.now() + Math.min(30, settings.intervalMinutes) * 60_000 });
        throw error;
    } finally {
        await releaseLease(token);
    }
}

// ── 数据收集 ──
function clipCell(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return text.length > CELL_CHARS ? `${text.slice(0, CELL_CHARS)}…` : text;
}

function clipRows(rows) {
    const out = [];
    let bytes = 0;
    for (const row of rows) {
        const clean = Object.fromEntries(Object.entries(row || {}).map(([k, v]) => [k, clipCell(v)]));
        bytes += Buffer.byteLength(JSON.stringify(clean), 'utf8');
        if (out.length && bytes > SAMPLE_BYTES) return { rows: out, clipped: true };
        out.push(clean);
    }
    return { rows: out, clipped: false };
}

/** 一张表的字段结构（逐表查：表多了整库字段会超过单次取数上限） */
async function tableColumns(table) {
    try {
        const { rows } = await client.queryAll(`SELECT COLUMN_NAME AS c, COLUMN_TYPE AS ct, COLUMN_COMMENT AS cm, COLUMN_KEY AS k FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${client.businessSchemaExpr()} AND TABLE_NAME = ${client.quote(table.name)} ORDER BY ORDINAL_POSITION`, { maxRows: 2000 });
        return rows.map((row) => ({ name: String(pick(row, 'c') || ''), type: String(pick(row, 'ct') || ''), comment: String(pick(row, 'cm') || ''), key: String(pick(row, 'k') || '') })).filter((c) => c.name);
    } catch { return []; /* 字段结构拿不到时，有数据的表用样例行的键 */ }
}

/** 分区族（xxx_0 / xxx_1、xxx_01…）里有数据的兄弟表，用来解释“这张为空但同族有数据” */
function siblingsWithData(table, counts) {
    const m = /^(.*?)_(\d{1,2})$/.exec(table.name);
    if (!m) return [];
    const re = new RegExp(`^${m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_\\d{1,2}$`);
    return [...counts.entries()].filter(([key, n]) => n > 0 && key !== table.key && re.test(key)).map(([key]) => key);
}

/** 对比两次收集的字段结构，识别新增列、删除列、类型变更 */
export function diffSchema(prevCols, curCols) {
    if (!Array.isArray(prevCols) || !prevCols.length || !Array.isArray(curCols) || !curCols.length) return null;
    const prevMap = new Map(prevCols.map((c) => [String(c.name || '').toLowerCase(), c]));
    const curMap = new Map(curCols.map((c) => [String(c.name || '').toLowerCase(), c]));
    const added = [];
    const removed = [];
    const typeChanged = [];
    for (const [k, c] of curMap) {
        const p = prevMap.get(k);
        if (!p) { added.push(c.name); continue; }
        const pt = String(p.type || '').trim().toLowerCase();
        const ct = String(c.type || '').trim().toLowerCase();
        if (pt && ct && pt !== ct) typeChanged.push({ name: c.name, from: p.type, to: c.type });
    }
    for (const [k, p] of prevMap) {
        if (!curMap.has(k)) removed.push(p.name);
    }
    if (!added.length && !removed.length && !typeChanged.length) return null;
    return { added: added.slice(0, 50), removed: removed.slice(0, 50), typeChanged: typeChanged.slice(0, 50) };
}

/** 基于收集到的样例行与字段结构计算轻量数据质量画像（零额外 SQL） */
export function profileSampleQuality(columns, rows) {
    const cols = Array.isArray(columns) ? columns : [];
    const validComments = cols.filter((c) => {
        const cm = String(c.comment || '').trim();
        return cm && cm.toLowerCase() !== String(c.name || '').toLowerCase() && !/^别名\s*[:：]|^点击编辑$/.test(cm);
    }).length;
    const commentCoverage = cols.length ? Math.round((validComments / cols.length) * 1000) / 10 : 0;
    const out = { allNullCount: 0, allNullRatio: 0, allNullCols: [], sentinelCols: [], commentCoverage, timeCol: '', maxDataTime: '' };
    if (!Array.isArray(rows) || !rows.length || !cols.length) return out;

    const colNames = cols.map((c) => c.name);
    const allNullCols = [];
    const sentinelCols = [];
    for (const name of colNames) {
        let nonEmpty = 0;
        const sentinels = new Set();
        for (const r of rows) {
            const v = r?.[name];
            if (v === null || v === undefined) continue;
            const s = String(v).trim();
            if (!s) continue;
            nonEmpty += 1;
            if (SENTINEL_VALUES.has(s)) sentinels.add(s);
        }
        if (nonEmpty === 0) allNullCols.push(name);
        if (sentinels.size) sentinelCols.push({ col: name, values: [...sentinels].slice(0, 4) });
    }
    out.allNullCount = allNullCols.length;
    out.allNullRatio = Math.round((allNullCols.length / colNames.length) * 1000) / 10;
    out.allNullCols = allNullCols.slice(0, 30);
    out.sentinelCols = sentinelCols.slice(0, 15);

    const lowerMap = new Map(colNames.map((n) => [n.toLowerCase(), n]));
    const timeCol = TIME_COL_PRIORITY.map((t) => lowerMap.get(t)).find(Boolean) || '';
    if (timeCol) {
        out.timeCol = timeCol;
        out.maxDataTime = newestIso(...rows.map((r) => r?.[timeCol]));
    }
    return out;
}

/** 选择适合最新优先抽样的排序列：优先单列主键（走主键倒序索引 O(1)），其次小表的 _dh_update_time */
function pickLatestOrderCol(columns, approxCount) {
    if (!Array.isArray(columns) || !columns.length) return '';
    const pris = columns.filter((c) => String(c.key || '').toUpperCase() === 'PRI');
    if (pris.length === 1 && pris[0].name) return pris[0].name;
    if ((approxCount ?? 0) <= 200_000) {
        const dh = columns.find((c) => String(c.name || '').toLowerCase() === '_dh_update_time');
        if (dh) return dh.name;
    }
    return '';
}

async function sampleTable(table, rowsWanted, counts, { prevColumns = null, partitionInfo = null } = {}) {
    const base = { key: table.key, name: table.name, type: table.type, comment: table.comment, columns: await tableColumns(table) };
    const schemaDiff = diffSchema(prevColumns, base.columns);
    try {
        const ref = client.businessTableRef(table.name);
        const approxCount = counts.get(table.key) ?? table.estRows ?? null;
        const orderCol = table.type === 'view' ? '' : pickLatestOrderCol(base.columns, approxCount);
        let rows = null;
        let sampleOrder = 'default';
        let orderByCol = '';
        if (orderCol) {
            try {
                const ordered = await client.queryPage(`SELECT * FROM ${ref} ORDER BY ${client.ident(orderCol)} DESC LIMIT ${rowsWanted}`, { limit: rowsWanted });
                rows = ordered.rows || [];
                sampleOrder = 'latest';
                orderByCol = orderCol;
            } catch {
                rows = null;
            }
        }
        if (rows === null) {
            const plain = await client.queryPage(`SELECT * FROM ${ref} LIMIT ${rowsWanted}`, { limit: rowsWanted });
            rows = plain.rows || [];
        }
        if (rows.length) {
            const clipped = clipRows(rows);
            const finalCols = base.columns.length ? base.columns : Object.keys(rows[0]).map((name) => ({ name }));
            const quality = profileSampleQuality(finalCols, clipped.rows);
            return {
                ...base, status: 'ok', rows: clipped.rows, sampled: clipped.rows.length, clipped: clipped.clipped,
                count: counts.get(table.key) ?? table.estRows ?? null,
                columns: finalCols, sampleOrder, orderByCol, quality,
                ...(schemaDiff ? { schemaDiff } : {}),
                ...(partitionInfo ? { partition: partitionInfo } : {}),
            };
        }
        // 没取到行：再确认一次总数，区分“真的没有数据”和别的情况
        let count = counts.get(table.key);
        if (count === undefined || count === null) count = (await countTable(table)).count;
        const siblings = siblingsWithData(table, counts);
        let reason;
        let status = 'empty';
        if (count > 0) { status = 'inconsistent'; reason = `取样为空但计数为 ${count} 行，可能是数据正在写入或视图带了过滤`; }
        else if (table.type === 'view') reason = '视图能执行，但当前结果为空（引用的表没有符合条件的数据）';
        else if (siblings.length) reason = `表里确实没有数据；同族分区 ${siblings.slice(0, 3).join('、')} 有数据，这张可能是轮换备用表`;
        else if (!base.columns.length) reason = '表里确实没有数据，且读不到字段结构';
        else reason = '表里确实没有数据（查询正常，0 行）';
        const quality = profileSampleQuality(base.columns, []);
        return {
            ...base, status, rows: [], sampled: 0, count: count ?? 0, reason, quality,
            ...(schemaDiff ? { schemaDiff } : {}),
            ...(partitionInfo ? { partition: partitionInfo } : {}),
        };
    } catch (error) {
        const why = classifyError(error, table.type);
        return {
            ...base, status: 'error', rows: [], sampled: 0, count: null, errorKind: why.kind, reason: why.reason, error: String(error.message || error).slice(0, 500),
            ...(schemaDiff ? { schemaDiff } : {}),
        };
    }
}

export async function latestCollection() {
    const [head] = await listRecords(COLLECT_KIND, { limit: 1 });
    return head ? { id: head.id, ...head.summary } : null;
}

export async function listCollections() {
    return (await listRecords(COLLECT_KIND, { limit: KEEP_COLLECTIONS + 2 })).map((r) => ({ id: r.id, ...r.summary }));
}

/** 某次收集里一张表的样例；不传 collectId 用最近一次 */
export async function getSample(key, collectId = '') {
    const id = collectId || (await latestCollection())?.id;
    if (!id) return null;
    const rec = await getRecord(SAMPLE_KIND, `${id}:${shortHash(key)}`);
    return rec ? { collectId: id, ...rec.payload } : null;
}

/** 某次收集的所有表（导出用；不带正文时只给状态） */
export async function collectionTables(collectId, { withRows = false } = {}) {
    const recs = await listRecords(SAMPLE_KIND, { group: collectId, withPayload: withRows, limit: 5000, maxRows: 5000 });
    return recs.map((r) => (withRows ? r.payload : { key: r.name, ...r.summary })).sort((a, b) => String(a.key).localeCompare(String(b.key)));
}

export async function runCollect({ trigger = 'manual', actor = '', rows } = {}) {
    if (!hasBusinessDatasource()) throw client.dhError('DH_DISABLED', '还没有授权业务数据源，无法收集', { statusCode: 409 });
    const token = await acquireLease('collect');
    if (!token) throw client.dhError('DW_BUSY', '已有巡检或收集在进行，请稍后再试', { statusCode: 409 });
    const startedAt = Date.now();
    try {
        const settings = await getSettings();
        const rowsWanted = Math.round(clamp(rows, 1, 200, settings.collectRows));
        const tables = await inventory(settings);
        const [last, prevCol] = await Promise.all([
            latestRun({ withPayload: true }).catch(() => null),
            latestCollection().catch(() => null),
        ]);
        const prevSampleCols = new Map();
        if (prevCol?.id) {
            const prevSamples = await collectionTables(prevCol.id, { withRows: true }).catch(() => []);
            for (const s of prevSamples) if (s?.key && Array.isArray(s.columns)) prevSampleCols.set(s.key, s.columns);
        }
        const counts = new Map((last?.results || []).filter((r) => r.count != null).map((r) => [r.key, r.count]));
        const partByKey = new Map((last?.results || []).filter((r) => r.partition).map((r) => [r.key, r.partition]));
        const id = `col_${new Date(startedAt).toISOString().replace(/\D/g, '').slice(0, 14)}_${shortHash(token).slice(0, 4)}`;
        const stats = { ok: 0, empty: 0, error: 0, inconsistent: 0, schemaChanges: 0, clipped: 0 };
        const reasons = {};
        let done = 0;
        await mapLimit(tables, settings.concurrency, async (table) => {
            const sample = await sampleTable(table, rowsWanted, counts, {
                prevColumns: prevSampleCols.get(table.key) || null,
                partitionInfo: partByKey.get(table.key) || null,
            });
            stats[sample.status] = (stats[sample.status] || 0) + 1;
            if (sample.schemaDiff) stats.schemaChanges += 1;
            if (sample.clipped) stats.clipped += 1;
            if (sample.status !== 'ok') reasons[sample.errorKind || sample.status] = (reasons[sample.errorKind || sample.status] || 0) + 1;
            await putRecord(SAMPLE_KIND, {
                id: `${id}:${shortHash(table.key)}`, group: id, name: table.key, sortKey: table.key,
                summary: {
                    status: sample.status, sampled: sample.sampled, count: sample.count, columns: sample.columns.length,
                    reason: sample.reason || '', errorKind: sample.errorKind || '', type: table.type,
                    clipped: Boolean(sample.clipped), sampleOrder: sample.sampleOrder || 'default',
                    maxDataTime: sample.quality?.maxDataTime || '', timeCol: sample.quality?.timeCol || '',
                    allNullCount: sample.quality?.allNullCount || 0, allNullRatio: sample.quality?.allNullRatio || 0,
                    sentinelCount: sample.quality?.sentinelCols?.length || 0,
                    commentCoverage: sample.quality?.commentCoverage ?? 0,
                    schemaDiff: sample.schemaDiff || null,
                },
                payload: sample, updatedBy: actor || 'system',
            });
            await reportProgress(token, 'collect', ++done, tables.length);
        });
        const finishedAt = Date.now();
        const summary = { startedAt: iso(startedAt), finishedAt: iso(finishedAt), durationMs: finishedAt - startedAt, trigger, actor, rows: rowsWanted, tables: tables.length, ...stats, reasons };
        await putRecord(COLLECT_KIND, { id, sortKey: iso(startedAt), name: `收集 ${iso(startedAt)}`, summary, payload: null, updatedBy: actor || 'system' });
        // 只保留最近几批：旧批次的样例一起删
        const all = await listRecords(COLLECT_KIND, { limit: 100 });
        for (const old of all.slice(KEEP_COLLECTIONS)) {
            await deleteRows('biz_records', { whereSql: `\`kind\` = ${sqlVal(SAMPLE_KIND)} AND \`group_key\` = ${sqlVal(old.id)}`, memFilter: (r) => r.kind === SAMPLE_KIND && r.group_key === old.id });
            await deleteRows('biz_records', { whereSql: `\`kind\` = ${sqlVal(COLLECT_KIND)} AND \`id\` = ${sqlVal(old.id)}`, memFilter: (r) => r.kind === COLLECT_KIND && r.id === old.id });
        }
        const state = await getState();
        await saveState({ ...state, lastCollectAt: finishedAt, nextCollectAt: settings.collectIntervalMinutes ? finishedAt + settings.collectIntervalMinutes * 60_000 : null, lastCollectError: '' });
        pushLog({ level: 'INFO', category: 'DATA_WATCH', message: `数据收集完成：${tables.length} 张表，空表 ${stats.empty}，失败 ${stats.error}`, detail: { id } });
        return { id, ...summary };
    } catch (error) {
        const state = await getState();
        await saveState({ ...state, lastCollectError: String(error.message || error).slice(0, 300), lastCollectErrorAt: Date.now(), nextCollectAt: Date.now() + 60 * 60_000 });
        throw error;
    } finally {
        await releaseLease(token);
    }
}

/** 后台启动一个任务（页面「一键体检」用）：立即返回，进度看 runningJob() */
export function startInBackground(kind, actor) {
    const job = async () => {
        if (kind === 'check' || kind === 'all') await runCheck({ trigger: 'manual', actor });
        if (kind === 'collect' || kind === 'all') await runCollect({ trigger: 'manual', actor });
    };
    job().catch((error) => pushLog({ level: 'WARN', category: 'DATA_WATCH', message: `手动${kind === 'collect' ? '收集' : '巡检'}失败：${error.message}` }));
}

/** 跨多轮巡检的长期趋势识别：持续暴涨 / 活跃转停滞（静默断更） / 高频抖动（反复清空或大幅震荡） */
export function analyzeGrowthTrends(orderedRuns = []) {
    const fastGrowing = [];
    const silentFreeze = [];
    const flapping = [];
    if (!Array.isArray(orderedRuns) || orderedRuns.length < 3) return { runsAnalyzed: orderedRuns.length || 0, fastGrowing, silentFreeze, flapping };

    const series = new Map();
    for (const run of orderedRuns) {
        const at = run?.finishedAt || run?.summary?.finishedAt || '';
        for (const r of run?.results || []) {
            if (r.count == null) continue;
            if (!series.has(r.key)) series.set(r.key, []);
            series.get(r.key).push({ at, count: Number(r.count) });
        }
    }

    for (const [key, pts] of series) {
        if (pts.length < 3) continue;
        const deltas = [];
        for (let i = 1; i < pts.length; i += 1) deltas.push(pts[i].count - pts[i - 1].count);

        const first = pts[0].count;
        const last = pts[pts.length - 1].count;
        const totalDelta = last - first;

        // 1. 持续增长 / 容量膨胀：连续或绝大多数轮次净增，且净增量显著
        const incRuns = deltas.filter((d) => d > 0).length;
        const decRuns = deltas.filter((d) => d < 0).length;
        if (incRuns >= Math.max(2, Math.ceil(deltas.length * 0.7)) && decRuns === 0 && totalDelta >= 500) {
            const growthPct = first > 0 ? Math.round((totalDelta / first) * 1000) / 10 : null;
            if (growthPct === null || growthPct >= 15 || totalDelta >= 10_000) {
                fastGrowing.push({
                    key, first, last, totalDelta,
                    avgPerRun: Math.round(totalDelta / deltas.length),
                    growthPct, runs: pts.length,
                });
            }
        }

        // 2. 活跃表突然停滞（静默断更）：前面有过变化，但最近连续 >= 3 轮纹丝不动
        let tailZero = 0;
        for (let i = deltas.length - 1; i >= 0 && deltas[i] === 0; i -= 1) tailZero += 1;
        const hadPriorChange = deltas.slice(0, deltas.length - tailZero).some((d) => d !== 0);
        if (last > 0 && tailZero >= 2 && hadPriorChange) {
            const frozenSince = pts[pts.length - 1 - tailZero]?.at || '';
            silentFreeze.push({ key, count: last, frozenRuns: tailZero + 1, frozenSince });
        }

        // 3. 高频抖动（反复清空/有数，或正负大幅震荡 >= 2 次方向翻转）
        let flips = 0;
        let zeroHits = 0;
        let prevSign = 0;
        for (let i = 0; i < deltas.length; i += 1) {
            const d = deltas[i];
            const base = Math.max(1, pts[i].count);
            if (pts[i + 1].count === 0 && pts[i].count > 0) zeroHits += 1;
            const significant = Math.abs(d) >= 50 && Math.abs(d) / base >= 0.2;
            if (!significant) continue;
            const sign = d > 0 ? 1 : -1;
            if (prevSign && sign !== prevSign) flips += 1;
            prevSign = sign;
        }
        if (flips >= 2 || (zeroHits >= 1 && last > 0 && flips >= 1)) {
            flapping.push({ key, count: last, flips, zeroHits, runs: pts.length });
        }
    }

    return {
        runsAnalyzed: orderedRuns.length,
        fastGrowing: fastGrowing.sort((a, b) => b.totalDelta - a.totalDelta).slice(0, 30),
        silentFreeze: silentFreeze.sort((a, b) => b.frozenRuns - a.frozenRuns || b.count - a.count).slice(0, 30),
        flapping: flapping.sort((a, b) => b.flips - a.flips || b.zeroHits - a.zeroHits).slice(0, 30),
    };
}

/** 业务库长期健康洞察：ETL 同步状态、数据新鲜度、大表计数降级、轮换分区主备、跨轮行数趋势、结构漂移与质量画像 */
export async function longTermInsights({ maxRuns = 20, now = Date.now() } = {}) {
    const [settings, runHeads, collection] = await Promise.all([
        getSettings(),
        listRecords(RUN_KIND, { limit: Math.min(Number(maxRuns) || 20, KEEP_RUNS) }),
        latestCollection(),
    ]);
    const fullRuns = [];
    for (const head of runHeads) {
        const rec = await getRecord(RUN_KIND, head.id);
        if (rec?.payload) fullRuns.push({ id: rec.id, summary: rec.summary, ...rec.payload });
    }
    const latest = fullRuns[0] || null;
    const orderedRuns = [...fullRuns].reverse();
    const results = latest?.results || [];
    const staleThreshold = Number(settings.staleDays) || 3;

    const staleTables = results
        .filter((r) => (r.count || 0) > 0 && r.freshnessAt)
        .map((r) => {
            const ms = parseTimeMs(r.freshnessAt);
            const days = ms !== null ? Math.max(0, Math.floor((now - ms) / DAY_MS)) : 0;
            return { key: r.key, count: r.count, freshnessAt: r.freshnessAt, staleDays: days, etl: r.etl || null };
        })
        .filter((x) => x.staleDays >= staleThreshold)
        .sort((a, b) => b.staleDays - a.staleDays || b.count - a.count)
        .slice(0, 50);

    const countFallbacks = results
        .filter((r) => r.countFallback)
        .map((r) => ({ key: r.key, count: r.count, warning: r.countWarning || '精确计数超时，已回退估算行数' }));

    const sampleItems = collection?.id ? await collectionTables(collection.id).catch(() => []) : [];
    const schemaChanges = sampleItems
        .filter((s) => s.schemaDiff)
        .map((s) => ({ key: s.key, columns: s.columns, ...s.schemaDiff }));
    const highNullTables = sampleItems
        .filter((s) => s.status === 'ok' && s.columns >= 5 && (s.allNullRatio || 0) >= 50)
        .sort((a, b) => b.allNullRatio - a.allNullRatio)
        .slice(0, 30)
        .map((s) => ({ key: s.key, columns: s.columns, allNullCount: s.allNullCount, allNullRatio: s.allNullRatio }));
    const sentinelTables = sampleItems
        .filter((s) => s.status === 'ok' && (s.sentinelCount || 0) > 0)
        .sort((a, b) => b.sentinelCount - a.sentinelCount)
        .slice(0, 30)
        .map((s) => ({ key: s.key, sentinelCount: s.sentinelCount, sampled: s.sampled }));
    const clippedTables = sampleItems
        .filter((s) => s.clipped)
        .map((s) => ({ key: s.key, columns: s.columns, sampled: s.sampled }));

    const growthTrends = analyzeGrowthTrends(orderedRuns);
    const partitions = Array.isArray(latest?.partitions) ? latest.partitions : analyzePartitions(results).families;

    return {
        generatedAt: iso(now),
        staleThresholdDays: staleThreshold,
        lastRunId: latest?.id || null,
        lastCollectionId: collection?.id || null,
        etl: latest?.etlHealth || null,
        staleTables,
        countFallbacks,
        partitions,
        growthTrends,
        schemaChanges,
        quality: { highNullTables, sentinelTables, clippedTables },
    };
}

export async function status() {
    const [settings, state, job, run, collection] = await Promise.all([getSettings(), getState(), runningJob(), latestRun({ withPayload: true }), latestCollection()]);
    return {
        configured: hasBusinessDatasource(),
        schemas: schemasOf(settings),
        settings,
        state: {
            lastCheckAt: iso(state.lastCheckAt), nextCheckAt: settings.enabled ? iso(state.nextCheckAt) : null, lastCheckError: state.lastCheckError || '',
            lastCollectAt: iso(state.lastCollectAt), nextCollectAt: settings.enabled && settings.collectIntervalMinutes ? iso(state.nextCollectAt) : null, lastCollectError: state.lastCollectError || '',
            lastLinkAt: iso(state.lastLinkAt),
        },
        running: job,
        lastRun: run ? { ...run.summary, id: run.id, anomalyList: run.anomalies || [], etlHealth: run.etlHealth || null } : null,
        lastCollection: collection,
    };
}

// ── 调度：每分钟看一次是否到期（巡检、收集、派生表联动） ──
let timer = null;
let ticking = false;
const linkers = new Set();
/** 注册联动检查（派生表服务用）：每 linkIntervalMinutes 调一次 */
export function onLinkTick(fn) { linkers.add(fn); return () => linkers.delete(fn); }

export async function tick(now = Date.now()) {
    if (!hasBusinessDatasource()) return { skipped: 'no-datasource' };
    const settings = await getSettings();
    if (!settings.enabled) return { skipped: 'disabled' };
    let state = await getState();
    const done = {};
    if (!state.nextCheckAt) { state = { ...state, nextCheckAt: now + 2 * 60_000 }; await saveState(state); }
    if (state.nextCheckAt && now >= state.nextCheckAt && !(await runningJob())) {
        done.check = await runCheck({ trigger: 'schedule' }).then((r) => r.id).catch((e) => `失败：${e.message}`);
        state = await getState();
    }
    if (settings.collectIntervalMinutes) {
        if (!state.nextCollectAt) { state = { ...state, nextCollectAt: now + 10 * 60_000 }; await saveState(state); }
        if (now >= state.nextCollectAt && !(await runningJob())) {
            done.collect = await runCollect({ trigger: 'schedule' }).then((r) => r.id).catch((e) => `失败：${e.message}`);
            state = await getState();
        }
    }
    if (linkers.size && (!state.lastLinkAt || now - state.lastLinkAt >= settings.linkIntervalMinutes * 60_000)) {
        await saveState({ ...(await getState()), lastLinkAt: now });
        for (const fn of linkers) await Promise.resolve(fn({ settings })).catch((e) => pushLog({ level: 'WARN', category: 'DATA_WATCH', message: `派生表联动检查失败：${e.message}` }));
        done.link = true;
    }
    return done;
}

export function startDataWatch() {
    if (timer) return;
    const run = async () => {
        if (ticking) return;
        ticking = true;
        try { await tick(); } catch (error) { pushLog({ level: 'WARN', category: 'DATA_WATCH', message: `数据巡检调度出错：${error.message}` }); } finally { ticking = false; }
    };
    timer = setInterval(run, 60_000);
    timer.unref?.();
    setTimeout(run, 30_000).unref?.();
}

export function stopDataWatch() {
    if (timer) clearInterval(timer);
    timer = null;
}
