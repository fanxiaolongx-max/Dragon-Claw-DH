import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(ROOT, 'static/index.html'), 'utf8');
const homeShellJs = fs.readFileSync(path.join(ROOT, 'static/js/home/home-shell.js'), 'utf8');
const homeShellCss = fs.readFileSync(path.join(ROOT, 'static/css/home-shell.css'), 'utf8');

function extractThemeScript(html) {
    const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    const found = matches.find(m => m[1].includes("localStorage.getItem('tools_theme')"));
    assert.ok(found, 'Expected inline theme bootstrap script in static/index.html');
    return found[1];
}

function runInlineThemeScript(scriptSource, { storedTheme = null, osDark = false } = {}) {
    const attrs = new Map();
    const root = {
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: k => (attrs.has(k) ? attrs.get(k) : null)
    };
    const storage = new Map();
    if (storedTheme !== null) storage.set('tools_theme', storedTheme);
    const sandbox = {
        document: { documentElement: root },
        localStorage: {
            getItem: k => (storage.has(k) ? storage.get(k) : null),
            setItem: (k, v) => storage.set(k, String(v))
        },
        window: {
            matchMedia(query) {
                return { media: query, matches: /prefers-color-scheme:\s*dark/i.test(query) ? osDark : false };
            }
        }
    };
    vm.runInNewContext(scriptSource, sandbox);
    return {
        theme: root.getAttribute('data-theme'),
        mode: root.getAttribute('data-theme-mode')
    };
}

test('base edition static/index.html inline theme bootstrap supports light, dark, and system', () => {
    const script = extractThemeScript(indexHtml);
    assert.deepEqual(runInlineThemeScript(script, { storedTheme: null, osDark: true }), { theme: 'light', mode: 'light' });
    assert.deepEqual(runInlineThemeScript(script, { storedTheme: 'light', osDark: true }), { theme: 'light', mode: 'light' });
    assert.deepEqual(runInlineThemeScript(script, { storedTheme: 'dark', osDark: false }), { theme: 'dark', mode: 'dark' });
    assert.deepEqual(runInlineThemeScript(script, { storedTheme: 'system', osDark: false }), { theme: 'light', mode: 'system' });
    assert.deepEqual(runInlineThemeScript(script, { storedTheme: 'system', osDark: true }), { theme: 'dark', mode: 'system' });
});

test('base edition home-shell exposes light/dark/system picker, storage sync, and live OS theme updates', () => {
    assert.match(homeShellJs, /monitor:\s*'<rect/);
    assert.match(homeShellJs, /system:\s*'跟随系统'/);
    assert.match(homeShellJs, /system:\s*'System'/);
    assert.match(homeShellJs, /data-v2-theme="light"/);
    assert.match(homeShellJs, /data-v2-theme="dark"/);
    assert.match(homeShellJs, /data-v2-theme="system"/);
    assert.match(homeShellJs, /event\.key === 'tools_theme'/);
    assert.match(homeShellJs, /getThemePreference/);
    assert.match(homeShellCss, /\.v2-theme-picker\s*\{/);
    assert.match(homeShellCss, /\.v2-theme-opt\.is-active\s*\{/);

    const startIdx = homeShellJs.indexOf('// ── 主题（支持浅色 / 深色 / 跟随系统自动切换） ──');
    const endIdx = homeShellJs.indexOf('function init()', startIdx);
    assert.ok(startIdx > 0 && endIdx > startIdx);
    const themeBlock = homeShellJs.slice(startIdx, endIdx);

    const attrs = new Map();
    const root = {
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: k => (attrs.has(k) ? attrs.get(k) : null)
    };
    const storage = new Map();
    let mediaMatches = true;
    const mediaListeners = [];

    const sandbox = {
        root,
        openPop: null,
        userPop: {},
        renderUserMenu: () => {},
        localStorage: {
            getItem: k => (storage.has(k) ? storage.get(k) : null),
            setItem: (k, v) => storage.set(k, String(v))
        },
        window: {
            matchMedia() {
                return {
                    get matches() { return mediaMatches; },
                    addEventListener(type, fn) {
                        if (type === 'change') mediaListeners.push(fn);
                    }
                };
            }
        }
    };

    const api = vm.runInNewContext(
        `${themeBlock}\n;({ setTheme, getThemePreference });`,
        sandbox
    );

    api.setTheme('system');
    assert.equal(storage.get('tools_theme'), 'system');
    assert.equal(root.getAttribute('data-theme'), 'dark');
    assert.equal(root.getAttribute('data-theme-mode'), 'system');

    mediaMatches = false;
    mediaListeners[0]({ matches: false });
    assert.equal(root.getAttribute('data-theme'), 'light');

    api.setTheme('dark');
    assert.equal(root.getAttribute('data-theme'), 'dark');
    mediaListeners[0]({ matches: false });
    assert.equal(root.getAttribute('data-theme'), 'dark');
});
