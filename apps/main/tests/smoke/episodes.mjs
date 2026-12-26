/**
 * 构建四个包后用 Node 执行本文件。
 * 使用临时隔离用户目录连续启动两次 Electron，配合仅监听 127.0.0.1 的 OpenAI 兼容流式替身
 * 与千问语音出口零请求劫持，端到端覆盖 S7.3「单集原稿到可核对的剧本」全部交互、
 * 缺模型配置回流、故障拦截与断点续跑、就地核对与批量指派、故事档案保护及重启零重跑验收。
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

const EP1_MANUSCRIPT = [
  '午夜十二点，旧挂钟突然响了一声。',
  '林夏停住脚步，抬头看着楼梯口：“你听见了吗？”',
  '周远低声说：“只是风吹的，别自己吓自己。”',
  '林夏收紧手指，回头望向门缝：“别动，门外有人。”',
].join('\n');

const EP2_MANUSCRIPT = [
  '楼梯间的声控灯熄灭了，走廊里只剩急促的呼吸声。',
  '门外陌生人压低嗓音：“把钟楼钥匙从门缝里塞出来。”',
  '林夏挡在周远身前：“你到底是谁？怎么进来的？”',
  '门外陌生人冷笑了一声：“再数三下，我就自己开门了。”',
  '周远悄悄摸向墙角的铁门闩，对林夏使了个眼色。',
].join('\n');

if (!process.versions.electron) {
  const root = mkdtempSync(path.join(tmpdir(), 'foleystage-s73-episodes-'));
  try {
    const phases = ['flow-and-recovery', 'restart-and-no-recompute'];
    for (const phase of phases) {
      const env = {
        ...process.env,
        FOLEY_EPISODES_ROOT: root,
        FOLEY_EPISODES_PHASE: phase,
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
  const root = process.env.FOLEY_EPISODES_ROOT;
  const phase = process.env.FOLEY_EPISODES_PHASE;
  const shotDir = process.env.FOLEY_S73_SHOT_DIR || '';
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
      const { SettingsService } = require('../../dist/modules/settings/service.js');
      const { systemSecretCodec } = require('../../dist/modules/settings/secrets.js');
      const { storeAudio } = require('../../dist/infrastructure/storage/index.js');
      const { qwenTransport, PLUS } = require('../../dist/modules/voices/qwen.js');

      initializeDatabase(root);
      const db = getDatabase();
      db.prepare('UPDATE preferences SET work_root = ? WHERE id = 1').run(root);

      const wavBytes = makeSilentWav();
      let voicePosts = 0;
      let voiceDownloads = 0;
      let castCalls = 0;
      let prepareCalls = 0;
      let mockMode = 'normal';
      let releaseEp1 = null;
      const localSfxId = 's73-local-clock-sfx';

      // S7.3 严禁任何付费语音请求，在注册 IPC 前彻底劫持千问语音出口
      qwenTransport.post = async () => {
        voicePosts += 1;
        throw new Error('S7.3 不应发起任何千问语音请求');
      };
      qwenTransport.download = async () => {
        voiceDownloads += 1;
        throw new Error('S7.3 不应下载任何云端语音样音');
      };

      // Phase 1 仅预置隔离个人音色「清冷女声」与一条本地音效素材；绝不预置聊天模型以真实测试缺模型拦截回流
      if (phase === 'flow-and-recovery') {
        new SettingsService(db, systemSecretCodec).apply({
          type: 'saveSpeech',
          draft: {
            workspaceId: 'ws-s73',
            apiKey: 'sk-s73-isolated-local-mock',
            proxyMode: 'direct',
            customProxyUrl: '',
          },
        });
        const sampleAssetId = await storeAudio(db, root, 'voices', wavBytes, 'wav');
        const voiceId = randomUUID();
        db.exec(`
          INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, result_asset_id, receipt_json, created_at, expires_at)
            VALUES ('job-s73-seed', 'design', 'ws-s73', '${PLUS}', 'hash-s73-seed', '{"schemaVersion":1}', '${sampleAssetId}', '{"durationMs":1000}', 1, unixepoch()*1000+60000);
          UPDATE generation_jobs SET approved_at = 2, state = 'sending' WHERE id = 'job-s73-seed';
          UPDATE generation_jobs SET state = 'received', provider_request_id = 'req-s73-seed' WHERE id = 'job-s73-seed';
          UPDATE generation_jobs SET state = 'ready', remote_id = 'remote-s73-seed' WHERE id = 'job-s73-seed';
        `);
        db.prepare(
          `INSERT INTO voices(id, kind, name, model, remote_id, version, workspace_id, job_id, gender, age_band, style, original_prompt, preview_text, sample_asset_id, created_at)
           VALUES (?, 'designed', '清冷女声', ?, 'remote-s73-seed', '1', 'ws-s73', 'job-s73-seed', 'female', 'young', '清冷克制、理性沉着', '清冷克制，语速平稳，适合理性悬疑女声', '门外响了两下，屋里忽然安静下来。', ?, 5000)`
        ).run(voiceId, PLUS, sampleAssetId);

        const sfxAssetId = await storeAudio(db, root, 'library', wavBytes, 'wav');
        db.prepare(
          `INSERT INTO library_items(id, kind, source, name, group_name, keywords, scene_hint, object_name, action_name, loop, duration_ms, file_name, format, size_label, sort_order, asset_id, added_at)
           VALUES (?, 'sfx', 'local', '旧挂钟敲响', '室内', '["挂钟","敲响","午夜"]', '旧宅午夜钟声', '旧挂钟', '敲响', 0, 1000, 'clock.wav', 'WAV', '47 KB', 1, ?, 5000)`
        ).run(localSfxId, sfxAssetId);
      }

      const buildCastResponse = () => ({
        narratorVoice: {gender:'male',ageBand:'middle',prompt:'中低音区，气声轻，尾字收稳',preview:'午夜十二点，旧挂钟突然响了一声。'},
        narratorStyle: '压低声线、节奏沉稳，像深夜旧宅里贴近耳边的讲述',
        candidates: [
          {
            name: '林夏',
            prompt: '清亮偏细，气息短，收尾轻',
            preview: '你听见了吗？',
            roleType: 'lead',
            storyProfile: '警觉冷静，紧张时会下意识放轻呼吸',
            aliases: ['夏夏'],
            gender: 'female',
            ageBand: 'young',
            evidence: '林夏停住脚步，抬头看着楼梯口：“你听见了吗？”',
          },
          {
            name: '周远',
            roleType: 'supporting',
            storyProfile: '表面故作镇定，实则心里发紧',
            aliases: [],
            gender: 'male',
            ageBand: 'young',
            evidence: '周远低声说：“只是风吹的，别自己吓自己。”',
          },
        ],
      });

      const buildEp1Response = () => ({
        openingOutline: [
          '# 《停摆的钟》故事档案',
          '',
          '## 开篇事实',
          '- 地点：深夜旧宅楼梯口与大门附近。',
          '- 事件：午夜十二点，原本停摆的旧挂钟突然响起，林夏与周远察觉门外似乎有人。',
          '',
          '## 出场人物',
          '- **林夏**：警觉谨慎，第一时间注意到异响与门外动静。',
          '- **周远**：试图安抚情绪，归因于风声。',
        ].join('\n'),
        directorIntro: '本集重在营造旧宅午夜的逼仄寂静感：先让钟声打破死寂，再通过压低嗓音的对峙递进悬念。',
        scenes: [
          {
            id: 's1',
            listener: '听众站在昏暗楼梯转角旁，离林夏很近',
            context: '午夜旧宅停电后的寂静时刻',
            turningPoint: '挂钟骤响后林夏发现门外有人影',
            direction: '整体控制在中低音量，用停顿和气息拉开紧张感',
            notes: ['钟声落地后再开口，切忌急着抢话', '林夏的最后一句要压住颤音，眼神盯死门缝'],
          },
        ],
        lines: [
          {
            id: 'L01',
            sceneId: 's1',
            speakerType: 'narrator',
            speakerName: '旁白',
            publicName: '旁白',
            ambiguous: false,
            body: '午夜十二点，旧挂钟突然响了一声。',
            sourceRelation: 'quote',
            sourceQuote: '午夜十二点，旧挂钟突然响了一声。',
            expression: '低沉悬疑',
            intent: '交代时间并抛出一声异常响动',
            direction: '语速偏慢，“突然响了一声”前微停半拍，尾音压实',
            listeners: [],
            trigger: null,
            gapAfterMs: 400,
          },
          {
            id: 'L02',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: '林夏',
            publicName: '林夏',
            ambiguous: false,
            body: '你听见了吗？',
            sourceRelation: 'quote',
            sourceQuote: '你听见了吗？',
            expression: '警觉迟疑',
            intent: '确认同伴是否也听见异响',
            // 故意留空，验证同句双缺项（未选音色 + 缺演播指导）时补音色停留在原句、补指导后自动前进
            direction: '',
            listeners: ['周远'],
            trigger: { kind: 'cue', targetCueId: 'cue1', context: '等挂钟余音落下再发问' },
            gapAfterMs: 300,
          },
          {
            id: 'L03',
            sceneId: 's1',
            speakerType: 'narrator',
            speakerName: '旁白',
            publicName: '旁白',
            ambiguous: false,
            body: '林夏停住脚步，抬头看着楼梯口。',
            sourceRelation: 'quote',
            sourceQuote: '林夏停住脚步，抬头看着楼梯口',
            expression: '屏息凝神',
            intent: '刻画僵住的肢体动作',
            direction: '声音放轻半档，像从旁观察她的停顿，不抢戏',
            listeners: [],
            trigger: { kind: 'line', targetLineId: 'L02', context: '承接疑问后的僵持' },
            gapAfterMs: 250,
          },
          {
            id: 'L04',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: '林夏',
            publicName: '林夏',
            ambiguous: false,
            body: '别动，门外有人。',
            sourceRelation: 'quote',
            sourceQuote: '别动，门外有人。',
            expression: '紧绷压低',
            intent: '制止同伴出声并示警门外异动',
            direction: '气声起句，“别动”短促顿住，“门外有人”压低且字字咬清',
            listeners: ['周远'],
            trigger: { kind: 'line', targetLineId: 'L03', context: '视线转向门缝后骤然收紧' },
            gapAfterMs: 350,
          },
          {
            id: 'L05',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: null,
            publicName: '楼梯口男声',
            ambiguous: true,
            unresolvedName: '楼梯口男声',
            attributionEvidence: '原稿为“周远低声说”，模拟存在声源回声需导演确认说话人',
            body: '只是风吹的，别自己吓自己。',
            sourceRelation: 'quote',
            sourceQuote: '只是风吹的，别自己吓自己。',
            expression: '强装镇定',
            intent: '试图压下恐慌情绪',
            direction: '语调故作轻松，但语速略快，尾音略微发紧',
            listeners: ['林夏'],
            trigger: { kind: 'line', targetLineId: 'L04', context: '贴着警报急促安抚' },
            gapAfterMs: 300,
          },
        ],
        segments: [
          {
            id: 'seg1',
            lineIds: ['L01'],
            reason: '开篇点题后需留出完整钟声落点',
            carryIn: null,
            sceneSound: '旧宅木地板细微回响',
          },
          {
            id: 'seg2',
            lineIds: ['L02', 'L03', 'L04', 'L05'],
            reason: '楼梯口紧张试探与急促低语连贯演播',
            carryIn: '承接挂钟余音散尽后的死寂',
            sceneSound: null,
          },
        ],
        soundCues: [
          {
            id: 'cue1',
            kind: 'sfx',
            label: '旧挂钟敲响',
            libraryItemId: localSfxId,
            startLineId: 'L01',
            endLineId: null,
            anchorKind: 'end',
            offsetMs: 0,
            waitBeforeLineId: 'L02',
            playMode: 'once',
            gainDb: 0,
            fadeInMs: 0,
            fadeOutMs: 0,
          },
          {
            id: 'cue2',
            kind: 'sfx',
            label: '木门轻响',
            libraryItemId: null,
            startLineId: 'L04',
            endLineId: null,
            anchorKind: 'start',
            offsetMs: 0,
            waitBeforeLineId: null,
            playMode: 'once',
            gainDb: -2,
            fadeInMs: 0,
            fadeOutMs: 0,
          },
          {
            id: 'cue3',
            kind: 'bgm',
            label: '雨夜悬疑弦乐',
            libraryItemId: null,
            startLineId: 'L01',
            endLineId: 'L05',
            anchorKind: 'start',
            offsetMs: 0,
            waitBeforeLineId: null,
            playMode: 'loop',
            gainDb: -12,
            fadeInMs: 600,
            fadeOutMs: 800,
          },
        ],
      });

      const buildEp2Response = () => ({
        // 故意返回一个候选档案字符串，用来验证主进程在 book_rev >= 1 时绝不会覆盖已有故事档案
        openingOutline: '# 绝不应覆盖既有故事档案',
        directorIntro: '第 2 集节奏收紧，门外陌生人的冷硬威慑与屋内的无声默契形成张力。',
        scenes: [
          {
            id: 's1',
            listener: '听众位于暗处门后，同时听到门内呼吸与隔门嗓音',
            context: '声控灯灭后门外出现不明来客',
            turningPoint: '门外开始倒数逼迫交出钥匙',
            direction: '屋内外声场对比鲜明，台词紧凑不拖沓',
            notes: ['陌生人说话带隔门压迫感，语速稳而冷'],
          },
        ],
        lines: [
          {
            id: 'L01',
            sceneId: 's1',
            speakerType: 'narrator',
            speakerName: '旁白',
            publicName: '旁白',
            ambiguous: false,
            body: '楼梯间的声控灯熄灭了，走廊里只剩急促的呼吸声。',
            sourceRelation: 'quote',
            sourceQuote: '楼梯间的声控灯熄灭了，走廊里只剩急促的呼吸声。',
            expression: '骤暗紧张',
            intent: '交代熄灯后的环境压迫感',
            direction: '起音干净偏低，“熄灭了”稍作停顿，把急促呼吸感带出来',
            listeners: [],
            trigger: null,
            gapAfterMs: 250,
          },
          {
            id: 'L02',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: null,
            publicName: '门外陌生人',
            ambiguous: true,
            unresolvedName: '门外陌生人',
            attributionEvidence: '原稿标注“门外陌生人压低嗓音”，角色尚未登记',
            body: '把钟楼钥匙从门缝里塞出来。',
            sourceRelation: 'quote',
            sourceQuote: '把钟楼钥匙从门缝里塞出来。',
            expression: '阴冷命令',
            intent: '威胁屋内人交出钥匙',
            direction: '贴近门板压低喉音，字距匀称冷硬，不留商量余地',
            listeners: ['林夏', '周远'],
            trigger: { kind: 'line', targetLineId: 'L01', context: '黑暗中突然响起的命令' },
            gapAfterMs: 300,
          },
          {
            id: 'L03',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: '林夏',
            publicName: '林夏',
            ambiguous: false,
            body: '你到底是谁？怎么进来的？',
            sourceRelation: 'quote',
            sourceQuote: '你到底是谁？怎么进来的？',
            expression: '戒备追问',
            intent: '护住同伴并试探来者身份',
            direction: '气息稳住但语气锋利，两个问句紧凑衔接，重音落在“谁”和“怎么”',
            listeners: [],
            trigger: { kind: 'line', targetLineId: 'L02', context: '立刻反问试探' },
            gapAfterMs: 250,
          },
          {
            id: 'L04',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: null,
            publicName: '门外陌生人',
            ambiguous: true,
            unresolvedName: '门外陌生人',
            attributionEvidence: '原稿同署名“门外陌生人冷笑了一声”，与第 2 句同源',
            body: '再数三下，我就自己开门了。',
            sourceRelation: 'quote',
            sourceQuote: '再数三下，我就自己开门了。',
            expression: '冷笑威慑',
            intent: '施加倒计时压力',
            direction: '先极轻地鼻腔冷哼再开口，语速放慢，尾音微挑带威胁感',
            listeners: ['林夏', '周远'],
            trigger: { kind: 'line', targetLineId: 'L03', context: '无视质问直接施压' },
            gapAfterMs: 300,
          },
          {
            id: 'L05',
            sceneId: 's1',
            speakerType: 'narrator',
            speakerName: '旁白',
            publicName: '旁白',
            ambiguous: false,
            body: '周远悄悄摸向墙角的铁门闩，对林夏使了个眼色。',
            sourceRelation: 'quote',
            sourceQuote: '周远悄悄摸向墙角的铁门闩，对林夏使了个眼色。',
            expression: '屏息蓄势',
            intent: '交代屋内无声反制准备',
            direction: '语速略收，轻描淡写中透出紧绷，“铁门闩”三字咬清晰',
            listeners: [],
            trigger: { kind: 'line', targetLineId: 'L04', context: '趁门外倒数暗中准备' },
            gapAfterMs: 200,
          },
        ],
        segments: [
          {
            id: 'seg1',
            lineIds: ['L01', 'L02', 'L03', 'L04', 'L05'],
            reason: '整场隔门对峙情绪一气呵成',
            carryIn: null,
            sceneSound: '昏暗走廊细微回声',
          },
        ],
        soundCues: [],
      });

      const buildIncompleteResponse = () => ({
        openingOutline: null,
        directorIntro: '不完整返回，仅覆盖首句，用于验证整场遗漏被严格拦截',
        scenes: [{ id: 's1', direction: '压低声线缓慢叙述' }],
        lines: [
          {
            id: 'L01',
            sceneId: 's1',
            speakerType: 'narrator',
            speakerName: '旁白',
            publicName: '旁白',
            ambiguous: false,
            body: '楼梯间的声控灯熄灭了。',
            sourceRelation: 'quote',
            sourceQuote: '楼梯间的声控灯熄灭了',
            direction: '压低声线缓慢起句，表现突然陷入黑暗',
          },
        ],
        segments: [{ id: 'seg1', lineIds: ['L01'], reason: '单句' }],
        soundCues: [],
      });

      const readDbStats = () => {
        const work = db
          .prepare('SELECT id, title, book_rev, outline_md FROM works ORDER BY created_at ASC LIMIT 1')
          .get();
        const workCount = Number(db.prepare('SELECT count(*) AS n FROM works').get()?.n ?? 0);
        const episodeCount = Number(db.prepare('SELECT count(*) AS n FROM episodes').get()?.n ?? 0);
        const ep2 = db.prepare('SELECT id, number, script_rev FROM episodes WHERE number = 2').get();
        const aliasCountForStranger = Number(
          db.prepare("SELECT count(*) AS n FROM character_aliases WHERE alias = '门外陌生人'").get()?.n ?? 0
        );
        const butler = db.prepare("SELECT id, name FROM characters WHERE name = '旧宅管家'").get();
        return {
          workCount,
          episodeCount,
          bookRev: work ? Number(work.book_rev) : null,
          outlineMd: work?.outline_md ? String(work.outline_md) : '',
          ep2ScriptRev: ep2 ? (ep2.script_rev === null ? null : Number(ep2.script_rev)) : null,
          aliasCountForStranger,
          hasButler: Boolean(butler),
        };
      };

      const sendSseJson = async (res, payloadObj, delayMs = 0) => {
        const text = JSON.stringify(payloadObj);
        const mid = Math.max(1, Math.floor(text.length / 2));
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const write = (event) => res.write('data: ' + JSON.stringify(event) + '\n\n');
        write({ choices: [{ index: 0, delta: { role: 'assistant', content: text.slice(0, mid) }, finish_reason: null }] });
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        write({ choices: [{ index: 0, delta: { content: text.slice(mid) }, finish_reason: 'stop' }] });
        write({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 180, total_tokens: 300 } });
        res.end('data: [DONE]\n\n');
      };

      let win;
      const server = createServer(async (req, res) => {
        const parsed = new URL(req.url, 'http://localhost');

        if (req.method === 'POST' && parsed.pathname === '/v1/chat/completions') {
          assert.equal(phase, 'flow-and-recovery', '重启阶段绝不应再发起任何聊天模型请求');
          let raw = '';
          for await (const chunk of req) raw += chunk;
          const body = JSON.parse(raw);
          const userMsg = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
          const reqPayload = JSON.parse(typeof userMsg === 'string' ? userMsg : '');

          if (Object.prototype.hasOwnProperty.call(reqPayload, 'excerpt')) {
            castCalls += 1;
            await sendSseJson(res, buildCastResponse(), 120);
            return;
          }

          prepareCalls += 1;
          // 第 2 集选择原句引用，故障重试时也要收到同一份带编号的原稿。
          const compactReply = (reply) => {
            const rows = reqPayload.manuscriptChunk.split('\n');
            assert.equal(rows.map((row) => row.replace(/【S\d+】/gu, '')).join('\n'), EP2_MANUSCRIPT);
            reply.lines = reply.lines.map(({ sourceQuote: _sourceQuote, body, ...line }, i) => {
              const refs = Array.from(rows[i].matchAll(/【(S\d+)】/gu), (match) => match[1]);
              assert.ok(refs.length);
              return refs.length === 1
                ? { ...line, ref: refs[0] }
                : { ...line, body, sourceRelation: 'adapt', ref: refs[0], through: refs.at(-1) };
            });
            return reply;
          };
          if (mockMode === '429') {
            res.writeHead(429, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Rate limit exceeded (local mock)' } }));
            return;
          }
          if (mockMode === 'incomplete') {
            await sendSseJson(res, compactReply(buildIncompleteResponse()), 80);
            return;
          }
          if (Number(reqPayload.episodeNumber) === 2) {
            await sendSseJson(res, compactReply(buildEp2Response()), 120);
            return;
          }
          // 第 1 集等待页面拍完 5 步准备页（最多等 6s 兜底）后再释放完成，确保稳定捕获准备进度页
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 6000);
            releaseEp1 = () => {
              clearTimeout(timer);
              releaseEp1 = null;
              resolve();
            };
          });
          await sendSseJson(res, buildEp1Response(), 900);
          return;
        }

        if (req.method === 'POST' && parsed.pathname === '/__test/release-ep1') {
          releaseEp1?.();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
          return;
        }

        if (req.method === 'GET' && parsed.pathname === '/__test/counters') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              voicePosts,
              voiceDownloads,
              castCalls,
              prepareCalls,
              db: readDbStats(),
            })
          );
          return;
        }

        if (req.method === 'POST' && parsed.pathname === '/__test/mock-mode') {
          mockMode = parsed.searchParams.get('mode') || 'normal';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ mockMode }));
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
            await new Promise((resolve) => setTimeout(resolve, 260));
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
      const port = server.address().port;
      process.env.RENDERER_DEV_PORT = String(port);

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
      const { episodes } = require('../../dist/ipc/index.js').registerIpcHandlers();
      // 这套兼容回放的两份旧稿刻意包含缺演法和待指派台词，沿用各自历史协议。
      // 新协议的真实两轮输入与发布另由 episodes.test.mjs 的 P2 回放覆盖。
      const replay = episodes.prepare.bind(episodes);
      episodes.prepare = (input, progress) => replay({
        ...input, compactPlan: db.prepare('SELECT number FROM episodes WHERE id=?').get(input.episodeId)?.number === 2,
      }, progress);

      await win.loadURL(DEV_RENDERER_URL);

      const runInPage = async (mode, ep1Text, ep2Text, localPort) => {
        const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const assertOk = (ok, label) => {
          if (!ok) throw Error(`[${mode}] ${label} | body=${document.body.innerText.slice(-700)}`);
        };
        const assertNoDevJargon = (label) => {
          const text = document.body.innerText;
          assertOk(!/S7\.\d|版本\s*0|离线演示|预览空态|后续阶段/.test(text), `${label} 出现内部或演示文案`);
        };
        const list = (selector) => [...document.querySelectorAll(selector)];
        const visible = (selector) => list(selector).filter((el) => el.getClientRects().length);
        const find = (selector, text = '') =>
          visible(selector).find((el) => (text ? el.innerText?.includes(text) : true));
        const findDialog = (title) =>
          visible('.base-dialog').find((el) => el.querySelector('.base-dialog__title')?.textContent?.trim() === title);
        const wait = async (fn, label, maxLoops = 220) => {
          for (let i = 0; i < maxLoops; i++) {
            const value = fn();
            if (value) return value;
            await delay(50);
          }
          throw Error(`[${mode}] timeout: ${label} | body=${document.body.innerText.slice(-700)}`);
        };
        const click = async (selector, text = '') => {
          const el = await wait(() => find(selector, text), `click ${selector} ${text}`);
          el.click();
          await delay(100);
        };
        const setField = (el, value) => {
          assertOk(Boolean(el), 'missing field element');
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const shot = async (name) => {
          await delay(420);
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          await fetch('/__test/shot?name=' + encodeURIComponent(name), { method: 'POST' });
        };
        const resize = async (w, h) => {
          await fetch(`/__test/resize?w=${w}&h=${h}`, { method: 'POST' });
          await delay(260);
        };
        const counters = async () => (await fetch('/__test/counters')).json();
        const setMockMode = async (m) => {
          await fetch('/__test/mock-mode?mode=' + encodeURIComponent(m), { method: 'POST' });
        };
        const statDramaCount = () =>
          Number(find('.studio-overview__stat', '我的有声剧')?.querySelector('strong')?.textContent ?? '-1');

        if (mode === 'flow-and-recovery') {
          await click('.startup-check__actions button', '跳过');
          await wait(() => !find('.startup-check'), '关闭启动检测');
          await wait(() => find('.entry-card', '单集制作'), '工作台首页就绪');
          assertNoDevJargon('首页');

          // === 场景 1：首页 -> 单集制作 -> 先选角色与音色（未配模型拦截）-> 去配置本地模型 -> 自动重检 ===
          await click('.entry-card', '单集制作');
          const rawArea = await wait(() => find('textarea[aria-label="原稿正文"]'), '打开单集制作页');
          setField(rawArea, ep1Text);
          setField(await wait(() => find('input[aria-label="作品名称"]'), '作品名称输入框'), '停摆的钟');
          setField(await wait(() => find('input[aria-label="首集标题"]'), '首集标题输入框'), '午夜敲门');
          await delay(100);
          setField(document.querySelector('.story-review textarea'), '# 《停摆的钟》故事档案\n雨夜，午夜敲门。');
          await click('.story-review button','确认故事档案');
          await click('.engine-picker input[value="qwen"]');
          await click('footer button', '先选角色与音色');

          // 未配模型应留在角色与音色页并给出缺模型引导（原稿未丢）
          await wait(() => find('.role-review__banner--warn', '去配置模型'), '显示缺模型引导横幅');
          assertNoDevJargon('选角页缺模型态');

          // 通过「去配置模型」打开设置 -> 自定义模型指向本地 127.0.0.1 替身
          await click('.role-review__banner--warn button', '去配置模型');
          await wait(() => find('.model-start'), '打开设置模型引导页');
          await click('.model-start__header button', '自定义模型');
          const addModelDialog = await wait(() => findDialog('新增模型'), '打开新增模型弹窗');
          setField(addModelDialog.querySelector('input[placeholder="选填，默认使用模型 ID"]'), '本地导演替身');
          setField(addModelDialog.querySelector('input[placeholder="填写服务商提供的模型 ID"]'), 'local-director-v1');
          setField(
            addModelDialog.querySelector('input[placeholder="https://api.example.com/v1"]'),
            `http://127.0.0.1:${localPort}/v1`
          );
          setField(
            addModelDialog.querySelector('input[placeholder="可留空稍后补填，保存后经桌面安全存储加密"]'),
            'sk-s73-local-mock'
          );
          await click('.base-dialog__footer button', '保存模型');
          await wait(() => !findDialog('新增模型') && find('.model-panel', '本地导演替身'), '自定义模型保存并激活');

          // 返回工作区 -> role-review 自动重新检测并拉出林夏与周远
          await click('.app-settings__back', '返回工作区');
          await wait(() => find('.role-card', '林夏') && find('.role-card', '周远'), '自动重检提取出林夏与周远');
          assertOk(Boolean(find('.role-card', '旁白')), '旁白卡片独立存在');
          assertOk(Boolean(find('.role-card', '你听见了吗')), '林夏卡片展示原文依据');
          assertNoDevJargon('选角页完成提取');
          await shot('01-role-review-1366x768.png');

          for (const [role, desc, sample] of [
            ['旁白', '中低音区，气声轻，尾字收稳', '午夜十二点，旧挂钟突然响了一声。'],
            ['林夏', '清亮偏细，气息短，收尾轻', '你听见了吗？'],
          ]) {
            find('.role-card', role).querySelector('button[aria-label="' + role + '设计音色"]').click();
            const design = await wait(() => find('.voice-design-form'), '首集候选可直接设计声线');
            assertOk(design.querySelector('#voice-design-prompt')?.value === desc, '错误沿用了小传或风格');
            assertOk(design.querySelector('#voice-design-preview')?.value === sample, '应按角色预填试镜词');
            if (role === '旁白') {
              const row = design.querySelector('.voice-design-form__row').innerText;
              assertOk(row.includes('男声') && row.includes('中年'), '旁白未按本次建议回填性别或年龄');
            }
            await click('.voice-design-form__footer button', '取消');
            await wait(() => !find('.voice-design-form'), '关闭候选声线设置');
          }

          // 先核对内置样音仅供试听，再给旁白和周远绑定个人音色，故意留林夏不绑声，并添加未出场且不绑声的「门房老吴」
          const bindLicensedForCard = async (cardName, voiceLabel) => {
            const card = find('.role-card', cardName);
            assertOk(Boolean(card), `找不到角色卡 ${cardName}`);
            card.querySelector(`button[aria-label="${cardName}选择音色"]`).click();
            await wait(() => find('.voice-picker__tab', '音色设计'), `打开 ${cardName} 音色选择器`);
            assertOk(!find('.voice-picker__tab','内置声音'),'无授权样音不应进入选角');
            await click('.voice-picker__tab', '音色设计');
            const licensed = await wait(() => find('.voice-item', voiceLabel), '个人音色可用');
            licensed.querySelector('.voice-item__select').click();
            await delay(60);
            await click('.voice-picker__actions button', '确认选择');
            await wait(() => !find('.voice-picker'), `关闭 ${cardName} 音色选择器`);
            await wait(
              () => Boolean(find('.role-card', cardName)?.querySelector('.role-card__voice.has-voice')),
              `${cardName} 绑定 ${voiceLabel} 成功`
            );
          };

          await bindLicensedForCard('旁白', '清冷女声');
          await bindLicensedForCard('周远', '清冷女声');

          await click('.role-review__header-actions button', '添加角色');
          const addRoleDialog = await wait(() => findDialog('添加角色'), '打开首集添加角色弹窗');
          setField(addRoleDialog.querySelector('input[aria-label="角色名称"]'), '门房老吴');
          setField(addRoleDialog.querySelector('textarea[aria-label="性格描述"]'), '旧宅看门老人，本集尚未出场');
          await click('.base-dialog__footer button', '保存角色');
          await wait(() => find('.role-card', '门房老吴'), '成功添加未出场角色门房老吴');

          // === 场景 2：点击开始制作 -> 捕获 5 步准备进度页 -> 导演台校验与双分辨率截图 ===
          await click('.role-review__footer button', '开始制作');
          await wait(() => find('.studio-progress', '正在准备本集剧本'), '进入 5 步准备进度页');
          assertOk(
            list('.studio-progress ol li').length >= 5 && find('.studio-progress__stop[aria-label="停止准备"]'),
            '准备进度页应展示 5 个标准步骤'
          );
          assertNoDevJargon('5步准备页');
          await delay(1300);
          await shot('02-studio-progress-1366x768.png');
          await fetch('/__test/release-ep1', { method: 'POST' });
          await wait(
            () => find('.studio-progress__phase', '草稿') && find('.studio-progress__speaker'),
            '首段还在流式生成时就有可读摘录'
          );
          assertOk(find('.studio-progress__track').getAttribute('aria-valuenow') === '0', '未校验草稿误计为已验收');
          assertOk(!find('.studio-progress__detail').innerText.includes('speakerType'), '不可展示原始 JSON');

          await wait(() => find('.episode-stage') && list('.episode-stage__line').length === 5, '第 1 集准备完成进入导演台');
          assertNoDevJargon('第1集导演台');

          // 校验连录段、随段合成与旧轨入口移除
          assertOk(list('.episode-stage__segment').length === 2, '第 1 集应有 2 个连录段（waitBeforeLine 强制分段）');
          assertOk(Boolean(find('.episode-stage__soundscape', '旧宅木地板细微回响')), '应展示随段合成提示');
          assertOk(!find('.episode-stage__sound') && !find('.episode-stage__music'),'不得显示独立音效和配乐入口');

          const noticeText = find('.episode-stage__notice')?.innerText || '';
          assertOk(noticeText.includes('待处理 3 句'), `预期“待处理 3 句”，实际：${noticeText}`);
          assertOk(noticeText.includes('未选音色 1人'), `未出场门房老吴绝不计入缺声人数，实际：${noticeText}`);
          assertOk(noticeText.includes('缺演播指导 1句'), `预期缺演播指导 1句，实际：${noticeText}`);
          assertOk(noticeText.includes('说话人待确认 1句'), `预期说话人待确认 1句，实际：${noticeText}`);

          await shot('03-episode-studio-1366x768.png');
          await resize(1920, 1080);
          await shot('04-episode-studio-1920x1080.png');
          await resize(1366, 768);

          // 原稿对照：留存原稿必须逐字未改
          await click('.episode-stage__bar button', '原稿对照');
          const compareDialog = await wait(() => findDialog('原稿对照'), '打开原稿对照弹框');
          await wait(() => {
            const ov = document.querySelector('.base-dialog__overlay');
            return ov && getComputedStyle(ov).opacity === '1';
          }, '等待原稿对照弹窗淡入完成');
          const preservedText = compareDialog.querySelector('.episode-stage__compare > div:first-child p')?.textContent ?? '';
          assertOk(preservedText === ep1Text, '原稿对照中的留存原稿必须与导入文本逐字一致');
          await shot('05-source-compare-1366x768.png');
          await click('.base-dialog__footer button', '关闭');
          await wait(() => !findDialog('原稿对照'), '关闭原稿对照弹框');

          // === 场景 3：生成配音复检拦截 -> 同句双缺项停留 -> 补齐自动前进 -> 复检通过零语音请求 ===
          // 先点到第 1 句，再点生成配音，验证复检把焦点拉回首处问题 L02（data-line="1"）
          find('article[data-line="0"] .episode-stage__text').click();
          await delay(80);
          await click('.base-page-header button', '生成配音');
          await wait(
            () => document.querySelector('article[data-line="1"]')?.classList.contains('episode-stage__line--active'),
            '生成配音前复检拦截并自动定位到首处问题句 L02'
          );
          let c = await counters();
          assertOk(c.voicePosts === 0 && c.voiceDownloads === 0, '复检拦截时语音请求必须恒为 0');

          // 在 L02 给林夏选个人音色「清冷女声」 -> L04 变可配音，L02 仍缺指导必须停留在 L02 不跳走！
          find('article[data-line="1"] .episode-stage__actions button', '选配音').click();
          await wait(() => find('.voice-picker', '清冷女声'), '打开林夏选配音弹窗');
          find('.voice-item', '清冷女声').querySelector('.voice-item__select').click();
          await delay(60);
          await click('.voice-picker__actions button', '确认选择');
          await wait(() => !find('.voice-picker'), '关闭选配音弹窗');
          await wait(
            () =>
              document.querySelector('article[data-line="3"]')?.innerText.includes('可配音') &&
              !find('.episode-stage__notice:not(.episode-stage__cue-nav)')?.innerText.includes('未选音色'),
            '林夏绑声后 L04 立刻变可配音且未选音色清零'
          );
          assertOk(
            document.querySelector('article[data-line="1"]')?.classList.contains('episode-stage__line--active'),
            'L02 仍有缺演播指导，补完音色后必须停留在 L02 绝不能跳走'
          );

          // 在 L02 点「补演播指导」保存 -> L02 变可配音并自动前进到 L05（data-line="4"）
          find('article[data-line="1"] button', '补演播指导').click();
          const guidePop = await wait(
            () => document.querySelector('.line-editor--guide:popover-open'),
            '打开 L02 演播指导浮层'
          );
          setField(guidePop.querySelector('textarea[aria-label="补充演播指导"]'), '压低声音，带着一丝迟疑看向楼梯口');
          await delay(60);
          guidePop.querySelector('button[type="submit"]').click();
          await wait(
            () =>
              document.querySelector('article[data-line="1"]')?.innerText.includes('可配音') &&
              document.querySelector('article[data-line="4"]')?.classList.contains('episode-stage__line--active'),
            'L02 补齐演播指导后变为可配音并自动前进至下一处问题句 L05'
          );

          // 在 L05 点「确认说话人」归属给周远 -> 待处理清零、顶部问题条收起
          await wait(() => find('.base-page-header button','生成配音')?.disabled === false,'演播指导保存完毕');
          find('article[data-line="4"] button', '确认说话人').click();
          const speakerPop = await wait(
            () => document.querySelector('.line-editor--speaker:popover-open'),
            '打开 L05 说话人浮层'
          );
          [...speakerPop.querySelectorAll('.line-editor__option')].find((el) => el.innerText.includes('周远')).click();
          await wait(
            () =>
              !find('.episode-stage__notice:not(.episode-stage__cue-nav)') &&
              document.querySelector('article[data-line="4"]')?.classList.contains('episode-stage__line--ready') &&
              document.querySelector('article[data-line="4"]')?.innerText.includes('周远'),
            'L05 归属周远后全部待处理清零、问题条收起'
          );

          // 再次点击「生成配音」：未出场且未选音色的「门房老吴」不阻塞，进入 S7.6 真实「确认整集配音范围」弹窗且语音请求恒为 0
          await wait(() => find('.base-page-header button','生成配音')?.disabled === false,'说话人保存完毕');
          await click('.base-page-header button', '生成配音');
          const produceDlg = await wait(
            () => visible('.base-dialog').find((el) => el.innerText.includes('确认整集配音范围')),
            '全部出场角色就绪后进入确认整集配音范围弹窗（未出场门房老吴不阻塞）'
          );
          assertOk(!produceDlg.innerText.includes('门房老吴'), '未出场角色门房老吴不应出现在配音前拦截中');
          [...produceDlg.querySelectorAll('.base-dialog__footer button')].find((b) => b.innerText.trim() === '取消').click();
          await wait(() => !visible('.base-dialog').some((el) => el.innerText.includes('确认整集配音范围')), '关闭确认整集配音范围弹窗');
          c = await counters();
          assertOk(c.voicePosts === 0 && c.voiceDownloads === 0, '复检与确认弹窗拦截后语音请求依然恒为 0');

          // === 场景 4：返回作品空间 -> 无「原稿目录」Tab -> 故事档案已自动补齐 ===
          await click('button[aria-label="返回作品空间"]');
          await wait(() => find('.drama-hero__title', '停摆的钟'), '返回作品空间');
          const checkToolbar=()=> {
            const search=find('.work-space__search').getBoundingClientRect();
            const filter=find('.work-space__filter').getBoundingClientRect();
            assertOk(Math.abs(search.top-filter.top)<3 && search.right<=filter.left,'集数搜索和状态筛选保持同行');
          };
          checkToolbar();
          await click('.work-space__bar .base-segmented__item','故事档案');
          await click('.work-space__bar .base-segmented__item','剧集');
          await wait(()=>find('.work-space__filter'),'切换后恢复筛选栏');
          checkToolbar();
          const tabTexts = visible('.work-space__bar .base-segmented__item').map((el) => el.innerText.trim());
          assertOk(!tabTexts.some((t) => t.includes('原稿目录')), `单集作品绝不能出现原稿目录 Tab：${tabTexts.join(',')}`);
          assertOk(tabTexts.some((t) => t.includes('剧集 1')) && tabTexts.includes('故事档案'), '作品空间选项卡完整');
          await shot('06-work-space-episodes-1366x768.png');

          await click('.work-space__bar .base-segmented__item', '故事档案');
          await wait(() => find('.story-partner__text', '停摆的钟'), '故事档案已自动补齐开篇事实');
          c = await counters();
          assertOk(c.db.bookRev === 1, `首集准备后 book_rev 应为 1，实际 ${c.db.bookRev}`);
          const savedEp1Outline = c.db.outlineMd;

          // === 场景 5：新增第 2 集 -> 整场遗漏拦截 -> 429 拦截 -> 恢复发布 -> 就地新建角色 & 批量指派 ===
          await click('.base-page-header button', '新增单集');
          const ep2Area = await wait(() => find('textarea[aria-label="单集原稿"]'), '进入第 2 集新增单集页');
          setField(find('input[aria-label="本集标题"]'), '楼梯间的脚步声');
          setField(ep2Area, ep2Text);
          await delay(100);
          assertOk(Boolean(find('footer button', '开始制作')), '续集直接显示开始制作，不重走首集选角');
          assertOk(!find('footer button', '先选角色与音色'), '续集不展示先选角色与音色');
          await click('.work-create__options button', '有声剧改编');
          assertOk(!find('[aria-label="试用原句引用"]'), '新建单集无需手动试用原句引用');
          await shot('07-episode-create-1366x768.png');

          // 故障 1：注入整场遗漏 -> 暂停且不发布残缺剧本、不重复建集
          await setMockMode('incomplete');
          await click('footer button', '开始制作');
          await wait(
            () => find('.studio-progress', '本集准备未完整覆盖原稿') && find('.studio-progress__notice button', '重新准备'),
            '整场遗漏被严格拦截并停在暂停态'
          );
          c = await counters();
          assertOk(c.db.episodeCount === 2 && c.db.ep2ScriptRev === null, '整场遗漏绝不发布残缺剧本也不重复建集');

          // 故障 2：注入 429 限流 -> 再次点重新准备仍停在暂停态
          await setMockMode('429');
          await click('.studio-progress__notice button', '重新准备');
          await wait(
            () => find('.studio-progress__notice', '受限') || find('.studio-progress__notice', '额度'),
            '429 限流被清晰拦截并保留重试入口'
          );
          c = await counters();
          assertOk(c.db.ep2ScriptRev === null, '429 失败时绝不发布残缺剧本');

          // 恢复正常 -> 点重新准备完成发布
          await setMockMode('normal');
          await click('.studio-progress__notice button', '重新准备');
          await wait(
            () => find('.episode-stage') && list('.episode-stage__line').length === 5 && document.body.innerText.includes('楼梯间的脚步声'),
            '恢复后成功发布第 2 集剧本'
          );

          // 第 2 集 L02 与 L04 均为未知说话人「门外陌生人」：在 L02 就地新建角色「旧宅管家」并批量归属 L04
          find('article[data-line="1"] button', '确认说话人').click();
          const ep2SpeakerPop = await wait(
            () => document.querySelector('.line-editor--speaker:popover-open'),
            '打开第 2 集 L02 说话人浮层'
          );
          setField(ep2SpeakerPop.querySelector('input[aria-label="搜索或新建角色"]'), '旧宅管家');
          const createBtn = await wait(() => ep2SpeakerPop.querySelector('.line-editor__create'), '展示新建角色按钮');
          createBtn.click();

          // 应出现批量提示条：「另有 1 句署名「门外陌生人」」
          await wait(() => find('.episode-stage__batch', '门外陌生人'), '出现同署名批量指派提示条');
          await click('.episode-stage__batch button', '一起指给旧宅管家');
          const batchDialog = await wait(() => findDialog('批量确认说话人'), '打开批量确认说话人弹窗');
          assertOk(batchDialog.innerText.includes('不修改角色别名'), '批量弹窗应说明不修改全局角色别名');
          await click('.base-dialog__footer button', '确认归属 1 句');
          await wait(
            () =>
              !findDialog('批量确认说话人') &&
              !find('.episode-stage__batch') &&
              document.querySelector('article[data-line="3"]')?.innerText.includes('旧宅管家'),
            '批量归属 L04 为旧宅管家成功'
          );

          // 核验数据库：不写全局别名、不覆盖第 1 集故事档案、不重复建作品
          c = await counters();
          assertOk(c.db.hasButler, '新建角色旧宅管家已入库');
          assertOk(c.db.aliasCountForStranger === 0, '批量指派严禁将「门外陌生人」写入全局 character_aliases');
          assertOk(c.db.bookRev === 1 && c.db.outlineMd === savedEp1Outline, '第 2 集绝不覆盖已有故事档案');
          assertOk(c.db.workCount === 1 && c.db.episodeCount === 2, '作品与剧集数量精确');

          // 回到首页检查最近创作指向第 2 集，浏览第 1 集后再次检查排序不被浏览改写
          await click('.app-sidebar__item', '工作台');
          await wait(() => statDramaCount() === 1 && find('.recent-card', '停摆的钟'), '首页统计与最近创作就绪');
          assertOk(
            Boolean(find('.recent-card', '楼梯间的脚步声') && find('.recent-card__continue', '继续制作')),
            '首页最近创作应指向第 2 集（楼梯间的脚步声）并展示继续制作'
          );

          // 浏览第 1 集但不改动 -> 回首页仍指向第 2 集
          find('.recent-card__main').click();
          await wait(() => find('.work-space__episode', '午夜敲门'), '进入作品空间查看第 1 集');
          find('.work-space__episode', '午夜敲门').click();
          await wait(() => find('.episode-stage') && document.body.innerText.includes('午夜敲门'), '只读打开第 1 集');
          await click('.app-sidebar__item', '工作台');
          await wait(() => find('.recent-card', '停摆的钟'), '返回首页');
          assertOk(
            Boolean(find('.recent-card', '楼梯间的脚步声')),
            '只读浏览第 1 集后首页最近创作仍应指向第 2 集（楼梯间的脚步声）'
          );

          c = await counters();
          assertOk(c.voicePosts === 0 && c.voiceDownloads === 0, 'Phase 1 全程语音请求必须为 0');
          assertOk(c.castCalls === 1, `选角接口应调用 1 次，实际 ${c.castCalls}`);
          assertOk(c.prepareCalls === 4, `准备接口应调用 4 次（EP1正常 + EP2遗漏 + EP2限流 + EP2恢复），实际 ${c.prepareCalls}`);
          return 'flow-and-recovery-ok';
        }

        // === Phase 2（Launch 2）：退出重启持久化与零重复改编 ===
        await wait(() => find('.recent-card', '停摆的钟') && find('.recent-card', '楼梯间的脚步声'), '重启后首页仍展示最近创作第 2 集');
        assertOk(statDramaCount() === 1, '重启后我的有声剧仍为 1');

        // 点继续制作直达第 2 集，验证已核对结果完整留存
        await click('.recent-card__continue', '继续制作');
        await wait(
          () => find('.episode-stage') && list('.episode-stage__line').length === 5 && document.body.innerText.includes('楼梯间的脚步声'),
          '重启后从继续制作直接进入第 2 集且不进入准备页'
        );
        assertOk(
          document.querySelector('article[data-line="1"]')?.innerText.includes('旧宅管家') &&
            document.querySelector('article[data-line="3"]')?.innerText.includes('旧宅管家'),
          '重启后第 2 集新建角色与批量归属结果完整保留'
        );

        // 返回作品空间进入第 1 集，验证原稿、5 句、演播指导、音色绑定与说话人归属完整保留
        await click('button[aria-label="返回作品空间"]');
        await wait(() => find('.work-space__episode', '午夜敲门'), '返回作品空间');
        find('.work-space__episode', '午夜敲门').click();
        await wait(
          () => find('.episode-stage') && list('.episode-stage__line').length === 5 && document.body.innerText.includes('午夜敲门'),
          '重启后打开第 1 集直接恢复剧本'
        );
        assertOk(!find('.episode-stage__notice:not(.episode-stage__cue-nav)'), '重启后第 1 集全部台词保持就绪无待处理');
        assertOk(
          document.querySelector('article[data-line="1"]')?.innerText.includes('压低声音，带着一丝迟疑看向楼梯口'),
          '重启后 L02 自定义演播指导持久化完整'
        );
        assertOk(
          document.querySelector('article[data-line="1"]')?.innerText.includes('清冷女声'),
          '重启后林夏音色清冷女声持久化完整'
        );
        assertOk(
          document.querySelector('article[data-line="4"]')?.innerText.includes('周远'),
          '重启后 L05 说话人归属周远持久化完整'
        );

        const c2 = await counters();
        assertOk(
          c2.castCalls === 0 && c2.prepareCalls === 0 && c2.voicePosts === 0 && c2.voiceDownloads === 0,
          `重启阶段绝不能重复发起任何模型或语音请求：${JSON.stringify(c2)}`
        );
        return 'restart-and-no-recompute-ok';
      };

      const result = await win.webContents.executeJavaScript(
        `(${runInPage.toString()})(${JSON.stringify(phase)}, ${JSON.stringify(EP1_MANUSCRIPT)}, ${JSON.stringify(EP2_MANUSCRIPT)}, ${port})`
      );
      console.log(`S7.3 冒烟阶段 ${phase} 通过：${result}`);
      win.destroy();
      server.closeAllConnections();
      server.close();
      closeDatabase();
      app.quit();
    })
    .catch((error) => {
      console.error(error);
      app.exit(1);
    });
}
