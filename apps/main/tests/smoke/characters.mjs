/** 构建四个包后用 Node 执行本文件。使用临时隔离用户目录连续启动两次 Electron，覆盖 S7.2 角色与音色绑定全部真页面交互、持久化、删除解绑与双端对照截图场景。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
  const root = mkdtempSync(path.join(tmpdir(), 'foleystage-s72-cast-'));
  try {
    const phases = ['cast-and-bind', 'restart-and-voice-delete'];
    for (const phase of phases) {
      const env = {
        ...process.env,
        FOLEY_CAST_ROOT: root,
        FOLEY_CAST_PHASE: phase,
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
  const root = process.env.FOLEY_CAST_ROOT;
  const phase = process.env.FOLEY_CAST_PHASE;
  const shotDir = process.env.FOLEY_S72_SHOT_DIR || '';
  assert(root && phase);

  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('mute-audio');

  const makeSilentWav = () => {
    const bytes = Buffer.alloc(44 + 48000);
    bytes.write('RIFF');
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write('WAVEfmt ', 8);
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(24000, 24);
    bytes.writeUInt32LE(48000, 28);
    bytes.writeUInt16LE(2, 32);
    bytes.writeUInt16LE(16, 34);
    bytes.write('data', 36);
    bytes.writeUInt32LE(bytes.length - 44, 40);
    return bytes;
  };

  app
    .whenReady()
    .then(async () => {
      const dist = path.resolve(path.dirname(file), '../../../renderer/dist');
      const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
      const { createWorksService } = require('../../dist/modules/works/index.js');
      const { SettingsService } = require('../../dist/modules/settings/service.js');
      const { systemSecretCodec } = require('../../dist/modules/settings/secrets.js');
      const { storeAudio } = require('../../dist/infrastructure/storage/index.js');
      const { qwenTransport, PLUS } = require('../../dist/modules/voices/qwen.js');

      initializeDatabase(root);
      const db = getDatabase();
      db.prepare('UPDATE preferences SET work_root = ? WHERE id = 1').run(root);

      const wavBytes = makeSilentWav();
      let posts = 0;
      let downloads = 0;

      qwenTransport.post = async (_config, action, body) => {
        if(body.input.action==='delete_voice'){
          assert.equal(phase,'restart-and-voice-delete');
          assert.equal(_config.workspaceId,'ws-s72');
          assert.match(body.input.voice_id,/^remote-/);
          return {status:200,body:{request_id:'del',output:{}}};
        }
        posts += 1;
        assert.equal(phase, 'cast-and-bind', '重启阶段不应发起任何云端请求');
        assert.equal(action, 'customization');
        assert.equal(body.input.voice_prompt, '中年男声，语速偏慢，尾音微沉，像在雨夜炉边娓娓道来');
        assert.equal('gender' in body.input, false);
        assert.equal('age' in body.input, false);
        assert.equal(body.input.preview_text, '旧钟停下的时候，窗外的雨声也跟着停了。');
        return {
          status: 200,
          body: {
            request_id: 's72-local-' + posts,
            output: {
              voice_id: 'qwen-s72-narrator-' + posts,
              target_model: PLUS,
              preview_audio: { data: wavBytes.toString('base64') },
            },
          },
        };
      };

      qwenTransport.download = async () => {
        downloads += 1;
        assert.equal(phase, 'cast-and-bind', '重启阶段不应发起任何外网样音下载');
        return wavBytes;
      };

      // Phase 1 初始化一条既有个人音色、隔离本地语音配置与两部空作品，不触碰任何真实云端或作者正式库。
      if (phase === 'cast-and-bind') {
        new SettingsService(db, systemSecretCodec).apply({
          type: 'saveSpeech',
          draft: {
            workspaceId: 'ws-s72',
            apiKey: 'sk-s72-isolated-local-mock',
            proxyMode: 'direct',
            customProxyUrl: '',
          },
        });
        const sampleAssetId = await storeAudio(db, root, 'voices', wavBytes, 'wav');
        for (const [label, sex] of [['清冷女声', 'female'], ['沉稳男声', 'male']]) {
          const voiceId = randomUUID();
          db.exec(`
            INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, result_asset_id, receipt_json, created_at, expires_at)
              VALUES ('job-${voiceId}', 'design', 'ws-s72', '${PLUS}', 'hash-${voiceId}', '{"schemaVersion":1}', '${sampleAssetId}', '{"durationMs":1000}', 1, unixepoch()*1000+60000);
            UPDATE generation_jobs SET approved_at = 2, state = 'sending' WHERE id = 'job-${voiceId}';
            UPDATE generation_jobs SET state = 'received', provider_request_id = 'req-${voiceId}' WHERE id = 'job-${voiceId}';
            UPDATE generation_jobs SET state = 'ready', remote_id = 'remote-${voiceId}' WHERE id = 'job-${voiceId}';
          `);
          db.prepare(
            `INSERT INTO voices(id, kind, name, model, remote_id, version, workspace_id, job_id, gender, age_band, style, original_prompt, preview_text, sample_asset_id, created_at)
             VALUES (?, 'designed', ?, ?, 'remote-${voiceId}', '1', 'ws-s72', 'job-${voiceId}', ?, 'young', '清冷克制、理性沉着', '清冷克制，语速平稳，适合理性角色', '门外响了两下，屋里忽然安静下来。', ?, 5000)`
          ).run(voiceId, label, PLUS, sex, sampleAssetId);
        }
        const worksService = createWorksService(db);
        await worksService.create({ speechEngine: 'qwen', title: '停摆的钟', author: '幕声', synopsis: '旧宅雨夜钟声骤响' });
        await worksService.create({ speechEngine: 'qwen', title: '夜雨茶馆', author: '林青', synopsis: '江南雨夜茶馆旧账' });
      }

      let win;
      const server = createServer(async (req, res) => {
        const parsed = new URL(req.url, 'http://localhost');
        if (req.method === 'GET' && parsed.pathname === '/__test/counters') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ posts, downloads }));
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
            await new Promise((resolve) => setTimeout(resolve, 320));
            await win.webContents.capturePage();
            win.webContents.invalidate();
            await new Promise((resolve) => setTimeout(resolve, 120));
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
            '.webp': 'image/webp',
            '.ico': 'image/x-icon',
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
          if (!ok) throw Error(`[${mode}] ${label} | body=${document.body.innerText.slice(-500)}`);
        };
        const assertNoDevJargon = (label) => {
          const text = document.body.innerText;
          assertOk(!/S7\.\d|版本\s*0|离线演示|预览空态/.test(text), `${label} 出现内部或演示文案`);
        };
        const list = (selector) => [...document.querySelectorAll(selector)];
        const visible = (selector) => list(selector).filter((el) => el.getClientRects().length);
        const find = (selector, text = '') =>
          visible(selector).find((el) => (text ? el.innerText?.includes(text) : true));
        const findDialog = (title) =>
          visible('.base-dialog').find((el) => el.querySelector('.base-dialog__title')?.textContent?.trim() === title);
        const wait = async (fn, label) => {
          for (let i = 0; i < 120; i++) {
            const value = fn();
            if (value) return value;
            await delay(50);
          }
          throw Error(`[${mode}] timeout: ${label} | body=${document.body.innerText.slice(-500)}`);
        };
        const click = async (selector, text = '') => {
          const el = await wait(() => find(selector, text), `click ${selector} ${text}`);
          el.click();
          await delay(110);
        };
        const setField = (el, value) => {
          assertOk(Boolean(el), 'missing field element');
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const shot = async (name) => {
          await delay(480);
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          await fetch('/__test/shot?name=' + encodeURIComponent(name), { method: 'POST' });
        };
        const resize = async (w, h) => {
          await fetch(`/__test/resize?w=${w}&h=${h}`, { method: 'POST' });
          await delay(280);
        };
        const counters = async () => (await fetch('/__test/counters')).json();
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

        if (mode === 'cast-and-bind') {
          await click('.startup-check__actions button', '跳过');
          await wait(() => !find('.startup-check'), '关闭启动检测');
          await wait(() => statDramaCount() === 2 && statVoiceCount() === 2, '初始已有 2 部作品和 2 个个人音色');

          // 进入有声剧列表 -> 打开《停摆的钟》作品空间
          await click('.app-sidebar__item', '有声剧');
          await wait(() => find('.drama-row', '停摆的钟'), '列表展示停摆的钟');
          find('.drama-row', '停摆的钟').querySelector('.drama-row__title').click();
          await wait(() => find('.drama-hero__title', '停摆的钟'), '进入停摆的钟作品空间');
          assertOk(Boolean(find('.drama-hero__meta', '1 位角色')), '初始角色数应为 1 位');

          // 打开「角色管理」弹窗
          await click('.base-page-header button', '角色管理');
          await wait(() => find('.work-cast', '添加角色'), '打开角色管理弹窗');
          assertNoDevJargon('角色管理初始状态');
          assertOk(visible('.role-card').length === 1, '空作品初始仅 1 位旁白角色');

          const narratorImgA = visible('.role-card')[0].querySelector('img')?.getAttribute('src') || '';
          assertOk(Boolean(narratorImgA), '旁白应展示共用麦克风头像');
          assertOk(!visible('.role-card')[0].querySelector('.role-card__name small'), '旁白默认名不重复显示徽章');

          // 编辑本剧旁白
          visible('.role-card')[0].querySelector('.role-card__profile').click();
          const narratorDialog = await wait(() => findDialog('编辑本剧旁白'), '打开编辑本剧旁白弹框');
          await shot('02-edit-narrator-1366x768.png');
          assertOk(!narratorDialog.innerText.includes('删除角色'), '旁白编辑框绝不能提供删除角色');
          assertOk(!narratorDialog.innerText.includes('上传头像'), '旁白编辑框绝不能提供自定义头像上传');
          setField(narratorDialog.querySelector('input[aria-label="本剧称呼"]'), '旧宅说书人');
          setField(
            narratorDialog.querySelector('textarea[aria-label="旁白风格"]'),
            '语速偏慢，尾音微沉，像在雨夜炉边娓娓道来'
          );
          setField(narratorDialog.querySelector('input[aria-label="别称"]'), '讲述者');
          await click('.work-cast__footer button', '保存角色');
          await wait(() => find('.role-card', '旧宅说书人'), '旁白称呼更新为旧宅说书人');
          assertOk(
            visible('.role-card')[0].querySelector('.role-card__name small')?.textContent?.trim() === '旁白',
            '旁白改名后应显示旁白徽章'
          );

          // 添加角色：先校验禁止将普通角色命名为“旁白”
          await click('.work-cast__head button', '添加角色');
          const addDialog = await wait(() => findDialog('添加角色'), '打开添加角色弹框');
          await shot('03-add-character-1366x768.png');
          setField(addDialog.querySelector('input[aria-label="姓名"]'), '旁白');
          await click('.work-cast__footer button', '保存角色');
          await wait(() => find('.work-cast__error', '「旁白」是全剧自带的角色'), '拦截普通角色使用旁白名');
          assertOk(visible('.role-card').length === 1, '非法命名不应写入角色');

          // 添加主角「林夏」
          setField(addDialog.querySelector('input[aria-label="姓名"]'), '林夏');
          [...addDialog.querySelectorAll('.base-segmented__item')].find((b) => b.innerText.includes('主角')).click();
          setField(addDialog.querySelector('input[aria-label="别称"]'), '夏夏，林记者');
          setField(addDialog.querySelector('input[aria-label="性格描述"]'), '冷静理性，熟人面前带点克制幽默');
          await click('.work-cast__footer button', '保存角色');
          await wait(() => find('.role-card', '林夏'), '成功添加角色林夏');

          // 添加带自定义头像的配角「周远」
          await click('.work-cast__head button', '添加角色');
          const addDialog2 = await wait(() => findDialog('添加角色'), '再次打开添加角色弹框');
          setField(addDialog2.querySelector('input[aria-label="姓名"]'), '周远');
          [...addDialog2.querySelectorAll('.base-segmented__item')].find((b) => b.innerText.includes('配角')).click();
          setField(addDialog2.querySelector('input[aria-label="性格描述"]'), '口是心非，紧张时爱找借口');
          const avatarBlob = await makePngBlob('#0ea5e9');
          attachFile(addDialog2.querySelector('input[type="file"]'), avatarBlob, 'zhouyuan.png', 'image/png');
          await wait(() => addDialog2.innerText.includes('更换头像'), '自定义头像预览就绪');
          await click('.work-cast__footer button', '保存角色');
          await wait(() => find('.role-card', '周远'), '成功添加带头像的周远');
          assertOk(visible('.role-card').length === 3, '当前作品应有 3 位角色');
          assertOk(Boolean(find('.drama-hero__meta', '3 位角色')), '作品空间顶部角色计数应实时同步为 3 位');

          // 林夏：打开音色选择器 -> 试听个人音色 -> 取消 -> 必须仍为未绑定
          const linCard = () => find('.role-card', '林夏');
          linCard().querySelector('button[aria-label="林夏选择音色"]').click();
          await wait(() => find('.voice-picker', '清冷女声'), '打开林夏音色选择器');
          assertNoDevJargon('音色选择器');
          await shot('04-voice-picker-1366x768.png');

          find('.voice-item', '清冷女声').querySelector('.voice-item__play').click();
          await wait(() => Boolean(find('.global-audio-player', '清冷女声')), '音色选择器内试听个人音色');
          await click('.voice-picker__actions button', '取消');
          await wait(() => !find('.voice-picker'), '取消关闭音色选择器');
          assertOk(Boolean(linCard().querySelector('button[aria-label="林夏选择音色"]')), '仅试听后取消绝不能绑定音色');

          // 林夏：重新打开并确认选择「清冷女声」
          linCard().querySelector('button[aria-label="林夏选择音色"]').click();
          await wait(() => find('.voice-picker', '清冷女声'), '再次打开音色选择器');
          find('.voice-item', '清冷女声').querySelector('.voice-item__select').click();
          await delay(80);
          await click('.voice-picker__actions button', '确认选择');
          await wait(() => !find('.voice-picker'), '确认绑定后关闭音色选择器');
          await wait(() => Boolean(linCard().querySelector('.role-card__voice.has-voice')), '林夏卡片显示已选音色');
          assertOk(
            linCard().querySelector('.role-card__voice.has-voice')?.innerText.includes('清冷女声'),
            '林夏已选音色名称不符'
          );
          assertOk(!linCard().innerText.includes('设计音色'), '已选音色后隐藏设计音色入口，保留更换入口');

          // 周远：打开音色选择器 -> 使用个人音色 -> 双击「沉稳男声」完成绑定并卡片直听
          const zhouCard = () => find('.role-card', '周远');
          zhouCard().querySelector('button[aria-label="周远选择音色"]').click();
          await wait(() => find('.voice-picker__tab', '音色设计'), '打开周远音色选择器');
          assertOk(!find('.voice-picker__tab', '内置声音'), '选角不应展示内置声音');
          await wait(() => find('.voice-item', '沉稳男声'), '个人音色列表展示沉稳男声');
          find('.voice-item', '沉稳男声')
            .querySelector('.voice-item__select')
            .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
          await wait(() => !find('.voice-picker'), '双击个人音色直接确认绑定');
          await wait(
            () => Boolean(zhouCard().querySelector('.role-card__voice.has-voice')?.innerText.includes('沉稳男声')),
            '周远绑定沉稳男声成功'
          );
          zhouCard().querySelector('.role-card__voice.has-voice').click();
          await wait(() => Boolean(find('.global-audio-player', '沉稳男声')), '卡片上可直接试听个人音色');
          document.querySelector('.global-audio-player .audio-actions button:last-child')?.click();
          await delay(100);

          // 本剧旁白（旧宅说书人）：点击「设计音色」验证 S4.1 预填、取消不发起请求，再确认走本地替身创建并自动绑定
          const narratorCard = () => find('.role-card', '旧宅说书人');
          narratorCard().querySelector('button[aria-label="旧宅说书人设计音色"]').click();
          const designDialog = await wait(() => findDialog('为「旧宅说书人」设计专属声音'), '打开本剧旁白设计音色弹窗');
          assertOk(
            designDialog.querySelector('.voice-design-form__row input')?.value === '停摆的钟 · 旧宅说书人',
            '旁白设计音色默认名称应为 剧名 · 本剧称呼'
          );
          assertOk(
            designDialog.querySelector('#voice-design-prompt')?.value === '语速偏慢，尾音微沉，像在雨夜炉边娓娓道来',
            '旁白设计音色应预填本剧旁白风格'
          );
          assertOk(
            designDialog.querySelector('#voice-design-preview')?.value === '',
            '无原稿时不应自动填入无关试镜台词'
          );
          // 先点取消 -> 确认零云端请求、旁白仍未绑定
          [...designDialog.querySelectorAll('button')].find((b) => b.innerText.trim() === '取消').click();
          await wait(() => !findDialog('为「旧宅说书人」设计专属声音'), '取消设计音色弹窗');
          assertOk((await counters()).posts === 0, '取消设计音色不应发起任何生成请求');
          assertOk(!narratorCard().querySelector('.role-card__voice.has-voice'), '取消设计音色不应绑定');

          // 再次打开并确认保存并绑定角色（走本地隔离 mock，无真实云端扣费）
          narratorCard().querySelector('button[aria-label="旧宅说书人设计音色"]').click();
          await wait(() => findDialog('为「旧宅说书人」设计专属声音'), '再次打开设计音色弹窗');
          const form=findDialog('为「旧宅说书人」设计专属声音');
          const preview=form.querySelector('#voice-design-preview');
          preview.value='旧钟停下的时候，窗外的雨声也跟着停了。';
          preview.dispatchEvent(new Event('input',{bubbles:true}));
          for(const [idx,selector] of [...form.querySelectorAll('.voice-design-form__row [role="combobox"]')].entries()){
            selector.click();
            const option=await wait(()=>find('.base-select-dropdown__option', idx===0?'男声':'中年'),'可指定旁白声线');
            option.click();
            await wait(()=>selector.innerText.includes(idx===0?'男声':'中年'),'声线选择生效');
            await delay(220);
          }
          await shot('05-design-voice-1366x768.png');
          assertOk(
            Boolean(find('.voice-design-form__footer button', '保存并绑定角色')?.disabled),
            '无可用样音时保存并绑定按钮必须禁用'
          );
          await click('.voice-design-form__footer button', '生成并试听');
          await wait(() => find('.base-confirm', '确认创建千问音色'), '弹出付费二次确认框');
          await click('.base-confirm button', '确认创建');
          await wait(
            () => Boolean(find('.voice-design-form__footer button', '换一个')) &&
              !find('.voice-design-form__footer button', '保存并绑定角色')?.disabled,
            '试听生成成功后解锁保存并绑定角色与换一个'
          );
          await click('.voice-design-form__footer button', '保存并绑定角色');
          await wait(
            () =>
              Boolean(
                narratorCard().querySelector('.role-card__voice.has-voice')?.innerText.includes('停摆的钟 · 旧宅说书人')
              ),
            '设计保存后自动绑定到本剧旁白'
          );
          assertOk((await counters()).posts === 1, '本地替身仅调用 1 次');

          // 截取 1366x768 与 1920x1080 角色管理完整对照图
          await shot('01-work-cast-1366x768.png');
          await resize(1920, 1080);
          await shot('01-work-cast-1920x1080.png');
          await resize(1366, 768);

          // 关闭角色管理 -> 切换到第二部作品《夜雨茶馆》，验证旁白头像共用且资料/音色完全独立
          findDialog('角色管理')?.querySelector('.base-dialog__close')?.click();
          await wait(() => !find('.work-cast'), '关闭停摆的钟角色管理');
          await click('.base-page-header button[aria-label="返回有声剧列表"]');
          await wait(() => find('.drama-row', '夜雨茶馆'), '回到有声剧列表');
          find('.drama-row', '夜雨茶馆').querySelector('.drama-row__title').click();
          await wait(() => find('.drama-hero__title', '夜雨茶馆'), '进入夜雨茶馆作品空间');
          await click('.base-page-header button', '角色管理');
          await wait(() => find('.work-cast', '添加角色'), '打开夜雨茶馆角色管理');

          const narratorImgB = visible('.role-card')[0].querySelector('img')?.getAttribute('src') || '';
          assertOk(narratorImgB === narratorImgA, '两部作品的旁白必须共用同一固定头像');
          assertOk(
            visible('.role-card')[0].innerText.includes('旁白') &&
              visible('.role-card')[0].innerText.includes('设置本剧的旁白风格') &&
              !visible('.role-card')[0].querySelector('.role-card__voice.has-voice'),
            '作品 B 的旁白被作品 A 污染，未保持独立'
          );

          // 将「清冷女声」也绑定到《夜雨茶馆》旁白，以验证跨剧多处绑定与删除解绑
          visible('.role-card')[0].querySelector('button[aria-label="旁白选择音色"]').click();
          await wait(() => find('.voice-picker', '清冷女声'), '打开夜雨茶馆旁白音色选择器');
          find('.voice-item', '清冷女声').querySelector('.voice-item__select').click();
          await delay(80);
          await click('.voice-picker__actions button', '确认选择');
          await wait(
            () =>
              Boolean(
                visible('.role-card')[0].querySelector('.role-card__voice.has-voice')?.innerText.includes('清冷女声')
              ),
            '夜雨茶馆旁白绑定清冷女声'
          );

          // 添加临时角色 -> 删除取消保留 -> 删除确认移除
          await click('.work-cast__head button', '添加角色');
          const tempDialog = await wait(() => findDialog('添加角色'), '添加临时角色');
          setField(tempDialog.querySelector('input[aria-label="姓名"]'), '茶馆伙计');
          await click('.work-cast__footer button', '保存角色');
          await wait(() => find('.role-card', '茶馆伙计'), '茶馆伙计添加成功');
          find('.role-card', '茶馆伙计').querySelector('.role-card__profile').click();
          await wait(() => findDialog('编辑角色'), '打开编辑茶馆伙计');
          await click('.work-cast__footer button', '删除角色');
          await wait(() => find('.base-confirm', '确定删除角色「茶馆伙计」'), '删除角色二次确认');
          await click('.base-confirm button', '取消');
          await wait(() => !find('.base-confirm'), '取消删除角色');
          assertOk(Boolean(findDialog('编辑角色')), '取消删除后保留原编辑框和角色');
          await click('.work-cast__footer button', '删除角色');
          await wait(() => find('.base-confirm', '确定删除角色「茶馆伙计」'), '再次确认删除角色');
          await click('.base-confirm button', '确认删除');
          await wait(() => !find('.role-card', '茶馆伙计'), '确认删除后移除茶馆伙计');
          assertOk(visible('.role-card').length === 1, '夜雨茶馆恢复为 1 位旁白角色');

          return { verifiedCastAndBind: true, counters: await counters() };
        }

        // Phase 2: 完全退出重启后验证持久化 + 在音色设计查看跨剧绑定、取消删除、确认删除自动解绑
        await wait(() => statDramaCount() === 2 && statVoiceCount() === 3, '重启后恢复 2 部剧和 3 个个人音色');

        // 校验停摆的钟角色与绑定重启保留
        await click('.app-sidebar__item', '有声剧');
        await wait(() => find('.drama-row', '停摆的钟'), '重启后列表显示停摆的钟');
        find('.drama-row', '停摆的钟').querySelector('.drama-row__title').click();
        await wait(() => find('.drama-hero__meta', '3 位角色'), '重启后停摆的钟仍为 3 位角色');
        await click('.base-page-header button', '角色管理');
        await wait(() => visible('.role-card').length === 3, '重启后角色卡片完整恢复');
        assertOk(
          find('.role-card', '旧宅说书人')?.innerText.includes('停摆的钟 · 旧宅说书人') &&
            find('.role-card', '林夏')?.innerText.includes('清冷女声') &&
            find('.role-card', '周远')?.innerText.includes('沉稳男声'),
          '重启后 3 位角色的音色绑定未完整恢复'
        );
        assertOk(
          (find('.role-card', '周远')?.querySelector('img')?.getAttribute('src') || '').startsWith('data:image/png'),
          '重启后周远自定义头像未恢复'
        );
        findDialog('角色管理')?.querySelector('.base-dialog__close')?.click();
        await wait(() => !find('.work-cast'), '关闭角色管理');

        // 进入音色设计 -> 核对「清冷女声」详情中的两处剧目绑定 -> 取消删除保留 -> 确认删除解绑
        await click('.app-sidebar__item', '音色设计');
        await wait(() => find('.voice-card', '清冷女声'), '音色设计列出清冷女声');
        assertOk(Boolean(find('.voice-card', '停摆的钟 · 旧宅说书人')), '音色设计列出为旁白设计的新音色');

        const clearCard = () => find('.voice-card', '清冷女声');
        clearCard().querySelector('.voice-actions > button').click();
        await delay(100);
        const openVoiceMenu = () => list('.voice-actions__menu').find((el) => el.matches(':popover-open'));
        const menu1 = await wait(openVoiceMenu, '打开音色更多操作菜单');
        [...menu1.querySelectorAll('button')].find((b) => b.innerText.includes('编辑资料')).click();
        await wait(() => find('.voice-detail', '剧目绑定'), '打开音色详情弹框');
        const detailText = find('.voice-detail').innerText;
        assertOk(
          detailText.includes('《停摆的钟》· 林夏') && detailText.includes('《夜雨茶馆》· 旁白'),
          '音色详情未展示两部作品的实时角色绑定'
        );
        await click('.voice-detail__actions button', '取消');
        await wait(() => !find('.voice-detail'), '关闭音色详情');

        // 删除音色：先取消验证保留，再确认删除
        const openDeleteVoiceConfirm = async () => {
          clearCard().querySelector('.voice-actions > button').click();
          await delay(100);
          const menu = await wait(openVoiceMenu, '打开删除菜单');
          [...menu.querySelectorAll('button')].find((b) => b.innerText.includes('删除音色')).click();
          await wait(() => find('.base-confirm', '确定删除「清冷女声」'), '打开删除音色二次确认框');
        };

        await openDeleteVoiceConfirm();
        const confirmText = find('.base-confirm').innerText;
        assertOk(
          confirmText.includes('《停摆的钟》·林夏') &&
            confirmText.includes('《夜雨茶馆》·旁白') &&
            confirmText.includes('共 2 处角色绑定'),
          '删除音色确认框未列出受影响的作品与角色: ' + confirmText
        );
        await click('.base-confirm button', '取消');
        await wait(() => !find('.base-confirm'), '取消删除音色');
        assertOk(Boolean(clearCard()), '取消删除后音色应保留');

        await openDeleteVoiceConfirm();
        await click('.base-confirm button', '确认删除');
        await wait(() => !clearCard(), '确认删除后移除清冷女声');

        // 核对工作台音色总数同步回落为 1，作品总数不变
        await click('.app-sidebar__brand');
        await wait(() => statVoiceCount() === 2 && statDramaCount() === 2, '工作台音色总数同步减 1 且作品数不变');

        // 回到《停摆的钟》与《夜雨茶馆》核对：林夏与夜雨茶馆旁白已自动解绑，其余角色音色不变
        await click('.app-sidebar__item', '有声剧');
        await wait(() => find('.drama-row', '停摆的钟'), '返回列表打开停摆的钟');
        find('.drama-row', '停摆的钟').querySelector('.drama-row__title').click();
        await wait(() => find('.drama-hero__title', '停摆的钟'), '进入停摆的钟');
        await click('.base-page-header button', '角色管理');
        await wait(() => visible('.role-card').length === 3, '打开停摆的钟角色管理');
        assertOk(
          Boolean(find('.role-card', '林夏')?.querySelector('button[aria-label="林夏选择音色"]')) &&
            !find('.role-card', '林夏')?.querySelector('.role-card__voice.has-voice'),
          '删除音色后林夏应变为未选音色'
        );
        assertOk(
          find('.role-card', '旧宅说书人')?.innerText.includes('停摆的钟 · 旧宅说书人') &&
            find('.role-card', '周远')?.innerText.includes('沉稳男声'),
          '删除清冷女声不应影响其他角色的音色绑定'
        );
        findDialog('角色管理')?.querySelector('.base-dialog__close')?.click();
        await wait(() => !find('.work-cast'), '关闭停摆的钟角色管理');

        await click('.base-page-header button[aria-label="返回有声剧列表"]');
        await wait(() => find('.drama-row', '夜雨茶馆'), '进入夜雨茶馆核对解绑');
        find('.drama-row', '夜雨茶馆').querySelector('.drama-row__title').click();
        await wait(() => find('.drama-hero__title', '夜雨茶馆'), '进入夜雨茶馆空间');
        await click('.base-page-header button', '角色管理');
        await wait(() => visible('.role-card').length === 1, '打开夜雨茶馆角色管理');
        assertOk(
          Boolean(visible('.role-card')[0].querySelector('button[aria-label="旁白选择音色"]')) &&
            !visible('.role-card')[0].querySelector('.role-card__voice.has-voice'),
          '删除音色后夜雨茶馆旁白应自动解绑'
        );

        return { verifiedRestartAndDetach: true, stats: await window.electronAPI.library.stats() };
      };

      const result = await win.webContents.executeJavaScript(
        '(' + runInPage.toString() + ')(' + JSON.stringify(phase) + ')',
        true
      );

      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      if (phase === 'cast-and-bind') {
        assert.equal(posts, 1);
        assert.equal(downloads, 0);
        assert.equal(db.prepare('SELECT count(*) AS n FROM characters').get().n, 4);
      } else {
        assert.equal(posts, 0);
        assert.equal(downloads, 0);
        assert.equal(db.prepare('SELECT count(*) AS n FROM billing_records').get().n, 3);
        assert.equal(
          db.prepare("SELECT count(*) AS n FROM voices WHERE archived_at IS NULL AND kind = 'designed'").get().n,
          2
        );
      }

      console.log('S7.2', phase, result);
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
