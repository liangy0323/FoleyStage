import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { checkCloneSlot } = require('../../dist/modules/voices/clone-slot.js');
const { buildArkRequest } = require('../../dist/modules/production/audio-request.js');
const { recordingUsage } = require('../../dist/modules/production/usage.js');

it('豆包复刻与方舟引用独立。首次启用、覆盖训练和未知回执不能自动提交', () => {
  const slot = {
    id: 'S_123',
    version: 'v1',
    expiresAt: Date.now() + 60000,
    accountScope: 'voice',
    billing: 'prepaid',
    remaining: 1,
    trained: false,
    activated: false,
    balanceYuan: null,
  };
  const op = {
    slotId: slot.id,
    version: slot.version,
    accountScope: slot.accountScope,
    authorized: true,
    previous: 'none',
    action: 'train',
  };
  assert.equal(checkCloneSlot(null, op), 'no_slot');
  assert.equal(checkCloneSlot(slot, op), 'confirm_train');
  assert.equal(checkCloneSlot({ ...slot, remaining: 0 }, op), 'no_quota');
  assert.equal(checkCloneSlot({ ...slot, trained: true }, op), 'confirm_overwrite');
  assert.equal(checkCloneSlot(slot, { ...op, version: 'v2' }), 'stale');
  assert.equal(checkCloneSlot(slot, { ...op, accountScope: 'ark' }), 'stale');
  assert.equal(checkCloneSlot(slot, { ...op, authorized: false }), 'unauthorized');
  assert.equal(checkCloneSlot({ ...slot, expiresAt: 1 }, op), 'expired');
  const activate = { ...op, action: 'activate' };
  const paid = { ...slot, trained: true, billing: 'postpaid' };
  assert.equal(checkCloneSlot({ ...slot, trained: true }, activate), 'activated');
  assert.equal(checkCloneSlot(paid, activate), 'check_balance');
  assert.equal(checkCloneSlot({ ...paid, balanceYuan: 0 }, activate), 'insufficient');
  assert.equal(checkCloneSlot({ ...paid, balanceYuan: 138 }, activate), 'confirm_activation');
  assert.equal(checkCloneSlot({ ...paid, activated: true }, op), 'locked');
  for (const previous of ['sending', 'unknown', 'received', 'ready'])
    assert.equal(checkCloneSlot(paid, { ...activate, previous }), 'recover');
});
it('方舟自有音色必须有同一账号有效 Files 授权，禁止直接传入槽位 ID', () => {
  const file = {
    id: 'file-v-123',
    purpose: 'voice',
    status: 'active',
    expire_at: -1,
    authorized: true,
    accountScope: 'project',
  };
  const speaker = 'zh_male_xuanyijieshuo_uranus_bigtts';
  const request = buildArkRequest('@音频1 问，@音频2 答', [speaker, file], 'project');
  assert.deepEqual(
    request.content.slice(1).map((c) => c.audio_url.url),
    ['speaker://' + speaker, 'file://file-v-123']
  );
  for (const change of [
    { purpose: 'user_data' },
    { accountScope: 'wrong' },
    { id: 'S_123' },
    { status: 'processing' },
    { authorized: false },
    { expire_at: 1 },
  ])
    assert.throws(() => buildArkRequest('@音频1', [{ ...file, ...change }], 'project'));
  assert.throws(() => buildArkRequest('@音频1', ['S_123'], 'project'));
  assert.throws(() => buildArkRequest('@音频1', [file]));
  assert.throws(() => buildArkRequest('@音频1', [file, file], 'project'));
});
it('回执原价折算与真实扣款分开，缺少用量不按零元显示', () => {
  assert.equal(JSON.parse(recordingUsage('qwen', { input_tokens: 16413, output_tokens: 31705 })).rated_micros, 478938);
  assert.equal(JSON.parse(recordingUsage('qwen', { input_tokens: 1 })).rated_micros, null);
  assert.equal(JSON.parse(recordingUsage('ark', { duration_ms: 62840 })).rated_micros, 1047333);
  assert.equal(recordingUsage('ark', {}), null);
});
