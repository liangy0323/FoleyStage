/**
 * S7.5 单条隔离 Electron 冒烟测试：
 * 覆盖导演台声音安排（千问生成音效「入库并选用」+ 取消应用保留素材、添加独立敲门音效与淡入淡出配乐、
 * 移除与撤销）及单段试制（内置无上传权提前拦截、更换个人授权音色、预览与取消零请求、双授权确认试制、
 * 本段回听及退出重启后位置与录音完整留存）。全程使用隔离目录与本地替身，零真扣费。
 */
import { seedLegacyVoice } from '../legacy-voice.mjs';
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

const SHORT_MANUSCRIPT = [
  '旁白：门外响了两下。屋里的人忽然都不说话了。',
  '林夏：你不是说，他今晚不回来吗？',
  '周远：我……我说的是明晚。',
  '林夏：那你躲什么？',
  '周远：我没躲，我在找拖鞋。',
].join('\n');

if (!process.versions.electron) {
  const root = mkdtempSync(path.join(tmpdir(), 'foleystage-s75-trial-'));
  try {
    const phases = ['sound-and-trial', 'restart-verify'];
    for (const phase of phases) {
      const env = {
        ...process.env,
        FOLEY_S75_ROOT: root,
        FOLEY_S75_PHASE: phase,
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
  const root = process.env.FOLEY_S75_ROOT;
  const phase = process.env.FOLEY_S75_PHASE;
  const shotDir = process.env.FOLEY_S75_SHOT_DIR || '';
  assert(root && phase);

  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('mute-audio');

  const makeWav = (seconds = 2) => {
    const pcm = Math.round(seconds * 48000);
    const bytes = Buffer.alloc(44 + pcm);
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
    bytes.writeUInt32LE(pcm, 40);
    return bytes;
  };

  app
    .whenReady()
    .then(async () => {
      const dist = path.resolve(path.dirname(file), '../../../renderer/dist');
      const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
      const { SettingsService } = require('../../dist/modules/settings/service.js');
      const { systemSecretCodec } = require('../../dist/modules/settings/secrets.js');
      const { createWorksService } = require('../../dist/modules/works/index.js');
      const { createEpisodesService } = require('../../dist/modules/episodes/index.js');
      const { storeAudio } = require('../../dist/infrastructure/storage/index.js');
      const { qwenTransport, PLUS, NEXT } = require('../../dist/modules/voices/qwen.js');

      initializeDatabase(root);
      const db = getDatabase();
      db.prepare('UPDATE preferences SET work_root = ?, skip_startup_check = 1 WHERE id = 1').run(root);

      const wav2s = makeWav(2);
      const wav3s = makeWav(3);
      let sfxPosts = 0;
      let trialPosts = 0;
      let downloads = 0;

      // 在注册 IPC 前统一替换千问语音唯一出口，隔离验证音效生成与 Next 单段试制，绝不联网扣费
      qwenTransport.post = async (_config, action, body) => {
        assert.equal(phase, 'sound-and-trial', '重启阶段绝不应发起任何百炼请求');
        assert.equal(action, 'SpeechSynthesizer');
        const isTrial = Boolean(body?.input?.references?.length);
        if (isTrial) {
          trialPosts += 1;
          assert.equal(body.model, NEXT);
          assert.equal(body.input.references.length, 2);
          return {
            status: 200,
            body: {
              request_id: `s75-trial-${trialPosts}`,
              output: {
                finish_reason: 'stop',
                audio: {
                  url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/trial.wav?token=local',
                  expires_at: Math.floor(Date.now() / 1000) + 3600,
                },
              },
              usage: { duration: 3.0 },
            },
          };
        }
        sfxPosts += 1;
        return {
          status: 200,
          body: {
            request_id: `s75-sfx-${sfxPosts}`,
            output: {
              finish_reason: 'stop',
              audio: {
                url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sfx.wav?token=local',
                expires_at: Math.floor(Date.now() / 1000) + 3600,
              },
            },
            usage: { duration: 2.0 },
          },
        };
      };
      qwenTransport.download = async (url) => {
        downloads += 1;
        return url.includes('trial.wav') ? wav3s : wav2s;
      };

      const sendSseJson = (res, obj) => {
        const text = JSON.stringify(obj);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          'data: ' +
            JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }] }) +
            '\n\n'
        );
        res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 80, total_tokens: 130 } }) + '\n\n');
        res.end('data: [DONE]\n\n');
      };

      let win;
      const server = createServer(async (req, res) => {
        const parsed = new URL(req.url, 'http://localhost');

        if (req.method === 'POST' && parsed.pathname === '/v1/chat/completions') {
          for await (const _chunk of req) {
            /* 消费请求体 */
          }
          sendSseJson(res, {
            openingOutline: '# 《停摆的钟》故事档案\n- 雨夜旧宅对峙。',
            directorIntro: '双人对峙保持低声压迫感。',
            scenes: [{ id: 's1', context: '旧宅楼梯口', direction: '克制低沉，留足停顿' }],
            lines: [
              {
                id: 'L01',
                sceneId: 's1',
                speakerType: 'narrator',
                speakerName: '旁白',
                body: '门外响了两下。屋里的人忽然都不说话了。',
                sourceQuote: '门外响了两下。屋里的人忽然都不说话了。',
                direction: '低缓起句，说完“忽然”停半拍',
              },
              {
                id: 'L02',
                sceneId: 's1',
                speakerType: 'character',
                speakerName: '林夏',
                body: '你不是说，他今晚不回来吗？',
                sourceQuote: '你不是说，他今晚不回来吗？',
                direction: '压低声线质问，语速偏紧',
              },
              {
                id: 'L03',
                sceneId: 's1',
                speakerType: 'character',
                speakerName: '周远',
                body: '我……我说的是明晚。',
                sourceQuote: '我……我说的是明晚。',
                direction: '卡顿半拍后压低辩解',
              },
              {
                id: 'L04',
                sceneId: 's1',
                speakerType: 'character',
                speakerName: '林夏',
                body: '那你躲什么？',
                sourceQuote: '那你躲什么？',
                direction: '短促追问，不给喘息',
              },
              {
                id: 'L05',
                sceneId: 's1',
                speakerType: 'character',
                speakerName: '周远',
                body: '我没躲，我在找拖鞋。',
                sourceQuote: '我没躲，我在找拖鞋。',
                direction: '强装镇定，语速略快',
              },
            ],
            segments: [
              { id: 'seg1', lineIds: ['L01'], reason: '开篇点题' },
              { id: 'seg2', lineIds: ['L02', 'L03', 'L04', 'L05'], reason: '双人对白连录' },
            ],
            soundCues: [],
          });
          return;
        }

        if (req.method === 'GET' && parsed.pathname === '/__test/state') {
          const qwenSfxCount = Number(
            db.prepare("SELECT count(*) AS n FROM library_items WHERE source = 'qwen' AND removed_at IS NULL").get()?.n ?? 0
          );
          const cueCount = Number(
            db
              .prepare(
                `SELECT count(*) AS n FROM sound_cues c
                 JOIN episodes e ON (e.work_id, e.id, e.script_rev) = (c.work_id, c.episode_id, c.script_rev)`
              )
              .get()?.n ?? 0
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ sfxPosts, trialPosts, downloads, qwenSfxCount, cueCount }));
          return;
        }

        if (req.method === 'POST' && parsed.pathname === '/__test/shot') {
          const name = (parsed.searchParams.get('name') || '').replace(/[^a-zA-Z0-9._-]/g, '');
          if (shotDir && name) {
            mkdirSync(shotDir, { recursive: true });
            win.webContents.invalidate();
            await new Promise((r) => setTimeout(r, 260));
            await win.webContents.capturePage();
            win.webContents.invalidate();
            await new Promise((r) => setTimeout(r, 120));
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
      const port = server.address().port;
      process.env.RENDERER_DEV_PORT = String(port);

      if (phase === 'sound-and-trial') {
        const settings = new SettingsService(db, systemSecretCodec);
        settings.apply({
          type: 'addModel',
          provider: 'custom',
          label: '本地导演',
          fields: {
            model: 'local-director',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: 'sk-local',
            proxyMode: 'direct',
            customProxyUrl: '',
          },
        });
        settings.apply({
          type: 'saveSpeech',
          draft: {
            workspaceId: 'ws-s75',
            apiKey: 'sk-s75-local-speech',
            proxyMode: 'direct',
            customProxyUrl: '',
          },
        });

        const seedVoice = async (id, name, gender) => {
          const sampleId = await storeAudio(db, root, 'voices', wav2s, 'wav');
          db.exec(`
            INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, result_asset_id, receipt_json, created_at, expires_at)
              VALUES ('job-${id}', 'design', 'ws-s75', '${PLUS}', 'hash-${id}', '{"schemaVersion":1}', '${sampleId}', '{"durationMs":2000}', 1, unixepoch()*1000+60000);
            UPDATE generation_jobs SET approved_at = 2, state = 'sending' WHERE id = 'job-${id}';
            UPDATE generation_jobs SET state = 'received', provider_request_id = 'req-${id}' WHERE id = 'job-${id}';
            UPDATE generation_jobs SET state = 'ready', remote_id = 'remote-${id}' WHERE id = 'job-${id}';
          `);
          db.prepare(
            `INSERT INTO voices(id, kind, name, model, remote_id, version, workspace_id, job_id, gender, age_band, style, original_prompt, preview_text, sample_asset_id, created_at)
             VALUES (?, 'designed', ?, ?, ?, '1', 'ws-s75', ?, ?, 'young', '自然真实', '自然真实的中文演播声线', '门外响了两下，屋里忽然安静下来。', ?, 5000)`
          ).run(id, name, PLUS, `remote-${id}`, `job-${id}`, gender, sampleId);
        };
        await seedVoice('v-s75-lin', '清冷女声', 'female');
        await seedVoice('v-s75-zhou', '沉稳男声', 'male');

        const works = createWorksService(db);
        const work = await works.create({ title: '停摆的钟' });
        await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: 'v-s75-zhou' });
        const w1 = await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' });
        const linId = w1.characters.find((c) => c.name === '林夏').id;
        await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: 'v-s75-lin' });
        const w2 = await works.saveCharacter({ workId: work.id, name: '周远', roleType: 'supporting' });
        const zhouId = w2.characters.find((c) => c.name === '周远').id;
        // 故意先给周远绑定内置「许南川」，验证无上传权拦截
        seedLegacyVoice(db, 'xunanchuan_v3.1');
        db.prepare("UPDATE characters SET voice_id='xunanchuan_v3.1' WHERE work_id=? AND id=?").run(work.id,zhouId);

        const { utilityProcess } = require('electron');
        const { getAgentWorkerPath } = require('../../dist/utils/index.js');
        const episodes = createEpisodesService(db, settings, {
          launchWorker: () => utilityProcess.fork(getAgentWorkerPath(), [], { serviceName: 'FoleyStage AI', stdio: 'ignore' }),
        });
        const ep = await episodes.createSingle({
          workId: work.id,
          episodeTitle: '午夜敲门',
          mode: 'script',
          manuscriptText: SHORT_MANUSCRIPT,
        });
        assert.equal(
          (await episodes.prepare({ operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId }, () => {})).state,
          'succeeded'
        );
      }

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
        const delay = (ms) => new Promise((r) => setTimeout(r, ms));
        const assertOk = (ok, label) => {
          if (!ok) throw Error(`[${mode}] ${label} | body=${document.body.innerText.slice(-600)}`);
        };
        const list = (s) => [...document.querySelectorAll(s)];
        const vis = (s) => list(s).filter((el) => el.getClientRects().length);
        const find = (s, t = '') => vis(s).find((el) => (t ? el.innerText?.includes(t) : true));
        const findDialog = (title) =>
          vis('.base-dialog').find((el) => el.querySelector('.base-dialog__title')?.textContent?.includes(title));
        const wait = async (fn, label, loops = 180) => {
          for (let i = 0; i < loops; i++) {
            const v = fn();
            if (v) return v;
            await delay(50);
          }
          throw Error(`[${mode}] timeout: ${label} | body=${document.body.innerText.slice(-600)}`);
        };
        const setField = (el, v) => {
          assertOk(Boolean(el), 'missing field');
          el.value = v;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const state = async () => (await fetch('/__test/state')).json();
        const shot = async (name) => {
          await delay(320);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          await fetch('/__test/shot?name=' + encodeURIComponent(name), { method: 'POST' });
        };

        const cont = await wait(() => find('.recent-card__continue', '继续制作'), '首页展示继续制作');
        cont.click();
        await wait(() => find('.episode-stage') && list('.episode-stage__line').length === 5, '进入导演台');

        if (mode === 'sound-and-trial') {
          // 1. 选第 1 句 -> 添加音效 -> 千问生成音效「入库并选用」-> 回到添加音效点「取消」-> 已入库素材仍保留！
          find('article[data-line="0"] .episode-stage__text').click();
          const addSfxBtn = await wait(() => find('.episode-stage__tools button', '添加音效'), '展示添加音效按钮');
          addSfxBtn.click();
          const mixDlg = await wait(() => findDialog('添加音效'), '打开添加音效弹窗');
          [...mixDlg.querySelectorAll('button')].find((b) => b.innerText.includes('千问生成音效')).click();

          const sfxDlg = await wait(() => findDialog('千问生成音效'), '打开千问生成音效弹窗');
          setField(sfxDlg.querySelector('textarea[aria-label="声音描述"]'), '近处两下木门敲击，中间短暂停顿，安静室内');
          const genBtn = await wait(() => {
            const b = [...sfxDlg.querySelectorAll('button')].find((el) => el.innerText.includes('生成试听'));
            return b && !b.disabled ? b : null;
          }, '生成试听就绪');
          genBtn.click();
          const confirmBtn = await wait(() => find('.base-confirm button', '确认生成'), '付费二次确认弹窗');
          confirmBtn.click();

          const saveAndPickBtn = await wait(() => {
            const b = [...sfxDlg.querySelectorAll('button')].find((el) => el.innerText.includes('入库并选用'));
            return b && !b.disabled ? b : null;
          }, '展示入库并选用按钮');
          saveAndPickBtn.click();
          await wait(() => !findDialog('千问生成音效'), '音效入库并回填选框');

          // 在添加音效弹框中点取消 -> 剧本仍 0 处音效，但素材库已保留该千问音效
          const mixDlgAfter = await wait(() => findDialog('添加音效'), '仍在添加音效弹窗');
          [...mixDlgAfter.querySelectorAll('.base-dialog__footer button')].find((b) => b.innerText.trim() === '取消').click();
          await wait(() => !findDialog('添加音效'), '取消关闭添加音效');
          let st = await state();
          assertOk(st.qwenSfxCount === 1 && st.cueCount === 0, `取消应用应保留已入库音效且不改剧本：${JSON.stringify(st)}`);

          // 2. 再次添加音效 -> 选刚入库的敲门音效，设「等音效结束再接」-> 应用 -> 移除 -> 撤销恢复
          find('article[data-line="0"] .episode-stage__text').click();
          (await wait(() => find('.episode-stage__tools button', '添加音效'), '再次点添加音效')).click();
          const mixDlg2 = await wait(() => findDialog('添加音效'), '再次打开添加音效');
          mixDlg2.querySelector('.mix-panel .base-select__trigger').click();
          const opt = await wait(() => find('.base-select-dropdown__option', '千问生成'), '下拉列出刚入库的千问音效');
          opt.click();
          await delay(80);
          [...mixDlg2.querySelectorAll('.base-segmented__item')].find((b) => b.innerText.includes('等音效结束再接')).click();
          await delay(80);
          [...mixDlg2.querySelectorAll('.base-dialog__footer button')].find((b) => b.innerText.trim() === '应用').click();
          await wait(() => !findDialog('添加音效') && find('.episode-stage__summary', '音效 1 处'), '音效已应用到第 1 句');

          const chip = find('.episode-stage__sound-edit');
          const label = chip.querySelector('.episode-stage__sound-name');
          const old = label.textContent;
          label.textContent = '骨尺隔空震动共鸣，落地后余音渐弱'.repeat(20);
          const badge = document.createElement('em');
          badge.textContent = '待匹配';
          chip.insertBefore(badge, chip.lastElementChild);
          chip.style.maxWidth = '280px';
          assertOk(label.scrollWidth > label.clientWidth && chip.scrollWidth <= chip.clientWidth + 1, '长名称未单独收缩');
          assertOk(badge.getBoundingClientRect().height < 26 && badge.getBoundingClientRect().width >= 30, '待匹配换行');
          badge.remove();
          label.textContent = old;
          chip.style.removeProperty('max-width');

          // 点音效芯片 -> 移除 -> 撤销恢复
          find('.episode-stage__sound-edit').click();
          const editMixDlg = await wait(() => findDialog('调整音效'), '打开调整音效');
          [...editMixDlg.querySelectorAll('button')].find((b) => b.innerText.includes('移除本处音效')).click();
          await wait(() => !findDialog('调整音效') && find('.episode-stage__summary', '音效 0 处'), '移除音效后归零');
          const undoBtn = await wait(() => find('.episode-stage__row button', '撤销'), '出现撤销按钮');
          undoBtn.click();
          await wait(() => find('.episode-stage__summary', '音效 1 处'), '撤销恢复音效');

          // 3. Shift 连选第 2–4 句 -> 添加有淡入淡出的配乐
          find('article[data-line="1"] .episode-stage__text').click();
          find('article[data-line="3"] .episode-stage__text').dispatchEvent(
            new MouseEvent('click', { bubbles: true, shiftKey: true })
          );
          (await wait(() => find('.episode-stage__tools button', '添加配乐'), '展示添加配乐按钮')).click();
          const bgmDlg = await wait(() => findDialog('添加配乐'), '打开添加配乐弹窗');
          bgmDlg.querySelector('.mix-panel .base-select__trigger').click();
          const bgmOpt = await wait(() => find('.base-select-dropdown__option', 'Paris 悬疑解说'), '内置 BGM 选项');
          bgmOpt.click();
          const applyBgmBtn = await wait(() => {
            const b = [...bgmDlg.querySelectorAll('.base-dialog__footer button')].find((el) => el.innerText.trim() === '应用');
            return b && !b.disabled ? b : null;
          }, '添加配乐应用按钮就绪');
          applyBgmBtn.click();
          await wait(() => !findDialog('添加配乐') && find('.episode-stage__summary', '配乐 1 段'), '配乐应用成功');

          // 4. 点第 2 段「试制本段」-> 周远绑定内置音色无上传权被提前拦截 -> 零试制请求
          const seg2Try = () => [...document.querySelectorAll('.episode-stage__segment')][1]?.querySelector('.episode-stage__try');
          seg2Try().click();
          const blockedDlg = await wait(() => findDialog('单段试制'), '打开单段试制弹窗');
          await wait(() => blockedDlg.innerText.includes('已停用'), '内置音色无上传权被提前拦截');
          st = await state();
          assertOk(st.trialPosts === 0, '拦截时试制请求恒为 0');

          // 通过弹窗快捷入口打开角色管理，把周远换绑个人音色「沉稳男声」
          [...blockedDlg.querySelectorAll('button')].find((b) => b.innerText.includes('打开角色管理')).click();
          const castDlg = await wait(() => findDialog('角色管理'), '打开角色管理');
          const zhouCard = () => [...castDlg.querySelectorAll('.role-card')].find((c) => c.innerText.includes('周远'));
          const replaceBtn = await wait(
            () => [...(zhouCard()?.querySelectorAll('button') ?? [])].find((b) => b.innerText.includes('选择音色')),
            '周远更换音色按钮'
          );
          replaceBtn.click();
          (await wait(() => find('.voice-picker__tab', '我的音色'), '切到我的音色页签')).click();
          await wait(() => find('.voice-item', '沉稳男声'), '音色选择器展示沉稳男声');
          find('.voice-item', '沉稳男声').querySelector('.voice-item__select').click();
          await delay(60);
          find('.voice-picker__actions button', '确认选择').click();
          await wait(() => !find('.voice-picker') && zhouCard().innerText.includes('沉稳男声'), '周远已换绑沉稳男声');
          castDlg.querySelector('.base-dialog__close').click();
          await wait(() => !findDialog('角色管理'), '关闭角色管理');

          // 5. 再次点第 2 段「试制本段」-> 展示范围、两条参考音频与费用披露 -> 截 1 张图 -> 点取消零请求
          seg2Try().click();
          const trialDlg = await wait(() => findDialog('单段试制'), '再次打开试制弹窗');
          await wait(
            () => trialDlg.innerText.includes('@voice1') && trialDlg.innerText.includes('@voice2'),
            '试制弹窗清晰披露两条参考音频与范围'
          );
          await wait(() => {
            const ov = document.querySelector('.base-dialog__overlay');
            return ov && getComputedStyle(ov).opacity === '1';
          }, '等待试制弹窗淡入完成');
          await shot('01-trial-confirm-1366x768.png');
          [...trialDlg.querySelectorAll('.base-dialog__footer button')].find((b) => b.innerText.trim() === '取消').click();
          await wait(() => !findDialog('单段试制'), '取消关闭试制弹窗');
          st = await state();
          assertOk(st.trialPosts === 0, '取消试制不应产生任何云端请求');

          // 6. 再次打开 -> 勾选两条授权复选框 -> 确认试制 -> 完成后变成「回听本段」并成功回听
          seg2Try().click();
          const trialDlg2 = await wait(() => findDialog('单段试制'), '打开试制确认框');
          await wait(() => trialDlg2.querySelectorAll('input[type="checkbox"]').length === 2, '加载两条授权复选框');
          trialDlg2.querySelectorAll('input[type="checkbox"]').forEach((box) => box.click());
          const goBtn = await wait(() => {
            const b = [...trialDlg2.querySelectorAll('button')].find((el) => el.innerText.includes('确认试制本段'));
            return b && !b.disabled ? b : null;
          }, '确认试制按钮解锁');
          goBtn.click();

          await wait(
            () =>
              !findDialog('单段试制') &&
              Boolean([...document.querySelectorAll('.episode-stage__segment')][1]?.querySelector('button[aria-label="回听第 2 段"]')),
            '试制完成并切换为回听本段'
          );
          st = await state();
          assertOk(st.trialPosts === 1, `应精确发起 1 次 Next 单段试制请求，实际 ${st.trialPosts}`);

          const redo = [...document.querySelectorAll('.episode-stage__segment')][1].querySelector('.episode-stage__try');
          assertOk(redo?.innerText.includes('重新试制') && redo.offsetWidth > 0, '段头缺少重新试制');
          redo.click();
          const again = await wait(() => findDialog('单段试制'), '重新试制需要再次确认');
          [...again.querySelectorAll('.base-dialog__footer button')].find(b => b.innerText.trim() === '取消').click();
          await wait(() => !findDialog('单段试制'), '取消重新试制');
          assertOk((await state()).trialPosts === 1, '取消重新试制不应增加请求');

          // 点击回听本段验证全局播放器启动
          [...document.querySelectorAll('.episode-stage__segment')][1]
            .querySelector('button[aria-label="回听第 2 段"]')
            .click();
          await wait(() => Boolean(find('.global-audio-player', '第 2 段试制')), '试制音频正常回听');
          return 'sound-and-trial-ok';
        }

        // Phase 2（重启验证）：音效、配乐位置及第 2 段试制录音全部留存，零云端请求
        assertOk(Boolean(find('.episode-stage__summary', '音效 1 处')), '重启后音效位置完整保留');
        assertOk(Boolean(find('.episode-stage__summary', '配乐 1 段')), '重启后配乐位置完整保留');
        const replayBtn = [...document.querySelectorAll('.episode-stage__segment')][1]?.querySelector(
          'button[aria-label="回听第 2 段"]'
        );
        assertOk(Boolean(replayBtn), '重启后第 2 段试制录音仍可直接回听');
        const st2 = await state();
        assertOk(st2.sfxPosts === 0 && st2.trialPosts === 0, `重启阶段绝无云端请求：${JSON.stringify(st2)}`);
        return 'restart-verify-ok';
      };

      const res = await win.webContents.executeJavaScript(`(${runInPage.toString()})(${JSON.stringify(phase)})`);
      console.log(`S7.5 冒烟阶段 ${phase} 通过：${res}`);
      win.destroy();
      server.closeAllConnections();
      server.close();
      closeDatabase();
      app.quit();
    })
    .catch((err) => {
      console.error(err);
      app.exit(1);
    });
}
