/**
 * S7.5 单条隔离 Electron 冒烟测试：
 * 覆盖导演台场景试制、选声和重启回听。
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
        const work = await works.create({ speechEngine: 'qwen', title: '停摆的钟' });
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
          (await episodes.prepare({ compactPlan: false, operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId }, () => {})).state,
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
          let st=await state();
          assertOk(!find('.episode-stage__tools button','添加音效') && st.sfxPosts===0,'无独立音效入口或额外合成');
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
            () => [...(zhouCard()?.querySelectorAll('button') ?? [])].find((b) => b.innerText.includes('更换')),
            '周远更换音色按钮'
          );
          replaceBtn.click();
          (await wait(() => find('.voice-picker__tab', '音色设计'), '切到我的音色页签')).click();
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

        // 重启后保留已录段，不再发起合成。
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
