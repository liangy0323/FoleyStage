import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createRequire } from 'node:module';

const { buildNativeCloseGuardCopy, isWindowCloseGuardReason, resolveWindowCloseGuard } = createRequire(import.meta.url)(
  '../../dist/utils/modules/window-close-guard.js'
);

it('关闭保护只接受空闲和忙碌两种状态', () => {
  assert.equal(isWindowCloseGuardReason('none'), true);
  assert.equal(isWindowCloseGuardReason('busy'), true);
  for (const invalid of [null, false, 'tray', {}]) assert.equal(isWindowCloseGuardReason(invalid), false);
});

it('空闲或已经确认时放行，忙碌时按页面响应状态选择确认方式', () => {
  for (const ready of [true, false]) {
    assert.equal(resolveWindowCloseGuard('none', false, ready), 'allow');
    assert.equal(resolveWindowCloseGuard('busy', true, ready), 'allow');
  }
  assert.equal(resolveWindowCloseGuard('busy', false, true), 'renderer');
  assert.equal(resolveWindowCloseGuard('busy', false, false), 'native');
  const copy = buildNativeCloseGuardCopy();
  assert.equal(copy.cancelLabel, '继续等待');
  assert.equal(copy.confirmLabel, '中断并退出');
});
