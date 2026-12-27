// 随 voice-design.mjs --settings 在隔离的 Electron 实例中连续启动三次。
export const checkStudio = async (mode, { click, wait, find, input, delay, openArk }) => {
  const first = mode === 'studio';
  const { settings, app } = window.electronAPI;
  const assert = (ok, label) => {
    if (!ok) throw Error(label + ' ' + document.body.innerText.slice(-350));
  };
  if (first) await click('.startup-check__actions button', '跳过');
  else assert(!find('.startup-check'), '重启不应再次引导');
  const layout = () => {
    const heads = [...document.querySelectorAll('.home-section__title')];
    assert(
      heads.length === (first ? 2 : 3) &&
        document.querySelectorAll('.recent-card').length === (first ? 0 : 2) &&
        document.querySelectorAll('.entry-card').length === 3 &&
        heads.every((h) => h.getBoundingClientRect().left === heads[0].getBoundingClientRect().left),
      '空态或标题错位'
    );
    const counts = [...document.querySelectorAll('.studio-overview__materials strong')];
    assert(counts.length === 0, '素材统计未移除');
    const heat = find('.creation-heatmap').getBoundingClientRect();
    const cells = [...document.querySelectorAll('.creation-heatmap__cell')];
    assert(
      first
        ? !!find('.creation-heatmap__empty')
        : cells.length === 365 && cells.every((cell) => cell.getBoundingClientRect().right <= heat.right + 1),
      '全年足迹溢出'
    );
    for (const selector of [
      '.entry-card',
      '.studio-overview__stat',
      '.creation-heatmap',
      ...(first ? [] : ['.recent-card']),
    ]) {
      const items = [...document.querySelectorAll(selector)];
      assert(
        items.length &&
          items.every(
            (el) => el.getBoundingClientRect().right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1
          ),
        selector + ' 溢出'
      );
    }
  };
  await delay(350);
  layout();
  await click('[aria-label="收起侧栏"]');
  await delay(400);
  layout();
  if (mode === 'studio-narrow') return [innerWidth, innerHeight, '长标题、四位数统计和全年足迹'];
  await click('[aria-label="展开侧栏"]');
  await click('button[aria-label="设置"]');
  const active = async (label) => {
    await wait(() => find('.model-panel__item', label)?.querySelector('.model-panel__dot'), '启用 ' + label);
    assert(document.querySelectorAll('.model-panel__dot').length === 1, '多个启用点');
  };
  const key = 'isolated-' + crypto.randomUUID();
  if (first) {
    for (const label of ['模型甲', '模型乙']) {
      if (label === '模型甲') await click('.model-start__option', 'DeepSeek');
      else await click('.app-settings__actions button', '新增模型');
      await wait(() => find('#add-model'), '新增');
      if (label === '模型甲') {
        await click('#add-model [role=combobox]');
        await wait(() => find('[role=option]', '自定义兼容'), '新增保留自定义服务商');
        assert(!find('[role=option]', 'Ollama'), '新增入口仍有 Ollama');
        await click('[role=option]', 'DeepSeek');
      }
      input('#add-model input[placeholder^="选填"]', label);
      input('#add-model input[placeholder^="https://"]', 'http://127.0.0.1:' + location.port + '/v1');
      input('#add-model input[type=password]', key);
      await click('button[form=add-model]');
      await wait(() => find('.model-panel__item', label), label);
      await active('模型甲');
      await delay(280);
    }
    await click('#settings-tab-proxy');
    const proxy = 'input[aria-label="全局代理地址"]';
    const address = 'http://127.0.0.1:7899';
    input(proxy, address);
    document.querySelector(proxy).dispatchEvent(new Event('change', { bubbles: true }));
    await delay(120);
    assert((await settings.read()).globalProxyUrl !== address, '失焦偷存');
    await click('#settings-panel button', '取消');
    assert(document.querySelector(proxy).value !== address, '取消失效');
    input(proxy, address);
    await click('#settings-panel button', '保存');
    await click('#settings-tab-speech');
    assert(document.querySelectorAll('.speech-panel__guide summary').length === 2, '两个平台各自显示配置教程');
    const arkButtons = 'section[aria-label="火山方舟"] button';
    const synced = () => {
      const text = find('section[aria-label="火山方舟"]')?.innerText ?? '';
      return text.includes('已同步 1 个内置音色') && text.includes('1 条官方试听') && text.includes('1 张官方头像');
    };
    input('#ark-speech-key', 'ark-' + key);
    input('#ark-access-key','ak-'+key);
    input('#ark-secret-key','sk-'+key);
    await click(arkButtons, '保存');
    await wait(synced, '首次保存三项配置自动同步音色、试听与头像');
    assert((await settings.preflightSpeech('ark')).ok, '同步成功后应通过火山检查');
    await click('.app-settings__back');
    await click('.studio-overview__stat', '我的音色');
    await openArk();
    await click('.app-sidebar__brand');
    await click('button[aria-label="设置"]');
    await click('#settings-tab-speech');
    await click(arkButtons, '检查配置');
    await click(arkButtons, '编辑');
    assert(['#ark-speech-key','#ark-access-key','#ark-secret-key'].every(s=>!document.querySelector(s).value), '方舟密钥回显');
    input('#ark-speech-key', 'ark-new-' + key);
    await click(arkButtons, '保存');
    await click(arkButtons, '删除密钥');
    await click(arkButtons, '确认删除');
    await wait(() => find('#ark-speech-key'), '删除方舟密钥');
    assert(!(await settings.read()).ark.hasAccessKeys, '访问密钥未删除');
    assert(!(await settings.read()).ark.hasKey, '方舟密钥未删除');
    input('#ark-speech-key', 'ark-' + key);
    input('#ark-access-key','ak-'+key);
    input('#ark-secret-key','sk-'+key);
    await click(arkButtons, '保存');
    await wait(synced, '删除后再次保存三项配置自动同步');
    const ws = 'input[aria-label="业务空间 ID"]';
    input(ws, 'ws-local');
    input('#speech-key', key);
    await click('.speech-panel button', '保存');
    await click('.speech-panel button', '编辑');
    input(ws, 'ws-unsaved');
    assert(!document.querySelector('#speech-key').value, '密钥回显');
    await click('.speech-panel button', '取消');
    await click('#settings-tab-export');
    await click('.base-segmented__item', 'FLAC');
  } else await active('模型乙');
  const state = await settings.read();
  assert(
    state.speech.workspaceId === 'ws-local' &&
      state.ark.hasKey && state.ark.hasAccessKeys &&
      state.speech.hasKey &&
      state.globalProxyUrl === 'http://127.0.0.1:7899' &&
      state.exportFormat === 'flac' &&
      state.skipStartupCheck &&
      !JSON.stringify(state).includes(key),
    '设置未持久化'
  );
  await click('#settings-tab-storage');
  const info = await settings.inspectLocal();
  assert(info.workspaceReady, '目录不可用');
  if (first) {
    assert(info.cacheBytes > 0, '未读取缓存');
    await click('#settings-panel button', '清理缓存');
    await click('.base-confirm button', '取消');
    assert((await settings.inspectLocal()).cacheBytes === info.cacheBytes, '取消后缓存变化');
    await click('#settings-panel button', '清理缓存');
    await click('.base-confirm button', '确认清理');
  }
  await wait(() => find('#settings-panel button', '已清理')?.disabled, '清理后未禁用');
  const cleared = await settings.inspectLocal();
  assert(cleared.cacheBytes === 0 && cleared.cacheClearedAt, '清理时间未保存');
  await click('#settings-tab-about');
  assert(document.body.innerText.includes('v' + (await app.getInfo()).version), '版本错误');
  await click('#settings-panel button', '检查更新');
  await click('#settings-panel button', '重试检查');
  assert(document.body.innerText.includes('未配置更新源'), '更新源异常');
  await click('#settings-panel button', '运行环境检测');
  await wait(() => find('.startup-check', '可读写'), '环境结果');
  assert(find('.startup-check', '本地音频处理') && !find('.startup-check', '不可用'), '音频环境');
  await click('.startup-check__actions button');
  await click('.app-settings__back');
  await click('.entry-card', '音色设计');
  await click('.voice-design-form__assist');
  await wait(() => find('.prompt-assistant .chat-model', first ? '模型甲' : '模型乙'), '提示词助手模型');
  if (first) {
    await click('.prompt-assistant .chat-model [role=combobox]');
    await click('[role=option]', '模型乙');
    await wait(() => find('.prompt-assistant .chat-model', '模型乙'), '未切换');
  }
  const saved = await settings.read();
  assert(saved.models.find((m) => m.id === saved.activeModelId)?.label === '模型乙', '最终模型错误');
  if (first) {
    assert(
      location.hostname === 'localhost' &&
        saved.models.find((m) => m.id === saved.activeModelId)?.baseUrl === 'http://127.0.0.1:' + location.port + '/v1',
      '仅允许隔离服务'
    );
    const field = '.prompt-assistant .ai-prompt-bar__editor';
    input(field, '压低一点');
    await click('.prompt-assistant [aria-label="发送"]');
    await wait(() => document.querySelector('#voice-prompt-suggestion')?.value === '测试音色', '流式首字');
    await click('.prompt-assistant [aria-label="停止生成"]');
    await wait(() => find('.prompt-assistant__status', '已停止整理'), '未停止');
    assert(document.querySelector(field).value === '压低一点', '停止未恢复用户输入');
  } else {
    await click('.prompt-assistant .chat-model [role=combobox]');
    await click('.chat-model__manage');
    for (const label of ['模型甲', '模型乙']) {
      await click('.model-panel__item', label);
      await click('.model-panel__footer button', '移除');
      await click('.base-confirm button', '确认移除');
      await delay(250);
    }
    await wait(() => find('.model-start'), '清空后应回到首次设置');
    const empty = await settings.read();
    assert(!empty.activeModelId && empty.speech.hasKey, '清空聊天配置影响语音');
    await click('.app-settings__back');
    await wait(() => find('.prompt-assistant .chat-model-empty'), '空模型提示');
    const library = await window.electronAPI.library.stats();
    assert(library.dramaCount >= 0 && library.voiceCount >= 0, '无聊天模型时本地资源不可用');

    // 保存预设会新增已配置项，先完成上面的空配置验收。
    const nameField = '#model-config input[aria-label="显示名称"]';
    await click('.prompt-assistant .chat-model-empty');
    await click('.app-settings__actions button', '查看预设列表');
    await click('#model-tab-kimi', 'Kimi');
    assert(!find('.model-panel__item', 'Ollama'), '预设列表仍有 Ollama');
    assert(document.querySelector(nameField)?.value === 'Kimi', '预设默认名称未回显');
    input(nameField, '剧本审校');
    await click('.model-panel__footer button', '保存修改');
    await wait(() => find('#model-tab-kimi', '剧本审校'), '预设名称未更新');
    const renamed = (await settings.read()).models.find((item) => item.id === 'kimi');
    assert(renamed?.preset && renamed.configured && renamed.label === '剧本审校', '未保存预设显示名称');
    await click('.app-settings__back');
    await click('.prompt-assistant .chat-model [role=combobox]', '剧本审校');
    await click('.chat-model__manage');
    await wait(() => document.querySelector(nameField)?.value === '剧本审校', '重开后名称未回显');
    await click('.app-settings__back');
  }
  return [innerWidth, innerHeight, saved.exportFormat, cleared.cacheBytes];
};
