import type { DatabaseSync } from 'node:sqlite';
import type { EpisodeMixSummary, EpisodeStudioDetail } from '@foleystage/shared';
import { formatLocalDateKey, transaction } from '@/infrastructure/database';
import { logDiagnostic } from '@/infrastructure/logging';
import { studioEditTime } from '@/modules/studio-tasks/edit-time';
import { readAudio, storeAudio } from '@/infrastructure/storage';
import { rootOf, WorkError } from '@/modules/works/shared';
import type { DecodedStereoPcm, MixPlanDocument } from '@/types';
import { waveInfo } from '@/infrastructure/audio';
import { buildMixPlan, decodeAudioToStereo48k, allocateStereoWav, renderMixPlanToAudio } from './mixer';
import { hashJson } from './schemas';

/**
 * 基于当前单集已就绪的段落录音与素材离线渲染 48 kHz 立体声母带（同时供单段叠加音效试听使用）。
 */
export const renderAudio = async (
  db: DatabaseSync,
  detail: EpisodeStudioDetail,
  scriptRev: number
): Promise<{
  nextMixRev: number;
  plan: MixPlanDocument;
  rendered: {
    masterWav: Buffer;
  };
}> => {
  const workId = detail.work.id;
  const episodeId = detail.episode.id;
  const root = rootOf(db);
  const decodedCache = new Map<string, DecodedStereoPcm>();
  const loadDecoded = async (assetId: string): Promise<DecodedStereoPcm> => {
    const cached = decodedCache.get(assetId);
    if (cached) return cached;
    const bytes = await readAudio(db, root, assetId);
    const decoded = await decodeAudioToStereo48k(bytes);
    decodedCache.set(assetId, decoded);
    return decoded;
  };

  const segRecordings = new Map<string, { requestId: string; assetId: string; durationMs: number }>();
  const marksByRequest = new Map<
    string,
    Array<{ lineId: string; startMs: number; endMs: number; quality: 'estimated' | 'aligned' | 'verified' }>
  >();

  for (let idx = 0; idx < detail.segments.length; idx++) {
    const seg = detail.segments[idx];
    if (!seg.recording) {
      throw new WorkError(`第 ${idx + 1} 段缺少可用录音，无法生成整集混音。`);
    }
    segRecordings.set(seg.id, {
      requestId: seg.recording.requestId,
      assetId: seg.recording.assetId,
      durationMs: seg.recording.durationMs,
    });
    const markRows = db
      .prepare('SELECT line_id, start_ms, end_ms, quality FROM marks WHERE request_id = ?')
      .all(seg.recording.requestId)
      .map((r) => ({
        lineId: String(r.line_id),
        startMs: Number(r.start_ms),
        endMs: Number(r.end_ms),
        quality: String(r.quality) as 'estimated' | 'aligned' | 'verified',
      }));
    marksByRequest.set(seg.recording.requestId, markRows);
  }

  const cueAssetDurations = new Map<string, number>();
  for (const cue of detail.soundCues) {
    if (cue.decision === 'matched' && cue.assetId) {
      const clip = await loadDecoded(cue.assetId);
      cueAssetDurations.set(cue.assetId, clip.durationMs);
    }
  }

  const nextMixRev =
    Number(
      db
        .prepare('SELECT coalesce(max(rev), 0) AS n FROM mixes WHERE work_id = ? AND episode_id = ?')
        .get(workId, episodeId)?.n ?? 0
    ) + 1;

  const plan = buildMixPlan({
    workId,
    episodeId,
    scriptRev,
    mixRev: nextMixRev,
    lines: detail.lines,
    segments: detail.segments,
    soundCues: detail.soundCues,
    segmentRecordings: segRecordings,
    marksByRequest,
    cueAssetDurations,
  });

  // 同场景生成已包含声场与停顿。直接复制 PCM 帧，不做浮点往返或逐段毫秒取整。
  if (detail.context?.performance && !plan.cues.length) {
    const chunks: Buffer[] = [];
    let frames = 0;
    for (const sp of plan.speech) {
      const raw = await readAudio(db, root, sp.assetId);
      const { rate, bits, channels, dataStart, size } = waveInfo(raw);
      if (rate !== 48000 || bits !== 16 || channels !== 2)
        throw new WorkError('场景录音需要 48 kHz 双声道 16 位 WAV，请核对源文件。');
      chunks.push(raw.subarray(dataStart, dataStart + size));
      sp.startFrame = frames;
      sp.startMs = Math.round(frames / 48);
      frames += size / 4;
      sp.endFrame = frames;
      sp.endMs = Math.round(frames / 48);
    }
    plan.rendererVersion = 'scene-pcm-v1';
    plan.durationMs = Math.round(frames / 48);
    const masterWav = allocateStereoWav(frames * 4);
    let offset = 44;
    for (const chunk of chunks) offset += chunk.copy(masterWav, offset);
    return { nextMixRev, plan, rendered: { masterWav } };
  }
  const rendered = await renderMixPlanToAudio(plan, loadDecoded);
  return { nextMixRev, plan, rendered };
};

/**
 * 离线渲染整集母带 WAV 并原子提交新 mixes 版本。
 */
export const renderAndCommitMix = async (
  db: DatabaseSync,
  readDetail: (workId: string, episodeId: string) => Promise<EpisodeStudioDetail | null>,
  params: { workId: string; episodeId: string; scriptRev: number }
): Promise<{ detail: EpisodeStudioDetail; mix: EpisodeMixSummary }> => {
  const { workId, episodeId, scriptRev } = params;
  const detail = await readDetail(workId, episodeId);
  if (!detail || detail.episode.scriptRev !== scriptRev) {
    throw new WorkError('本集剧本在混音前发生了变动，请刷新后重试。');
  }

  const pendingCue = detail.soundCues.find((c) => c.decision === 'pending');
  if (pendingCue) {
    throw new WorkError(`声音安排「${pendingCue.label}」仍待匹配素材，请先匹配素材或选择略过后再混音。`);
  }

  const root = rootOf(db);
  const started = Date.now();
  logDiagnostic('mix', 'render-start', { meta: { ...params, segments: detail.segments.length } });
  const { nextMixRev, plan, rendered } = await renderAudio(db, detail, scriptRev);
  logDiagnostic('mix', 'rendered', {
    durationMs: Date.now() - started,
    meta: { ...params, mixRev: nextMixRev, bytes: rendered.masterWav.length },
  });
  const masterAssetId = await storeAudio(db, root, `projects/mixes/${episodeId}`, rendered.masterWav, 'wav');
  const renderPlanJson = JSON.stringify(plan);
  const renderHash = hashJson(plan);

  let createdAtMs = Date.now();
  transaction(db, () => {
    const latestRev = Number(
      db
        .prepare('SELECT script_rev FROM episodes WHERE work_id = ? AND id = ? AND archived_at IS NULL')
        .get(workId, episodeId)?.script_rev ?? 0
    );
    if (latestRev !== scriptRev) {
      throw new WorkError('本集剧本在混音提交前发生了变动，请重新更新混音。');
    }
    const ts = Date.now();
    createdAtMs = ts;
    db.prepare(
      `INSERT INTO mixes(work_id, episode_id, rev, script_rev, render_plan_json, render_hash, master_asset_id, duration_ms, renderer_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      workId,
      episodeId,
      nextMixRev,
      scriptRev,
      renderPlanJson,
      renderHash,
      masterAssetId,
      plan.durationMs,
      plan.rendererVersion,
      ts
    );

    db.prepare(
      `UPDATE episodes
       SET mix_rev = ?, updated_at = ?, last_edited_at = max(coalesce(last_edited_at,0),?)
       WHERE work_id = ? AND id = ?`
    ).run(nextMixRev, ts, studioEditTime(ts), workId, episodeId);
    db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(ts, workId);
    db.prepare(
      "INSERT OR IGNORE INTO activity(work_id, episode_id, local_day, kind) VALUES (?, ?, ?, 'production')"
    ).run(workId, episodeId, formatLocalDateKey(new Date(ts)));
  });

  logDiagnostic('mix', 'saved', { durationMs: Date.now() - started, meta: { ...params, mixRev: nextMixRev } });
  const refreshed = await readDetail(workId, episodeId);
  if (!refreshed) throw new WorkError('单集已不存在。');
  return {
    detail: refreshed,
    mix: {
      rev: nextMixRev,
      scriptRev,
      durationMs: plan.durationMs,
      createdAtMs,
      isCurrent: true,
    },
  };
};
