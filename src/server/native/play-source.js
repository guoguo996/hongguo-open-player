// SPDX-License-Identifier: GPL-3.0-only
// Playback source orchestrator: openhongguo anonymous SDK first (it handles the
// upstream "one playback model per anonymous device" quota by swapping devices),
// then the App signing channel, and the SDK helper channel last (it has been
// failing 100% of the time and a single miss can stall for 20s+).
const logger = require('../services/logger');
const appSource = require('./app-source');
const sdkPlayback = require('./sdk-playback');
const openhongguoSource = require('./openhongguo-source');

// SDK 根因摘要：冷却状态（SDK_COOLDOWN）本身不含原因，取模块记录的真实根因；
// 取消/超时类中断不是通道故障，不拼接（避免客户端看到误导的 aborted 提示）。
function sdkRootReason(sdkFailure) {
  if (!sdkFailure) return null;
  if (sdkFailure.code === 'SDK_COOLDOWN' || sdkFailure.code === 'SDK_TIMEOUT') {
    const recorded = sdkPlayback.lastSdkFailureReason();
    return recorded && !/abort/i.test(recorded.message || '') ? recorded : null;
  }
  if (/abort/i.test(String(sdkFailure.message || ''))) return null;
  return { code: String(sdkFailure.code || 'SDK_PLAYBACK_FAILED'), message: sdkFailure.message };
}

async function fetchPlayUrl(vid, options = {}) {
  // openhongguo 优先：上游每台匿名设备基本只给一次播放模型，SDK 内置“播放空结果/设备
  // 被拒 → 注册新设备重试”，而 App/SDK helper 通道用的是固定设备档案，额度用尽后
  // 只会一直空响应。
  let openhongguoFailure = null;
  try {
    const info = await openhongguoSource.fetchOpenhongguoPlayUrl(vid, options);
    logger.info('PlaySource', `openhongguo 取源成功: vid=${vid}, quality=${info.quality || 'auto'}, 候选=${info.variants?.length || 1}`);
    return info;
  } catch (error) {
    if (options.signal?.aborted || error.name === 'AbortError') throw error;
    openhongguoFailure = error;
    logger.warn('PlaySource', `openhongguo 取源失败（${error.code || 'UNKNOWN'}: ${error.message}），回落 App 通道: vid=${vid}`);
  }

  let appFailure = null;
  try {
    const info = await appSource.fetchAppPlayUrl(vid, options);
    logger.info('PlaySource', `App 通道取源成功: vid=${vid}, quality=${info.quality || 'auto'}, 候选=${info.variants?.length || 1}`);
    return info;
  } catch (error) {
    if (options.signal?.aborted || error.name === 'AbortError') throw error;
    appFailure = error;
    logger.warn('PlaySource', `App 通道取源失败（${error.code || 'UNKNOWN'}: ${error.message}），回落 SDK helper 通道: vid=${vid}`);
  }

  try {
    const info = await sdkPlayback.fetchSdkPlayUrl(vid, options);
    logger.info('PlaySource', `SDK helper 取源成功: vid=${vid}, quality=${info.quality || 'auto'}, 候选=${info.variants?.length || 1}`);
    return info;
  } catch (error) {
    if (options.signal?.aborted || error.name === 'AbortError') throw error;
    logger.warn('PlaySource', `SDK helper 取源失败（${error.code || 'UNKNOWN'}: ${error.message}），三个通道均不可用: vid=${vid}`);
    // 三通道全败：保留 App 错误码（客户端长退避/自动换设备逻辑依赖它不变），
    // 把另外两个通道的根因拼进消息透传，避免客户端只看到"风控冷却中"而掩盖真实环境问题。
    const notes = [];
    if (openhongguoFailure?.message && !String(appFailure.message).includes('openhongguo')) {
      notes.push(`openhongguo 通道亦不可用（${openhongguoFailure.message}）`);
    }
    const root = sdkRootReason(error);
    if (root?.message && !String(appFailure.message).includes('SDK')) notes.push(`SDK 通道亦不可用（${root.message}）`);
    if (notes.length) appFailure.message = `${appFailure.message}；${notes.join('；')}`;
    throw appFailure;
  }
}

// 后台预热取源（SDK 模型层）：与 fetchPlayUrl 同源但只做模型解析，
// 供打开剧场时提前并行触发，避免起播同步等待 SDK 冷解析。
// openhongguo 不参与预热：它的播放额度按设备一次性发放，预热只会白白消耗额度。
function warm(vid) {
  return sdkPlayback.warmModel(vid);
}

module.exports = { fetchPlayUrl, warm };
