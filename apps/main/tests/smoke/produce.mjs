/**
 * S7.6 单条隔离 Electron 双启动冒烟测试：
 * 覆盖整集配音确认与连续真实进度（无独立素材依赖）、取消零请求、
 * 修改第 3 句触发局部返录第 2–5 句（第 1 句复用，新增请求仅 1 次）、
 * 无独立素材入口，试制复用、
 * 历史版本切换回听、解绑角色音色后旧版仍可听（V11）、同日足迹去重（H08）及退出重开留存版本且零云端请求。
 */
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
  const root = mkdtempSync(path.join(tmpdir(), 'foleystage-s76-produce-'));
  try {
    const phases = ['produce-and-remix', 'restart-verify'];
    for (const phase of phases) {
      const env = {
        ...process.env,
        FOLEY_S76_ROOT: root,
        FOLEY_S76_PHASE: phase,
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
  const root = process.env.FOLEY_S76_ROOT;
  const phase = process.env.FOLEY_S76_PHASE;
  const shotDir = process.env.FOLEY_S76_SHOT_DIR || '';
  assert(root && phase);
  const workspace = process.env.FOLEY_WORKSPACE_ACTIONS === '1' ? await import('./workspace-actions.mjs') : null;

  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('mute-audio');
  if (workspace) app.commandLine.appendSwitch('force-device-scale-factor', '1');

  const makeWav = (seconds = 2, freq = 360) => {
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
      const { createWorksService } = require('../../dist/modules/works/index.js');
      const { createEpisodesService } = require('../../dist/modules/episodes/index.js');
      const { storeAudio } = require('../../dist/infrastructure/storage/index.js');
      const { qwenTransport, PLUS, NEXT } = require('../../dist/modules/voices/qwen.js');

      initializeDatabase(root);
      const db = getDatabase();
      db.prepare('UPDATE preferences SET work_root = ?, skip_startup_check = 1 WHERE id = 1').run(root);

      const wav2s = makeWav(2, 300);
      const wavSeg = makeWav(1.6, 440);
      let nextPosts = 0,
        effects = 0;
      let downloads = 0;
      let llmCalls = 0;

      qwenTransport.post = async (_config, action, body) => {
        assert.equal(phase, 'produce-and-remix', '重启阶段绝不应发起任何百炼请求');
        assert.equal(action, 'SpeechSynthesizer');
        assert.equal(body.model, NEXT);
        if (body.input.references?.length) nextPosts++;
        else effects++;
        await new Promise((r) => setTimeout(r, nextPosts === 2 && body.input.references?.length ? 3200 : 90));
        return {
          status: 200,
          body: {
            request_id: `s76-next-${nextPosts}-${effects}`,
            output: {
              finish_reason: 'stop',
              audio: {
                url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/s76-${nextPosts}.wav`,
                expires_at: Math.floor(Date.now() / 1000) + 3600,
              },
            },
            usage: { duration: 1.6 },
          },
        };
      };
      qwenTransport.download = async () => {
        downloads += 1;
        return wavSeg;
      };

      const sendSseJson = (res, obj) => {
        const text = JSON.stringify(obj);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          'data: ' +
            JSON.stringify({
              choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
            }) +
            '\n\n'
        );
        res.write(
          'data: ' +
            JSON.stringify({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 70, total_tokens: 110 } }) +
            '\n\n'
        );
        res.end('data: [DONE]\n\n');
      };

      let win;
      const server = createServer(async (req, res) => {
        const parsed = new URL(req.url, 'http://localhost');

        if (req.method === 'POST' && parsed.pathname === '/v1/chat/completions') {
          llmCalls++;
          for await (const _chunk of req) {
            /* 消费请求体 */
          }
          if (workspace && win) {
            await workspace.pendingTask.promise;
            sendSseJson(res, workspace.taskReply);
            return;
          }
          sendSseJson(res, {
            openingOutline: '# 《停摆的钟》\n- 午夜对峙。',
            directorIntro: '开场旁白独录，后四句双人对白连录。',
            scenes: [{ id: 's1', context: '旧宅楼梯口', direction: '克制压低，留出停顿' }],
            lines: [
              {
                id: 'L01',
                sceneId: 's1',
                speakerType: 'narrator',
                speakerName: '旁白',
                body: '门外响了两下。屋里的人忽然都不说话了。',
                sourceQuote: '门外响了两下。屋里的人忽然都不说话了。',
                direction: '低缓起句，尾音收住',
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
              { id: 'seg2', lineIds: ['L02', 'L03', 'L04', 'L05'], reason: '四句连录对白' },
            ],
            soundCues: [],
          });
          return;
        }

        if (req.method === 'POST' && parsed.pathname === '/__test/detach-lin-voice') {
          db.prepare("UPDATE voices SET archived_at = ? WHERE id = 'v-s76-lin'").run(Date.now());
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
          return;
        }

        if (req.method === 'GET' && parsed.pathname === '/__test/state') {
          const mixCount = Number(db.prepare('SELECT count(*) AS n FROM mixes').get()?.n ?? 0);
          const prodActivityCount = Number(
            db.prepare("SELECT count(*) AS n FROM activity WHERE kind = 'production'").get()?.n ?? 0
          );
          const linVoice =
            db.prepare("SELECT voice_id FROM characters WHERE name = '林夏' LIMIT 1").get()?.voice_id ?? null;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ nextPosts, effects, downloads, mixCount, prodActivityCount, linVoice, llmCalls }));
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

      if (phase === 'produce-and-remix') {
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
            workspaceId: 'ws-s76',
            apiKey: 'sk-s76-local-speech',
            proxyMode: 'direct',
            customProxyUrl: '',
          },
        });

        const seedVoice = async (id, name, gender) => {
          const sampleId = await storeAudio(db, root, 'voices', wav2s, 'wav');
          db.exec(`
            INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, result_asset_id, receipt_json, created_at, expires_at)
              VALUES ('job-${id}', 'design', 'ws-s76', '${PLUS}', 'hash-${id}', '{"schemaVersion":1}', '${sampleId}', '{"durationMs":2000}', 1, unixepoch()*1000+60000);
            UPDATE generation_jobs SET approved_at = 2, state = 'sending' WHERE id = 'job-${id}';
            UPDATE generation_jobs SET state = 'received', provider_request_id = 'req-${id}' WHERE id = 'job-${id}';
            UPDATE generation_jobs SET state = 'ready', remote_id = 'remote-${id}' WHERE id = 'job-${id}';
          `);
          db.prepare(
            `INSERT INTO voices(id, kind, name, model, remote_id, version, workspace_id, job_id, gender, age_band, style, original_prompt, preview_text, sample_asset_id, created_at)
             VALUES (?, 'designed', ?, ?, ?, '1', 'ws-s76', ?, ?, 'young', '自然真实', '自然真实的中文演播声线', '门外响了两下，屋里的人忽然都不说话了。', ?, 5000)`
          ).run(id, name, PLUS, `remote-${id}`, `job-${id}`, gender, sampleId);
        };
        await seedVoice('v-s76-nar', '低沉旁白', 'male');
        await seedVoice('v-s76-lin', '清冷林夏', 'female');
        await seedVoice('v-s76-zhou', '沉稳周远', 'male');

        const works = createWorksService(db);
        const work = await works.create({ speechEngine: 'qwen', title: '停摆的钟' });
        await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: 'v-s76-nar' });
        const w1 = await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' });
        const linId = w1.characters.find((c) => c.name === '林夏').id;
        await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: 'v-s76-lin' });
        const w2 = await works.saveCharacter({ workId: work.id, name: '周远', roleType: 'supporting' });
        const zhouId = w2.characters.find((c) => c.name === '周远').id;
        await works.bindCharacterVoice({ workId: work.id, characterId: zhouId, voiceId: 'v-s76-zhou' });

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
          manuscriptText: SHORT_MANUSCRIPT,
        });
        assert.equal(
          (
            await episodes.prepare(
              { compactPlan: false, operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId },
              () => {}
            )
          ).state,
          'succeeded'
        );
        if (workspace) {
          await workspace.seedWorkspace(episodes, work.id, ep.episodeId, SHORT_MANUSCRIPT, zhouId);
          nextPosts = effects = downloads = llmCalls = 0;
        } else {
          // 角色均有有效音色，调换两句仍保持总句数和配角分布。
          const generated = await episodes.get(work.id, ep.episodeId);
          const swapped = await episodes.updateLine({
            workId: work.id,
            episodeId: ep.episodeId,
            baseScriptRev: generated.episode.scriptRev,
            lineId: generated.lines[1].id,
            characterId: zhouId,
          });
          const review = await episodes.updateLine({
            workId: work.id,
            episodeId: ep.episodeId,
            baseScriptRev: swapped.episode.scriptRev,
            lineId: generated.lines[2].id,
            characterId: linId,
          });
          assert.equal(review.speakerReview.lines.filter((line) => line.level === 'conflict').length, 2);
        }
      }

      const { getPreloadPath, DEV_RENDERER_URL } = require('../../dist/utils/index.js');
      win = new BrowserWindow({
        show: false,
        width: workspace ? 1356 : 1366,
        height: workspace ? 850 : 768,
        ...(workspace && { frame: false, enableLargerThanScreen: true }),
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
      const container = require('../../dist/ipc/index.js').registerIpcHandlers();

      await win.loadURL(DEV_RENDERER_URL);

      const runInPage = async (mode) => {
        const delay = (ms) => new Promise((r) => setTimeout(r, ms));
        const assertOk = (ok, label) => {
          if (!ok) throw Error(`[${mode}] ${label} | body=${document.body.innerText.slice(-1250)}`);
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
          throw Error(`[${mode}] timeout: ${label} | body=${document.body.innerText.slice(-1250)}`);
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
        if (mode === 'produce-and-remix') {
          await wait(() => find('.review', '重点核对 2'), '自动校对指出两句明确署名冲突');
          assertOk(find('.review footer button', '确认台词归属').disabled, '署名冲突不可直接确认');
          find('.review__line', '你不是说').click();
          await wait(() => find('.review__source', '林夏：你不是说'), '原文与前后句');
          await shot('04-speaker-review-1366x768.png');
          find('.review button', '采纳建议 · 林夏').click();
          await wait(() => !find('.review button', '采纳建议 · 林夏'), '纠正第一处');
          find('.review button', '采纳建议 · 周远').click();
          await wait(() => !find('.review footer button', '确认台词归属').disabled, '纠正第二处');
          find('.review button', '按角色看').click();
          (await wait(() => find('.review summary', '林夏'), '角色连续扫读')).click();
          await wait(() => vis('.review details[open] .review__line').length === 2, '林夏的两句');
          find('.review details[open] button', '回到场次').click();
          await wait(() => vis('.review__line').length === 5 && find('.review__source', '林夏'), '按句回到场次');
          find('.review footer button', '确认台词归属').click();
          assertOk((await state()).nextPosts === 0, '校对完成，无语音请求');
        }
        await wait(() => find('.episode-stage') && list('.episode-stage__line').length === 5, '进入导演台');

        if (mode === 'produce-and-remix') {
          assertOk(!find('.episode-stage__cue-nav'), '不展示独立铺轨入口');
          find('.episode-stage__try').click();
          const trial = await wait(() => findDialog('单段试制'), '试制首段');
          await wait(() => trial.querySelectorAll('input[type=checkbox]').length === 2, '加载试制授权');
          assertOk(
            trial.querySelectorAll('.cast details').length === 1 && find('.cast', '低沉旁白'),
            '试制只展示本次选角'
          );
          trial.querySelector('.cast summary').click();
          (await wait(() => find('.cast button', '试听音色样例'), '已有样例试听入口')).click();
          await wait(() => find('.cast button', '停止试听'), '仅回放已有音色');
          find('.cast button', '停止试听').click();
          assertOk((await state()).nextPosts === 0, '试听不新增云端请求');
          assertOk((await state()).effects === 0, '确认前零请求');
          trial.querySelectorAll('input[type=checkbox]').forEach((b) => b.click());
          (
            await wait(
              () =>
                [...trial.querySelectorAll('button')].find((b) => b.innerText.includes('确认试制本段') && !b.disabled),
              '确认本段'
            )
          ).click();
          await wait(() => find('button[aria-label="回听第 1 段"]'), '试制完成');
          find('button[aria-label="回听第 1 段"]').click();
          await wait(() => find('.global-audio-player', '第 1 段试制'), '回听试制');
          const generate = await wait(() => {
            const button = find('.base-page-header button', '生成配音');
            return button && !button.disabled ? button : null;
          }, '回听后可申请报价');
          generate.click();
          const dlg1 = await wait(() => findDialog('确认局部返录与混音'), '复用试制段');
          await wait(() => dlg1.innerText.includes('复用'), '复用试制');
          assertOk(dlg1.querySelectorAll('.cast details').length === 2, '排除复用的旁白，展示两名新录角色');
          [...dlg1.querySelectorAll('.base-dialog__footer button')].find((b) => b.innerText.trim() === '取消').click();
          await wait(() => !findDialog('确认局部返录与混音'), '取消关闭确认框');
          let st = await state();
          assertOk(st.nextPosts === 1 && st.effects === 0, '回听和取消无新增请求');

          // 2. 再次点「生成配音」-> 勾选双项授权 -> 确认生成 -> 完整走过进度页与混音，产出版本 1
          find('.base-page-header button', '生成配音').click();
          const dlg2 = await wait(() => findDialog('确认局部返录与混音'), '再次打开整集配音确认框');
          await wait(() => dlg2.querySelectorAll('input[type="checkbox"]').length === 2, '加载两条授权复选框');
          const panel = dlg2.querySelector('.produce-dialog');
          // 只扩展测试 DOM 的明细行，不改变真实报价或确认范围。
          const groups = panel.querySelectorAll('.produce-dialog__section ul');
          const copies = [];
          for (const [group, count] of [
            [groups[0], 18],
            [groups[groups.length - 1], 6],
          ]) {
            while (group.children.length < count) {
              const copy = group.firstElementChild.cloneNode(true);
              copies.push(copy);
              group.appendChild(copy);
            }
          }
          await new Promise((resolve) => requestAnimationFrame(resolve));
          panel.scrollTop = panel.scrollHeight;
          assertOk(
            panel.scrollHeight > panel.clientHeight &&
              panel.scrollTop > 0 &&
              Math.abs(panel.scrollTop + panel.clientHeight - panel.scrollHeight) < 2,
            '正文应能滚动到底'
          );
          const boxes = [...dlg2.querySelectorAll('.base-dialog__footer input')];
          assertOk(
            boxes.filter(
              (el) => el.getBoundingClientRect().bottom <= innerHeight && el.getBoundingClientRect().top >= 0
            ).length === 2,
            '两项授权不能被裁切'
          );
          const submit = [...dlg2.querySelectorAll('button')].find((el) => el.innerText.includes('确认返录并混音'));
          for (const box of boxes) {
            box.click();
            await new Promise((resolve) => setTimeout(resolve, 40));
            assertOk(submit.disabled, '任意一项未勾选时不得提交');
            box.click();
          }
          for (const copy of copies) copy.remove();
          dlg2.querySelectorAll('input[type="checkbox"]').forEach((box) => box.click());
          const go1 = await wait(() => {
            const b = [...dlg2.querySelectorAll('button')].find((el) => el.innerText.includes('确认返录并混音'));
            return b && !b.disabled ? b : null;
          }, '确认生成配音按钮解锁');
          go1.click();
          await wait(() => find('.studio-progress__phase', '正在等待千问返回本段音频'), '等待真实录音回执');
          assertOk(find('.studio-progress h2', '正在录制第 2 段'), '返录沿用原段号');
          assertOk(find('.studio-progress__excerpt')?.innerText.trim(), '录音展示本段摘要');
          assertOk(find('.studio-progress', '已保存 0 / 1 段'), '本次仅新录一段，收到回执前不计为完成');

          const realNow = Date.now;
          try {
            const later = realNow() + 46000;
            Date.now = () => later;
            await wait(
              () =>
                find('.studio-progress__footer', '已等待 46 秒') || find('.studio-progress__footer', '已等待 47 秒'),
              '等待时长按段起点更新'
            );
            assertOk(find('.studio-progress', '已保存 0 / 1 段'), '等待时长不能推高完成计数');
            await shot('03-recording-wait-1366x768.png');
          } finally {
            Date.now = realNow;
          }

          // 等待回到导演台，顶部变为「已生成」，底部展示「版本 1」与播放按钮
          await wait(
            () =>
              Boolean(find('.base-page-header button', '已生成')) &&
              Boolean(find('.episode-stage__player button', '版本 1')),
            '整集配音与本地混音完成并显示版本 1'
          );
          st = await state();
          assertOk(
            st.nextPosts === 2 && st.effects === 0 && st.mixCount === 1,
            `首次整集应发 2 次 Next 并产出 1 版混音：${JSON.stringify(st)}`
          );

          find('button[aria-label="整集导演报告"]').click();
          await wait(() => find('.director-report__text', 'text_prompt'), '导演报告展示录音请求');
          find('.director-report .base-segmented__item', '选段').click();
          await wait(() => find('.director-report button', '预览选段'), '选段需要独立预览');
          const download = find('.base-dialog__footer button', '导出 Markdown');
          assertOk(download.disabled, '范围变更立即禁用上次导出');
          find('.director-report button', '预览选段').click();
          const preview = await wait(() => find('.director-report__text', '节选'), '查看第一段报告');
          assertOk(
            preview.innerText.includes('门外响了两下') && !preview.innerText.includes('你不是说他今晚不回来吗'),
            '限制在所选范围'
          );
          assertOk(!download.disabled, '预览成功后允许导出');
          setField(find('.director-report input[aria-label="转折句号"]'), '1');
          await wait(() => download.disabled && find('.director-report button', '对比演法'), '指定转折后旧版预览失效');
          find('.director-report button', '对比演法').click();
          await wait(() => find('.director-report__text', '未找到可安全合并的连续旁白'), '仅一句时应保留原提示');
          assertOk((await state()).nextPosts === 2, '比较演法不发语音请求');
          setField(find('.director-report input[aria-label="结束段"]'), '2');
          await wait(() => download.disabled && !find('.director-report__text'), '修改范围后清除预览与下载');
          find('.director-report').closest('.base-dialog').querySelector('.base-dialog__footer button').click();
          await wait(() => !find('.director-report'), '关闭导演报告');

          // 点击底部整集播放再暂停，验证音频真实可读
          find('.episode-stage__player button[aria-label="播放整集配音"]').click();
          await wait(
            () => Boolean(find('.episode-stage__player button[aria-label="暂停整集播放"]')),
            '整集音频可真实播放'
          );
          find('.episode-stage__player button[aria-label="暂停整集播放"]').click();

          // 3. 修改第 3 句演播指导（周远，位于第 2 段 2–5 句连录）-> 点生成配音 -> 明确显示返录 2–5、复用第 1 句
          find('article[data-line="2"] .episode-stage__delivery').click();
          const guidePop = await wait(
            () => document.querySelector('.line-editor--guide:popover-open'),
            '打开第 3 句演播指导浮层'
          );
          await delay(90);
          setField(guidePop.querySelector('textarea'), '先愣住半拍，压低声音慌忙辩解');
          const saveGuideBtn = await wait(() => {
            const b = [...guidePop.querySelectorAll('button')].find((el) => el.innerText.includes('确认'));
            return b && !b.disabled ? b : null;
          }, '指导确认按钮就绪');
          saveGuideBtn.click();
          await wait(() => Boolean(find('.base-page-header button', '生成配音')), '改第 3 句后顶部切回生成配音');
          assertOk(
            Boolean(find('.episode-stage__player-note', '剧本已更新，旧录音可回听')),
            '底部提示剧本已更新旧录音可回听'
          );

          find('.base-page-header button', '生成配音').click();
          const rerecordDlg = await wait(() => findDialog('确认局部返录与混音'), '打开局部返录确认框');
          await wait(
            () =>
              rerecordDlg.innerText.includes('新录 1 段（4 句）· 复用 1 段（1 句）') &&
              rerecordDlg.innerText.includes('第 2–5 句'),
            '确认框精确标明实际返录 2–5 句与复用第 1 句'
          );
          await wait(() => {
            const ov = document.querySelector('.base-dialog__overlay');
            return ov && getComputedStyle(ov).opacity === '1';
          }, '等待局部返录弹框淡入');
          await shot('01-partial-rerecord-1366x768.png');

          rerecordDlg.querySelectorAll('input[type="checkbox"]').forEach((box) => box.click());
          const go2 = await wait(() => {
            const b = [...rerecordDlg.querySelectorAll('button')].find((el) => el.innerText.includes('确认返录并混音'));
            return b && !b.disabled ? b : null;
          }, '确认返录按钮解锁');
          go2.click();
          await wait(() => Boolean(find('.episode-stage__player button', '版本 2')), '局部返录完成并产出版本 2');
          st = await state();
          assertOk(
            st.nextPosts === 3 && st.mixCount === 2,
            `局部返录应仅增 1 次请求并产出版本 2：${JSON.stringify(st)}`
          );

          assertOk(!find('.episode-stage__music'), '不存在独立配乐控制');
          find('.episode-stage__player button', '版本 2').click();
          const histDlg = await wait(() => findDialog('录音版本'), '打开录音版本弹窗');
          await wait(
            () => histDlg.innerText.includes('回听版本 1') && histDlg.innerText.includes('回听版本 2'),
            '列出全部 2 个版本'
          );
          [...histDlg.querySelectorAll('button')].find((b) => b.innerText.includes('回听版本 1')).click();
          await wait(
            () => !findDialog('录音版本') && Boolean(find('.episode-stage__player button', '版本 1')),
            '切回版本 1'
          );
          await shot('02-player-versions-1366x768.png');

          // 6. 解绑林夏音色后，旧版版本 1 仍可直接播放回听（V11），且同日 production 足迹去重为 1（H08）
          await fetch('/__test/detach-lin-voice', { method: 'POST' });
          st = await state();
          assertOk(st.linVoice === null, '林夏音色已成功解绑');
          assertOk(st.prodActivityCount === 1, `同日多次编辑制作应去重为 1 条足迹，实际 ${st.prodActivityCount}`);
          find('.episode-stage__player button[aria-label="播放整集配音"]').click();
          await wait(
            () => Boolean(find('.episode-stage__player button[aria-label="暂停整集播放"]')),
            '解绑音色后旧版仍可播放回听'
          );
          find('.episode-stage__player button[aria-label="暂停整集播放"]').click();
          return 'produce-and-remix-ok';
        }

        // Phase 2（重启验证）：保留全部 3 个历史版本、旧版可听且零云端请求
        await wait(() => Boolean(find('.episode-stage__player button', '版本 2')), '重启后保留最新版本 2');
        find('.episode-stage__player button', '版本 2').click();
        const histDlg = await wait(() => findDialog('录音版本'), '重启后可查看全部历史版本');
        assertOk(
          histDlg.innerText.includes('回听版本 1') && histDlg.innerText.includes('回听版本 2'),
          '重启后 3 版混音全在'
        );
        [...histDlg.querySelectorAll('button')].find((b) => b.innerText.includes('回听版本 1')).click();
        await wait(() => !findDialog('录音版本'), '切到版本 1');
        find('.episode-stage__player button[aria-label="播放整集配音"]').click();
        await wait(
          () => Boolean(find('.episode-stage__player button[aria-label="暂停整集播放"]')),
          '重启后解绑状态下旧版仍可播放'
        );
        find('.episode-stage__player button[aria-label="暂停整集播放"]').click();
        find('.episode-stage__player button', '版本 1').click();
        const history = await wait(() => findDialog('录音版本'), '重启后查看旧版制作耗时');
        [...history.querySelectorAll('button')].find((b) => b.innerText.includes('查看版本 1 导演报告')).click();
        const report = await wait(() => find('.director-report__text', '本次确认至可播放'), '旧版耗时保留');
        assertOk(report.innerText.includes('混音 v1') && report.innerText.includes('本地混音'), '混音耗时对应回听版本');
        assertOk(report.innerText.includes('最多可重叠'), '历史版本可查人声下载占比与理论上限');
        const st2 = await state();
        assertOk(st2.nextPosts === 0 && st2.mixCount === 2, `重启阶段应零请求并留存 2 个版本：${JSON.stringify(st2)}`);
        return 'restart-verify-ok';
      };

      const res = workspace
        ? await workspace.verifyWorkspace(win, phase, container.works)
        : await win.webContents.executeJavaScript(`(${runInPage.toString()})(${JSON.stringify(phase)})`);
      console.log(`${workspace ? 'P1-03' : 'S7.6'} 冒烟阶段 ${phase} 通过：${res}`);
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
