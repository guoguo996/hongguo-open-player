'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
// 设备/偏好持久化目录隔离：必须在 require storeService/downloadService 之前设置
process.env.HONGGUO_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-download-test-'));
const { DownloadService, sanitizeName } = require('../../src/server/services/downloadService');

test('enqueue writes decrypted buffers to padded filenames sequentially', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-dl-out-'));
    const calls = [];
    const service = new DownloadService({
        getBuffer: async (vid, quality) => {
            calls.push({ vid, quality });
            return Buffer.from(`mp4-${vid}`);
        },
    });
    const snap = service.enqueue({
        seriesId: '77001',
        seriesTitle: '测试剧:第一季/第二季',
        quality: '720p',
        dir,
        episodes: [
            { vid: '1000000000000000001', vid_index: 1, title: '开场' },
            { vid: '1000000000000000002', vid_index: 12, title: '第12集' },
        ],
    });
    assert.equal(snap.episodes.length, 2);
    assert.equal(sanitizeName('测试剧:第一季/第二季', 'x'), '测试剧 第一季 第二季');
    await service.chain;
    // 落盘目录为 所选目录/剧名/ 子文件夹
    const outDir = path.join(dir, '测试剧 第一季 第二季');
    const files = fs.readdirSync(outDir).sort();
    assert.deepEqual(files, ['0001_开场.mp4', '0012_第12集.mp4']);
    assert.equal(fs.readFileSync(path.join(outDir, '0001_开场.mp4'), 'utf8'), 'mp4-1000000000000000001');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].quality, '720p');
    const status = service.status().jobs[0];
    assert.equal(status.episodes.every(ep => ep.status === 'done'), true);
    assert.equal(status.running, false);
});

test('enqueue skips existing files and rejects invalid payloads', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-dl-out-'));
    fs.mkdirSync(path.join(dir, '剧'), { recursive: true });
    fs.writeFileSync(path.join(dir, '剧', '0001_已存在.mp4'), 'old');
    // 旧版布局（无剧名子文件夹）遗留文件应被收养而非重新下载
    fs.writeFileSync(path.join(dir, '0002_旧版.mp4'), 'legacy');
    let calls = 0;
    const service = new DownloadService({
        getBuffer: async () => { calls += 1; return Buffer.from('new'); },
        skipPersist: true,
    });
    service.enqueue({
        seriesId: '77002', seriesTitle: '剧', dir,
        episodes: [
            { vid: '1000000000000000003', vid_index: 1, title: '已存在' },
            { vid: '1000000000000000004', vid_index: 2, title: '旧版' },
        ],
    });
    await service.chain;
    assert.equal(calls, 0, 'existing/legacy files must not be re-fetched');
    assert.equal(fs.readFileSync(path.join(dir, '剧', '0001_已存在.mp4'), 'utf8'), 'old');
    assert.equal(fs.readFileSync(path.join(dir, '剧', '0002_旧版.mp4'), 'utf8'), 'legacy', '旧版文件应被移入剧名子文件夹');
    assert.equal(fs.existsSync(path.join(dir, '0002_旧版.mp4')), false, '旧版文件应被移走');
    assert.equal(service.status().jobs[0].episodes[0].status, 'done');

    assert.throws(() => service.enqueue({ seriesId: 'bad!', episodes: [{ vid: '1000000000000000003', vid_index: 1 }] }), /剧集编号/);
    assert.throws(() => service.enqueue({ seriesId: '77003', episodes: [] }), /下载列表/);
    assert.throws(() => service.enqueue({ seriesId: '77003', dir: 'relative/path', episodes: [{ vid: '1000000000000000003', vid_index: 1 }] }), /绝对路径/);
});

test('cancel marks remaining episodes as canceled and stops fetching', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-dl-out-'));
    let releaseSecond;
    const gate = new Promise(resolve => { releaseSecond = resolve; });
    const service = new DownloadService({
        getBuffer: async (vid) => {
            if (vid === '1000000000000000011') return Buffer.from('first');
            await gate;
            return Buffer.from('second');
        },
        skipPersist: true,
    });
    service.enqueue({
        seriesId: '77004', seriesTitle: '剧', dir,
        episodes: [
            { vid: '1000000000000000011', vid_index: 1, title: '一' },
            { vid: '1000000000000000012', vid_index: 2, title: '二' },
            { vid: '1000000000000000013', vid_index: 3, title: '三' },
        ],
    });
    await new Promise(resolve => {
        const timer = setInterval(() => {
            const job = service.status().jobs.find(item => item.series_id === '77004');
            if (job?.current_index === 2) { clearInterval(timer); resolve(); }
        }, 10);
    });
    service.cancel('77004');
    releaseSecond();
    await service.chain;
    const eps = service.status().jobs[0].episodes;
    assert.equal(eps[0].status, 'done');
    assert.equal(eps[1].status, 'canceled');
    assert.equal(eps[2].status, 'canceled');
    assert.equal(fs.readdirSync(dir).length, 1);
});

test('cancel aborts the in-flight request and keeps the task when downloaded files exist', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-dl-out-'));
    let started;
    const didStart = new Promise(resolve => { started = resolve; });
    let capturedSignal;
    const service = new DownloadService({
        getBuffer: (vid, _quality, options) => {
            if (vid === '1000000000000000051') return Promise.resolve(Buffer.from('first'));
            capturedSignal = options.signal;
            started();
            return new Promise((_resolve, reject) => {
                options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
            });
        },
        skipPersist: true,
    });
    service.enqueue({
        seriesId: '77008', seriesTitle: '剧', dir,
        episodes: [
            { vid: '1000000000000000051', vid_index: 1, title: '一' },
            { vid: '1000000000000000052', vid_index: 2, title: '二' },
        ],
    });
    await didStart;
    assert.equal(service.cancel('77008'), true);
    const immediate = service.status().jobs.find(item => item.series_id === '77008');
    assert.equal(immediate.canceled, true);
    assert.equal(immediate.running, false, '取消后状态快照应立即表现为已停止');
    assert.equal(immediate.episodes[0].status, 'done');
    assert.equal(immediate.episodes[1].status, 'canceled');
    await service.chain;
    assert.equal(capturedSignal.aborted, true);
    const job = service.status().jobs.find(item => item.series_id === '77008');
    assert.equal(job.canceled, true);
    assert.equal(job.running, false);
    assert.equal(job.episodes[0].status, 'done');
    assert.equal(job.episodes[1].status, 'canceled');
    const restored = new DownloadService({ getBuffer: async () => Buffer.from('unused'), skipPersist: false });
    const restoredJob = restored.status().jobs.find(item => item.series_id === '77008');
    assert.equal(restoredJob.canceled, true);
    assert.equal(restoredJob.episodes[0].status, 'done');
    assert.equal(restoredJob.episodes[1].status, 'canceled', '已取消任务重启后不能恢复为待下载');
});

test('cancel removes the task when no episode was downloaded', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-dl-out-'));
    let started;
    const didStart = new Promise(resolve => { started = resolve; });
    const service = new DownloadService({
        getBuffer: (_vid, _quality, options) => {
            started();
            return new Promise((_resolve, reject) => {
                options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
            });
        },
        skipPersist: true,
    });
    service.enqueue({
        seriesId: '77010', seriesTitle: '空任务', dir,
        episodes: [{ vid: '1000000000000000071', vid_index: 1, title: '一' }],
    });
    await didStart;
    assert.equal(service.cancel('77010'), true);
    await service.chain;
    assert.equal(service.status().jobs.find(job => job.series_id === '77010'), undefined);
    assert.equal(fs.existsSync(path.join(dir, '空任务')), false);
});

test('restore removes legacy canceled empty job cards', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-dl-out-'));
    const jobsFile = path.join(process.env.HONGGUO_DATA_DIR, 'download-jobs.json');
    fs.writeFileSync(jobsFile, JSON.stringify({ jobs: [{
        series_id: '77011', series_title: '旧空任务', quality: 'auto', small_format: false,
        dir: path.join(dir, '旧空任务'), canceled: true,
        rows: [{ vid: '1000000000000000081', vid_index: 1, title: '一' }],
        episodes: [{ vid_index: 1, status: 'canceled', file: '' }],
    }] }));
    const service = new DownloadService({ getBuffer: async () => Buffer.from('unused'), skipPersist: false });
    assert.equal(service.status().jobs.find(job => job.series_id === '77011'), undefined);
    const saved = JSON.parse(fs.readFileSync(jobsFile, 'utf8'));
    assert.equal(saved.jobs.find(job => job.series_id === '77011'), undefined);
});

test('pause stops after current episode; resume continues remaining ones', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-dl-out-'));
    const gates = new Map();
    const service = new DownloadService({
        getBuffer: async (vid) => {
            if (gates.has(vid)) await gates.get(vid);
            return Buffer.from(`mp4-${vid}`);
        },
        skipPersist: true,
    });
    const episodes = [
        { vid: '1000000000000000021', vid_index: 1, title: '一' },
        { vid: '1000000000000000022', vid_index: 2, title: '二' },
        { vid: '1000000000000000023', vid_index: 3, title: '三' },
    ];
    service.enqueue({ seriesId: '77005', seriesTitle: '剧', dir, episodes });
    // 第 2 集进入下载后请求暂停（第 2 集被 gate 挂起）
    gates.set('1000000000000000022', new Promise(resolve => { gates.release = resolve; }));
    await new Promise(resolve => {
        const timer = setInterval(() => {
            const job = service.status().jobs.find(item => item.series_id === '77005');
            if (job?.current_index === 2) { clearInterval(timer); resolve(); }
        }, 10);
    });
    assert.equal(service.pause('77005'), true);
    const pausedSnapshot = service.status().jobs.find(item => item.series_id === '77005');
    assert.equal(pausedSnapshot.paused, true);
    assert.equal(pausedSnapshot.running, true, '暂停请求后当前集仍在处理，界面应显示暂停中');
    gates.release();
    await service.chain;
    let eps = service.status().jobs[0].episodes;
    assert.equal(eps[0].status, 'done');
    assert.equal(eps[1].status, 'done', '暂停前已解密的第 2 集应先落盘');
    assert.equal(eps[2].status, 'pending');
    assert.equal(service.status().jobs[0].paused, true);
    assert.equal(fs.readdirSync(path.join(dir, '剧')).length, 2);

    assert.equal(service.resume('77005'), true);
    await service.chain;
    eps = service.status().jobs[0].episodes;
    assert.equal(eps[2].status, 'done');
    assert.equal(fs.readdirSync(path.join(dir, '剧')).length, 3);
    assert.equal(service.status().jobs[0].paused, false);
});

test('deleteEpisodes supports selective and delete-all with missing accounting', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-dl-out-'));
    const service = new DownloadService({
        getBuffer: async (vid) => Buffer.from(`mp4-${vid}`),
        skipPersist: true,
    });
    service.enqueue({
        seriesId: '77006', seriesTitle: '剧', dir,
        episodes: [
            { vid: '1000000000000000031', vid_index: 1, title: '一' },
            { vid: '1000000000000000032', vid_index: 2, title: '二' },
            { vid: '1000000000000000033', vid_index: 3, title: '三' },
        ],
    });
    await service.chain;
    const outDir = path.join(dir, '剧');
    // 选择删除：只删第 2 集，集状态标记为 canceled（不会被运行中的任务重新下载）
    let result = service.deleteEpisodes('77006', [2]);
    assert.equal(result.removed, 1);
    assert.equal(fs.existsSync(path.join(outDir, '0002_二.mp4')), false);
    assert.equal(fs.existsSync(path.join(outDir, '0001_一.mp4')), true);
    let eps = service.status().jobs.find(job => job.series_id === '77006').episodes;
    assert.equal(eps.find(ep => ep.vid_index === 2).status, 'canceled');
    assert.equal(eps.find(ep => ep.vid_index === 1).status, 'done');
    // 记录残留但文件已不存在：计入 missing 不报错（指向不存在路径）
    service.jobs.get('77006').episodes.get(3).status = 'done';
    service.jobs.get('77006').episodes.get(3).file = path.join(outDir, 'gone.mp4');
    result = service.deleteEpisodes('77006', [3]);
    assert.equal(result.removed, 0);
    assert.equal(result.missing, 1);
    // 全部删除：删掉剩余 1 集；无保留内容时任务记录一并移除（列表不再展示空卡片）
    result = service.deleteEpisodes('77006');
    assert.equal(result.removed, 1);
    assert.equal(fs.existsSync(outDir), false, '空剧集目录应被清理');
    assert.equal(service.status().jobs.find(job => job.series_id === '77006'), undefined);
});

test('selective delete removes the task after the last downloaded file even when failures remain', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-dl-out-'));
    const service = new DownloadService({
        getBuffer: async vid => {
            if (vid === '1000000000000000062') throw new Error('模拟下载失败');
            return Buffer.from('mp4');
        },
        skipPersist: true,
    });
    service.enqueue({
        seriesId: '77009', seriesTitle: '剧', dir,
        episodes: [
            { vid: '1000000000000000061', vid_index: 1, title: '一' },
            { vid: '1000000000000000062', vid_index: 2, title: '二' },
        ],
    });
    await service.chain;
    assert.equal(service.status().jobs[0].episodes[0].status, 'done');
    assert.equal(service.status().jobs[0].episodes[1].status, 'failed');
    const result = service.deleteEpisodes('77009', [1]);
    assert.equal(result.removed, 1);
    assert.equal(service.status().jobs.find(job => job.series_id === '77009'), undefined);
    assert.equal(fs.existsSync(path.join(dir, '剧')), false);
});

test('delete-all removes paused job record even with nothing downloaded', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-dl-out-'));
    const service = new DownloadService({
        getBuffer: async (vid) => Buffer.from(`mp4-${vid}`),
        skipPersist: true,
    });
    service.enqueue({
        seriesId: '77007', seriesTitle: '剧', dir,
        episodes: [
            { vid: '1000000000000000041', vid_index: 1, title: '一' },
            { vid: '1000000000000000042', vid_index: 2, title: '二' },
        ],
    });
    await service.chain;
    // 模拟用户场景：任务暂停中、无任何已下载文件（0/N 全部待下载），
    // 此前该状态下"删除全部"不满足移除条件，空卡片会永久残留
    const job = service.jobs.get('77007');
    job.paused = true;
    for (const entry of job.episodes.values()) { entry.status = 'pending'; entry.file = ''; }
    const result = service.deleteEpisodes('77007');
    assert.equal(result.removed, 0);
    assert.equal(service.status().jobs.find(item => item.series_id === '77007'), undefined, '暂停中的任务删除全部后记录应被移除');
});
