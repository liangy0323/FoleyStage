/** 在隔离的正式渲染页中执行，所有生成和下载由主进程替身接管。 */
export const checkSoundEffects = async (mode, { wait, click, find, input, playback }) => {
  const { library, speech } = window.electronAPI;
  const reopen = mode === 'sfx-restart';
  const overview = () =>
    Array.from(document.querySelectorAll('.studio-overview__materials strong'), (el) => el.textContent).join(',');
  await wait(() => overview() === (reopen ? '12,69' : '12,68'), '首页素材统计');
  await click('.studio-overview__stat', '我的素材');
  await wait(() => find('.asset-row'), '素材目录');
  if (mode === 'sfx-setup') {
    const items = await library.assets();
    if (items.length !== 80 || items.some((item) => !item.hasAudio || item.source !== 'builtin'))
      throw Error('内置音效或配乐未完整登记');
    for (const [tab, kind] of [
      ['音效', 'sfx'],
      ['背景音乐', 'bgm'],
    ]) {
      await click('.library-tabs__item', tab);
      const sample = items.find((item) => item.kind === kind);
      await wait(() => find('.asset-row', sample.name), '展示内置' + tab);
      const before = playback().played;
      await click('.asset-row__play');
      await wait(
        () => playback().played > before && Math.abs(playback().duration * 1000 - sample.durationMs) < 100,
        '试听内置' + tab
      );
      await click('.asset-row__play');
    }
    await click('.library-tabs__item', '音效');
  }
  const download = async (selector) => {
    await click(selector + ' .sfx-download');
    await wait(() => !find(selector + ' .sfx-download')?.disabled, '下载完成');
  };
  const prompt = '近处两下木门敲击，中间短暂停顿，安静室内，无人声和音乐';
  const save = () => find('.base-dialog__footer button', '保存到素材库');
  const generate = () => click('.qwen-sfx__generate');
  const open = () => click('.asset-hub__actions button', '千问生成音效');
  const settings = mode === 'sfx-setup';
  if (settings) {
    await open();
    input('.qwen-sfx textarea', prompt);
    if (!find('.qwen-sfx__generate').disabled) throw Error('未配置仍能生成');
    await click('.qwen-sfx button', '去配置');
    await click('.app-settings button', '返回工作区');
    await wait(() => document.querySelector('.qwen-sfx textarea')?.value === prompt, '从配置返回保留输入');
    return;
  }
  if (!reopen) {
    await click('.library-tabs__item', '背景音乐');
    if (find('.asset-hub__actions button', '千问生成音效')) throw Error('背景音乐页不应提供千问生成');
    await click('.library-tabs__item', '音效');
    await open();
    input('.qwen-sfx input', '本地名称');
    input('.qwen-sfx textarea', prompt);
    await generate();
    await wait(() => find('.base-confirm', prompt), '核对本次描述');
    if (/Token|6 元|12 元/.test(find('.base-confirm').innerText)) throw Error('单次确认混入大额单价');
    await click('.base-confirm button', '取消');
    await wait(() => !find('.base-confirm'), '取消生成');
    if ((await speech.history()).length || (await library.stats()).sfxCount !== 68)
      throw Error('取消后出现生成记录或新增素材');
    await generate();
    await click('.base-confirm button', '确认生成');
    await wait(() => find('.qwen-sfx__error', 'missing-sfx'), '没有可用音频时显示回执');
    await generate();
    await wait(() => find('.base-confirm', '新的付费生成'), '补发风险提示');
    await click('.base-confirm button', '取消');
    if ((await speech.history()).length !== 1) throw Error('取消补发改变了记录');
    await click('.base-dialog__footer button', '取消');
    await wait(() => !find('.qwen-sfx'), '关闭音效面板');
    await open();
    input('.qwen-sfx input', '本地名称');
    input('.qwen-sfx textarea', prompt);
    await wait(() => !find('.qwen-sfx__generate').disabled, '重新打开同一描述');
    await generate();
    await click('.base-confirm button', '确认重新生成');
    await wait(() => find('.qwen-sfx__generate', '重试下载'), '下载中断');
    if (!save().disabled || document.querySelector('.qwen-sfx textarea').value !== prompt)
      throw Error('下载失败未保留输入');
    await generate();
    await wait(() => find('.qwen-sfx__preview', '1.0 秒'), '原任务下载并按实际时长展示');
    await click('.qwen-sfx__preview button', '试听样音');
    await wait(() => playback().duration === 1, '候选播放');
    const preview = find('.qwen-sfx__preview');
    const name = preview.querySelector('strong');
    const clock = preview.querySelector('.u-tabular');
    const original = [name.textContent, clock.textContent];
    preview.style.width = '340px';
    clock.textContent = '119.9 / 120.0 秒';
    for (const text of ['厚重朴刀脱手砸落青石板', 'long-name']) {
      name.textContent = text.repeat(40);
      if (preview.scrollWidth > preview.clientWidth + 1 || name.scrollWidth <= name.clientWidth ||
        preview.lastElementChild.getBoundingClientRect().right > preview.getBoundingClientRect().right + 1)
        throw Error('长名称挤出试听或下载按钮');
    }
    [name.textContent, clock.textContent] = original;
    preview.style.removeProperty('width');
    await download('.qwen-sfx__preview'); // 取消另存
    await download('.qwen-sfx__preview');
    if (save().disabled || (await library.stats()).sfxCount !== 68) throw Error('下载改变候选或新增了素材');
    await generate();
    await click('.base-confirm button', '取消');
    await wait(() => !find('.base-confirm'), '取消重新生成');
    if (save().disabled) throw Error('取消重生成后丢失原候选');
    await click('.qwen-sfx .base-segmented__item', '8 秒');
    if (!save().disabled || find('.qwen-sfx__preview')) throw Error('时长变化未清理候选');
    input('.qwen-sfx input[type="number"]', '121');
    await wait(() => find('.qwen-sfx__generate').disabled && find('.qwen-sfx__error', '整数'), '超过时长应阻止生成');
    input('.qwen-sfx input[type="number"]', '60');
    await wait(() => !find('.qwen-sfx__generate').disabled, '有效时长可以生成');
    await generate();
    await wait(() => find('.base-confirm', '60 秒'), '自定义时长');
    await click('.base-confirm button', '取消');
    await click('.qwen-sfx .base-segmented__item', '4 秒');
    await generate();
    await wait(() => find('.qwen-sfx__preview'), '复用同一输入的候选');
    input('.qwen-sfx textarea', prompt + '。');
    await wait(() => save().disabled && !find('.qwen-sfx__preview'), '描述变化后原候选不能保存');
    input('.qwen-sfx textarea', prompt);
    await generate();
    await wait(() => find('.qwen-sfx__preview'), '复用已有候选');
    await generate();
    await click('.base-confirm button', '确认生成');
    await wait(() => find('.qwen-sfx__preview', '1.5 秒'), '确认重新生成后收到新文件');
    if ((await library.stats()).sfxCount !== 68) throw Error('候选被计入素材库');
    await click('.qwen-sfx .base-segmented__item', '循环');
    input('.qwen-sfx input', '保存失败');
    await click('.base-dialog__footer button', '保存到素材库');
    await wait(() => find('.qwen-sfx__error'), '保存失败保留候选');
    input('.qwen-sfx input', '门边两响');
    await click('.base-dialog__footer button', '保存到素材库');
    await wait(() => !find('.qwen-sfx') && find('.asset-row', '门边两响'), '重试入库');
    if (document.querySelector('.asset-row__name').textContent.trim() !== '门边两响') throw Error('新音效未排首位');
    await click('.app-sidebar__brand');
    await wait(() => overview() === '12,69', '只增加音效数量');
    await click('.studio-overview__stat', '我的素材');
    await wait(() => find('.asset-row', '门边两响'), '重新进入素材');
  }
  input('.library-hub__input input', '门边两响');
  await wait(() => document.querySelectorAll('.asset-row').length === 1, '全库搜索');
  const row = find('.asset-row', '门边两响');
  if (
    !row ||
    !row.innerText.includes('千问生成') ||
    !row.innerText.includes('循环') ||
    !row.innerText.includes('1.5s') ||
    row.querySelectorAll('.asset-row__bar').length !== 28
  )
    throw Error('素材信息、实际时长或波形不一致');
  const before = playback().played;
  await click('.asset-row__play');
  await wait(() => playback().played > before && playback().duration === 1.5, '回放已保存音效');
  await download('.asset-row__ops');
  if (find('.asset-hub__actions button', '生成记录')) throw Error('素材页仍有生成记录入口');
  if ((await speech.history()).length !== 3) throw Error('异常回执与成功任务未保留');
  const saved = (await library.assets()).filter((item) => item.source === 'qwen');
  if (saved.length !== 1 || saved[0].description !== prompt || saved[0].wave[0] !== 100 || saved[0].wave[10] !== 0)
    throw Error('存储数据未对应真实 WAV');
  return saved[0].name;
};
