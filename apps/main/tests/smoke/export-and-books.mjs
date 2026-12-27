/**
 * S7.7–S7.9 双启动隔离 Electron 冒烟测试：
 * - S7.7：导演台点击「导出成片」，验证 WAV+LRC、MP3 320、分轨包真实导出、同名不覆盖、不可写目录报错重试（零语音请求）；
 * - S7.8：新建有声剧粘贴 192 章整本原稿 → 输入作者联网查书并自动补全空白 → 确认分集 50 项分页下全选操作全部 192 项 → 暂时跳过 → 作品空间故事档案 AI 编剧放弃与采纳；
 * - S7.9：整本选角采样前 3 集提取角色与保存、原稿目录切换查看、退出重启后全部数据与外部导出文件留存且零云端请求。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const file = fileURLToPath(import.meta.url);

if (!process.versions.electron) {
  const root = mkdtempSync(path.join(tmpdir(), 'foleystage-s77-s79-'));
  try {
    const phases = ['full-flow', 'restart-verify'];
    for (const phase of phases) {
      const env = {
        ...process.env,
        FOLEY_S79_ROOT: root,
        FOLEY_S79_PHASE: phase,
      };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawnSync(require('electron'), [file, '--user-data-dir=' + root], {
        env,
        stdio: 'inherit',
        windowsHide: true,
        timeout: 120000,
      });
      assert.equal(child.status, 0, `Phase ${phase} exited with ${child.status}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  const { app, BrowserWindow } = require('electron');
  const root = process.env.FOLEY_S79_ROOT;
  const phase = process.env.FOLEY_S79_PHASE;
  const shotDir = process.env.FOLEY_S79_SHOT_DIR || '';
  assert(root && phase);

  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('mute-audio');

  const makeWav = (seconds = 1.2, freq = 360) => {
    const frames = Math.round(seconds * 24000);
    const pcm = frames * 2;
    const bytes = Buffer.alloc(44 + pcm);
    bytes.write('RIFF', 0);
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
    for (let i = 0; i < frames; i++) {
      bytes.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / 24000) * 6000), 44 + i * 2);
    }
    return bytes;
  };

  app
    .whenReady()
    .then(async () => {
      const dist = path.resolve(path.dirname(file), '../../../renderer/dist');
      const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
      const { SettingsService } = require('../../dist/modules/settings/service.js');
      const { systemSecretCodec } = require('../../dist/modules/settings/secrets.js');
      // 按验收书名及作者接入本地书目替身。章节、人物及简介均为合成测试数据。
      let bookLookups = 0;
      require('../../dist/modules/books/search.js').lookupPublishedBook = async (title, author) => {
        assert.deepEqual([title, author], ['阴间神探', '道门老九']);
        bookLookups++;
        return { url: 'https://openlibrary.org/works/OL1W', excerpt: '公开书目简介' };
      };
      const { createWorksService } = require('../../dist/modules/works/index.js');
      const { createEpisodesService } = require('../../dist/modules/episodes/index.js');
      const { storeAudio } = require('../../dist/infrastructure/storage/index.js');
      const { qwenTransport, PLUS } = require('../../dist/modules/voices/qwen.js');

      initializeDatabase(root);
      const db = getDatabase();
      db.prepare('UPDATE preferences SET work_root = ?, skip_startup_check = 1 WHERE id = 1').run(root);

      const exportOutDir = path.join(root, 'exports-smoke');
      const blockedFile = path.join(root, 'cannot-write-dir');
      if (!existsSync(blockedFile)) writeFileSync(blockedFile, 'block');

      const wav2s = makeWav(2, 300);
      const wavSeg = makeWav(1.2, 440);
      let speechCalls = 0;
      let llmCalls = 0;

      qwenTransport.post = async () => {
        speechCalls += 1;
        return {
          status: 200,
          body: {
            request_id: `s79-qwen-${speechCalls}`,
            output: {
              finish_reason: 'stop',
              audio: {
                url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/s79-${speechCalls}.wav`,
                expires_at: Math.floor(Date.now() / 1000) + 3600,
              },
            },
            usage: { duration: 1.2 },
          },
        };
      };
      qwenTransport.download = async () => wavSeg;

      const sendSseJson = (res, obj) => {
        const text = JSON.stringify(obj);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'x-request-id': 'req-s79-mock' });
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'chatcmpl-s79',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
            }) +
            '\n\n'
        );
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'chatcmpl-s79',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 40, completion_tokens: 60, total_tokens: 100 },
            }) +
            '\n\n'
        );
        res.end('data: [DONE]\n\n');
      };

      let win;
      const server = createServer(async (req, res) => {
        const parsed = new URL(req.url, 'http://localhost');

        if (req.method === 'POST' && parsed.pathname === '/v1/chat/completions') {
          llmCalls += 1;
          let raw = '';
          for await (const chunk of req) raw += chunk;
          const body = JSON.parse(raw);
          const userText = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
          const ctx = JSON.parse(userText);

          if ('chunkIndex' in ctx) {
            sendSseJson(res, {
              openingOutline: '# 《停摆的钟》\n- 午夜对峙。',
              directorIntro: '简洁紧凑。',
              scenes: [{ id: 's1', context: '旧宅', direction: '克制低声' }],
              lines: [
                {
                  id: 'L01',
                  sceneId: 's1',
                  speakerType: 'narrator',
                  speakerName: '旁白',
                  body: '门外响了两下。',
                  sourceQuote: '门外响了两下。',
                  direction: '低缓起句',
                },
                {
                  id: 'L02',
                  sceneId: 's1',
                  speakerType: 'character',
                  speakerName: '林夏',
                  body: '你不是说他不回来吗？',
                  sourceQuote: '你不是说他不回来吗？',
                  direction: '压低质问',
                },
              ],
              segments: [
                { id: 'seg1', lineIds: ['L01'], reason: '开场旁白' },
                { id: 'seg2', lineIds: ['L02'], reason: '林夏质问' },
              ],
              soundCues: [],
            });
            return;
          }

          if (ctx.source?.text.startsWith('【公开书目简介】')) {
            assert.deepEqual(
              ctx,
              {
                workTitle: '阴间神探',
                author: '道门老九',
                currentOutlineMd: '',
                source: { part: 1, total: 1, text: '【公开书目简介】\n公开书目简介' },
              },
              '查书只使用书名、作者和公开资料'
            );
            sendSseJson(res, {
              profile: {
                summary: '来自公开资料的梗概。',
                tone: '推理',
                notes: '',
                people: [{ name: '罗一凡', age: '四十岁', gender: '男', relation: '警察', evidence: '公开书目简介' }],
              },
              review: '请核对公开资料。',
            });
            return;
          }

          if (ctx.source) {
            sendSseJson(res, {
              profile: {
                summary: '罗一凡调查老城钟楼的秘密。',
                tone: '悬疑',
                notes: '留意铁门。',
                people: [
                  { name: '罗一凡', age: '', gender: '', relation: '调查者', evidence: '罗一凡推开老城钟楼的铁门' },
                ],
              },
              review: '罗一凡的年龄尚未说明。',
            });
            return;
          }

          if ('currentOutlineMd' in ctx) {
            sendSseJson(res, {
              reply: '已把钟楼停摆的伏笔提前至开篇首章。',
              draftOutlineMd: `${ctx.currentOutlineMd}\n- 修订要点：第一章开篇即抛出钟楼停摆伏笔。`,
            });
            return;
          }

          // extractCast（多集采样）
          sendSseJson(res, {
            narratorStyle: '冷静沉稳的推理播讲声线',
            candidates: [
              {
                name: '罗一凡',
                roleType: 'lead',
                storyProfile: '沉着细致的调查者',
                aliases: [],
                gender: 'male',
                ageBand: 'young',
                evidence: '前 3 集频繁出场的男主角',
              },
            ],
          });
          return;
        }

        if (req.method === 'GET' && parsed.pathname === '/__test/state') {
          const exportCount = Number(db.prepare('SELECT count(*) AS n FROM exports').get()?.n ?? 0);
          const bookWork = db.prepare("SELECT id, book_rev, outline_md FROM works WHERE title = '阴间神探'").get();
          const bookEpCount = bookWork
            ? Number(db.prepare('SELECT count(*) AS n FROM episodes WHERE work_id = ?').get(bookWork.id)?.n ?? 0)
            : 0;
          const wavExists = existsSync(path.join(exportOutDir, '停摆的钟-第1集-午夜敲门.wav'));
          const lrcExists = existsSync(path.join(exportOutDir, '停摆的钟-第1集-午夜敲门.lrc'));
          const stemsExists =
            existsSync(path.join(exportOutDir, '停摆的钟-第1集-午夜敲门-分轨', '01-人声.wav')) ||
            existsSync(path.join(exportOutDir, '停摆的钟-第1集-午夜敲门 (2)-分轨', '01-人声.wav'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              speechCalls,
              llmCalls,
              bookLookups,
              exportCount,
              exportOutDir,
              blockedFile,
              wavExists,
              lrcExists,
              stemsExists,
              bookRev: bookWork ? Number(bookWork.book_rev) : 0,
              bookEpCount,
            })
          );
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

        const target = path.resolve(
          dist,
          parsed.pathname === '/' ? 'index.html' : decodeURIComponent(parsed.pathname.slice(1))
        );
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
            '.mp3': 'audio/mpeg',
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

      if (phase === 'full-flow') {
        const settings = new SettingsService(db, systemSecretCodec);
        settings.apply({
          type: 'addModel',
          provider: 'custom',
          label: '本地模型',
          fields: {
            model: 'local-mock',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: 'sk-local',
            proxyMode: 'direct',
            customProxyUrl: '',
          },
        });
        settings.apply({
          type: 'saveSpeech',
          draft: {
            workspaceId: 'ws-s79',
            apiKey: 'sk-s79-speech',
            proxyMode: 'direct',
            customProxyUrl: '',
          },
        });

        const seedVoice = async (id, name, gender) => {
          const sampleId = await storeAudio(db, root, 'voices', wav2s, 'wav');
          db.exec(`
            INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, result_asset_id, receipt_json, created_at, expires_at)
              VALUES ('job-${id}', 'design', 'ws-s79', '${PLUS}', 'hash-${id}', '{"schemaVersion":1}', '${sampleId}', '{"durationMs":2000}', 1, unixepoch()*1000+60000);
            UPDATE generation_jobs SET approved_at = 2, state = 'sending' WHERE id = 'job-${id}';
            UPDATE generation_jobs SET state = 'received', provider_request_id = 'req-${id}' WHERE id = 'job-${id}';
            UPDATE generation_jobs SET state = 'ready', remote_id = 'remote-${id}' WHERE id = 'job-${id}';
          `);
          db.prepare(
            `INSERT INTO voices(id, kind, name, model, remote_id, version, workspace_id, job_id, gender, age_band, style, original_prompt, preview_text, sample_asset_id, created_at)
             VALUES (?, 'designed', ?, ?, ?, '1', 'ws-s79', ?, ?, 'young', '自然', '自然清晰中文声线', '门外响了两下，屋里的人忽然都不说话了。', ?, 5000)`
          ).run(id, name, PLUS, `remote-${id}`, `job-${id}`, gender, sampleId);
        };
        await seedVoice('v-s79-nar', '低沉旁白', 'male');
        await seedVoice('v-s79-lin', '清冷林夏', 'female');

        const works = createWorksService(db);
        const work = await works.create({ speechEngine: 'qwen', title: '停摆的钟' });
        await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: 'v-s79-nar' });
        const w1 = await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' });
        const linId = w1.characters.find((c) => c.name === '林夏').id;
        await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: 'v-s79-lin' });

        const { utilityProcess } = require('electron');
        const { getAgentWorkerPath } = require('../../dist/utils/index.js');
        const episodes = createEpisodesService(db, settings, {
          launchWorker: () =>
            utilityProcess.fork(getAgentWorkerPath(), [], { serviceName: 'FoleyStage AI', stdio: 'ignore' }),
        });
        const ep = await episodes.createSingle({
          workId: work.id,
          episodeTitle: '午夜敲门',
          mode: 'script',
          manuscriptText: '旁白：门外响了两下。\n林夏：你不是说他不回来吗？',
        });
        const prep = await episodes.prepare(
          { compactPlan: false, operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId },
          () => {}
        );
        assert.equal(prep.state, 'succeeded', `prepare failed: ${JSON.stringify(prep)}`);
        const d1 = await episodes.get(work.id, ep.episodeId);
        await episodes.reviewSpeakers({
          workId: work.id,
          episodeId: ep.episodeId,
          baseScriptRev: d1.episode.scriptRev,
          action: 'confirm',
        });
        const plan = await episodes.planEpisodeProduce({
          workId: work.id,
          episodeId: ep.episodeId,
          baseScriptRev: d1.episode.scriptRev,
        });
        const done = await episodes.confirmEpisodeProduce(
          {
            workId: work.id,
            episodeId: ep.episodeId,
            baseScriptRev: d1.episode.scriptRev,
            mode: 'record_and_mix',
            quoteId: plan.quoteId,
            approveCost: true,
            consentToUpload: true,
          },
          () => {}
        );
        assert.equal(done.state, 'ready');
        // 重置计数，后续 S7.7 导出与 S7.8/S7.9 全流程中语音请求必须恒为 0
        speechCalls = 0;
        llmCalls = 0;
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
      // 只在第一次可写目录导出时延迟读取，为桌面端点击停止留出确定窗口。
      const exporter = require('../../dist/modules/production/export.js');
      const originalExport = exporter.exportEpisodeMix;
      let hold = true;
      exporter.exportEpisodeMix = (db, input, readDetail, control) =>
        originalExport(
          db,
          input,
          async (...args) => {
            if (hold && control) {
              hold = false;
              await new Promise((resolve) => {
                const timer = setTimeout(resolve, 5000);
                control.signal.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer);
                    resolve();
                  },
                  { once: true }
                );
              });
            }
            return readDetail(...args);
          },
          control
        );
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
        const wait = async (fn, label, loops = 220) => {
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

        if (mode === 'full-flow') {
          const st0 = await state();
          const clips = await Promise.all(
            ['剧本完成提示音', '有声剧制作完成提示音'].map(
              (name) =>
                new Promise((resolve, reject) => {
                  const clip = new Audio('./voice/' + name + '.mp3');
                  clip.onplaying = () => {
                    clip.pause();
                    resolve(clip.duration);
                  };
                  clip.onerror = () => reject(new Error('开发环境提示音读取失败'));
                  clip.play().catch(reject);
                })
            )
          );
          assertOk(
            clips.every((seconds) => seconds > 5 && seconds < 6),
            '开发页面可加载两种完成音'
          );

          // === S7.7 成片导出 UI 全链路 ===
          const cont = await wait(() => find('.recent-card__continue', '继续制作'), '首页展示继续制作');
          cont.click();
          await wait(
            () => find('.episode-stage') && Boolean(find('.base-page-header button', '导出成片')),
            '进入导演台'
          );
          const exportBtn = find('.base-page-header button', '导出成片');
          assertOk(!exportBtn.disabled, '已生成状态导出成片按钮应启用');
          exportBtn.click();

          let expDlg = await wait(() => findDialog('导出成片'), '打开导出成片弹窗');
          // 先填入不可写路径验证报错不记录
          setField(expDlg.querySelector('input[aria-label="导出目录"]'), st0.blockedFile);
          await delay(50);
          [...expDlg.querySelectorAll('.base-dialog__footer button')]
            .find((b) => b.innerText.includes('开始导出'))
            .click();
          const exportedDialog = async (text) => {
            await wait(() => findDialog('导出成片')?.innerText.includes(text), text);
            return findDialog('导出成片');
          };
          expDlg = await exportedDialog('导出目录不可写');

          // 换回可写目录，导出默认 WAV + LRC
          setField(expDlg.querySelector('input[aria-label="导出目录"]'), st0.exportOutDir);
          await delay(50);
          [...expDlg.querySelectorAll('.base-dialog__footer button')]
            .find((b) => b.innerText.includes('重试导出'))
            .click();
          await wait(() => find('.studio-progress h2', '正在导出成片'), '展示导出进度卡');
          await wait(() => find('.studio-progress__detail', '核对目录'), '收到主进程的导出阶段');
          find('.studio-progress__stop[aria-label="取消导出"]').click();
          expDlg = await exportedDialog('已取消导出');
          const cancelled = await state();
          assertOk(
            !cancelled.wavExists && !cancelled.lrcExists && cancelled.exportCount === 0,
            '取消不写入成片与导出记录'
          );
          [...expDlg.querySelectorAll('.base-dialog__footer button')]
            .find((b) => b.innerText.includes('重试导出'))
            .click();
          expDlg = await exportedDialog('导出完成');
          assertOk(expDlg.innerText.includes('.wav'), 'WAV+LRC 导出成功');
          await shot('01-export-dialog-1366x768.png');

          // 再切分轨包导出
          [...expDlg.querySelectorAll('.base-segmented__item')].find((b) => b.innerText.includes('分轨包')).click();
          await delay(50);
          [...expDlg.querySelectorAll('.base-dialog__footer button')]
            .find((b) => b.innerText.includes('再次导出'))
            .click();
          expDlg = await exportedDialog('01-人声.wav');

          let st = await state();
          assertOk(
            st.speechCalls === 0 && st.wavExists && st.lrcExists && st.stemsExists && st.exportCount === 2,
            `S7.7 导出断言失败：${JSON.stringify(st)}`
          );
          [...expDlg.querySelectorAll('.base-dialog__footer button')]
            .find((b) => b.innerText.trim() === '关闭')
            .click();
          await wait(() => !findDialog('导出成片'), '关闭导出弹窗');

          // === S7.8 整本导入（192 章全选 + 联网查书 + 暂时跳过 + 故事档案 AI 编剧）===
          find('.app-sidebar a, .app-sidebar button', '工作台').click();
          const bookCard = await wait(() => find('.entry-card', '整本导入'), '工作台显示整本导入入口');
          bookCard.click();
          await wait(() => find('.work-create'), '进入整本导入新建页');

          // 粘贴 192 章整本原稿
          let book192 = '';
          for (let i = 1; i <= 192; i++) {
            book192 += `第${i}章 秘录${i}\n罗一凡推开老城钟楼的铁门，查看第${i}个线索。\n`;
          }
          setField(document.querySelector('textarea[aria-label="原稿正文"]'), book192);
          setField(document.querySelector('input[aria-label="作品名称"]'), '阴间神探');
          await wait(() => document.body.innerText.includes('确认分集 · 192'), '本地识别出 192 章');

          const story = () => document.querySelector('.story-review');
          const fill = () => find('.story-review button', 'AI 帮我填写');
          await wait(() => fill() && !fill().disabled, '已配置模型，可主动预填');
          const files = new DataTransfer();
          files.items.add(new File(['罗一凡是调查者。'], '人物设定.txt', { type: 'text/plain' }));
          const picker = story().querySelector('input[type="file"]');
          picker.files = files.files;
          picker.dispatchEvent(new Event('change', { bubbles: true }));
          await wait(() => story().innerText.includes('已加入'), '已有 TXT 资料可直接导入');
          fill().click();
          await wait(() => story().innerText.includes('罗一凡的年龄尚未说明'), '展示仅需核对的问题');
          if (
            !story().querySelector('textarea').value.includes('老城钟楼') ||
            story().querySelector('[aria-label="人物姓名"]').value !== '罗一凡' ||
            story().querySelector('[aria-label="年龄"]').value !== '' ||
            document.querySelector('.engine-picker')
          )
            throw new Error('预填资料不正确或越过了作者确认');
          story().scrollIntoView({ block: 'start' });
          await wait(() => !document.body.innerText.includes('已导出至'), '导出提示消失后核对表单');
          await shot('04-story-prefill-1366x768.png');
          find('.story-review button', '还原').click();
          await wait(
            () => !story().querySelector('[aria-label="人物姓名"]') && !story().querySelector('textarea').value,
            '还原填写前的草稿'
          );

          assertOk(story().innerText.includes('已加入'), '还原时保留导入资料');
          fill().click();
          await wait(() => story().querySelector('[aria-label="人物姓名"]'), '可以再次预填');
          setField(story().querySelector('[aria-label="年龄"]'), '三十岁');

          // 补作者后只点一次，命中即自动补充空白。用户已有字段及原稿整理结果必须优先保留。
          const webBtn = () => find('.story-review button', '联网搜索并填写');
          assertOk(webBtn()?.disabled, '缺作者不允许发起搜索');
          document.querySelector('.work-create__more summary').click();
          const synopsis = document.querySelector('[aria-label="作品简介"]');
          setField(synopsis, '保留已有作品简介。');
          setField(story().querySelector('[aria-label="作者"]'), '道门老九');
          await wait(() => !webBtn()?.disabled, '输入作者后可联网搜索');
          const beforeSearch = await state();
          webBtn().click();
          await wait(() => story().innerText.includes('已根据公开简介补充档案'), '联网匹配后直接填写');
          const afterSearch = await state();
          assertOk(
            afterSearch.bookLookups === 1 && afterSearch.llmCalls === beforeSearch.llmCalls + 1,
            '只搜索一次、自动调用一次模型'
          );
          assertOk(
            story().querySelector('.story-review__evidence a')?.href === 'https://openlibrary.org/works/OL1W',
            '保留公开资料来源'
          );
          assertOk(story().querySelector('[aria-label="性别"]')?.value === '男', '只补充空白字段');
          assertOk(story().querySelector('[aria-label="年龄"]')?.value === '三十岁', '保留手填年龄');
          assertOk(story().querySelector('[aria-label="身份与关系"]')?.value === '调查者', '保留原稿关系');
          assertOk(
            story().querySelector('[aria-label="故事梗概"]')?.value === '罗一凡调查老城钟楼的秘密。',
            '保留已有故事梗概'
          );
          assertOk(
            synopsis.value === '保留已有作品简介。' && !document.querySelector('.engine-picker'),
            '保留简介并等待作者确认'
          );
          find('.story-review button', '确认故事档案').click();
          (
            await wait(() => document.querySelector('.engine-picker input[value="qwen"]'), '档案确认后选择引擎')
          ).click();
          await delay(80);
          // 点「下一步 · 确认分集」-> 仅加载前 50 项，全选操作仍准确覆盖全部 192 项 -> 点「暂时跳过」
          find('.work-create footer button', '下一步 · 确认分集').click();
          await wait(
            () => find('.book-review') && document.body.innerText.includes('已选 192 / 192 集'),
            '进入确认分集并全选 192 集'
          );
          assertOk(list('.book-review__row').length === 50, '首屏仅渲染 50 项保持流畅');
          // 点全选取消全部 192 -> 再点全选恢复全部 192
          const toggleAllBox = document.querySelector('.book-review__toolbar input[type="checkbox"]');
          toggleAllBox.click();
          await wait(() => document.body.innerText.includes('已选 0 / 192 集'), '全选取消覆盖全部 192 项');
          toggleAllBox.click();
          await wait(() => document.body.innerText.includes('已选 192 / 192 集'), '全选恢复覆盖全部 192 项');
          // 取消第 1、2 项 -> 剩 190 项
          list('.book-review__row input[type="checkbox"]')[0].click();
          await wait(() => document.body.innerText.includes('已选 191 / 192 集'), '取消第 1 项剩 191 集');
          list('.book-review__row input[type="checkbox"]')[1].click();
          await wait(() => document.body.innerText.includes('已选 190 / 192 集'), '取消前 2 项剩 190 集');
          await shot('02-book-review-192-1366x768.png');

          find('.book-review__footer button', '暂时跳过').click();
          await wait(() => find('.work-space__continue', '继续确认分集'), '跳过进入作品空间并显示继续确认分集');

          // 切到故事档案 -> AI 编剧讨论 -> 先放弃再采纳 -> 版本升级到第 2 版
          find('.work-space__bar .base-segmented__item', '故事档案').click();
          await wait(() => find('.story-partner', '阴间神探'), '展示带入的首版故事档案');
          assertOk(find('.story-partner', '三十岁'), '创建后保留核对过的人物');
          find('.story-partner__ideas button', '把悬念提前').click();
          await wait(() => Boolean(find('.story-partner__footer button', '采纳调整')), 'AI 编剧给出调整预览');
          find('.story-partner__footer button', '放弃调整').click();
          await wait(() => !find('.story-partner__footer button', '采纳调整'), '放弃后保留第 1 版');

          find('.story-partner__ideas button', '把悬念提前').click();
          await wait(() => Boolean(find('.story-partner__footer button', '采纳调整')), '再次生成预览');
          find('.story-partner__footer button', '采纳调整').click();
          await wait(() => document.body.innerText.includes('第 2 版'), '采纳后升级为第 2 版');

          // === S7.9 恢复确认分集 -> 角色与音色采样前 3 集 -> 确认创建 190 集 ===
          find('.work-space__bar .base-segmented__item', '剧集').click();
          (await wait(() => find('.work-space__continue button', '继续确认分集'), '看到继续确认分集')).click();
          await wait(
            () => find('.book-review') && document.body.innerText.includes('已选 190 / 192 集'),
            '恢复时保留 190 集勾选状态'
          );
          find('.book-review__footer button', '下一步 · 角色与音色').click();
          await wait(
            () => find('.role-review') && document.body.innerText.includes('罗一凡'),
            '采样前 3 集提取出角色罗一凡'
          );
          find('footer button', '确认创建 190 集').click();

          await wait(
            () => find('.work-space') && document.body.innerText.includes('剧集 190'),
            '确认创建全部 190 集成功'
          );
          st = await state();
          assertOk(
            st.bookEpCount === 190 && st.bookRev === 2 && st.speechCalls === 0,
            `整本终态校验失败：${JSON.stringify(st)}`
          );
          return 'full-flow-ok';
        }

        // Phase 2（冷重启验证）：190 集整本剧、故事档案第 2 版、导出文件全部留存，零云端请求
        const st2 = await state();
        assertOk(
          st2.bookEpCount === 190 &&
            st2.bookRev === 2 &&
            st2.exportCount === 2 &&
            st2.wavExists &&
            st2.stemsExists &&
            st2.speechCalls === 0 &&
            st2.llmCalls === 0,
          `重启验证失败：${JSON.stringify(st2)}`
        );
        return 'restart-verify-ok';
      };

      const res = await win.webContents.executeJavaScript(`(${runInPage.toString()})(${JSON.stringify(phase)})`);
      console.log(`S7.7–S7.9 冒烟阶段 ${phase} 通过：${res}`);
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
