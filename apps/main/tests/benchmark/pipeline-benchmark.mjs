/**
 * FoleyStage R4 离线流水线性能统计基准脚本（无密钥、零云端费用）。
 * 用途：在固定脱敏样本、确定性回放节拍与本地 48kHz 混音环境下，采集 AI 阶段与制作阶段各环节本地耗时，
 * 建立可对比的工程回归基线。注意：离线指标仅衡量本地编排与处理开销，不代表真实云端大模型或百炼接口速度。
 *
 * 运行方式：node apps/main/tests/benchmark/pipeline-benchmark.mjs
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createInProcessAgentWorker, startLlmReplayServer } from '../support/llm-replay/index.mjs';

const require = createRequire(import.meta.url);
const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/llm-replay');

const {
  initializeDatabase,
  getDatabase,
  closeDatabase,
  transaction,
} = require('../../dist/infrastructure/database/index.js');
const { createEpisodesService } = require('../../dist/modules/episodes/index.js');
const { SpeechService } = require('../../dist/modules/voices/service.js');
const { SettingsService } = require('../../dist/modules/settings/service.js');
const { storeAudio } = require('../../dist/infrastructure/storage/index.js');
const { PLUS } = require('../../dist/modules/voices/qwen.js');

const plainCodec = {
  encrypt: async (v) => Buffer.from(v, 'utf8'),
  decrypt: async (v) => Buffer.from(v).toString('utf8'),
};

const makeWav = (seconds = 2) => {
  const pcmLen = Math.round(seconds * 48000);
  const buf = Buffer.alloc(44 + pcmLen);
  buf.write('RIFF');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(24000, 24);
  buf.writeUInt32LE(48000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(pcmLen, 40);
  return buf;
};

const seedVoice = async (db, root, workspaceId, name, wav) => {
  const jobId = randomUUID();
  const voiceId = randomUUID();
  const now = Date.now();
  const assetId = await storeAudio(db, root, `voices/${jobId}`, wav, 'wav');
  transaction(db, () => {
    db.prepare(
      `INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, expires_at, created_at, estimated_micros)
       VALUES (?, 'design', ?, ?, ?, '{"schemaVersion":1}', ?, ?, 0)`
    ).run(jobId, workspaceId, PLUS, `bench-${jobId}`, now + 600_000, now);
    db.prepare("UPDATE generation_jobs SET approved_at = ?, state = 'sending' WHERE id = ?").run(now, jobId);
    db.prepare(
      "UPDATE generation_jobs SET state = 'received', provider_request_id = ?, remote_id = ? WHERE id = ?"
    ).run(`req-${jobId}`, `remote-${jobId}`, jobId);
    db.prepare(`UPDATE generation_jobs SET state = 'ready', result_asset_id = ?, receipt_json = ? WHERE id = ?`).run(
      assetId,
      JSON.stringify({ durationMs: 2000 }),
      jobId
    );
    db.prepare(
      `INSERT INTO voices(id, kind, name, workspace_id, model, remote_id, version, gender, age_band, style, sample_asset_id, created_at, original_prompt, preview_text, job_id)
       VALUES (?, 'designed', ?, ?, ?, ?, '1', 'male', 'young', '', ?, ?, '基准测试声线', '这是一段用于离线基准测试的标准试镜台词。', ?)`
    ).run(voiceId, name, workspaceId, PLUS, `remote-${jobId}`, assetId, now, jobId);
    db.prepare(
      `INSERT INTO voice_refs(id, voice_id, asset_id, duration_ms, bytes, mime, source, rights_ref)
       VALUES (?, ?, ?, 2000, ?, 'audio/wav', 'design', ?)`
    ).run(`ref-${voiceId}`, voiceId, assetId, wav.length, `generation_jobs/${jobId}`);
  });
  return voiceId;
};

const runBenchmark = async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'foleystage-bench-'));
  const replay = await startLlmReplayServer({
    fixtureDir: path.join(FIXTURES_DIR, 'episode-plan-indexed'),
    paceMs: 5,
  });
  try {
    initializeDatabase(dir);
    const db = getDatabase();
    const root = path.join(dir, 'workroot');
    db.prepare('UPDATE preferences SET work_root = ? WHERE id = 1').run(root);
    const settings = new SettingsService(db, plainCodec);
    const workspaceId = 'ws-bench';
    await settings.apply({
      type: 'addModel',
      provider: 'custom',
      label: '离线基准回放',
      fields: {
        model: 'replay-bench',
        baseUrl: replay.baseUrl,
        apiKey: 'sk-bench',
        proxyMode: 'direct',
        customProxyUrl: '',
      },
    });
    await settings.apply({
      type: 'saveSpeech',
      draft: { workspaceId, apiKey: 'sk-bench-speech', proxyMode: 'direct', customProxyUrl: '' },
    });

    const wav = makeWav(2);
    let speechSeq = 0;
    const phaseMarks = { sfxMs: 0, vocalMs: 0, mixMs: 0 };
    const transport = {
      async post(_cfg, _action, body) {
        speechSeq += 1;
        return {
          status: 200,
          body: {
            request_id: `bench-speech-${speechSeq}`,
            output: {
              finish_reason: 'stop',
              audio: {
                url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/bench-${speechSeq}.wav`,
                expires_at: Math.floor(Date.now() / 1000) + 3600,
              },
            },
            usage: { duration: body.input?.text?.includes('老式木门') ? 4 : 2 },
          },
        };
      },
      async download() {
        return wav;
      },
    };

    const speech = new SpeechService(db, settings, plainCodec, transport);
    const episodes = createEpisodesService(db, settings, {
      codec: plainCodec,
      speechTransport: transport,
      speech,
      launchWorker: createInProcessAgentWorker(),
    });

    const scriptText = [
      '旁白：门外忽然响了两下。',
      '林夏：你不是说今晚没人来吗？',
      '周远：我以为雨这么大他不会出门。',
      '旁白：客厅里的挂钟恰好停摆。',
    ].join('\n');

    const { workId, episodeId } = await episodes.createSingle({
      work: { speechEngine: 'qwen', title: '离线性能基准样本', defaultMode: 'script' },
      mode: 'script',
      manuscriptText: scriptText,
    });

    // 1. AI 单集准备阶段基准
    let firstDraftMs = null;
    const tAiStart = performance.now();
    const prep = await episodes.prepare({ compactPlan: false, workId, episodeId, operationId: randomUUID() }, (ev) => {
      if (firstDraftMs === null && ev.draft?.count) {
        firstDraftMs = Math.round(performance.now() - tAiStart);
      }
    });
    const aiTotalMs = Math.round(performance.now() - tAiStart);
    if (prep.state !== 'succeeded') throw new Error(`Prepare failed: ${JSON.stringify(prep)}`);
    replay.assertConsumed();

    const step = db
      .prepare(
        "SELECT prompt_version, first_response_ms, context_meta_json, total_tokens FROM ai_steps WHERE kind = 'model'"
      )
      .get();
    const contextMeta = JSON.parse(String(step.context_meta_json));

    // 绑定所有角色音色 + 将待匹配音效设为 AI 生成
    const detail = await episodes.get(workId, episodeId);
    for (const ch of detail.work.characters) {
      const vid = await seedVoice(db, root, workspaceId, `${ch.name}声`, wav);
      db.prepare('UPDATE characters SET voice_id = ? WHERE work_id = ? AND id = ?').run(vid, workId, ch.id);
    }
    const cueIds = detail.soundCues.map((c) => c.id);
    await episodes.skipPendingCues({
      workId,
      episodeId,
      baseScriptRev: detail.episode.scriptRev,
      generateCueIds: cueIds,
    });
    const readyDetail = await episodes.get(workId, episodeId);
    await episodes.reviewSpeakers({
      workId,
      episodeId,
      baseScriptRev: readyDetail.episode.scriptRev,
      action: 'confirm',
    });

    // 2. 制作阶段基准（预检 + 音效 + 配音下载校验 + 48kHz 混音）
    const tPlanStart = performance.now();
    const plan = await episodes.planProductionJob({
      workId,
      episodeId,
      baseScriptRev: readyDetail.episode.scriptRev,
      scope: 'episode',
    });
    const planMs = Math.round(performance.now() - tPlanStart);
    if (!plan.ok) throw new Error(`Plan failed: ${JSON.stringify(plan)}`);

    let stageStartedAt = performance.now();
    let lastState = 'planned';
    let resolveSettled;
    const settledPromise = new Promise((r) => {
      resolveSettled = r;
    });
    const unsub = episodes.subscribeProductionJobEvents((ev) => {
      if (ev.snapshot.jobId !== plan.jobId) return;
      if (ev.snapshot.state !== lastState) {
        const elapsed = Math.round(performance.now() - stageStartedAt);
        if (lastState === 'running_sfx') phaseMarks.sfxMs += elapsed;
        if (lastState === 'running_speech') phaseMarks.vocalMs += elapsed;
        if (lastState === 'mixing') phaseMarks.mixMs += elapsed;
        lastState = ev.snapshot.state;
        stageStartedAt = performance.now();
      }
      if (ev.type === 'settled') resolveSettled(ev.snapshot);
    });

    const tProdStart = performance.now();
    const started = await episodes.confirmProductionJob({
      workId,
      episodeId,
      jobId: plan.jobId,
      approveCost: true,
      consentToUpload: true,
    });
    if (!started.ok) throw new Error(`Confirm failed: ${JSON.stringify(started)}`);
    const produced = await settledPromise;
    unsub();
    const prodTotalMs = Math.round(performance.now() - tProdStart);
    if (produced.state !== 'succeeded') throw new Error(`Produce failed: ${JSON.stringify(produced)}`);

    const report = {
      note: '离线确定性回放与本地 48kHz 混音基准（零云端请求，不代表真实线上模型或百炼服务耗时）',
      ai: {
        modelCalls: prep.usage.calls,
        promptVersion: step.prompt_version,
        inputBytes: contextMeta.finalBytes,
        totalTokens: step.total_tokens,
        firstResponseMs: step.first_response_ms,
        firstLineVisibleMs: firstDraftMs,
        totalPrepareMs: aiTotalMs,
      },
      production: {
        planPrecheckMs: planMs,
        sfxStageMs: phaseMarks.sfxMs,
        vocalStageMs: phaseMarks.vocalMs,
        mixStageMs: phaseMarks.mixMs,
        totalProductionMs: prodTotalMs,
        speechRequests: speechSeq,
      },
    };

    console.log(JSON.stringify(report, null, 2));
    speech.dispose();
  } finally {
    await replay.close();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  }
};

runBenchmark().catch((err) => {
  console.error(err);
  process.exit(1);
});
