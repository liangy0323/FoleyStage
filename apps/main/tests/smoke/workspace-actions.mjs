/**
 * P1-03 独立 Electron 验收。复用 produce.mjs 的隔离数据库、模拟导演与音频传输，
 * 仅本地数据，不查询用户目录，不需要真实语音或大模型密钥。
 * node apps/main/tests/smoke/workspace-actions.mjs
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

if (!process.versions.electron) {
  process.env.FOLEY_WORKSPACE_ACTIONS = '1';
  await import('./produce.mjs');
}

// 明确等到同集收起并刷新，避免用定时器猜测 Windows 上的绘制速度。
export const pendingTask = Promise.withResolvers();

export async function seedWorkspace(episodes, workId, episodeId, manuscriptText, zhouId) {
  async function add(episodeTitle, prepare = true) {
    const ep = await episodes.createSingle({ workId, episodeTitle, manuscriptText, mode: 'script' });
    const target = { workId, episodeId: ep.episodeId };
    if (prepare) {
      const result = await episodes.prepare({ ...target, compactPlan: false, operationId: randomUUID() }, () => {});
      assert.equal(result.state, 'succeeded');
    }
    return { ...target, baseScriptRev: 1 };
  }

  async function record(target) {
    await episodes.reviewSpeakers({ ...target, action: 'confirm' });
    const plan = await episodes.planEpisodeProduce(target);
    const done = await episodes.confirmEpisodeProduce(
      {
        ...target,
        mode: 'record_and_mix',
        quoteId: plan.quoteId,
        approveCost: true,
        consentToUpload: true,
      },
      () => {}
    );
    assert.equal(done.state, 'ready');
  }

  await record({ workId, episodeId, baseScriptRev: 1 });
  await episodes.reviewSpeakers({ ...(await add('门厅来信')), action: 'confirm' });
  const review = await add('深夜对峙');
  const line = (await episodes.get(workId, review.episodeId)).lines[1];
  await episodes.updateLine({ ...review, lineId: line.id, characterId: zhouId });
  await add('钟楼回声', false);
  await record(await add('第二封信'));
  const updated = await add('迟到的回信');
  await record(updated);
  const third = (await episodes.get(workId, updated.episodeId)).lines[2];
  await episodes.updateLine({ ...updated, lineId: third.id, direction: '深呼吸两次，低声辩解' });
}

export const taskReply = {
  voices: { 旁白: '贴耳，声音低沉', 林夏: '清亮有力', 周远: '略有沙哑' },
  scenes: [
    {
      opening: '门外响起敲门声，屋里的人压低声音',
      beats: [
        [1, '旁白', '低缓起句，尾音收住'],
        [2, '林夏', '压低声线质问，语速偏紧'],
        [3, '周远', '卡顿半拍后压低辩解'],
        [4, '林夏', '短促追问，不给喘息'],
        [5, '周远', '强装镇定，语速略快'],
      ],
      ending: '略带紧张地收声',
    },
  ],
};

async function runInWorkspace(step) {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const all = (selector, node = document) =>
    [...node.querySelectorAll(selector)].filter((el) => el.getClientRects().length);
  const find = (selector, text = '', node) => all(selector, node).find((el) => el.innerText.includes(text));
  const check = (ok, message) => {
    if (!ok)
      throw Error(
        '[' +
          step +
          '] ' +
          message +
          ' | ' +
          innerWidth +
          '×' +
          innerHeight +
          ' | ' +
          document.body.innerText.slice(-600)
      );
  };
  const wait = async (fn, label) => {
    for (let i = 0; i < 200; i++) {
      const value = fn();
      if (value) return value;
      await pause(50);
    }
    check(false, '等待超时 ' + label);
  };
  const state = async () => (await fetch('/__test/state')).json();
  const shot = async (name) => {
    await pause(300);
    await fetch('/__test/shot?name=' + name + '.png', { method: 'POST' });
  };
  const rows = () => all('.work-space__row');
  const row = (title) => find('.work-space__row', title);
  const open = async (count = 6) => {
    if (!find('.work-space')) {
      const enter = await wait(
        () => find('.recent-card__main', '停摆的钟') || find('[aria-label=返回作品空间]'),
        '进入作品空间'
      );
      enter.click();
    }
    await wait(() => rows().length === count, count + ' 集');
    check(find('.drama-hero__meta', count + ' 集') && find('.work-space__bar', '剧集 ' + count), '集数一致');
  };
  const menu = async (title, labels) => {
    const button = row(title).querySelector('.episode-actions button');
    button.scrollIntoView({ block: 'center' });
    button.click();
    const menu = await wait(() => find('.episode-actions__menu:popover-open'), '更多操作');
    check(
      all('button', menu)
        .map((el) => el.innerText.trim())
        .join('|') === labels,
      '菜单内容 ' + title + ' ' + menu.innerText
    );
    check(find('.work-space'), '打开菜单不触发行点击');
    const rect = menu.getBoundingClientRect();
    check(rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight, '菜单在视口内');
    return menu;
  };
  const search = (keyword) => {
    const input = find('.work-space__search input');
    input.value = keyword;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const verifyLayout = async (width) => {
    await wait(() => innerWidth === width && innerHeight === (width === 1356 ? 850 : 740), '窗口宽度 ' + width);
    const bounds = (selector) => find(selector).getBoundingClientRect();
    const a = bounds('.work-space__search');
    const b = bounds('.work-space__filter');
    const tabs = bounds('.work-space__bar .base-segmented');
    check(Math.abs(a.top - b.top) < 2 && a.right <= b.left && b.right <= innerWidth, '搜索和状态成组');
    check(width < 1000 ? tabs.bottom <= a.top : Math.abs(a.top - tabs.top) < 9, '窄窗口整组换行');
    const right = rows().map((el) => el.querySelector('.episode-actions').getBoundingClientRect().right);
    check(Math.max(...right) - Math.min(...right) <= 1 && right[0] <= innerWidth, '右侧菜单对齐');
    for (const el of rows()) {
      const action = el.querySelector('.work-space__action').getBoundingClientRect();
      const status = el.querySelector('small').getBoundingClientRect();
      check(
        status.right <= action.left &&
          action.right <= el.querySelector('.episode-actions').getBoundingClientRect().left,
        '状态与操作不重叠'
      );
      check(el.scrollWidth <= el.clientWidth + 1, '行不溢出');
    }
  };
  const quick = async (title, action, destination) => {
    const popover = await menu(title, action + '|删除剧集');
    const btn = find('button', action, popover);
    btn.click();
    btn.click();
    await wait(() => find(destination), action);
    await pause(200);
    check(all(destination).length === 1, '快捷入口仅消费一次');
    if (destination === '.produce-dialog') {
      check(
        all('.cast details').length && all('.base-dialog input[type="checkbox"]').every((el) => !el.checked),
        '展示实际选角且未授权'
      );
    }
    if (destination === '.export-dialog') check(find('.export-dialog', title), '导出定位正确单集');
    const s = await state();
    check(!s.nextPosts && !s.effects && !s.llmCalls && s.mixCount === 3, '快捷入口不自动提交');
  };

  if (step === 'player') {
    const audio = await wait(() => find('audio') || document.querySelector('audio'), '播放器音频');
    await wait(() => all('.listener__line').length === 5 && audio.duration > 0 && !audio.paused, '成片可播放');
    find('.listener__toggle').click();
    await wait(() => audio.paused, '暂停');
    find('.listener__line', '你不是说').click();
    await wait(() => audio.currentTime > 0 && find('.listener__line.is-active', '你不是说'), '按台词跳转高亮');
    find('[aria-label=选集]').click();
    await wait(() => all('.episode-sheet__item').length === 6, '打开选集');
    check(all('.episode-sheet__item:not(:disabled)').length === 2, '仅当前有效版本可播放');
    find('.episode-sheet__item', '第 5 集').click();
    await wait(() => find('.listener__title', '第二封信') && !audio.paused, '切换第五集');
    find('[aria-label=上一集]').click();
    await wait(() => find('.listener__title', '午夜敲门') && !audio.paused, '回第一集');
    find('[aria-label=下一集]').click();
    await wait(() => find('.listener__title', '第二封信') && !audio.paused, '下一集跳过无成片的剧集');
    find('.listener__toggle').click();
    await wait(() => audio.paused, '暂停');
    find('.listener__line', '你不是说').click();
    await wait(() => audio.currentTime > 0, '暂停期间跳转');
    return;
  }

  if (step === 'renumber') {
    await wait(
      () => find('.listener__title', '第 4 集 · 第二封信') && find('.listener__count', '共 5 集'),
      '删除前集后刷新播放器'
    );
    const audio = document.querySelector('audio');
    check(audio.paused && audio.currentTime > 0 && find('.listener__line.is-active', '你不是说'), '保留播放进度及高亮');
    check(find('[aria-label=上一集]').disabled, '无有效的上一集');
    return;
  }

  if (step === 'back-forward') {
    find('.base-dialog__footer button', '取消').click();
    await wait(() => !find('.base-dialog'), '取消快捷操作');
    find('[aria-label=后退]').click();
    await wait(() => rows().length === 6, '后退至作品空间');
    find('[aria-label=前进]').click();
    await wait(() => find('.episode-stage'), '前进至导演台');
    await pause(360);
    check(!find('.produce-dialog') && !find('.export-dialog') && !find('.studio-progress'), '前进不重放快捷操作');
    return;
  }

  if (step === 'reload') {
    await wait(() => find('.recent-card__main'), '内存路由刷新后返回工作台');
    await pause(400);
    check(!find('.produce-dialog') && !find('.export-dialog') && !find('.studio-progress'), '刷新未重放快捷操作');
    return;
  }

  if (step === 'restart') {
    await open(4);
    check(
      !row('午夜敲门') && !row('第二封信') && row('钟楼回声').innerText.includes('待校对') && !find('.task-center'),
      '重启保留删除和任务清理结果'
    );
    const s = await state();
    check(!s.nextPosts && !s.effects && !s.llmCalls && s.mixCount === 1, '重启不重复发起请求');
    return;
  }

  await open(step === 'delete-current' ? 5 : 6);
  if (step === 'wide') {
    await verifyLayout(1356);
    for (const [title, label] of [
      ['午夜敲门', '已完成'],
      ['门厅来信', '待配音'],
      ['深夜对峙', '重点核对 1 句'],
      ['钟楼回声', '未开始'],
      ['迟到的回信', '待更新'],
    ]) {
      check(row(title)?.innerText.includes(label), title + ' 展示 ' + label);
    }
    const popover = await menu('午夜敲门', '导出成片|删除剧集');
    await shot('workspace-1356x850');
    popover.hidePopover();
    search('3');
    await wait(() => rows().length === 1 && row('深夜对峙'), '按集号搜索');
    search('信');
    await wait(() => rows().length === 3, '按标题搜索');
    find('.work-space__filter [role=combobox]').click();
    (await wait(() => find('[role=option]', '已完成'), '筛选选项')).click();
    await wait(() => rows().length === 1 && row('第二封信'), '组合筛选');
    search('不存在');
    (await wait(() => find('button', '清空筛选'), '空结果清除筛选')).click();
    await wait(() => rows().length === 6, '恢复所有剧集');
  } else if (step === 'narrow') {
    await verifyLayout(820);
    const popover = await menu('门厅来信', '立即配音|删除剧集');
    await shot('workspace-820x740');
    popover.hidePopover();
  } else if (step === 'record') {
    await quick('门厅来信', '立即配音', '.produce-dialog');
  } else if (step === 'export') {
    await quick('午夜敲门', '导出成片', '.export-dialog');
  } else if (step === 'other') {
    await quick('迟到的回信', '更新配音', '.produce-dialog');
    find('.base-dialog__footer button', '取消').click();
    await open();
    await quick('深夜对峙', '校对台词', '.review');
    check(find('.review', '重点核对 1'), '进入校对');
    find('.review button', '全部台词').click();
    const lines = () => all('.review article');
    const bodies = () =>
      all('.review__line')
        .map((el) => el.innerText)
        .join('');
    const choose = (el, name) => {
      el.value = [...el.options].find((option) => option.text === name).value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const speaker = (index) => lines()[index].querySelector('select').selectedOptions[0].text;
    await wait(() => lines().length === 5, '显示全剧本');
    const original = bodies();
    for (const i of [1, 3]) {
      lines()[i].querySelector('input[type=checkbox]').click();
      await pause(0);
    }
    check(find('.review__batch', '已选 2 句'), '批量勾选两句');
    choose(await wait(() => find('.review__batch select'), '批量选择角色'), '林夏');
    (await wait(() => find('.review__batch button:not(:disabled)', '批量改派'), '批量改派可用')).click();
    await wait(() => !find('.review__batch') && speaker(1) === '林夏' && speaker(3) === '林夏', '批量纠正署名');
    find('button', '拆分', lines()[0]).click();
    const split = await wait(() => find('.review__split'), '拆开两句');
    find('button', '。', split).click();
    choose(find('[aria-label=后半句角色]', '', split), '林夏');
    (await wait(() => find('.review__split button:not(:disabled)', '确认拆分'), '选择两句角色')).click();
    await wait(() => lines().length === 6 && speaker(0) === '旁白' && speaker(1) === '林夏', '分别改派两句');
    check(bodies() === original, '拆分不漏句、不重复、不乱序');
    find('.review footer button', '确认台词归属').click();
    (await wait(() => find('.episode-stage button', '校对台词'), '可重开校对')).click();
    await wait(() => lines().length === 6 && speaker(1) === '林夏' && bodies() === original, '人工归属已持久保存');
    find('[aria-label=返回导演台]').click();
    await wait(() => find('.episode-stage'), '返回导演台');
    await open();
    find('button', '听成片', row('午夜敲门')).click();
    await pause(200);
    check(find('.work-space'), '试听不触发行点击');
  } else if (step === 'task') {
    const planned = await menu('钟楼回声', '制作剧本|删除剧集');
    find('button', '制作剧本', planned).click();
    (await wait(() => find('.studio-progress__minimize'), '后台运行')).click();
    await wait(() => row('钟楼回声')?.innerText.includes('剧本制作中'), '任务进度显示在剧集行');
    const active = await menu('钟楼回声', '查看进度');
    await shot('workspace-running-1356x850');
    active.hidePopover();
    find('.task-center__trigger').click();
    (await wait(() => find('[aria-label=关闭任务列表]'), '关闭任务面板')).click();
    check((await state()).llmCalls === 1, '编剧仅一次');
  } else if (step === 'after-task') {
    await wait(() => row('钟楼回声')?.innerText.includes('待校对'), '后台完成更新剧集');
    check((await state()).llmCalls === 1, '重新加载不重复编剧');
    (await wait(() => find('.task-center__trigger'), '完成后保留任务中心')).click();
    (await wait(() => find('button', '清除已完成'), '终态清除')).click();
    await wait(() => !find('.task-center'), '清除后隐藏球体');
  } else if (step === 'delete') {
    const duration = find('.drama-hero__meta [title=总时长]').innerText;
    const remove = async () => {
      const popover = await menu('午夜敲门', '导出成片|删除剧集');
      find('button', '删除剧集', popover).click();
      const copy = await wait(() => find('.base-confirm__message'), '删除二次确认');
      for (const text of ['停摆的钟', '午夜敲门', '永久删除', '整本原稿', '共享音色'])
        check(copy.innerText.includes(text), '明确提示 ' + text);
    };
    await remove();
    find('.base-confirm__footer button', '取消').click();
    await wait(() => !find('.base-confirm'), '取消删除');
    await open();
    await remove();
    find('.base-confirm__footer button', '确认删除').click();
    await open(5);
    check(find('.drama-hero__meta [title=总时长]').innerText !== duration, '删除后总时长刷新');
    check(
      !row('午夜敲门') &&
        row('门厅来信').innerText.includes('第 1 集') &&
        row('迟到的回信').innerText.includes('第 5 集'),
      '删除后集号顺延保留自定义标题'
    );
    const s = await state();
    check(!s.nextPosts && !s.effects && s.mixCount === 2, '只移除被删集的成片，试听和快捷操作均未发语音请求');
  } else if (step === 'delete-current') {
    const popover = await menu('第二封信', '导出成片|删除剧集');
    find('button', '删除剧集', popover).click();
    (await wait(() => find('.base-confirm__footer button', '确认删除'), '删除当前试听集')).click();
    await open(4);
    check(!row('第二封信') && row('迟到的回信').innerText.includes('第 4 集'), '顺延至第四集');
  }
}

export async function verifyWorkspace(win, phase, works) {
  const execute = async (step, current = win) => {
    await current.webContents.executeJavaScript(
      '(' + runInWorkspace.toString() + ')(' + JSON.stringify(step) + ')',
      true
    );
    console.log('P1-03 ' + step + ' 通过');
  };
  const reload = async () => {
    const loaded = once(win.webContents, 'did-finish-load');
    win.reload();
    await loaded;
  };
  if (phase === 'restart-verify') {
    await execute('restart');
    return '重启无重复任务';
  }
  win.setContentSize(1356, 850);
  await execute('wide');
  win.setContentSize(820, 740);
  await execute('narrow');
  win.setContentSize(1356, 850);
  for (const action of ['record', 'export']) {
    await execute(action);
    await execute('back-forward');
    await reload();
    await execute('reload');
  }
  const { app } = await import('electron');
  let player;
  app.once('browser-window-created', (_event, child) => {
    player = child;
    child.show = () => {};
    child.webContents.setBackgroundThrottling(false);
  });
  await execute('other');
  assert(player, '打开独立播放器');
  if (player.webContents.isLoading()) await once(player.webContents, 'did-finish-load');
  await execute('player', player);
  await execute('task');
  const get = works.get.bind(works);
  // 把剧本完成事件稳定安排在首屏查询与其返回之间，验证旧的“未开始”不能覆盖新进度。
  let held = false;
  works.get = async (id) => {
    const result = await get(id);
    if (!held) {
      held = true;
      pendingTask.resolve();
      await new Promise((resolve) => setTimeout(resolve, 550));
    }
    return result;
  };
  try {
    await reload();
    await execute('after-task');
    assert.ok(held, '恢复作品空间重新加载了剧集摘要');
  } catch (error) {
    console.log(
      '任务快照',
      await win.webContents.executeJavaScript(
        'window.electronAPI.studioTasks.list().then(tasks => tasks.map(({status,reason,step})=>[status,reason,step]))'
      )
    );
    throw error;
  } finally {
    works.get = get;
    pendingTask.resolve();
  }
  await execute('delete');
  await execute('renumber', player);
  await execute('delete-current');
  assert(player.isDestroyed(), '删除本集同步关闭独立播放器');
  return '双尺寸布局、快捷入口、试听、重载、删除均通过';
}
