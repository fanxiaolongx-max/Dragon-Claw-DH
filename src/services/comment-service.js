// 共享对话评论（基座版）：成员对某条消息整体评论，或选中消息里的一段文字评论，所有成员可见。
// 基座版大家在同一段对话里，但评论仍按「消息指纹」挂载，与主线版接口和前端 shared-conversations.js 完全一致：
//   指纹 = 角色 + 正文（去掉文件链接目标、绝对路径和空白）的 FNV-1a 哈希；同一对话里相同指纹按出现顺序编号 → `<指纹>.<序号>`。
// 主线版 backend/models/shared-comments.js 与前端用同一算法，改动时三处一起改。
// 评论存在 biz_records（kind = share_comment，group = 共享号），不新建表。
import crypto from 'node:crypto';
import { BusinessError } from '../core/errors.js';
import { listRecords, getRecord, putRecord, deleteRecord } from './record-store.js';
import { listMessages } from './ai-service.js';
import { sessionAccess, sameUser, displayNameOf, notifyComments } from './share-service.js';

const KIND = 'share_comment';
const MAX_BODY = 2000;
const MAX_QUOTE = 1000;
const MAX_CONTEXT = 64;
const MAX_PER_SHARE = 2000;
const ANCHOR_RE = /^[um][0-9a-z]{1,8}\.\d{1,6}$/;
const fail = (message, code = 400) => { throw new BusinessError(message, code); };

export function normalizeForAnchor(text) {
    return String(text || '')
        .replace(/\]\(<[^>]*>\)/g, ']').replace(/\]\([^)]*\)/g, ']')
        .replace(/(?:[A-Za-z]:\\|\/)[^\s)>\]"'`]+/g, '')
        .replace(/\s+/g, '')
        .slice(0, 4000);
}
function fnv(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(36);
}
export function fingerprint(role, text) { return `${role === 'user' ? 'u' : 'm'}${fnv(normalizeForAnchor(text))}`; }
export function anchorsFor(messages) {
    const seen = new Map();
    return messages.map((message) => {
        const fp = fingerprint(message.role, message.content);
        const n = (seen.get(fp) || 0) + 1;
        seen.set(fp, n);
        return { id: String(message.id), anchor: `${fp}.${n}` };
    });
}

const cleanText = (value, max) => String(value || '').replace(/\r\n?/g, '\n').slice(0, max);

async function accessOf(user, sessionId) {
    const access = await sessionAccess(sessionId, user);
    if (!access?.share || access.share.status !== 'active') fail('这个对话没有进行中的共享', 404);
    return access;
}
async function rowsOf(shareId) {
    const rows = await listRecords(KIND, { group: shareId, withPayload: true, limit: MAX_PER_SHARE, maxRows: MAX_PER_SHARE });
    return rows.map((row) => row.payload).filter(Boolean).sort((a, b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id)));
}
function publicComment(item, me, isOwner) {
    return {
        id: item.id, anchor: item.anchor, quote: item.quote || '', prefix: item.prefix || '', suffix: item.suffix || '', start: Number.isFinite(item.start) ? item.start : -1,
        author: item.author, name: item.name || item.author, body: item.body, createdAt: item.createdAt,
        mine: sameUser(item.author, me), canDelete: sameUser(item.author, me) || isOwner,
    };
}

/** GET：本对话的全部评论 + 消息 id → 锚点 */
export async function listComments({ user, sessionId }) {
    const access = await accessOf(user, sessionId);
    const isOwner = sameUser(access.share.owner, user);
    const items = await rowsOf(access.share.id);
    const names = new Map();
    for (const item of items) if (!names.has(item.author)) names.set(item.author, await displayNameOf(item.author).catch(() => item.name));
    const messages = await listMessages(access.share.sessionId);
    return {
        comments: items.map((item) => publicComment({ ...item, name: names.get(item.author) || item.name }, user, isOwner)),
        anchors: anchorsFor(messages),
        me: user,
    };
}

export async function addComment({ user, sessionId, anchor, quote, prefix, suffix, start, body }) {
    const access = await accessOf(user, sessionId);
    const text = cleanText(body, MAX_BODY).trim();
    if (!text) fail('评论内容不能为空');
    if (!ANCHOR_RE.test(String(anchor || ''))) fail('找不到要评论的消息，请刷新后重试');
    const existing = await rowsOf(access.share.id);
    if (existing.length >= MAX_PER_SHARE) fail('这个对话的评论已经太多了', 409);
    const now = Date.now();
    const item = {
        id: `cmt_${crypto.randomBytes(9).toString('base64url')}`, shareId: access.share.id, anchor: String(anchor),
        quote: cleanText(quote, MAX_QUOTE), prefix: cleanText(prefix, MAX_CONTEXT), suffix: cleanText(suffix, MAX_CONTEXT),
        start: Number.isFinite(Number(start)) ? Math.max(-1, Math.floor(Number(start))) : -1,
        author: user, name: await displayNameOf(user).catch(() => user), body: text, createdAt: now,
    };
    await putRecord(KIND, { id: item.id, group: access.share.id, name: item.name, sortKey: String(now).padStart(15, '0'), payload: item, updatedBy: user, createdAt: now });
    notifyComments(access.share.sessionId);
    return publicComment(item, user, sameUser(access.share.owner, user));
}

export async function removeComment({ user, sessionId, id }) {
    const access = await accessOf(user, sessionId);
    const rec = await getRecord(KIND, String(id || ''));
    const item = rec?.payload;
    if (!item || item.shareId !== access.share.id) fail('评论不存在或已删除', 404);
    if (!sameUser(item.author, user) && !sameUser(access.share.owner, user)) fail('只能删除自己的评论', 403);
    await deleteRecord(KIND, item.id);
    notifyComments(access.share.sessionId);
    return { ok: true };
}
