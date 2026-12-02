// SPDX-License-Identifier: GPL-3.0-only
// 应用更新检查：对比 GitHub Releases 最新版本与本地 package.json 版本，
// 输出更新说明与下载入口（手动检查更新模式，下载交给系统浏览器）。
// 解析逻辑为纯函数独立导出，便于单测；GitHub 请求封装为可注入 fetch 实现。
const GITHUB_LATEST_API = 'https://api.github.com/repos/guoguo996/hongguo-open-player/releases/latest';
const RELEASE_PAGE_URL = 'https://github.com/guoguo996/hongguo-open-player/releases/latest';
const FETCH_TIMEOUT_MS = 10 * 1000;
const NOTES_MAX_CHARS = 4000;

// 从 "v1.2.3" / "1.2.3-rc.1" 等字符串中提取三段数字版本，无法解析返回 null
function normalizeVersion(value) {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value || '').trim());
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

// 语义化版本三段比较：a > b 返回 1，a < b 返回 -1，相等或无法比较返回 0
function compareVersions(a, b) {
    const sa = normalizeVersion(a);
    const sb = normalizeVersion(b);
    if (!sa || !sb) return 0;
    for (let i = 0; i < 3; i++) {
        if (sa[i] !== sb[i]) return sa[i] > sb[i] ? 1 : -1;
    }
    return 0;
}

// 从 assets 中挑选 Windows 安装包：优先名称含 setup/install 的 .exe，排除 zip 等其他格式
function pickWindowsInstaller(assets) {
    const installers = (Array.isArray(assets) ? assets : [])
        .filter(asset => typeof asset?.browser_download_url === 'string' && /\.exe$/i.test(String(asset.name || '')));
    return installers.find(asset => /setup|install/i.test(String(asset.name || ''))) || installers[0] || null;
}

// 把 GitHub releases/latest 响应裁剪为前端所需的更新信息
function parseLatestRelease(payload, currentVersion) {
    const tag = typeof payload?.tag_name === 'string' ? payload.tag_name.trim() : '';
    if (!normalizeVersion(tag)) throw new Error('Release 响应缺少有效版本号');
    const installer = pickWindowsInstaller(payload.assets);
    return {
        latest: tag.replace(/^v/i, ''),
        tag,
        hasUpdate: compareVersions(tag, currentVersion) > 0,
        notes: typeof payload?.body === 'string' ? payload.body.slice(0, NOTES_MAX_CHARS) : '',
        releaseUrl: typeof payload?.html_url === 'string' && payload.html_url ? payload.html_url : RELEASE_PAGE_URL,
        downloadUrl: installer ? installer.browser_download_url : null,
        downloadName: installer ? installer.name : null,
        publishedAt: typeof payload?.published_at === 'string' ? payload.published_at : null,
    };
}

// 请求 GitHub Releases 最新发布信息（GitHub API 要求携带 User-Agent）
async function fetchLatestRelease(fetchImpl = fetch) {
    if (typeof fetchImpl !== 'function') throw Object.assign(new Error('当前运行环境不支持 fetch'), { code: 'UPDATE_CHECK_FAILED' });
    const response = await fetchImpl(GITHUB_LATEST_API, {
        headers: {
            'User-Agent': 'hongguo-player-plus-update-check',
            Accept: 'application/vnd.github+json',
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw Object.assign(new Error(`GitHub Releases 请求失败（HTTP ${response.status}）`), { code: 'UPDATE_CHECK_FAILED' });
    }
    return response.json();
}

module.exports = { GITHUB_LATEST_API, RELEASE_PAGE_URL, normalizeVersion, compareVersions, pickWindowsInstaller, parseLatestRelease, fetchLatestRelease };
