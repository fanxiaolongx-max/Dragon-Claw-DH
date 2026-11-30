import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function readVersion() {
    if (process.env.APP_VERSION) return String(process.env.APP_VERSION).trim();
    try {
        return fs.readFileSync(path.join(ROOT, 'dragon-claw-dh.version'), 'utf8').trim() || '1.0.0';
    } catch {
        return '1.0.0';
    }
}

const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const bool = (v, d) => (v === undefined || v === '' ? d : !['false', '0', 'no'].includes(String(v).toLowerCase()));

export const ROOT_DIR = ROOT;
export const STATIC_DIR = path.join(ROOT, 'static');
export const TEMPLATES_DIR = path.join(ROOT, 'src', 'templates');

export const config = {
    appName: process.env.APP_NAME || 'Dragon Claw Digital Human',
    appVersion: readVersion(),
    debug: bool(process.env.DEBUG, false),
    nodeEnv: process.env.NODE_ENV || 'production',

    // 智能体单轮步数预算（见 src/agent/step-budget.js）：基础步数、硬上限、单轮输入 token 预算；0 = 用默认值 / 不限。
    // 用 getter 读取，便于运维改环境变量后立即生效，也便于测试
    get agentMaxSteps() { return num(process.env.DH_AGENT_MAX_STEPS, 0); },
    get agentMaxStepsHard() { return num(process.env.DH_AGENT_MAX_STEPS_HARD, 0); },
    get agentTurnTokenBudget() { return num(process.env.DH_AGENT_TURN_TOKEN_BUDGET, 0); },

    port: num(process.env.PORT, 8000),
    host: process.env.HOST || '0.0.0.0',

    maxPageSize: num(process.env.MAX_PAGE_SIZE, 1000),
    // 旧快照明细转成去重存储的启动延迟（毫秒）
    snapshotRowsCompactDelayMs: num(process.env.SNAPSHOT_ROWS_COMPACT_DELAY_MS, 90_000),
    defaultPageSize: num(process.env.DEFAULT_PAGE_SIZE, 50),

    baseUrl: String(process.env.BASE_URL || '').trim(),
    baseQueryUrl: String(process.env.BASE_QUERY_URL || '').trim(),
    baseExecuteUrl: String(process.env.BASE_EXECUTE_URL || '').trim(),
    baseDatasourcesUrl: String(process.env.BASE_DATASOURCES_URL || '').trim(),
    baseFindTableUrl: String(process.env.BASE_FIND_TABLE_URL || '').trim(),
    baseRepOfficesUrl: String(process.env.BASE_REP_OFFICES_URL || '').trim(),
    baseAppMenusUrl: String(process.env.BASE_APP_MENUS_URL || '').trim(),
    baseCacheQueryUrl: String(process.env.BASE_CACHE_QUERY_URL || '').trim(),
    baseCacheExecuteUrl: String(process.env.BASE_CACHE_EXECUTE_URL || '').trim(),
    baseNotifyUrl: String(process.env.BASE_NOTIFY_URL || '').trim(),

    appDatasourceId: num(process.env.APP_DATASOURCE_ID, 0),
    appDatasourceName: String(process.env.APP_DATASOURCE_NAME || '').trim(),
    appSchema: String(process.env.APP_SCHEMA || '').trim(),
    appUuid: String(process.env.APP_UUID || '').trim(),
    appLevel: String(process.env.APP_LEVEL || 'BUSINESS').trim(),
    appRegion: String(process.env.APP_REGION || '').trim(),
    appCacheDatasourceId: num(process.env.APP_CACHE_DATASOURCE_ID, 0),
    appCacheDatasourceName: String(process.env.APP_CACHE_DATASOURCE_NAME || '').trim(),
    businessDatasourceId: num(process.env.BUSINESS_DATASOURCE_ID, 0),
    businessDatasourceName: String(process.env.BUSINESS_DATASOURCE_NAME || '').trim(),
    // 业务数据源里的库名（NetCare 数据探查按它读表目录）；平台没有单独注入时按约定取 netcare
    businessSchema: String(process.env.BUSINESS_SCHEMA || 'netcare').trim(),
    // 没有显式注入 BUSINESS_SCHEMA 时，业务表一律按数据源的当前库（DATABASE()）查，表名不带库名前缀
    businessSchemaExplicit: Boolean(String(process.env.BUSINESS_SCHEMA || '').trim()),
    systemDatasourceId: num(process.env.SYSTEM_DATASOURCE_ID, 0),
    systemDatasourceName: String(process.env.SYSTEM_DATASOURCE_NAME || '').trim(),

    httpTimeoutMs: num(process.env.HTTP_TIMEOUT_MS, num(process.env.HTTP_TIMEOUT, 15) * 1000),
    httpVerifySsl: bool(process.env.HTTP_VERIFY_SSL, false),
    // 内存模式只在显式声明时启用（scripts/dev.js 会设置）。基座未注入地址时不静默降级：数据接口直接报错。
    localDevMemory: bool(process.env.LOCAL_DEV_MEMORY, false),

    // 管理员：工号白名单（逗号分隔）。未配置时由首位已识别用户自动成为管理员，之后在界面里维护。
    adminUsers: String(process.env.DH_ADMIN_USERS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    openAdmin: bool(process.env.DH_OPEN_ADMIN, false),
    // 开发者免登录的固定令牌（可选；也可由管理员在调试面板生成）。打开 /dev-login?token=… 得到 8 小时管理员会话
    devToken: String(process.env.DH_DEV_TOKEN || '').trim(),
    // 服务端核验前端身份头 x-dh-user 用的底座接口（如 https://<门户域名>/digital-human/api/dh/user/current）；也可在调试面板配置
    userVerifyUrl: String(process.env.DH_USER_VERIFY_URL || '').trim(),
    // 落库密钥的加密口令；未配置时退化为按应用 UUID 派生（仅防明文暴露，见 README 安全说明）
    secretKey: String(process.env.DH_SECRET_KEY || '').trim(),

    // 大字段分片阈值（字符数）：超过即切片存入 dh_chunks
    chunkChars: Math.max(8192, num(process.env.DH_CHUNK_CHARS, 131072)),
    logLevel: String(process.env.LOG_LEVEL || '').trim(),

    // 模型默认配置：平台用环境变量注入时无需在界面里再填
    aiApiBaseUrl: String(process.env.AI_API_BASE_URL || '').trim(),
    aiModel: String(process.env.AI_MODEL || '').trim(),
    aiApiKey: String(process.env.AI_API_KEY || '').trim(),
    agentCompactRatio: Math.min(0.85, Math.max(0.5, num(process.env.TOOLS_AGENT_COMPACT_RATIO, 0.8))),
};

function deriveFromQuery(suffix) {
    if (!config.baseQueryUrl) return '';
    return config.baseQueryUrl.replace(/\/query\/?$/, suffix);
}

export const endpoints = {
    query: config.baseQueryUrl,
    execute: config.baseExecuteUrl || deriveFromQuery('/execute'),
    datasources: config.baseDatasourcesUrl || (config.baseQueryUrl ? `${config.baseQueryUrl}/datasources` : ''),
    findTable: config.baseFindTableUrl || deriveFromQuery('/query/find-table-datasource'),
    repOffices: config.baseRepOfficesUrl || deriveFromQuery('/common/rep-offices'),
    appMenus: config.baseAppMenusUrl || deriveFromQuery('/app/menus'),
    cacheQuery: config.baseCacheQueryUrl || deriveFromQuery('/cache/query'),
    cacheExecute: config.baseCacheExecuteUrl || deriveFromQuery('/cache/execute'),
    notify: config.baseNotifyUrl || deriveFromQuery('/notify/send'),
};
