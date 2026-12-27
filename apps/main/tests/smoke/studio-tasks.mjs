/** 隔离 Electron 和 SQLite 走真实 IPC、Vue 页面、离线音频。编剧使用可控本地替身，无网络和付费请求。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const file = fileURLToPath(import.meta.url);
const packaged = process.env.FOLEY_TASK_PACKAGED === '1';

// 桌面资源位置由 package.json 决定。隔离便携包只用本机已安装的 Electron，入口换成这个测试脚本。
const packageForSmoke = (root) => {
  assert.equal(process.platform, 'win32');
  const dist = path.join(root, 'desktop');
  const resources = path.join(dist, 'resources');
  const executable = path.join(dist, 'FoleyStage.exe');
  const electronPath = require('electron');
  cpSync(path.dirname(electronPath), dist, { recursive: true });
  renameSync(path.join(dist, path.basename(electronPath)), executable);
  for (const { from, to } of require('../../package.json').build.extraResources) {
    cpSync(path.resolve(path.dirname(file), '../..', from), path.join(resources, to), { recursive: true });
  }
  const entry = path.join(resources, 'app');
  mkdirSync(entry);
  writeFileSync(
    path.join(entry, 'package.json'),
    JSON.stringify({ name: 'foleystage-smoke', main: 'run.mjs', type: 'module' })
  );
  writeFileSync(path.join(entry, 'run.mjs'), 'import ' + JSON.stringify(import.meta.url) + ';');
  return executable;
};

if (!process.versions.electron) {
  const root = mkdtempSync(path.join(tmpdir(), 'foleystage-task-smoke-'));
  try {
    const env = { ...process.env, FOLEY_TASK_SMOKE: root };
    delete env.ELECTRON_RUN_AS_NODE;
    const executable = packaged ? packageForSmoke(root) : require('electron');
    const result = spawnSync(executable, [...(packaged ? [] : [file]), '--user-data-dir=' + root], {
      env,
      windowsHide: true,
      timeout: 70000,
      stdio: 'inherit',
    });
    assert.equal(result.status, 0);
  } finally {
    if (path.dirname(root) === tmpdir() && path.basename(root).startsWith('foleystage-task-smoke-'))
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  const root = process.env.FOLEY_TASK_SMOKE;
  assert.ok(root && path.dirname(root) === tmpdir() && path.basename(root).startsWith('foleystage-task-smoke-'));
  const { app, BrowserWindow, session } = require('electron');
  app.setPath('userData', root);
  app.commandLine.appendSwitch('mute-audio');
  app.commandLine.appendSwitch('use-angle', 'swiftshader');
  app.commandLine.appendSwitch('force-device-scale-factor', '1');
  let win;
  app
    .whenReady()
    .then(async () => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, cb) =>
        cb({ cancel: true })
      );
      const { initializeDatabase, getDatabase } = require('../../dist/infrastructure/database/index.js');
      initializeDatabase(root);
      const db = getDatabase();
      db.prepare('UPDATE preferences SET work_root=?,skip_startup_check=1 WHERE id=1').run(root);
      const paths = require('../../dist/utils/modules/paths.js');
      const preload = paths.getPreloadPath();
      if (packaged) {
        assert.equal(app.isPackaged, true);
        assert.equal(process.resourcesPath, path.join(root, 'desktop', 'resources'));
        console.log('安装包资源路径和 app.isPackaged 通过');
      } else {
        // 常规冒烟无需复制发行运行时，沿用同一套生产页面校验。
        require('../../dist/utils/modules/env.js').isDev = () => false;
        paths.getProdRendererIndexPath = () => path.resolve(path.dirname(file), '../../../renderer/dist/index.html');
      }
      const index = paths.getProdRendererIndexPath();
      win = new BrowserWindow({
        width: 1356,
        height: 850,
        useContentSize: true,
        frame: false,
        show: false,
        webPreferences: {
          preload,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
          paintWhenInitiallyHidden: true,
        },
      });
      const web = win.webContents;
      const page = (code) => web.executeJavaScript(code);
      const until = async (code) => {
        for (let i = 0; i < 100; i++) {
          if (await page(code)) return;
          await wait(50);
        }
        throw new Error('页面未达到预期 ' + code + '\n' + (await page('document.body.innerText.slice(-1500)')));
      };
      const capture = async (name) => {
        if (!process.env.FOLEY_TASK_SHOTS) return;
        mkdirSync(process.env.FOLEY_TASK_SHOTS, { recursive: true });
        for (let i = 0; i < 4; i++) {
          web.invalidate();
          await web.capturePage();
          await wait(240);
        }
        writeFileSync(path.join(process.env.FOLEY_TASK_SHOTS, name + '.png'), (await web.capturePage()).toPNG());
      };
      require('../../dist/infrastructure/window/window-manager.js').getMainWindow = () => win;
      const { episodes, works } = require('../../dist/ipc/index.js').registerIpcHandlers();
      const first = await episodes.createSingle({
        work: { title: '小城夜雨', speechEngine: 'qwen' },
        mode: 'script',
        episodeTitle: '雨夜',
        manuscriptText: '旁白：雨从未停过。',
      });
      const second = await episodes.createSingle({
        workId: first.workId,
        mode: 'script',
        episodeTitle: '灯火',
        manuscriptText: '旁白：老街的灯又亮了。',
      });
      const calls = [];
      const { transaction } = require('../../dist/infrastructure/database/index.js');
      const { insertPublishedScriptInTx } = require('../../dist/modules/episodes/snapshot.js');
      episodes.prepare = async (input, notify) => {
        const response = await new Promise((resolve) => {
          calls.push({ input, resolve });
          notify({
            ...input,
            attempt: 1,
            stepIndex: 0,
            completedChunks: 2,
            totalChunks: 6,
            status: 'running',
            phase: 'plan',
            message: '正在编排第 3 段',
          });
        });
        if (response.state === 'succeeded') {
          const detail = await episodes.get(input.workId, input.episodeId);
          const { manuscriptId, manuscriptBody } = detail.episode;
          transaction(db, () =>
            insertPublishedScriptInTx(db, {
              ...input,
              sourceRev: 1,
              bookRev: 0,
              mode: 'script',
              context: { schemaVersion: 1, intro: '雨夜', sceneNotes: {} },
              scenes: [{ id: 's', listener: null, context: '老街', turningPoint: null, direction: '平静' }],
              lines: [
                {
                  id: 'l',
                  position: 1,
                  characterId: 'narrator',
                  publicName: '旁白',
                  body: manuscriptBody.slice(3),
                  expression: null,
                  intent: null,
                  unresolvedName: null,
                  attributionEvidence: null,
                  sceneId: 's',
                  direction: '轻声',
                  gapAfterMs: null,
                  manualFields: [],
                  sources: [
                    { ordinal: 1, relation: 'quote', manuscriptId, startOffset: 3, endOffset: manuscriptBody.length },
                  ],
                  listeners: [],
                  triggers: [],
                },
              ],
              segments: [
                {
                  id: 'p',
                  firstLineId: 'l',
                  lastLineId: 'l',
                  reason: '一段',
                  carryIn: null,
                  sceneSound: null,
                  lockedBefore: false,
                  estimatedMs: 1000,
                },
              ],
              soundCues: [],
            })
          );
        }
        return response;
      };
      episodes.stopPrepare = ({ operationId }) => {
        calls
          .find((c) => c.input.operationId === operationId)
          ?.resolve({ state: 'paused', reason: 'STOP', message: '已保留本集进度。' });
        return true;
      };
      await win.loadFile(index);
      await until("!!document.querySelector('.app-shell')");
      const create = async ({ workId, episodeId }) =>
        page(
          'window.electronAPI.studioTasks.start(' +
            JSON.stringify({
              mode: 'prepare',
              input: { workId, episodeId, operationId: randomUUID() },
            }) +
            ')'
        );
      const trigger = '.task-center__trigger';
      const click = (selector) => page('document.querySelector(' + JSON.stringify(selector) + ').click()');
      const a = await create(first);
      const checkpoint = async () => {
        const running = (await page('window.electronAPI.studioTasks.list()')).find((task) => task.id === a.id);
        assert.equal(running.runningSince, a.runningSince);
        assert.equal(running.attempt, 1);
        assert.equal(running.percent, 33);
        assert.equal(running.prepare.completedChunks, 2);
      };
      const b = await create(second);
      assert.equal(b.status, 'queued');
      await until("document.querySelector('.task-center__badge')?.textContent==='2'");
      await click(trigger);
      await until("document.querySelectorAll('.task-center__item').length===2");
      assert.equal(await page("document.querySelector('.task-center__trigger').offsetWidth"), 48);
      await capture('panel-1356');
      await page("document.querySelector('.task-center__item--running .task-center__title').click()");
      await until("!!document.querySelector('.studio-progress__minimize')");
      assert.ok(await page("!!document.querySelector('.studio-progress__minimize svg')"));
      await checkpoint();
      assert.equal(await page("document.querySelector('.task-center__badge').textContent"), '1');
      await capture('progress-1356');
      web.reload();
      await wait(500);
      await until("!!document.querySelector('.studio-progress__minimize')");
      await until("document.querySelector('.studio-progress__track')?.getAttribute('aria-valuenow')==='33'");
      await checkpoint();
      assert.equal(calls.length, 1);
      win.setContentSize(880, 700);
      await capture('progress-880');
      await click('.studio-progress__minimize');
      await until(
        "!!document.querySelector('.work-space') && document.querySelector('.task-center__badge')?.textContent==='2'"
      );
      await checkpoint();
      assert.equal(calls.length, 1);
      win.setContentSize(1356, 850);
      await until(
        "document.querySelector('.task-center__trigger')?.getAnimations().length===0 && document.querySelector('.task-center__badge')?.getAnimations().length===0"
      );
      await capture('running-1356');
      // 用页面的实际选择器逐一激活各底部区域的避让规则，无需提交创建表单或调用语音服务。
      assert.deepEqual(
        await page(`(()=>{
        const center=document.querySelector('.task-center')
        const bottom=()=>parseFloat(getComputedStyle(center).bottom)
        const area=document.createElement('div')
        area.append(document.createElement('footer'))
        area.hidden=true
        const values=[bottom()]
        document.body.append(area)
        try {
          for(const name of ['work-create','book-review__footer','role-review__footer','work-cast__footer','episode-stage__composer','global-audio-player']){
            area.className=name
            values.push(bottom())
          }
        }finally{area.remove()}
        return [...values.slice(0,-1), values.at(-1)>values[0]]
      })()`),
        [24, 100, 100, 100, 100, 172, true]
      );
      await click('.app-sidebar__item[aria-label="设置"]');
      await until(
        "!!document.querySelector('.app-settings') && !document.querySelector('.task-center').getClientRects().length"
      );
      await click('.app-settings__back');
      await until(
        "!!document.querySelector('.task-center')?.getClientRects().length && !document.querySelector('.app-settings')"
      );
      await until(
        "document.querySelector('.task-center__trigger')?.getAnimations().length===0 && document.querySelector('.task-center__badge')?.getAnimations().length===0"
      );
      assert.ok(
        await page(`(()=>{
      const trigger=document.querySelector('.task-center__trigger');
      const badge=document.querySelector('.task-center__badge');
      const visible=el=>{
        const r=el.getBoundingClientRect();
        return getComputedStyle(el).opacity==='1' && el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      };
      return visible(trigger)&&visible(badge)&&badge.textContent==='2';
    })()`)
      );
      win.setContentSize(880, 700);
      await click(trigger);
      await until("!!document.querySelector('#task-panel')");
      await page("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
      await until("!document.querySelector('#task-panel')");
      await click(trigger);
      await until("!!document.querySelector('.task-center__item--running .task-center__icon')");
      await click('.task-center__item--running .task-center__icon');
      await until("!!document.querySelector('.task-center__item--paused')");
      await capture('panel-880');
      assert.equal(calls.length, 2);
      await click('.task-center__item--paused .task-center__link--muted');
      await until("document.querySelector('.task-center__badge')?.textContent==='1'");
      await click(trigger);
      const recent = await episodes.createSingle({
        workId: first.workId,
        mode: 'script',
        episodeTitle: '街巷',
        manuscriptText: '旁白：灯影朦胧。',
      });
      await wait(30);
      await page(`(()=>{
        const play=HTMLMediaElement.prototype.play;
        window.testPlayed=[];
        HTMLMediaElement.prototype.play=function(){
          if(this.src.includes('/voice/')){
            this.addEventListener('playing',()=>window.testPlayed.push(decodeURIComponent(this.src.split('/').pop())),{once:true});
          }
          return play.call(this);
        };
      })()`);
      calls[1].resolve({ state: 'succeeded', scriptRev: 1 });
      await until("document.querySelector('.task-center__notice')?.innerText.includes('句重点核对')");
      await until('window.testPlayed.length===1');
      assert.equal((await works.get(first.workId)).lastEditedEpisodeId, recent.episodeId);
      assert.equal((await episodes.get(first.workId, second.episodeId)).episode.lastEditedAtMs, b.createdAtMs);
      assert.ok(await page("!!document.querySelector('.work-space')"));
      await capture('notice-880');
      assert.ok(
        await page(
          "document.querySelector('.task-center__notice strong').getBoundingClientRect().right < document.querySelector('.task-center__notice b').getBoundingClientRect().left"
        )
      );
      await click('.task-center__notice');
      await until("!!document.querySelector('.review')");
      assert.ok(await page("document.querySelector('.review').innerText.includes('老街的灯又亮了')"));
      await click(trigger);
      await click('.task-center__footer button');
      await until("!document.querySelector('.task-center')");
      assert.equal(calls.length, 2);
      const temporary = await episodes.createSingle({
        work: { title: '删除场景', speechEngine: 'qwen' },
        mode: 'script',
        episodeTitle: '开场',
        manuscriptText: '旁白：测试。',
      });
      const queued = await episodes.createSingle({
        workId: temporary.workId,
        mode: 'script',
        episodeTitle: '待办',
        manuscriptText: '旁白：后续。',
      });
      await create(temporary);
      await create(queued);
      await until("document.querySelector('.task-center__badge')?.textContent==='2'");
      assert.equal(calls.length, 3);
      db.exec("CREATE TRIGGER test_rollback BEFORE DELETE ON works BEGIN SELECT RAISE(ABORT,'rollback'); END;");
      await assert.rejects(works.delete(temporary.workId), /rollback/);
      db.exec('DROP TRIGGER test_rollback');
      assert.equal((await page('window.electronAPI.studioTasks.list()')).length, 2, '回滚后保留在途和排队状态');
      await works.delete(temporary.workId);
      await until("!document.querySelector('.task-center')");
      calls[2].resolve({ state: 'paused', reason: 'STOP', message: '已停止' });
      await wait(80);
      assert.equal((await page('window.electronAPI.studioTasks.list()')).length, 0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM studio_tasks WHERE work_id=?').get(temporary.workId).n, 0);
      assert.equal(calls.length, 3, '作品删除后不能派发排队任务');
      assert.deepEqual(await page('window.testPlayed'), ['剧本完成提示音.mp3']);
      // 收起动画中恰好完成，必须留在原集校对，不延迟跳回剧集列表或覆盖刚写入的编辑时间。
      await create(recent);
      await until("document.querySelector('.task-center__badge')?.textContent==='1'");
      await click(trigger);
      await until("!!document.querySelector('.task-center__item--running .task-center__title')");
      await click('.task-center__item--running .task-center__title');
      await until("!!document.querySelector('.studio-progress__minimize')");
      const editedAt = Date.now();
      db.prepare('UPDATE episodes SET last_edited_at=? WHERE work_id=? AND id=?').run(
        editedAt,
        recent.workId,
        recent.episodeId
      );
      await click('.studio-progress__minimize');
      calls[3].resolve({ state: 'succeeded', scriptRev: 1 });
      await until("document.querySelector('.review')?.innerText.includes('灯影朦胧')");
      await wait(550);
      assert.ok(await page("!!document.querySelector('.review') && !document.querySelector('.task-center__notice')"));
      await until("document.querySelector('.task-center__trigger')?.getAnimations().length===0");
      assert.ok(
        await page(
          "document.querySelector('.task-center__trigger').getBoundingClientRect().bottom<=document.querySelector('.review > footer').getBoundingClientRect().top"
        ),
        '校对底栏无遮挡'
      );
      assert.equal((await episodes.get(recent.workId, recent.episodeId)).episode.lastEditedAtMs, editedAt);
      assert.equal(calls.length, 4);
      const durations =
        await page(`Promise.all(['剧本完成提示音','有声剧制作完成提示音'].map(name=>new Promise((resolve,reject)=>{
      const clip=new Audio('./voice/'+name+'.mp3');
      clip.onplaying=()=>{clip.pause();resolve(clip.duration);};
      clip.onerror=()=>reject(new Error('离线音频读取失败'));
      clip.play().catch(reject);
    })))`);
      assert.ok(durations.every((d) => d > 5 && d < 6));
      console.log('任务中心 IPC、刷新、收起、跨集暂停及取消、完成提醒、清除结果和离线音频通过', durations);
      app.quit();
    })
    .catch((error) => {
      console.error(error);
      app.exit(1);
    });
}
