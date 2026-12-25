import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// 只在 voice-design.mjs 的临时用户目录中运行。创建回执使用注入的本地替身。
export async function seedLibrary(db, bytes) {
  const { createLibrary } = require('../../dist/modules/assets/index.js');
  const { SettingsService } = require('../../dist/modules/settings/service.js');
  const { systemSecretCodec } = require('../../dist/modules/settings/secrets.js');
  const { SpeechService } = require('../../dist/modules/voices/service.js');
  const { PLUS } = require('../../dist/modules/voices/qwen.js');
  const settings = new SettingsService(db, systemSecretCodec);
  const service = new SpeechService(db, settings, systemSecretCodec, {
    async post() {
      return {
        status: 200,
        body: {
          request_id: crypto.randomUUID(),
          output: {
            voice_id: crypto.randomUUID(),
            target_model: PLUS,
            preview_audio: { data: bytes.toString('base64') },
          },
        },
      };
    },
  });
  for (let i = 1; i <= 56; i++) {
    const input = { kind: 'design', prompt: '测试声线' + i, previewText: '等一下，你刚才不是说，今天不会下雨吗？' };
    const { job } = await service.plan(input);
    await service.confirm({ jobId: job.id, input, approveCost: true });
    await service.save({
      jobId: job.id,
      input,
      name: '隔离音色' + i,
      profile: { gender: 'female', age: 'young', style: '自然' },
    });
  }
  const library = createLibrary(db);
  for (let i = 1; i <= 40; i++)
    await library.importAsset({
      kind: 'sfx',
      name: '隔离音效' + i,
      fileName: '本地.wav',
      audio: bytes,
      groupName: '环境',
      keywords: ['测试'],
      sceneHint: '',
      loop: true,
    });
}

export async function checkLibrary(mode, { wait, click, find, input, playback }) {
  const { library, speech } = window.electronAPI;
  const restart = mode === 'library-restart';
  const list = (selector) => Array.from(document.querySelectorAll(selector));
  const count = (selector, n) => wait(() => list(selector).length === n, selector + ' 数量 ' + n);
  const more = async (selector, n) => {
    const wrap = find(selector).closest('.base-scrollbar__wrap');
    wrap.scrollTop = wrap.scrollHeight;
    await count(selector, n);
  };
  const file = (selector, blob, name) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], name, { type: blob.type }));
    const el = document.querySelector(selector);
    el.files = transfer.files;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const verifyBatch = async (n) => {
    await click('.library-batch button', '批量删除');
    await wait(() => find('.base-confirm', '选中的 ' + n) || find('.base-confirm', '已选的 ' + n), '确认范围');
    await click('.base-confirm button', '取消');
    await count('.library-hub input:checked', n);
    await click('.library-batch button', '批量删除');
    await click('.base-confirm button', '确认删除');
    await wait(() => !find('.library-batch'), '退出批量');
  };
  const assertCounts = async (v, s, b) => {
    const stats = await library.stats();
    if (stats.voiceCount !== v || stats.sfxCount !== s || stats.bgmCount !== b) throw Error(JSON.stringify(stats));
  };
  if (restart) await assertCounts(20, 58, 13);
  else await assertCounts(56, 108, 12);
  await click('.studio-overview__stat', '我的音色');
  await count('.voice-card', 18);
  const search = (value) => input('.library-hub__search input', value);
  if (!restart) {
    search('隔离音色1');
    await wait(() => find('.voice-card', '隔离音色1') && list('.voice-card').length === 11, '跨页搜索');
    search('');
    await count('.voice-card', 18);
    await click('.voice-actions > button');
    await click('.voice-actions__menu button', '批量操作');
    await click('.library-batch__all input');
    await more('.voice-card', 36);
    await count('.voice-card input:checked', 18);
    await click('.library-batch__all input');
    await more('.voice-card', 54);
    await verifyBatch(36);
    await assertCounts(20, 108, 12);
    await click('.voice-actions > button');
    await click('.voice-actions__menu button', '编辑资料');
    input('#voice-detail-name', '改名后');
    input('#voice-detail-style', '清澈');
    await click('.base-dialog button', '保存修改');
    await wait(() => find('.voice-card', '改名后'), '保存资料');
    const canvas = document.createElement('canvas');
    file('.voice-actions input', await new Promise((r) => canvas.toBlob(r)), '测试.png');
  }
  await wait(
    () => list('.voice-card img').some((el) => el.src.startsWith('data:image/png') && el.naturalWidth === 160),
    '头像'
  );
  const voice = (await library.voices()).items[0];
  if (voice.name !== '改名后' || voice.style !== '清澈' || voice.prompt !== '测试声线20' || !voice.avatarUrl)
    throw Error('资料恢复');
  const bytes = await speech.sample({ voiceId: voice.id });
  if (bytes.length !== 48044) throw Error('样音改变');
  await click('.app-sidebar__brand');
  await click('.studio-overview__stat', '我的素材');
  await count('.asset-row', 50);
  if (!restart) {
    await click('.library-hub__search button', '批量操作');
    await click('.library-batch__all input');
    await more('.asset-row', 100);
    await more('.asset-row', 108);
    await verifyBatch(50);
    await assertCounts(20, 58, 12);
    await click('.asset-row__play');
    await wait(() => find('.asset-row--playing'), '播放内置音效');
    await click('.asset-row__ops button');
    await click('.base-confirm button', '确认删除');
    await wait(() => !find('.asset-row--playing') && !find('.audio-player'), '移除停播');
    await assertCounts(20, 57, 12);
  }
  for (const tab of ['音效', '背景音乐']) {
    await click('.library-tabs__item', tab);
    const actions = list('.asset-hub__actions button').map((button) => button.innerText.trim());
    const expected = tab === '音效' ? ['千问生成音效', '外部导入'] : ['外部导入'];
    if (actions.join() !== expected.join()) throw Error(tab + '操作入口异常 ' + actions.join());
    const name = '实测导入' + tab;
    if (!restart) {
      await click('.asset-hub__actions button', '外部导入');
      file('.asset-dropzone input', new Blob([bytes], { type: 'audio/wav' }), name + '.wav');
      await wait(() => !find('.asset-import__actions button', '确认导入')?.disabled, '读取时长');
      await click('.asset-import__actions button', '确认导入');
    }
    await wait(() => find('.asset-row__name')?.textContent === name, '本地素材置顶');
    const before = playback().played;
    await click('.asset-row__play');
    await wait(() => playback().played > before && playback().duration === 1, '播放导入' + tab);
  }
  await assertCounts(20, 58, 13);
  return library.stats();
}
