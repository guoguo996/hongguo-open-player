// SPDX-License-Identifier: GPL-3.0-only
const fs = require('node:fs');
const path = require('node:path');

function readWindowState(file, screen) {
  let saved;
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if ([state.displayId, state.x, state.y, state.width, state.height].every(Number.isSafeInteger) &&
        state.width > 0 && state.height > 0) {
      saved = state;
    }
  } catch { /* 首次启动或文件损坏时使用默认布局。 */ }

  const display = saved && screen.getAllDisplays().find(d => d.id === saved.displayId);
  const area = (display || screen.getPrimaryDisplay()).workArea;
  const minWidth = Math.min(960, area.width);
  const minHeight = Math.min(640, area.height);
  const width = Math.min(area.width, Math.max(minWidth, saved?.width ?? 1280));
  const height = Math.min(area.height, Math.max(minHeight, saved?.height ?? 840));
  // 位置相对于显示器工作区保存。原显示器已断开时在主屏居中。
  const offset = (value, room) => display ? Math.max(0, Math.min(value, room)) : Math.floor(room / 2);
  return {
    bounds: {
      x: area.x + offset(saved?.x, area.width - width),
      y: area.y + offset(saved?.y, area.height - height),
      width, height, minWidth, minHeight,
    },
    maximized: saved?.maximized === true,
  };
}

function watchWindowState(window, file, screen, maximized) {
  // Windows 从最大化进入全屏时，getNormalBounds() 可能返回最大化时的尺寸。
  let bounds = window.getNormalBounds();
  function rememberBounds() {
    if (!maximized && window.isNormal()) bounds = window.getNormalBounds();
  }
  window.on('move', rememberBounds);
  window.on('resize', rememberBounds);
  window.on('maximize', () => { maximized = true; });
  window.on('unmaximize', () => {
    if (window.isNormal()) maximized = false;
  });

  function save() {
    try {
      rememberBounds();
      const display = screen.getDisplayMatching(bounds);
      const state = {
        displayId: display.id,
        x: bounds.x - display.workArea.x, y: bounds.y - display.workArea.y,
        width: bounds.width, height: bounds.height, maximized,
      };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file + '.tmp', JSON.stringify(state));
      fs.renameSync(file + '.tmp', file);
    } catch (error) {
      console.warn('保存窗口状态失败', error.message);
    }
  }
  window.on('close', save);
  return save;
}

module.exports = { readWindowState, watchWindowState };
