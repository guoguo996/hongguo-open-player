'use strict';
const fs = require('node:fs');
const path = require('node:path');

// 临时目录清理工具。
// Windows 上 fs.rmSync(dir, { recursive: true }) 会触发进程访问违规崩溃，
// 这里改为手动逐层删文件再 rmdir（与 DownloadService.removeSeriesDir 同一策略）。
function removeDir(dir) {
    if (!dir) return;
    let names;
    try { names = fs.readdirSync(dir); } catch (_) { return; }
    for (const name of names) {
        const target = path.join(dir, name);
        let stat;
        try { stat = fs.lstatSync(target); } catch (_) { continue; }
        if (stat.isDirectory()) removeDir(target);
        else { try { fs.unlinkSync(target); } catch (_) { /* 被占用则跳过 */ } }
    }
    try { fs.rmdirSync(dir); } catch (_) { /* 仍被占用则保留，无碍 */ }
}

// node --test 为每个测试文件启动独立子进程，因此进程退出时清理即等价于
// "本文件跑完清理干净"，无需在每个测试里写 t.after。
const created = [];
process.on('exit', () => {
    while (created.length) removeDir(created.pop());
});

// 创建临时目录并登记退出清理，替代裸 fs.mkdtempSync（避免 Temp 目录无限堆积）
function tmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), prefix));
    created.push(dir);
    return dir;
}

module.exports = { tmpDir, removeDir };
