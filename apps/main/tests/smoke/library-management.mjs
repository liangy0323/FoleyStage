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
  const {cachePreview}=require('../../dist/modules/settings/maintenance.js');
  const {presets}=await createLibrary(db).voices();
  await cachePreview(db.prepare('SELECT work_root FROM preferences WHERE id=1').get().work_root,
    presets.find((p)=>p.name==='悬疑解说').id,bytes);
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
  const assertCounts = async (v) => {
    const stats = await library.stats();
    if (stats.voiceCount !== v) throw Error(JSON.stringify(stats));
  };
  if (restart) await assertCounts(20);
  else await assertCounts(56);
  await click('.studio-overview__stat', '我的音色');
  await count('.voice-card', 18);
  const search = (value) => input('.library-hub__search input', value);
  if (!restart) {
    await click('.voice-hub__engines button', '火山');
    await wait(()=>find('.library-tabs__item','内置音色') && find('.voice-card','悬疑解说'), '火山内置入口');
    if (find('.voice-actions') || find('.voice-hub__actions button','新建音色')) throw Error('预置音色不能删除或创建');
    if (find('.voice-hub__actions button', '导入试听链接')) throw Error('不应要求用户导入试听链接');
    search('四川');
    await wait(()=>find('.voice-card','Vivi'), '方言检索');
    search('悬疑解说');
    await count('.voice-card',1);
    await wait(() => {
      const img = document.querySelector('.voice-card__cover img');
      return img?.src.endsWith('/fixture.png') && img.naturalWidth === 2;
    }, '官方头像显示');
    const before = playback().played;
    await click('.voice-card__play');
    await wait(()=>playback().played > before, '预置样音');
    await click('.library-tabs__item','音色克隆');
    await wait(()=>find('.voice-hub__planned','规划中'), '火山克隆未开放');
    await click('.voice-hub__engines button','千问');
    await count('.voice-card',18);
    if(document.querySelector('.library-hub__search input').value || find('.voice-card__play[aria-pressed=true]')) throw Error('筛选或试听跨平台泄漏');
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
    await assertCounts(20);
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
  if(find('.studio-overview__stat','我的素材') || library.assets) throw Error('已移除的素材入口仍可用');
  await assertCounts(20);
  return library.stats();
}
