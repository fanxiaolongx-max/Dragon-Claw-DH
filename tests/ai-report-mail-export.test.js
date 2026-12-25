// AI 月报：Outlook 邮件颜色转换、单格出错不影响整份、大表导入不再用展开参数。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const STATIC = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'static');
const read = (rel) => fs.readFileSync(path.join(STATIC, rel), 'utf8');

test('mail colours are flattened to hex that Outlook understands', () => {
    const window = {};
    vm.runInNewContext(read('js/shared/report-msg-export.js'), { window, document: {}, Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 } });
    const { emailColor } = window.ReportMsgExport;
    assert.equal(emailColor('rgb(31, 94, 149)'), '#1f5e95');
    assert.equal(emailColor('rgba(0, 0, 0, 0)'), '');
    assert.equal(emailColor('rgba(0, 0, 0, 0.5)'), '#808080');
    assert.equal(emailColor('color(srgb 0 0 1 / 0.5)'), '#8080ff');
});

test('pages load the shared helpers before the scripts that need them', () => {
    const monthly = read('monthly.html');
    assert.ok(monthly.indexOf('js/shared/report-msg-export.js') > 0);
    assert.ok(monthly.indexOf('js/shared/report-msg-export.js') < monthly.indexOf('js/ai-report/export.js'));
    const sla = read('sla.html');
    assert.ok(sla.indexOf('js/sla/import-progress.js') > 0);
    assert.ok(sla.indexOf('js/sla/import-progress.js') < sla.indexOf('js/sla/upload.js'));
});

test('large imports never spread whole tables into push()', () => {
    for (const file of ['js/sla/upload.js', 'js/sla/metrics.js']) assert.doesNotMatch(read(file), /\.push\(\.\.\.\w*[rR]ows\w*\)/, file);
});
