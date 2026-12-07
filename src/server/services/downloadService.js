// SPDX-License-Identifier: GPL-3.0-only
// 批量下载服务：把选集解密为明文 MP4 落盘（前 200 集 / 前 400 集 / 全部）。
// 解密复用 streamService 的全量解密队列：任务以 background 提交，播放请求
// 可随时抢占（runNext 对 background 让位），批量下载不会拖累观看体验。
// 串行写盘：同一时刻只解密一集，避免整季并发把内存与解密队列打满。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const storeService = require('./storeService');
const logger = require('./logger');

const MAX_EPISODES_PER_JOB = 2000;

function sanitizeName(value, fallback) {
    const cleaned = String(value || '')
        .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return (cleaned || fallback).slice(0, 80).trim() || fallback;
}

function padIndex(index) {
    return String(index).padStart(4, '0');
}

// 任务记录持久化文件：重启服务后已下载列表/本地点播不丢
function jobsStorePath() {
    const dataDir = process.env.HONGGUO_DATA_DIR || path.join(process.cwd(), 'data');
    return path.join(dataDir, 'download-jobs.json');
}

class DownloadService {
    constructor(options = {}) {
        // getBuffer 可注入以便单测；默认走 streamService 全量解密（background 让位播放）。
        // allowHevc=false：下载文件要被浏览器 <video> 直接播放，HEVC 在部分环境无法解码
        // （黑屏有声），统一走转码管线输出 H264（与流式播放 hevc=0 的兼容策略一致）。
        this.getBuffer = options.getBuffer || ((vid, quality, opts = {}) =>
            require('./streamService').getDecryptedBuffer(vid, quality, { background: true, allowHevc: false, ...opts }));
        this.jobs = new Map(); // series_id -> job
        this.chain = Promise.resolve(); // 全局串行：多个任务按提交顺序执行
        if (!options.skipPersist) this.restorePersisted();
    }

    restorePersisted() {
        try {
            const raw = fs.readFileSync(jobsStorePath(), 'utf8');
            const list = JSON.parse(raw);
            if (!Array.isArray(list?.jobs)) return;
            let cleanedCanceledEmpty = false;
            for (const saved of list.jobs) {
                if (!/^\d{1,30}$/.test(String(saved?.series_id || ''))) continue;
                const job = {
                    series_id: String(saved.series_id),
                    series_title: String(saved.series_title || `剧${saved.series_id}`),
                    quality: String(saved.quality || 'auto'),
                    small_format: saved.small_format === true,
                    dir: String(saved.dir || ''),
                    rows: Array.isArray(saved.rows) ? saved.rows : [],
                    controller: new AbortController(),
                    running: false,
                    paused: false,
                    canceled: saved.canceled === true,
                    current_index: null,
                    episodes: new Map(),
                };
                for (const row of job.rows) {
                    const entry = (saved.episodes || []).find(item => Number(item?.vid_index) === row.vid_index);
                    job.episodes.set(row.vid_index, {
                        vid: row.vid,
                        // 重启后仍保留 done 状态（本地点播/续传依赖它）；已取消任务保持取消，其余重置为待处理
                        status: entry?.status === 'done' ? 'done' : job.canceled ? 'canceled' : 'pending',
                        file: entry?.status === 'done' ? String(entry.file || '') : '',
                        error: '',
                    });
                }
                // 已全部完成的任务无需恢复执行
                const hasPending = [...job.episodes.values()].some(entry => entry.status === 'pending');
                if (hasPending && job.rows.length && !job.canceled) {
                    this.chain = this.chain.then(() => this.run(job)).catch(() => {});
                }
                this.jobs.set(job.series_id, job);
                if (this.discardCanceledEmptyJob(job)) cleanedCanceledEmpty = true;
            }
            if (cleanedCanceledEmpty) this.persistState();
            if (this.jobs.size) logger.info('DownloadService', `已恢复 ${this.jobs.size} 个下载任务记录（含已下载集数）`);
        } catch (error) {
            if (error?.code !== 'ENOENT') logger.warn('DownloadService', `恢复下载任务记录失败: ${error?.message}`);
        }
    }

    persistState() {
        try {
            const payload = {
                jobs: [...this.jobs.values()].map(job => ({
                    series_id: job.series_id,
                    series_title: job.series_title,
                    quality: job.quality,
                    small_format: job.small_format === true,
                    dir: job.dir,
                    rows: job.rows,
                    canceled: job.canceled === true,
                    episodes: job.rows.map(row => {
                        const entry = job.episodes.get(row.vid_index);
                        return { vid_index: row.vid_index, status: entry.status, file: entry.file };
                    }),
                })),
            };
            fs.writeFileSync(jobsStorePath(), JSON.stringify(payload));
        } catch (error) {
            logger.warn('DownloadService', `保存下载任务记录失败: ${error?.message}`);
        }
    }

    // 未配置下载目录时的兜底（Web 模式）：数据目录下 downloads/
    defaultDir() {
        const dataDir = process.env.HONGGUO_DATA_DIR || path.join(process.cwd(), 'data');
        return path.join(dataDir, 'downloads');
    }

    resolveDir(preferred) {
        const configured = typeof preferred === 'string' && preferred.trim() ? preferred.trim() : '';
        if (configured) return configured;
        const pref = storeService.getPreferences().downloadDir;
        if (typeof pref === 'string' && pref.trim()) return pref.trim();
        return this.defaultDir();
    }

    /**
     * 提交批量下载任务。episodes 由客户端按“包含已看”过滤后传入。
     * 同一剧重复提交会取消旧任务并以新参数重建。
     */
    enqueue({ seriesId, seriesTitle, quality = 'auto', dir, episodes, smallFormat = false } = {}) {
        if (!/^\d{1,30}$/.test(String(seriesId || ''))) {
            throw Object.assign(new Error('无效的剧集编号'), { status: 400 });
        }
        if (!Array.isArray(episodes) || !episodes.length || episodes.length > MAX_EPISODES_PER_JOB) {
            throw Object.assign(new Error(`下载列表需为 1 ~ ${MAX_EPISODES_PER_JOB} 集`), { status: 400 });
        }
        const seen = new Set();
        const rows = episodes.map(item => {
            const vid = String(item?.vid || '').trim();
            const index = Number(item?.vid_index);
            if (!/^\d{6,30}$/.test(vid) || !Number.isInteger(index) || index < 1 || seen.has(vid)) {
                throw Object.assign(new Error('下载分集数据无效'), { status: 400 });
            }
            seen.add(vid);
            return { vid, vid_index: index, title: String(item?.title || '').trim() };
        });
        // 落盘目录：所选目录/剧名/ 子文件夹，避免整季文件散落在所选目录根下
        const target = path.join(this.resolveDir(dir), sanitizeName(seriesTitle, `剧${seriesId}`));
        if (!path.isAbsolute(target)) {
            throw Object.assign(new Error('下载目录必须为绝对路径'), { status: 400 });
        }
        // 同剧旧任务取消（已写盘的文件保留，重复提交按“已存在”秒过）
        const previous = this.jobs.get(String(seriesId));
        if (previous && previous.running) previous.controller.abort(new Error('已重新提交下载任务'));

        const job = {
            series_id: String(seriesId),
            series_title: sanitizeName(seriesTitle, `剧${seriesId}`),
            quality: String(quality || 'auto'),
            // small_format=true：保留原始 HEVC 编码不转码（文件小，但部分设备浏览器无法解码）
            small_format: smallFormat === true,
            dir: target,
            rows,
            controller: new AbortController(),
            running: false,
            paused: false, // 暂停：当前集完成后停止取后续集，恢复后继续
            canceled: false,
            current_index: null,
            episodes: new Map(), // vid_index -> { vid, status: pending|done|failed|canceled, file, error }
        };
        for (const row of rows) {
            job.episodes.set(row.vid_index, { vid: row.vid, status: 'pending', file: '', error: '' });
        }
        this.jobs.set(job.series_id, job);
        this.persistState();
        this.chain = this.chain.then(() => this.run(job)).catch(() => {});
        logger.info('DownloadService', `已提交下载任务: series=${job.series_id} 《${job.series_title}》 ${rows.length} 集 quality=${job.quality} dir=${target}`);
        return this.snapshot(job);
    }

    cancel(seriesId) {
        const job = this.jobs.get(String(seriesId || ''));
        if (!job) return false;
        job.canceled = true;
        if (!job.controller.signal.aborted) job.controller.abort(new Error('用户取消下载'));
        if (!job.running) {
            for (const entry of job.episodes.values()) {
                if (entry.status === 'pending') entry.status = 'canceled';
            }
            this.discardCanceledEmptyJob(job);
            this.persistState();
        }
        return true;
    }

    // 取消后若没有任何已下载文件，则移除空任务卡片；有已下载文件时保留供本地播放。
    discardCanceledEmptyJob(job) {
        if (!job.canceled || job.running) return false;
        const hasDone = [...job.episodes.values()].some(entry => entry.status === 'done');
        if (hasDone) return false;
        this.jobs.delete(job.series_id);
        this.removeSeriesDir(job.dir);
        logger.info('DownloadService', `《${job.series_title}》已取消且无已下载文件，任务记录已移除`);
        return true;
    }

    /**
     * 删除已下载分集文件。
     * @param {string} seriesId 剧集编号
     * @param {number[]} [vidIndexes] 要删除的集号列表；缺省 = 删除全部，整个任务记录一并移除
     * @returns {{ removed: number, missing: number }} removed=成功删除数，missing=文件本已不存在数
     */
    deleteEpisodes(seriesId, vidIndexes) {
        const job = this.jobs.get(String(seriesId || ''));
        if (!job) throw Object.assign(new Error('任务不存在'), { status: 404 });
        const wanted = Array.isArray(vidIndexes) && vidIndexes.length
            ? new Set(vidIndexes.map(Number))
            : null; // 缺省 = 全部删除
        let removed = 0, missing = 0;
        for (const [index, entry] of job.episodes) {
            if (entry.status !== 'done' || !entry.file) continue;
            if (wanted && !wanted.has(index)) continue;
            try {
                fs.unlinkSync(entry.file);
                removed++;
            } catch (error) {
                if (error?.code === 'ENOENT') missing++;
                else logger.warn('DownloadService', `删除文件失败: ${entry.file}: ${error?.message}`);
            }
            // 标记为 canceled（而非 pending）：删除即"不想要了"，运行中的任务不会把它
            // 重新下载回来，任务也不再因这些集停留在"未完成"状态；需要时重新提交下载
            // （enqueue 会把全部集重置为 pending，已存在的文件秒过）
            entry.status = 'canceled';
            entry.file = '';
            entry.error = '';
        }
        if (!wanted) {
            // 删除全部：整个任务记录一并移除（含未下载的待下载集），运行中的任务中止。
            // 此前仅在"无剩余内容且未暂停"时移除记录，暂停中/纯待下载的任务卡片会永久残留
            if (!job.controller.signal.aborted) job.controller.abort(new Error('已全部删除'));
            this.jobs.delete(job.series_id);
            this.removeSeriesDir(job.dir);
            logger.info('DownloadService', `《${job.series_title}》已删除全部内容，任务记录已移除`);
        } else {
            // 指定集删除：最后一个已下载文件也删掉且任务不在进行中时移除空记录。
            // 失败/取消记录不代表仍有可播放文件，不应阻止空卡片清理。
            const hasDone = [...job.episodes.values()].some(entry => entry.status === 'done');
            if (!job.running && !job.paused && !hasDone) {
                if (!job.controller.signal.aborted) job.controller.abort(new Error('已全部删除'));
                this.jobs.delete(job.series_id);
                this.removeSeriesDir(job.dir);
                logger.info('DownloadService', `《${job.series_title}》已下载内容全部删除，任务记录已移除`);
            }
        }
        this.persistState();
        logger.info('DownloadService', `已删除下载文件: 《${job.series_title}》 removed=${removed} missing=${missing}${wanted ? ` 指定集=[${[...wanted].join(',')}]` : '（全部）'}`);
        return { removed, missing };
    }

    // 空剧集目录顺手清理（rmSync recursive 在部分 Windows/Node 组合会崩进程，
    // 改为手动清残余文件后 rmdir；目录清不掉也无害）
    removeSeriesDir(dir) {
        try {
            for (const name of fs.readdirSync(dir)) {
                try { fs.unlinkSync(path.join(dir, name)); } catch (_) { /* 单个文件删不掉则跳过 */ }
            }
            fs.rmdirSync(dir);
        } catch (_) { /* 目录非空或已消失则保留，无碍 */ }
    }

    /** 暂停：当前集解密完成后停下（无法中断单集内部解密，短剧集耗时可接受） */
    pause(seriesId) {
        const job = this.jobs.get(String(seriesId || ''));
        if (!job || !job.running) return false;
        job.paused = true;
        logger.info('DownloadService', `任务已请求暂停: 《${job.series_title}》（当前第 ${job.current_index} 集完成后停止）`);
        return true;
    }

    /** 继续：唤醒暂停任务跑剩余 pending 集（幂等，运行中的任务只清标志） */
    resume(seriesId) {
        const job = this.jobs.get(String(seriesId || ''));
        if (!job || job.canceled || job.controller.signal.aborted) return false;
        job.paused = false;
        if (!job.running) {
            this.chain = this.chain.then(() => this.run(job)).catch(() => {});
            logger.info('DownloadService', `任务已恢复: 《${job.series_title}》`);
        }
        return true;
    }

    async run(job) {
        if (job.controller.signal.aborted) return;
        job.running = true;
        try {
            fs.mkdirSync(job.dir, { recursive: true });
            for (const row of job.rows) {
                if (job.controller.signal.aborted || job.paused) break;
                const entry = job.episodes.get(row.vid_index);
                if (entry.status !== 'pending') continue;
                job.current_index = row.vid_index;
                const name = `${padIndex(row.vid_index)}_${sanitizeName(row.title, `第${row.vid_index}集`)}.mp4`;
                const target = path.join(job.dir, name);
                entry.file = target;
                try {
                    if (fs.existsSync(target) && fs.statSync(target).size > 0) {
                        // 幂等续传：目标文件已存在则跳过
                        entry.status = 'done';
                        continue;
                    }
                    // 兼容旧版布局（无剧名子文件夹，文件在上级目录）：直接移入即可，
                    // 不重新走解密管线
                    const legacy = path.join(path.dirname(job.dir), name);
                    if (fs.existsSync(legacy) && fs.statSync(legacy).size > 0) {
                        fs.renameSync(legacy, target);
                        entry.status = 'done';
                        logger.info('DownloadService', `收养旧版下载文件: ${legacy} -> ${target}`);
                        continue;
                    }
                    const buffer = await this.getBuffer(row.vid, job.quality, {
                        background: true,
                        // 默认（不勾小文件格式）转码为 H264 保证浏览器可播；勾选后保留原始 HEVC
                        allowHevc: job.small_format === true,
                        signal: job.controller.signal,
                    });
                    if (job.controller.signal.aborted) break;
                    if (job.paused) {
                        // 暂停发生在解密完成后：已解密内容直接落盘再停，避免浪费
                        const tmp = `${target}.part`;
                        await fs.promises.writeFile(tmp, buffer);
                        await fs.promises.rename(tmp, target);
                        entry.status = 'done';
                        logger.info('DownloadService', `暂停前完成落盘: 《${job.series_title}》第 ${row.vid_index} 集 -> ${target}`);
                        break;
                    }
                    const tmp = `${target}.part`;
                    await fs.promises.writeFile(tmp, buffer);
                    await fs.promises.rename(tmp, target);
                    entry.status = 'done';
                    this.persistState();
                    logger.info('DownloadService', `下载完成: 《${job.series_title}》第 ${row.vid_index} 集 -> ${target} (${buffer.length} 字节)`);
                } catch (error) {
                    if (job.controller.signal.aborted) {
                        entry.status = 'canceled';
                        break;
                    }
                    entry.status = 'failed';
                    entry.error = String(error?.message || error).slice(0, 200);
                    this.persistState();
                    logger.warn('DownloadService', `下载失败: 《${job.series_title}》第 ${row.vid_index} 集: ${entry.error}`);
                }
            }
        } finally {
            job.current_index = null;
            job.running = false;
            if (job.controller.signal.aborted) {
                job.paused = false;
                job.canceled = true;
                for (const entry of job.episodes.values()) {
                    if (entry.status === 'pending') entry.status = 'canceled';
                }
            }
            this.discardCanceledEmptyJob(job);
            this.persistState();
        }
    }

    snapshot(job) {
        const episodes = job.rows.map(row => {
            const entry = job.episodes.get(row.vid_index);
            return { vid_index: row.vid_index, vid: row.vid, title: row.title,
                status: job.canceled && entry.status === 'pending' ? 'canceled' : entry.status,
                file: entry.file, error: entry.error };
        });
        return {
            series_id: job.series_id,
            series_title: job.series_title,
            dir: job.dir,
            quality: job.quality,
            small_format: job.small_format === true,
            running: job.running && !job.canceled,
            paused: job.paused && !job.controller.signal.aborted,
            canceled: job.canceled === true,
            current_index: job.canceled ? null : job.current_index,
            episodes,
        };
    }

    status() {
        return {
            default_dir: this.defaultDir(),
            jobs: [...this.jobs.values()].map(job => this.snapshot(job)),
        };
    }
}

module.exports = new DownloadService();
module.exports.DownloadService = DownloadService;
module.exports.sanitizeName = sanitizeName;
