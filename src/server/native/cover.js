// SPDX-License-Identifier: GPL-3.0-only
/**
 * 封面归一：账号接口与 App 搜索下发的封面常是 fqnovelpic 的 HEIC 签名地址，
 * 浏览器/Chromium 无法解码（实测 naturalWidth=0）。同一图片在 byteimg 公共 CDN 上
 * 有无需签名的 JPEG 版本（剧场封面即用此格式）。提取图片 hash 重建为 byteimg 地址
 * 即可正常显示；已是 byteimg 或其它格式则原样保留。
 */
function normalizeCover(url) {
  const text = url === null || url === undefined ? '' : String(url).trim();
  if (!text) return '';
  const match = text.match(/\/novel-pic\/([0-9a-f]{32})/i);
  if (match && /fqnovelpic\.com|\.heic/i.test(text)) {
    return `https://p3-novel.byteimg.com/novel-pic/${match[1]}~tplv-shrink:640:0.image`;
  }
  return text;
}

/**
 * 取第一个 Chromium 能解码的封面：http(s) 且不是 HEIC（可重建的已由 normalizeCover
 * 转成 byteimg）。全部不可用时返回空串，调用方据此显示占位图而不是一张坏图。
 */
function decodableCover(...values) {
  for (const value of values) {
    const url = normalizeCover(value);
    if (/^https?:\/\//i.test(url) && !/\.heic(?:\?|$)/i.test(url)) return url;
  }
  return '';
}

module.exports = { normalizeCover, decodableCover };
