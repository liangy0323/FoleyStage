/** 构建四个包后用 Node 执行本文件。使用临时隔离用户目录连续启动三次 Electron，覆盖 S7.1 返工全部真页面交互、持久化与双端对照截图场景。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const file = fileURLToPath(import.meta.url);

if (!process.versions.electron) {
  const root = mkdtempSync(path.join(tmpdir(), 'foleystage-s71-works-'));
  try {
    const phases = ['create-edit-browse', 'restart-delete-empty', 'post-delete-restart'];
    for (const phase of phases) {
      const env = {
        ...process.env,
        FOLEY_WORKS_ROOT: root,
        FOLEY_WORKS_PHASE: phase,
      };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawnSync(require('electron'), [file, '--user-data-dir=' + root], {
        env,
        stdio: 'inherit',
        windowsHide: true,
        timeout: 90000,
      });
      assert.equal(child.status, 0, `Phase ${phase} exited with ${child.status}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  const { app, BrowserWindow } = require('electron');
  const root = process.env.FOLEY_WORKS_ROOT;
  const phase = process.env.FOLEY_WORKS_PHASE;
  const shotDir = process.env.FOLEY_S71_SHOT_DIR || '';
  assert(root && phase);

  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('mute-audio');

  app
    .whenReady()
    .then(async () => {
      const dist = path.resolve(path.dirname(file), '../../../renderer/dist');
      const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
      initializeDatabase(root);
      const db = getDatabase();
      db.prepare('UPDATE preferences SET work_root = ? WHERE id = 1').run(root);

      // Phase 2 在页面加载前注入 1 条符合状态机的全局个人音色及写入/删除失败模拟触发器，不碰作者正式库。
      if (phase === 'restart-delete-empty') {
        db.exec(`
          UPDATE preferences SET workspace_id = 'ws-s71', speech_secret_ref = 'demo' WHERE id = 1;
          INSERT OR IGNORE INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, created_at, expires_at)
            VALUES ('job-s71-voice', 'design', 'ws-s71', 'qwen', 'hash-s71-voice', '{"schemaVersion":1}', 1, unixepoch()*1000+60000);
          UPDATE generation_jobs SET approved_at = 2, state = 'sending' WHERE id = 'job-s71-voice' AND state = 'planned';
          UPDATE generation_jobs SET state = 'received', provider_request_id = 'req-s71-voice' WHERE id = 'job-s71-voice' AND state = 'sending';
          UPDATE generation_jobs SET state = 'ready', remote_id = 'remote-s71' WHERE id = 'job-s71-voice' AND state = 'received';
          INSERT OR IGNORE INTO voices(id, kind, name, model, remote_id, version, workspace_id, job_id, original_prompt, preview_text, created_at)
            VALUES ('s71-global-voice', 'designed', '全局保留音色', 'qwen', 'remote-s71', '1', 'ws-s71', 'job-s71-voice', '沉稳清晰', '门外响了两下，屋里忽然安静下来。', 10);
        `);
        db.exec(
          "CREATE TEMP TRIGGER sim_s71_create_fail BEFORE INSERT ON works WHEN NEW.title = '触发创建失败' BEGIN SELECT RAISE(ABORT, '模拟数据库写入失败'); END"
        );
        db.exec(
          "CREATE TEMP TRIGGER sim_s71_delete_fail BEFORE DELETE ON works WHEN OLD.synopsis = '北境驿站密信' BEGIN SELECT RAISE(ABORT, '模拟删除事务失败'); END"
        );
      }

      let win;
      const server = createServer(async (req, res) => {
        const parsed = new URL(req.url, 'http://localhost');
        if (req.method === 'POST' && parsed.pathname === '/__test/drop-delete-trigger') {
          db.exec('DROP TRIGGER IF EXISTS temp.sim_s71_delete_fail');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
          return;
        }
        if (req.method === 'POST' && parsed.pathname === '/__test/resize') {
          const w = Number(parsed.searchParams.get('w') || 1366);
          const h = Number(parsed.searchParams.get('h') || 768);
          win.setContentSize(w, h);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
          return;
        }
        if (req.method === 'POST' && parsed.pathname === '/__test/shot') {
          const name = (parsed.searchParams.get('name') || '').replace(/[^a-zA-Z0-9._-]/g, '');
          if (shotDir && name) {
            mkdirSync(shotDir, { recursive: true });
            win.webContents.invalidate();
            await new Promise((resolve) => setTimeout(resolve, 220));
            const image = await win.webContents.capturePage();
            writeFileSync(path.join(shotDir, name), image.toPNG());
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
          return;
        }

        const target = path.resolve(dist, parsed.pathname === '/' ? 'index.html' : parsed.pathname.slice(1));
        if (!target.startsWith(dist + path.sep)) {
          res.writeHead(404);
          res.end();
          return;
        }
        try {
          const bytes = readFileSync(target);
          const mime = {
            '.js': 'text/javascript',
            '.html': 'text/html; charset=utf-8',
            '.css': 'text/css',
            '.svg': 'image/svg+xml',
            '.png': 'image/png',
          };
          res.setHeader('Content-Type', mime[path.extname(target)] ?? 'application/octet-stream');
          res.end(bytes);
        } catch {
          res.writeHead(404);
          res.end();
        }
      });

      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      process.env.RENDERER_DEV_PORT = String(server.address().port);

      const { getPreloadPath, DEV_RENDERER_URL } = require('../../dist/utils/index.js');
      win = new BrowserWindow({
        show: false,
        width: 1366,
        height: 768,
        useContentSize: true,
        backgroundColor: '#121314',
        webPreferences: {
          preload: getPreloadPath(),
          backgroundThrottling: false,
          paintWhenInitiallyHidden: true,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      });
      require('../../dist/infrastructure/window/window-manager.js').configureWindowPermissions(win);
      require('../../dist/infrastructure/window/window-manager.js').getMainWindow = () => win;
      require('../../dist/ipc/index.js').registerIpcHandlers();

      await win.loadURL(DEV_RENDERER_URL);

      const runInPage = async (mode) => {
        const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const assertOk = (ok, label) => {
          if (!ok) throw Error(`[${mode}] ${label} | body=${document.body.innerText.slice(-450)}`);
        };
        const assertNoDevJargon = (label) => {
          const text = document.body.innerText;
          assertOk(
            !/S7\.\d|版本\s*0|离线演示|预览空态|体验《停摆的钟》|整本示例/.test(text),
            `${label} 出现内部或演示文案`
          );
        };
        const list = (selector) => [...document.querySelectorAll(selector)];
        const find = (selector, text = '') =>
          list(selector).find((el) => el.innerText?.includes(text) && el.getClientRects().length);
        const wait = async (fn, label) => {
          for (let i = 0; i < 120; i++) {
            const value = fn();
            if (value) return value;
            await delay(50);
          }
          throw Error(`[${mode}] timeout: ${label} | body=${document.body.innerText.slice(-450)}`);
        };
        const click = async (selector, text = '') => {
          const el = await wait(() => find(selector, text), `click ${selector} ${text}`);
          el.click();
          await delay(100);
        };
        const input = (selector, value) => {
          const el = document.querySelector(selector);
          assertOk(Boolean(el), `missing input ${selector}`);
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const shot = async (name) => {
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          await delay(260);
          await fetch('/__test/shot?name=' + encodeURIComponent(name), { method: 'POST' });
        };
        const resize = async (w, h) => {
          await fetch(`/__test/resize?w=${w}&h=${h}`, { method: 'POST' });
          await delay(280);
        };
        const checkNoOverflow = (label, selectors) => {
          assertOk(
            document.documentElement.scrollWidth <= window.innerWidth + 1,
            `${label} document horizontal overflow`
          );
          for (const sel of selectors) {
            const items = list(sel).filter((el) => el.getClientRects().length);
            assertOk(items.length > 0, `${label} missing ${sel}`);
            assertOk(
              items.every((el) => el.getBoundingClientRect().right <= window.innerWidth + 2),
              `${label} overflow on ${sel}`
            );
          }
        };
        const makePngBlob = async (color) => {
          const canvas = document.createElement('canvas');
          canvas.width = 64;
          canvas.height = 64;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 64, 64);
          return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        };
        const attachFile = (el, blob, name, type) => {
          const dt = new DataTransfer();
          dt.items.add(new File([blob], name, { type: type || blob.type || 'application/octet-stream' }));
          el.files = dt.files;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const statDramaCount = () =>
          Number(find('.studio-overview__stat', '我的有声剧')?.querySelector('strong')?.textContent ?? '-1');
        const statVoiceCount = () =>
          Number(find('.studio-overview__stat', '我的音色')?.querySelector('strong')?.textContent ?? '-1');
        const confirmStory = async () => {
          await click('.story-review__tools button', '暂未设定');
          await wait(()=>find('.engine-picker'), '确认故事档案后选择引擎');
        };

        if (window.__FOLEYSTAGE_DEV__) throw Error('正式端不应暴露演示开关');

        if (mode === 'create-edit-browse') {
          // 1. 首次进入空库首页与有声剧列表空态
          await click('.startup-check__actions button', '跳过');
          await wait(() => !find('.startup-check'), '关闭启动环境检测弹窗');
          await wait(() => find('.entry-card', '整本导入'), '工作台首页');
          await wait(() => statDramaCount() === 0, '空库作品总数为 0');
          assertOk(list('.home-section__title').length === 2, '空库不应展示最近创作区块');
          assertOk(!find('.studio-overview__materials'), '素材统计不应出现');

          await click('.app-sidebar__item', '有声剧');
          await wait(() => find('.drama-hub__empty', '还没有本地有声剧'), '有声剧空态');
          assertOk(Boolean(find('.base-page-header', '本地共 0 部')), '空态总数显示异常');
          assertOk(!find('.base-page-header button', '新建有声剧'), '空态页头不应重复显示新建按钮');
          assertNoDevJargon('有声剧空态');
          await shot('01-hub-empty-1366x768.png');

          // 4. 新建有声剧默认页面 + 7. 更多作品信息展开
          await click('.drama-hub__empty button', '新建有声剧');
          await wait(() => find('.work-create__source', '导入原稿'), '新建有声剧默认页');
          assertOk(find('.work-create footer button', '创建空作品')?.disabled === true, '空剧名应禁用创建空作品');
          assertOk(!document.querySelector('.work-create__more')?.hasAttribute('open'), '更多作品信息默认应收起');
          assertNoDevJargon('新建有声剧默认页');
          await shot('04-create-default-1366x768.png');

          await click('.work-create__more summary');
          await wait(() => document.querySelector('.work-create__more')?.hasAttribute('open'), '展开更多作品信息');
          assertOk(find('.work-fields button', '联网搜索')?.disabled === false, '联网搜索按钮位置正确且已就绪');
          await shot('07-create-more-open-1366x768.png');

          // 5. 工作台「整本导入」入口 + 8b. 上传多章原稿文件、非法文件失败保留输入、切换范围/方式不丢内容
          await click('.app-sidebar__brand');
          await click('.entry-card', '整本导入');
          await wait(
            () => find('.base-page-header', '整本导入') && find('.work-create__source', '整本原稿'),
            '整本导入页'
          );
          assertNoDevJargon('整本导入页');
          await shot('05-create-book-1366x768.png');

          const bookText =
            '第一章 雨夜来电\n窗外下着暴雨，屋里只有钟摆声。\n\n第二章 旧宅密信\n桌上的信封被人拆开了。\n\n第三章 凌晨真相\n天亮之前，所有人都回到了客厅。';
          const fileEl = document.querySelector('.work-create input[type="file"]');
          attachFile(fileEl, new Blob([bookText], { type: 'text/plain' }), '雨夜旧宅.txt', 'text/plain');
          await wait(
            () => find('.work-create__tools', '雨夜旧宅.txt') && find('.work-create__tools', '字'),
            '导入整本原稿'
          );
          assertOk(
            document.querySelector('.work-create__options input[aria-label="作品名称"]')?.value === '雨夜旧宅',
            '应按文件名自动填充作品名称'
          );
          assertOk(find('.work-create footer button', '下一步 · 确认分集')?.disabled, '未选引擎不能提交整本');
          assertOk(!find('.engine-picker'), '确认档案前不能选引擎');
          await confirmStory();
          const help = document.querySelector('button[aria-label="查看引擎对比与费用"]');
          help.focus();
          await click('button[aria-label="查看引擎对比与费用"]');
          await wait(() => find('.base-dialog', '¥138') && find('.base-dialog', '¥15.95'), '未配置也可查看对比');
          await shot('04a-engine-comparison-1366x768.png');
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await wait(() => !find('.base-dialog', '¥138') && document.activeElement === help, '关闭对比并恢复问号焦点');
          assertOk(!document.querySelector('.engine-picker input:checked'), '说明不代选引擎');
          await click('.engine-picker input[value="ark"]');
          const players = [];
          const originalAudio = window.Audio;
          window.Audio = function TrackedAudio(url) {
            const audio = new originalAudio(url);
            players.push(audio);
            return audio;
          };
          try {
            await click('.engine-picker__actions button', '试听同稿样例');
            if (find('.engine-picker__actions', '暂未提供')) {
              assertOk(players.length === 0, '没有同稿样例时不加载音频');
            } else {
              await wait(() => players[0]?.currentTime > 0, '播放千问本地样例');
              await click('.engine-picker__actions button', '试听同稿样例');
              await wait(() => players[1]?.currentTime > 0 && players[0].paused, '火山本地样例与千问互斥播放');
            }
          } finally {
            window.Audio = originalAudio;
          }
          assertOk(document.querySelector('.engine-picker input:checked')?.value === 'ark', '试听不改选择');
          await click('.engine-picker__actions button', '去配置');
          await wait(() => find('.app-settings__back'), '从卡片进入设置');
          assertOk(
            players.every((player) => player.paused),
            '离开时停止试听'
          );
          await click('.app-settings__back');
          await wait(() => !find('.app-settings__back'), '从配置返回');
          assertOk(
            document.querySelector('.engine-picker input:checked')?.value === 'ark' &&
              document.querySelector('.work-create__paper textarea').value === bookText,
            '配置返回保留原稿和引擎'
          );
          assertOk(Boolean(find('.base-segmented__item', '确认分集 · 3')), '应识别出 3 章');
          assertOk(
            find('.work-create footer button', '下一步 · 确认分集')?.disabled === false,
            '整本原稿应进入确认分集且不降级为空作品'
          );
          assertOk(!find('.work-create footer button', '创建空作品'), '有原稿时禁止显示创建空作品');
          await shot('08b-create-uploaded-book-1366x768.png');

          // 上传空文件失败时，必须保留原有正文、文件名与剧名
          attachFile(fileEl, new Blob(['   '], { type: 'text/plain' }), 'empty.txt', 'text/plain');
          await delay(150);
          assertOk(
            document.querySelector('.work-create__paper textarea')?.value === bookText &&
              Boolean(find('.work-create__tools', '雨夜旧宅.txt')),
            '读取空文件失败时冲掉了原有输入'
          );

          // 切换制作范围与制作方式，原稿正文与作品名称不得丢失
          await click('.base-segmented__item', '作为一集');
          await wait(() => Boolean(find('.work-create__options', '首集标题')), '切回作为一集应出现首集标题');
          await click('.base-segmented__item', '忠实演播');
          await delay(80);
          assertOk(
            document.querySelector('.work-create__paper textarea')?.value === bookText &&
              document.querySelector('.work-create__options input[aria-label="作品名称"]')?.value === '雨夜旧宅',
            '切换范围或制作方式丢失了原稿或作品名称'
          );

          // 取消返回有声剧列表，确认不创建任何作品记录
          await click('.work-create footer button', '取消');
          await wait(() => find('.drama-hub__empty', '还没有本地有声剧'), '取消创建不产生作品');
          assertOk((await window.electronAPI.works.list()).length === 0, '取消后数据库必须仍为 0 部作品');

          // 6. 工作台「单集制作」入口 + 8a. 粘贴单集剧本原稿
          await click('.app-sidebar__brand');
          await click('.entry-card', '单集制作');
          await wait(
            () => find('.base-page-header', '单集制作') && find('.work-create__source', '本集原稿'),
            '单集制作页'
          );
          assertNoDevJargon('单集制作页');
          await shot('06-create-single-1366x768.png');

          input(
            '.work-create__paper textarea',
            '旁白：门外响了两下。屋里的人忽然都不说话了。\n林夏：你不是说，他今晚不回来吗？\n周远：我……我说的是明晚。'
          );
          input('.work-create__options input[aria-label="作品名称"]', '停摆的钟');
          await wait(
            () => Boolean(find('.work-create footer button', '创建并制作第 1 集')),
            '单集原稿展示创建并制作第 1 集'
          );
          assertOk(
            Boolean(find('.work-create footer button', '先选角色与音色')) &&
              find('.base-segmented__item', '按剧本制作')?.getAttribute('aria-checked') === 'true',
            '剧本格式应自动建议按剧本制作并显示先选角色与音色'
          );
          await shot('08a-create-pasted-single-1366x768.png');

          assertOk(find('.work-create footer button', '创建并制作第 1 集')?.disabled, '未选引擎不能提交单集');

          // 清空原稿后恢复“创建空作品”，展开更多作品信息填写作者/简介并选预设封面创建第一部空作品
          await click('.work-create__source header button', '清空原稿');
          await wait(() => Boolean(find('.work-create footer button', '创建空作品')), '清空原稿后恢复创建空作品');
          input('.work-create__options input[aria-label="作品名称"]', '停摆的钟');
          await click('.work-create__more summary');
          await wait(() => document.querySelector('.work-create__more')?.hasAttribute('open'), '展开填写更多作品信息');
          input('.work-fields input[aria-label="作者"]', '幕声');
          input('.work-fields textarea[aria-label="作品简介"]', '旧宅钟声骤响，两人在雨夜追查真相');
          const presetBtns = list('.cover-picker__options button');
          assertOk(presetBtns.length === 8, '应有 8 张预设封面');
          presetBtns[1].click();
          await delay(80);
          await confirmStory();
          await click('.engine-picker input[value="qwen"]');
          await click('.work-create footer button', '创建空作品');

          // 9. 验证创建空作品后的作品空间（含故事档案双栏面板，无原稿目录 Tab，无开发阶段文案）
          await wait(() => find('.drama-hero__title', '停摆的钟'), '进入第一部作品空间');
          await click('button[aria-label="配音引擎设置"]');
          await click('.engine-picker input[value="ark"]');
          await click('.base-dialog__footer button', '取消');
          assertOk(Boolean(find('.drama-hero__source', '千问 Next')), '取消改选保留原引擎');
          await click('button[aria-label="配音引擎设置"]');
          await click('.engine-picker input[value="ark"]');
          await click('.base-dialog__footer button', '确认更换');
          await wait(() => find('.drama-hero__source', '火山 Seed-Audio'), '改选保存');
          assertOk(Boolean(find('.drama-hero__source', '有声剧')), '空作品来源标签应为有声剧');
          assertOk(Boolean(find('.drama-hero__meta', '0 集')), '空作品应为 0 集');
          assertOk(Boolean(find('.drama-hero__meta', '1 位角色')), '空作品应自动建立 1 位独立旁白');
          assertOk(Boolean(find('.work-space__panel', '拿到第一集原稿后，可以随时添加。')), '零集空态文案应与原型一致');
          assertOk(!find('.base-segmented__item', '原稿目录'), '空作品不应显示原稿目录 Tab');
          assertNoDevJargon('空作品作品空间-剧集');
          await shot('09a-work-space-empty-1366x768.png');
          await click('.base-page-header button', '角色管理');
          await click('.role-card button', '选择音色');
          await wait(() => find('.voice-picker__tab', '内置音色'), '火山角色选声');
          assertOk(!find('.voice-picker', '全局保留音色') && !find('.voice-picker__tab', '音色克隆'), '跨平台音色隔离');
          input('.voice-picker input', '悬疑解说');
          await wait(() => list('.voice-item').length === 1, '搜索旁白');
          await click('.voice-item__select');
          await click('.voice-picker__actions button','确认选择');
          await wait(() => find('.role-card','悬疑解说'), '确认后绑定');
          await click('.base-dialog__close');
          await wait(() => !find('.work-cast'), '退出选角');

          await click('.base-segmented__item', '故事档案');
          await wait(
            () => find('.story-partner', '故事与大纲') && find('.story-partner', 'AI 编剧'),
            '故事档案双栏布局'
          );
          assertOk(Boolean(find('.story-partner', '故事背景与人物关系暂未设定')), '已确认的未定说明应保存在首版档案');
          assertNoDevJargon('空作品作品空间-故事档案');
          await shot('09b-work-space-outline-1366x768.png');

          const firstList = await window.electronAPI.works.list();
          assertOk(firstList.length === 1, '首部作品落库数量异常');
          const firstDetail = await window.electronAPI.works.get(firstList[0].id);
          assertOk(
            firstDetail &&
              firstDetail.episodeCount === 0 &&
              firstDetail.characterCount === 1 &&
              firstDetail.manuscriptCount === 0 &&
              firstDetail.bookRev === 1 &&
              firstDetail.outlineMd?.includes('故事背景与人物关系暂未设定') &&
              firstDetail.characters[0]?.id === 'narrator' &&
              firstDetail.characters[0]?.roleType === 'narrator' &&
              firstDetail.hasCustomCover === true,
            '首部作品详情或旁白结构异常'
          );

          // 再创建两部同名作品
          const createEmptyViaUi = async (title, author, synopsis) => {
            await click('.base-page-header button[aria-label="返回有声剧列表"]');
            await wait(() => find('.base-page-header button', '新建有声剧'), '回到有声剧列表');
            await delay(40);
            await click('.base-page-header button', '新建有声剧');
            await wait(() => find('.work-create__source'), '打开新建页');

            input('.work-create__options input[aria-label="作品名称"]', title);
            await click('.work-create__more summary');
            await wait(() => document.querySelector('.work-create__more')?.hasAttribute('open'), '展开填资料');
            input('.work-fields input[aria-label="作者"]', author);
            input('.work-fields textarea[aria-label="作品简介"]', synopsis);
            await confirmStory();
            await click('.engine-picker input[value="qwen"]');
            await click('.work-create footer button', '创建空作品');
            await wait(() => find('.drama-hero__title', title), '进入新作品空间 ' + title);
          };

          await createEmptyViaUi('夜雨茶馆', '林青', '江南雨夜旧账');
          await createEmptyViaUi('夜雨茶馆', '沈舟', '北境驿站密信');

          await click('.base-page-header button[aria-label="返回有声剧列表"]');
          await wait(() => list('.drama-row').length === 3, '列表展示 3 部作品');
          assertOk(Boolean(find('.base-page-header', '本地共 3 部')), '列表总数应为 3 部');
          await shot('02-hub-list-1366x768.png');

          // 3a & 3b. 验证列表操作菜单（重命名 / 更换封面 / 恢复默认封面 / 删除有声剧）与轻量重命名弹框
          const clockRow = await wait(() => find('.drama-row', '停摆的钟'), '定位停摆的钟行');
          clockRow.querySelector('.drama-actions > button').click();
          await delay(120);
          const openPopover = list('.drama-actions__menu').find((el) => el.matches(':popover-open'));
          assertOk(
            Boolean(openPopover) &&
              openPopover.innerText.includes('重命名') &&
              openPopover.innerText.includes('更换封面') &&
              openPopover.innerText.includes('恢复默认封面') &&
              openPopover.innerText.includes('删除有声剧'),
            '作品更多菜单项与原型不符'
          );
          await shot('03a-actions-menu-1366x768.png');

          [...openPopover.querySelectorAll('button')].find((b) => b.innerText.includes('重命名')).click();
          await wait(() => find('.base-dialog', '重命名有声剧'), '打开轻量重命名弹框');
          await shot('03b-rename-dialog-1366x768.png');
          input('.base-dialog input[aria-label="剧名"]', '停摆的钟 · 修订版');
          await click('.base-dialog button', '保存');
          await wait(() => find('.drama-row', '停摆的钟 · 修订版'), '列表名称已更新');

          // 在列表更换自定义 PNG 封面
          const updatedClockRow = find('.drama-row', '停摆的钟 · 修订版');
          const prevCoverSrc = updatedClockRow.querySelector('.drama-row__cover img')?.src || '';
          const coverBlob = await makePngBlob('#2dd4bf');
          attachFile(
            updatedClockRow.querySelector('.drama-actions input[type="file"]'),
            coverBlob,
            'custom-cover.png',
            'image/png'
          );
          await wait(() => {
            const nextSrc = find('.drama-row', '停摆的钟 · 修订版')?.querySelector('.drama-row__cover img')?.src || '';
            return nextSrc !== prevCoverSrc && nextSrc.startsWith('data:image/png');
          }, '上传自定义封面已生效');

          // 在作品空间通过顶部编辑按钮修改作品简介
          find('.drama-row', '停摆的钟 · 修订版').querySelector('.drama-row__title').click();
          await wait(() => find('.drama-hero__title', '停摆的钟 · 修订版'), '进入作品空间编辑简介');
          await click('.drama-hero__tools button[aria-label="编辑作品信息"]');
          await wait(() => find('#drama-hero-edit'), '打开作品空间编辑信息弹窗');
          input('#drama-hero-edit textarea[aria-label="作品简介"]', '修订后的旧宅谜案与雨夜真相');
          await click('button[form="drama-hero-edit"]', '保存');
          await wait(() => find('.drama-hero__desc', '修订后的旧宅谜案与雨夜真相'), '作品简介更新成功');
          await click('.base-page-header button[aria-label="返回有声剧列表"]');
          await wait(() => list('.drama-row').length === 3, '返回列表验证搜索');

          // 验证搜索（标题、简介、作者不入检、无结果复位、搜索期间总数不变）
          const searchSel = '.drama-hub__tools input';
          input(searchSel, '夜雨茶馆');
          await wait(() => list('.drama-row').length === 2, '按剧名搜出两部同名剧');
          assertOk(Boolean(find('.base-page-header', '本地共 3 部')), '搜索不应改变本地总数');
          input(searchSel, '修订后的旧宅');
          await wait(
            () => list('.drama-row').length === 1 && Boolean(find('.drama-row', '停摆的钟 · 修订版')),
            '按修订简介检索'
          );
          input(searchSel, '林青');
          await wait(() => Boolean(find('.drama-hub__empty', '没有找到匹配的有声剧')), '作者不参与检索');
          await click('.drama-hub__empty button', '查看全部有声剧');
          await wait(() => list('.drama-row').length === 3, '清空搜索恢复全部 3 部');
          checkNoOverflow('drama-hub-1366', ['.drama-row']);

          // 验证首页最近两部排序 & 单纯浏览第三部保序
          await click('.app-sidebar__brand');
          await wait(() => statDramaCount() === 3 && list('.recent-card').length === 2, '首页同步 3 部且展示最近 2 部');
          const orderedBefore = (await window.electronAPI.works.list()).map((w) => w.id);
          await click('.app-sidebar__item', '有声剧');
          await wait(() => list('.drama-row').length === 3, '进入列表浏览第三部');
          list('.drama-row')[2].querySelector('.drama-row__title').click();
          await wait(() => find('.drama-hero__desc', '江南雨夜旧账'), '浏览第三部作品空间');
          await click('.app-sidebar__brand');
          await wait(() => list('.recent-card').length === 2, '返回首页核对最近两部');
          const orderedAfter = (await window.electronAPI.works.list()).map((w) => w.id);
          assertOk(
            JSON.stringify(orderedAfter) === JSON.stringify(orderedBefore),
            '单纯浏览第三部作品改变了最近编辑排序'
          );

          // 10. 1366x768 收起侧栏布局对照截图
          await click('[aria-label="收起侧栏"]');
          await delay(300);
          checkNoOverflow('home-collapsed-1366', ['.entry-card', '.recent-card', '.studio-overview__stat']);
          await click('.app-sidebar__item[aria-label="有声剧"]');
          await wait(() => list('.drama-row').length === 3, '收起侧栏浏览有声剧列表');
          checkNoOverflow('drama-hub-collapsed-1366', ['.drama-row']);
          await shot('10-collapsed-sidebar-1366x768.png');
          await click('[aria-label="展开侧栏"]');
          await delay(250);

          return { count: 3, topTwo: orderedAfter.slice(0, 2) };
        }

        if (mode === 'restart-delete-empty') {
          // 完全退出重启后验证持久化 + 1920x1080 宽屏对照截图
          await wait(() => statDramaCount() === 3 && statVoiceCount() === 1, '重启后恢复 3 部作品与 1 个全局音色');
          await wait(() => list('.recent-card').length === 2, '重启后恢复最近创作 2 部');
          assertOk(
            (await window.electronAPI.works.list()).some((work) => work.speechEngine === 'ark'),
            '重启保留改选后的火山引擎'
          );
          assertOk(
            list('.recent-card .recent-card__title strong')[0]?.textContent?.trim() === '停摆的钟 · 修订版',
            '重启后最近首位作品未持久化'
          );

          await resize(1920, 1080);
          await click('.app-sidebar__item', '有声剧');
          await wait(() => list('.drama-row').length === 3, '宽屏有声剧列表 3 部');
          checkNoOverflow('drama-hub-wide-1920', ['.drama-row']);
          await shot('02-hub-list-1920x1080.png');

          await click('.base-page-header button', '新建有声剧');
          await wait(() => find('.work-create__source'), '宽屏新建页');
          checkNoOverflow('work-create-wide-1920', ['.work-create__source', '.work-create__more']);
          await shot('04-create-default-1920x1080.png');
          await click('.work-create__more summary');
          await wait(() => document.querySelector('.work-create__more')?.hasAttribute('open'), '宽屏展开更多作品信息');
          await shot('07-create-more-open-1920x1080.png');

          assertOk(!document.querySelector('.engine-picker input:checked'), '仅配置千问也不预选');

          // 模拟创建写入失败 -> 回滚且零脏数据
          input('.work-create__options input[aria-label="作品名称"]', '触发创建失败');
          await confirmStory();
          await click('.engine-picker input[value="qwen"]');
          await click('.work-create footer button', '创建空作品');
          await wait(() => find('.work-create__error', '创建作品失败'), '展示创建写入失败提示');
          assertOk((await window.electronAPI.works.list()).length === 3, '创建失败后不应产生半成品作品');

          await resize(1366, 768);
          await click('.work-create footer button', '取消');
          await wait(() => list('.drama-row').length === 3, '取消返回后仍为 3 部');

          // 取消删除、模拟删除失败回滚与重试删除同名其一
          const openRowDelete = async (row) => {
            row.querySelector('.drama-actions > button').click();
            await delay(100);
            const openPopover = list('.drama-actions__menu').find((el) => el.matches(':popover-open'));
            assertOk(Boolean(openPopover), '未打开更多操作菜单');
            [...openPopover.querySelectorAll('button')].find((b) => b.innerText.includes('删除有声剧')).click();
            await wait(() => find('.base-confirm', '永久删除'), '打开永久删除确认框');
          };

          await openRowDelete(list('.drama-row')[1]);
          await click('.base-confirm button', '取消');
          await wait(() => !find('.base-confirm'), '取消关闭确认框');
          assertOk(list('.drama-row').length === 3, '取消删除后数量变化');

          await openRowDelete(list('.drama-row')[1]);
          await click('.base-confirm button', '确认删除');
          await wait(() => !find('.base-confirm'), '删除失败关闭确认框');
          await delay(200);
          assertOk(list('.drama-row').length === 3, '删除失败后不应移除原作品');

          await fetch('/__test/drop-delete-trigger', { method: 'POST' });
          await openRowDelete(list('.drama-row')[1]);
          await click('.base-confirm button', '确认删除');
          await wait(() => list('.drama-row').length === 2, '重试删除同名作品成功');

          const afterDeleteOne = await window.electronAPI.works.list();
          assertOk(
            afterDeleteOne.length === 2 &&
              afterDeleteOne.some((w) => w.title === '夜雨茶馆' && w.synopsis === '江南雨夜旧账') &&
              !afterDeleteOne.some((w) => w.synopsis === '北境驿站密信'),
            '同名删除隔离异常'
          );

          await click('.app-sidebar__brand');
          await wait(() => statDramaCount() === 2 && statVoiceCount() === 1, '首页同步为 2 部且全局音色不变');
          assertOk(!find('.studio-overview__materials'), '素材统计不应出现');

          // 删除剩余两部（最后一部从作品空间删除）
          await click('.app-sidebar__item', '有声剧');
          await wait(() => list('.drama-row').length === 2, '回到列表删除倒数第二部');
          await openRowDelete(list('.drama-row')[1]);
          await click('.base-confirm button', '确认删除');
          await wait(() => list('.drama-row').length === 1, '剩余最后 1 部');

          list('.drama-row')[0].querySelector('.drama-row__title').click();
          await wait(() => find('.drama-hero__title', '停摆的钟 · 修订版'), '进入最后一部作品空间');
          document.querySelector('.drama-hero__tools .drama-actions > button').click();
          await delay(100);
          const heroMenu = list('.drama-actions__menu').find((el) => el.matches(':popover-open'));
          [...heroMenu.querySelectorAll('button')].find((b) => b.innerText.includes('删除有声剧')).click();
          await wait(() => find('.base-confirm', '停摆的钟 · 修订版'), '作品空间删除确认');
          await click('.base-confirm button', '确认删除');

          await wait(() => find('.drama-hub__empty', '还没有本地有声剧'), '删除最后一部后返回列表空态');
          await click('.app-sidebar__brand');
          await wait(() => statDramaCount() === 0 && statVoiceCount() === 1, '删空后首页归零且全局音色保留');
          assertOk(
            list('.recent-card').length === 0 && list('.home-section__title').length === 2,
            '删空后隐藏最近创作'
          );
          assertOk(!find('.studio-overview__materials'), '素材统计不应出现');

          return { remaining: 0, stats: await window.electronAPI.library.stats() };
        }

        // Phase 3: 删除后重启复验
        await wait(() => statDramaCount() === 0 && statVoiceCount() === 1, '删空重启后空态与全局音色保留');
        assertOk(
          list('.recent-card').length === 0 && list('.home-section__title').length === 2,
          '重启后保持无最近创作'
        );
        assertOk(!find('.studio-overview__materials'), '素材统计不应出现');
        await click('.app-sidebar__item', '有声剧');
        await wait(() => find('.drama-hub__empty', '还没有本地有声剧'), '重启后列表仍为空态');
        return { restartedEmpty: true, stats: await window.electronAPI.library.stats() };
      };

      const result = await win.webContents.executeJavaScript(
        '(' + runInPage.toString() + ')(' + JSON.stringify(phase) + ')',
        true
      );

      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      if (phase === 'create-edit-browse') {
        assert.equal(db.prepare('SELECT count(*) AS n FROM works').get().n, 3);
        assert.equal(db.prepare("SELECT count(*) AS n FROM characters WHERE role_type = 'narrator'").get().n, 3);
        assert.equal(db.prepare('SELECT count(*) AS n FROM episodes').get().n, 0);
      } else {
        assert.equal(db.prepare('SELECT count(*) AS n FROM works').get().n, 0);
        assert.equal(db.prepare('SELECT count(*) AS n FROM characters').get().n, 0);
        assert.equal(db.prepare("SELECT count(*) AS n FROM voices WHERE id = 's71-global-voice'").get().n, 1);
      }

      console.log('S7.1', phase, result);
      win.destroy();
      server.close();
      closeDatabase();
      app.quit();
    })
    .catch((error) => {
      console.error(error);
      app.exit(1);
    });
}
