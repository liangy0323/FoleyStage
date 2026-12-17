import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { it } from 'node:test';
const require = createRequire(import.meta.url);
const { restoreWindowPlacement } = require('../../dist/utils/modules/window-placement.js');
const primary = { x: 0, y: 0, width: 1920, height: 1040 };
const left = { x: -1600, y: -20, width: 1600, height: 860 };
it('多屏重启保留负屏坐标、普通尺寸和最大化状态', () => {
  const previous = { x: -1550, y: -10, width: 1220, height: 780, maximized: true };
  assert.deepEqual(restoreWindowPlacement(previous, primary, [primary, left]), {
    ...previous,
    minWidth: 1080,
    minHeight: 680,
  });
});
it('拔掉副屏或损坏配置时安全回正，缩小分辨率时标题栏仍可见', () => {
  const compact = { x: 0, y: 0, width: 1024, height: 600 };
  for (const value of [
    { x: -4000, y: -3000, width: 1400, height: 800 },
    { x: null, y: 3, width: 800, height: 900 },
    null,
  ]) {
    assert.deepEqual(restoreWindowPlacement(value, compact, [compact]), {
      ...compact,
      minWidth: 1024,
      minHeight: 600,
      maximized: false,
    });
  }
  const partial = restoreWindowPlacement({ x: 1850, y: -250, width: 1100, height: 700 }, primary, [primary]);
  assert.equal(partial.x, 820);
  assert.equal(partial.y, 0);
});
