/**
 * S7.4 轻量单条隔离 Electron 冒烟测试：
 * 覆盖导演台 Shift 连选引用、模型选择器（豆包长名/Kimi 向上展开与切换）、
 * 纯讨论不改稿、停止中断不改稿、局部演法提案（含手改警示/放弃/采纳/撤销/手改后旧提案失效拦截）
 * 以及重启持久化与零语音请求（验收 D4、E、I）。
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
  const root = mkdtempSync(path.join(tmpdir(), 'foleystage-s74-director-'));
  try {
    const phases = ['director-flow', 'restart-verify'];
    for (const phase of phases) {
      const env = {
        ...process.env,
        FOLEY_S74_ROOT: root,
        FOLEY_S74_PHASE: phase,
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
  const root = process.env.FOLEY_S74_ROOT;
  const phase = process.env.FOLEY_S74_PHASE;
  const shotDir = process.env.FOLEY_S74_SHOT_DIR || '';
  assert(root && phase);

  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('mute-audio');

  app
    .whenReady()
    .then(async () => {
      const dist = path.resolve(path.dirname(file), '../../../renderer/dist');
      const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
      const { SettingsService } = require('../../dist/modules/settings/service.js');
      const { systemSecretCodec } = require('../../dist/modules/settings/secrets.js');
      const { createWorksService } = require('../../dist/modules/works/index.js');
      const { createEpisodesService } = require('../../dist/modules/episodes/index.js');
      const { qwenTransport } = require('../../dist/modules/voices/qwen.js');

      initializeDatabase(root);
      const db = getDatabase();
      db.prepare('UPDATE preferences SET work_root = ?, skip_startup_check = 1 WHERE id = 1').run(root);

      let voicePosts = 0;
      let voiceDownloads = 0;
      const requestedModels = [];
      let directorCalls = 0;
      let slowRelease = null;

      qwenTransport.post = async () => {
        voicePosts += 1;
        throw new Error('S7.4 绝不应发起任何付费语音请求');
      };
      qwenTransport.download = async () => {
        voiceDownloads += 1;
        throw new Error('S7.4 绝不应下载云端语音');
      };

      const sendSseJson = async (res, obj, delayMs = 40) => {
        const text = JSON.stringify(obj);
        const mid = Math.max(1, Math.floor(text.length / 2));
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const write = (ev) => res.write('data: ' + JSON.stringify(ev) + '\n\n');
        write({ choices: [{ index: 0, delta: { role: 'assistant', content: text.slice(0, mid) }, finish_reason: null }] });
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        write({ choices: [{ index: 0, delta: { content: text.slice(mid) }, finish_reason: 'stop' }] });
        write({ choices: [], usage: { prompt_tokens: 90, completion_tokens: 110, total_tokens: 200 } });
        res.end('data: [DONE]\n\n');
      };

      let win;
      const server = createServer(async (req, res) => {
        const parsed = new URL(req.url, 'http://localhost');

        if (req.method === 'POST' && parsed.pathname === '/v1/chat/completions') {
          assert.equal(phase, 'director-flow', '重启阶段不应再次调用聊天模型');
          let raw = '';
          for await (const chunk of req) raw += chunk;
          const body = JSON.parse(raw);
          requestedModels.push(body.model);
          const userText = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
          const ctx = JSON.parse(userText);

          if (ctx.manuscriptChunk) {
            await sendSseJson(
              res,
              {
                openingOutline: '# 《停摆的钟》故事档案\n- 门外敲响后林夏与周远对峙。',
                directorIntro: '重点压低音量，把周远的心虚和林夏的步步紧逼拉开反差。',
                scenes: [{ id: 's1', direction: '屋里静得发慌，对白紧贴着压低' }],
                lines: [
                  {
                    id: 'L01',
                    sceneId: 's1',
                    speakerType: 'narrator',
                    speakerName: '旁白',
                    body: '门外响了两下。屋里的人忽然都不说话了。',
                    sourceQuote: '门外响了两下。屋里的人忽然都不说话了。',
                    direction: '声音放轻，说完“忽然”顿半拍',
                  },
                  {
                    id: 'L02',
                    sceneId: 's1',
                    speakerType: 'character',
                    speakerName: '林夏',
                    body: '你不是说，他今晚不回来吗？',
                    sourceQuote: '你不是说，他今晚不回来吗？',
                    direction: '压低嗓音，紧盯着对方反问',
                  },
                  {
                    id: 'L03',
                    sceneId: 's1',
                    speakerType: 'character',
                    speakerName: '周远',
                    body: '我……我说的是明晚。',
                    sourceQuote: '我……我说的是明晚。',
                    direction: '稍微顿了一下，低声辩解',
                  },
                  {
                    id: 'L04',
                    sceneId: 's1',
                    speakerType: 'character',
                    speakerName: '林夏',
                    body: '那你躲什么？',
                    sourceQuote: '那你躲什么？',
                    direction: '不给喘息机会，短促追问',
                  },
                  {
                    id: 'L05',
                    sceneId: 's1',
                    speakerType: 'character',
                    speakerName: '周远',
                    body: '我没躲，我在找拖鞋。',
                    sourceQuote: '我没躲，我在找拖鞋。',
                    direction: '强装镇定，语速偏快想岔开话题',
                  },
                ],
                segments: [
                  { id: 'seg1', lineIds: ['L01'], reason: '开篇点题' },
                  { id: 'seg2', lineIds: ['L02', 'L03', 'L04', 'L05'], reason: '双人紧张对白连录' },
                ],
                soundCues: [],
              },
              10
            );
            return;
          }

          directorCalls += 1;
          const reqText = String(ctx.authorRequest ?? '');

          if (reqText.includes('测试停止')) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            res.write(
              'data: ' +
                JSON.stringify({
                  choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '正在分析节奏…' }, finish_reason: null }],
                }) +
                '\n\n'
            );
            await new Promise((resolve) => {
              const t = setTimeout(resolve, 10000);
              slowRelease = () => {
                clearTimeout(t);
                resolve();
              };
              req.once('close', () => {
                clearTimeout(t);
                resolve();
              });
            });
            res.end();
            return;
          }

          if (reqText.includes('先讨论')) {
            await sendSseJson(res, {
              mode: 'discuss',
              reply: '周远这一句之所以停顿，是因为他刚撒完谎，担心声音太大惊动门外，同时又怕林夏听出破绽。',
              proposal: null,
            });
            return;
          }

          // 只调整周远（L03）的接话，并故意在 selectedLineIds 范围内只改动周远这一句
          const targetLine = ctx.lines.find((l) => l.position === 3);
          await sendSseJson(res, {
            mode: 'propose',
            reply: '已针对周远第 3 句收紧接话：先急着挡话再迅速压低，听出差点说漏嘴的心虚感。',
            proposal: {
              reason: '突出周远被戳破瞬间的脱口而出与紧急收声',
              warning: null,
              changes: [
                {
                  lineId: targetLine.id,
                  direction: '不等林夏尾音落地就急促抢答，“我……”微卡半拍，后半句立刻压低发虚',
                },
              ],
            },
          });
          return;
        }

        if (req.method === 'GET' && parsed.pathname === '/__test/state') {
          const epRow = db.prepare('SELECT script_rev FROM episodes LIMIT 1').get();
          const msgCount = Number(
            db.prepare("SELECT count(*) AS n FROM conversation WHERE scope = 'director'").get()?.n ?? 0
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              voicePosts,
              voiceDownloads,
              directorCalls,
              requestedModels,
              scriptRev: epRow ? Number(epRow.script_rev) : null,
              msgCount,
            })
          );
          return;
        }

        if (req.method === 'POST' && parsed.pathname === '/__test/shot') {
          const name = (parsed.searchParams.get('name') || '').replace(/[^a-zA-Z0-9._-]/g, '');
          if (shotDir && name) {
            mkdirSync(shotDir, { recursive: true });
            win.webContents.invalidate();
            await new Promise((r) => setTimeout(r, 240));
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

      // Phase 1 直接通过主进程正式服务预置两套本地模型（豆包长名 + Kimi）与一部已就绪的第 1 集，聚焦验收 S7.4
      if (phase === 'director-flow') {
        const settings = new SettingsService(db, systemSecretCodec);
        settings.apply({
          type: 'addModel',
          provider: 'doubao',
          label: '豆包 Seed 2.2 Turbo 长名称展示测试',
          fields: {
            model: 'doubao-seed-2-2-turbo-261215',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: 'sk-s74-doubao',
            proxyMode: 'direct',
            customProxyUrl: '',
          },
        });
        settings.apply({
          type: 'addModel',
          provider: 'kimi',
          label: 'Kimi K2.6 导演',
          fields: {
            model: 'kimi-k2.6',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: 'sk-s74-kimi',
            proxyMode: 'direct',
            customProxyUrl: '',
          },
        });

        const works = createWorksService(db);
        const work = await works.create({ title: '停摆的钟' });
        // 此用例只测导演对话，在临时数据库中构造可用的参考授权。
        db.prepare("INSERT INTO assets(id,kind,relative_path,sha256) VALUES ('director-ref','audio','test/director.wav',lower(hex(randomblob(32))))").run();
        for (const voiceId of ['xunanchuan_v3.1','longanlingxin_v3.1']) {
          seedLegacyVoice(db, voiceId);
          db.prepare("INSERT INTO voice_refs(id,voice_id,asset_id,duration_ms,bytes,mime,source,rights_ref) VALUES (?,?,'director-ref',1000,48044,'audio/wav','builtin','isolated-fixture')").run(voiceId,voiceId);
        }
        db.prepare('UPDATE characters SET voice_id=? WHERE work_id=? AND id=?').run('xunanchuan_v3.1', work.id, 'narrator');
        const lin = await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' });
        const linId = lin.characters.find((c) => c.name === '林夏').id;
        db.prepare('UPDATE characters SET voice_id=? WHERE work_id=? AND id=?').run('longanlingxin_v3.1', work.id, linId);
        const zhou = await works.saveCharacter({ workId: work.id, name: '周远', roleType: 'supporting' });
        const zhouId = zhou.characters.find((c) => c.name === '周远').id;
        db.prepare('UPDATE characters SET voice_id=? WHERE work_id=? AND id=?').run('xunanchuan_v3.1', work.id, zhouId);

        const { utilityProcess } = require('electron');
        const { getAgentWorkerPath } = require('../../dist/utils/index.js');
        const episodes = createEpisodesService(db, settings, {
          launchWorker: () => utilityProcess.fork(getAgentWorkerPath(), [], { serviceName: 'FoleyStage AI', stdio: 'ignore' }),
        });
        const ep = await episodes.createSingle({
          workId: work.id,
          episodeTitle: '午夜对峙',
          mode: 'script',
          manuscriptText: SHORT_MANUSCRIPT,
        });
        const prep = await episodes.prepare(
          { operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId },
          () => {}
        );
        assert.equal(prep.state, 'succeeded');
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
        const wait = async (fn, label, loops = 160) => {
          for (let i = 0; i < loops; i++) {
            const v = fn();
            if (v) return v;
            await delay(50);
          }
          throw Error(`[${mode}] timeout: ${label} | body=${document.body.innerText.slice(-600)}`);
        };
        const setField = (el, v) => {
          assertOk(Boolean(el), 'missing input');
          el.value = v;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const state = async () => (await fetch('/__test/state')).json();
        const shot = async (name) => {
          await delay(300);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          await fetch('/__test/shot?name=' + encodeURIComponent(name), { method: 'POST' });
        };

        // 从首页点「继续制作」直接进入第 1 集导演台
        const cont = await wait(() => find('.recent-card__continue', '继续制作'), '首页展示继续制作');
        cont.click();
        await wait(() => find('.episode-stage') && list('.episode-stage__line').length === 5, '进入导演台');

        if (mode === 'director-flow') {
          // 1. 验收 D4：点击第 2 句，再 Shift+点击第 3 句 -> 引用范围同步为「引用第 2–3 句」
          find('article[data-line="1"] .episode-stage__text').click();
          await wait(() => find('.ai-prompt-bar__context', '引用第 2 句'), '单句引用同步');
          find('article[data-line="2"] .episode-stage__text').dispatchEvent(
            new MouseEvent('click', { bubbles: true, shiftKey: true })
          );
          await wait(() => find('.ai-prompt-bar__context', '引用第 2–3 句'), 'Shift 连选引用同步');

          // 2. 验收 I：检验模型选择菜单向上展开、图标可见并切换到 Kimi K2.6
          const modelBtn = await wait(() => find('.chat-model .base-select__trigger'), '底部模型选择器');
          modelBtn.click();
          const dropdown = await wait(() => find('.base-select-dropdown'), '模型菜单弹出');
          assertOk(
            dropdown.classList.contains('base-select-dropdown--upward') ||
              dropdown.getBoundingClientRect().bottom <= modelBtn.getBoundingClientRect().top + 8,
            '模型菜单应向上展开'
          );
          assertOk(dropdown.querySelectorAll('svg, img').length >= 2, '模型菜单保留服务商图标');
          [...dropdown.querySelectorAll('.base-select-dropdown__option')].find((el) => el.innerText.includes('Kimi')).click();
          await wait(() => find('.chat-model', 'Kimi K2.6'), '已切换为 Kimi 模型');

          // 3. 纯讨论：「先讨论周远为什么停顿」-> 回复可见、无提案卡片、剧本版本不变
          const editor = find('textarea[aria-label="与 AI 导演讨论表演"]');
          const sendPrompt = async (text) => {
            setField(editor, text);
            const btn = await wait(() => {
              const b = find('.ai-prompt-bar__send');
              return b && !b.disabled ? b : null;
            }, `发送按钮就绪(${text.slice(0, 6)})`);
            btn.click();
          };
          await sendPrompt('先讨论周远为什么停顿');
          await wait(() => find('.episode-stage__reply', '不想当场露馅') || find('.episode-stage__reply', '听出破绽'), '收到纯讨论回复');
          assertOk(!find('.episode-stage__proposal'), '纯讨论不应生成演法提案');
          let st = await state();
          assertOk(st.scriptRev === 1, `纯讨论绝不改动剧本版本，实际 ${st.scriptRev}`);
          assertOk(st.requestedModels.at(-1) === 'kimi-k2.6', `应使用切换后的 Kimi 模型，实际 ${st.requestedModels}`);

          // 4. 停止中断：发出长请求后立即点停止按钮 -> 输入框文本恢复、不写库不改稿
          await sendPrompt('测试停止：请帮我慢慢分析');
          await wait(() => find('.episode-stage__thinking'), '进入思考态');
          find('.ai-prompt-bar__send.is-busy').click();
          await wait(() => !find('.episode-stage__thinking'), '停止后退出忙碌态');
          assertOk(editor.value.includes('测试停止'), '停止后保留作者输入方便修改');
          st = await state();
          assertOk(st.scriptRev === 1 && st.msgCount === 2, '停止不写对话不改剧本');

          // 5. 提出局部演法提案 -> 先点「放弃」不改稿；再发一次并截 1 张图 -> 点「采纳调整」-> 点「撤销」
          await sendPrompt('只调整周远的接话');
          await wait(() => find('.episode-stage__proposal', '第 3 句 · 演播指导'), '展示第 3 句演法提案');
          find('.episode-stage__proposal button', '放弃').click();
          await wait(() => !find('.episode-stage__proposal'), '放弃收起提案');
          st = await state();
          assertOk(st.scriptRev === 1, '放弃提案绝不改剧本');

          await sendPrompt('只调整周远的接话');
          await wait(() => find('.episode-stage__proposal', '采纳调整'), '再次展示提案');
          await shot('01-director-proposal-1366x768.png');

          find('.episode-stage__proposal button', '采纳调整').click();
          await wait(
            () =>
              !find('.episode-stage__proposal') &&
              document.querySelector('article[data-line="2"]')?.innerText.includes('急促抢答'),
            '采纳后仅更新第 3 句演播指导'
          );
          await wait(() => find('.episode-stage__row button', '撤销'), '采纳完成后展示撤销按钮');
          assertOk(
            document.querySelector('article[data-line="1"]')?.innerText.includes('压低嗓音，紧盯着对方反问'),
            '未调整的第 2 句演播指导保持不变'
          );

          // 6. 撤销 -> 恢复第 3 句旧指导，撤销按钮收起
          find('.episode-stage__row button', '撤销').click();
          await wait(
            () =>
              !find('.episode-stage__row button', '撤销') &&
              document.querySelector('article[data-line="2"]')?.innerText.includes('稍微顿了一下，低声辩解'),
            '撤销成功恢复第 3 句原演播指导'
          );

          // 7. 旧提案不能覆盖之后的手改：生成提案 -> 手改第 3 句 -> 提案标为已过期且禁用采纳
          find('article[data-line="2"] .episode-stage__text').click();
          await sendPrompt('只调整周远的接话');
          await wait(() => find('.episode-stage__proposal', '采纳调整'), '生成新提案');

          find('article[data-line="2"] .episode-stage__delivery').click();
          const guidePop = await wait(() => document.querySelector('.line-editor--guide:popover-open'), '打开手改指导');
          await delay(80);
          setField(guidePop.querySelector('textarea[aria-label="补充演播指导"]'), '作者手改最终定稿：吞半口气再轻声辩解');
          await delay(80);
          guidePop.querySelector('button[type="submit"]').click();
          await wait(
            () => find('.episode-stage__proposal', '此提案已过期') && !find('.episode-stage__proposal button', '采纳调整'),
            '手改后旧提案自动标为过期且不可覆盖手改'
          );
          find('.episode-stage__proposal button', '放弃').click();
          await wait(() => !find('.episode-stage__proposal'), '清理过期提案');

          st = await state();
          assertOk(st.voicePosts === 0 && st.voiceDownloads === 0, 'S7.4 全程语音请求必须恒为 0');
          return 'director-flow-ok';
        }

        // Phase 2（重启验证）：原稿、已确认说话人、最终定稿与导演对话历史均保留，模型偏好记住 Kimi，语音请求恒为 0
        await wait(() => find('.episode-stage__reply', '急促抢答') || find('.episode-stage__reply', '听出破绽'), '重启恢复导演对话历史');
        assertOk(
          document.querySelector('article[data-line="2"]')?.innerText.includes('作者手改最终定稿：吞半口气再轻声辩解'),
          '重启后保留最终演播指导'
        );
        assertOk(
          document.querySelector('article[data-line="2"]')?.innerText.includes('周远'),
          '重启后保留已确认说话人'
        );
        assertOk(Boolean(find('.chat-model', 'Kimi K2.6')), '重启后保留上次切换的模型 Kimi');
        const st2 = await state();
        assertOk(
          st2.directorCalls === 0 && st2.voicePosts === 0 && st2.voiceDownloads === 0,
          `重启零模型零语音请求：${JSON.stringify(st2)}`
        );
        return 'restart-verify-ok';
      };

      const res = await win.webContents.executeJavaScript(`(${runInPage.toString()})(${JSON.stringify(phase)})`);
      console.log(`S7.4 冒烟阶段 ${phase} 通过：${res}`);
      slowRelease?.();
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
