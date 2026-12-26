import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { DirectorReportInput } from '@foleystage/shared';
import { compareNarrationPrompts, describeRecordingFailure } from '@/modules/production';
import { WorkError } from '@/modules/works/shared';
import { readScriptSnapshotByRev } from './snapshot';

const id = z.string().trim().min(1).max(160);
const reportSchema = z.strictObject({
  workId: id,
  episodeId: id,
  segmentId: id.optional(),
  narrationTurn: z.int().positive().optional(),
  range: z.tuple([z.int().positive(), z.int().positive()]).optional(),
  mixRev: z.int().positive().optional(),
});

const time = (value: unknown): string =>
  typeof value === 'number' && Number.isFinite(new Date(value).getTime()) ? new Date(value).toISOString() : '未记录';
const elapsed = (value: unknown): string => (typeof value === 'number' ? value + ' ms' : '未记录');

const requestStates: Record<string, string> = {
  planned: '计划，尚未发送',
  cancelled: '取消，未发送',
  sending: '提交中，尚无回执',
  received: '已回执，待保存',
  ready: '已保存',
  unknown: '结果未知，待核账',
  failed: '未完成，详见核账记录',
};

/** 脚本和提示词均为外部文本。转成缩进代码块，避免导出的 Markdown 自动加载远程内容。 */
const literal = (text: string): string => '\n    ' + text.replace(/\r?\n/g, '\n    ') + '\n';

/** 保留原始换行，以比正文更长的围栏隔离 Markdown。 */
const promptBlock = (value: string): string => {
  let fence = '~~~';
  for (const mark of value.matchAll(/~{3,}/g)) {
    if (mark[0].length >= fence.length) fence = mark[0] + '~';
  }
  return '\n' + fence + 'text\n' + value + '\n' + fence + '\n';
};

const redact = (text: string): string =>
  text
    .replace(/(?:https?|file):\/\/[^\s<>"'”]+|data:audio\/[^\s]+/giu, '[链接已隐藏]')
    .replace(
      /(?:[a-z]:[\\/]|\\\\|\/(?:Users|home|tmp|var|mnt|opt|etc|private|storage)\/)[^<>"'”\r\n，。；]+/giu,
      '[路径已隐藏]'
    )
    .replace(/Bearer\s+[\w.~+/=-]+/giu, '[凭据已隐藏]')
    .replace(
      /(?:sk-[\w-]{8,}|(?:api[_-]?key|access[_-]?key(?:[_-]?secret)?|authorization|token|secret)["']?\s*[:=]\s*["']?[^\s"',}]+)/giu,
      '[凭据已隐藏]'
    );

/** 只按版本和请求记录取证。历史混音以 mix_items 为准，绝不读取当前角色的声音绑定来补历史。 */
export const buildDirectorReport = (db: DatabaseSync, input: DirectorReportInput): string => {
  const { workId, episodeId, segmentId, mixRev, range, narrationTurn } = reportSchema.parse(input);
  if (narrationTurn && !segmentId && (!range || range[0] !== range[1]))
    throw new WorkError('旁白对照仅支持单个连录段。');
  const episode = db
    .prepare('SELECT title,script_rev FROM episodes WHERE work_id=? AND id=? AND archived_at IS NULL')
    .get(workId, episodeId);
  if (!episode) throw new WorkError('单集不存在。');
  const rev = Number(
    mixRev
      ? db
          .prepare('SELECT script_rev FROM mixes WHERE work_id=? AND episode_id=? AND rev=?')
          .get(workId, episodeId, mixRev)?.script_rev
      : episode.script_rev
  );
  const script = rev ? readScriptSnapshotByRev(db, workId, episodeId, rev) : null;
  if (!script || (segmentId && !script.segments.some((s) => s.id === segmentId)))
    throw new WorkError('未找到对应的导演稿或连录段，请刷新后重试。');
  if (range && (segmentId || range[0] > range[1] || range[1] > script.segments.length))
    throw new WorkError(`请选择第 1 至 ${script.segments.length} 段内的连续范围。`);
  const partial = Boolean(segmentId || range);
  const out = [
    '# 单集导演报告',
    literal(String(episode.title)),
    (mixRev ? '混音 v' + mixRev : '当前导演稿') +
      ' · 剧本 v' +
      rev +
      ' · 原稿 v' +
      script.sourceRev +
      ' · 故事档案 v' +
      script.bookRev,
    '\n> 含剧本文本，分享前请核对。未记录的信息不作推断。',
  ];
  const run = mixRev
    ? db
        .prepare(
          `SELECT quote_id, approved_at, finished_at, json_extract(manifest_json,'$.result.mixStartedAtMs') AS mix_start,
                json_extract(manifest_json,'$.totalSegments') AS recorded,
                json_extract(manifest_json,'$.reusedSegmentCount') AS reused
           FROM production_runs
          WHERE work_id=? AND episode_id=? AND current_script_rev=? AND scope='episode' AND state='succeeded'
            AND json_extract(manifest_json,'$.result.mixRev')=?`
        )
        .get(workId, episodeId, rev, mixRev)
    : undefined;
  if (
    !partial &&
    run &&
    typeof run.approved_at === 'number' &&
    typeof run.finished_at === 'number' &&
    typeof run.mix_start === 'number' &&
    run.approved_at <= run.mix_start &&
    run.mix_start <= run.finished_at
  ) {
    out.push(
      '\n## 本次制作',
      `新录 ${run.recorded} 段 · 复用 ${run.reused} 段`,
      `本地混音 ${elapsed(run.finished_at - run.mix_start)} · 本次确认至可播放 ${elapsed(run.finished_at - run.approved_at)}`
    );
    // 只比较这次确认下实际新录的相邻请求。旧录音、重混和没有计时的历史记录不补零。
    if (run.quote_id && Number(run.recorded) > 0) {
      const rows = db
        .prepare(
          "SELECT started_at,finished_at,wait_ms,download_ms FROM requests WHERE quote_id=? AND state='ready' AND failure_stage IS NULL ORDER BY ordinal"
        )
        .all(run.quote_id);
      const complete =
        rows.length === Number(run.recorded) &&
        rows.every(
          (row) =>
            typeof row.started_at === 'number' &&
            typeof row.finished_at === 'number' &&
            typeof row.wait_ms === 'number' &&
            typeof row.download_ms === 'number' &&
            row.finished_at - row.started_at >= row.wait_ms + row.download_ms
        );
      const recordingMs = rows.reduce((n, row) => n + Number(row.finished_at) - Number(row.started_at), 0);
      if (complete && recordingMs > 0) {
        const downloadMs = rows.reduce((n, row) => n + Number(row.download_ms), 0);
        const savings = rows
          .slice(0, -1)
          .reduce((n, row, i) => n + Math.min(Number(row.download_ms), Number(rows[i + 1].wait_ms)), 0);
        out.push(
          `本次新录人声请求共 ${elapsed(recordingMs)} · 下载 ${elapsed(downloadMs)}（${((downloadMs * 100) / recordingMs).toFixed(1)}%）`,
          `相邻下载与下一段等待最多可重叠 ${elapsed(savings)}（理论上限，未扣除回执保存及调度开销）`
        );
      } else out.push('新录人声计时不完整，未计算下载占比和重叠上限。');
    }
  }
  if (range) out.push(`节选 · 第 ${range[0]}–${range[1]} 段`);
  if (!partial && !mixRev) {
    const pending = db
      .prepare(
        `SELECT r.id,r.state,q.script_rev,s.first_pos,s.last_pos
       FROM requests r JOIN quotes q ON q.id=r.quote_id
       JOIN segment_ranges s ON s.work_id=q.work_id AND s.episode_id=q.episode_id
         AND s.script_rev=q.script_rev AND s.id=r.segment_id
       WHERE q.work_id=? AND q.episode_id=? AND r.state IN ('received','unknown')
       ORDER BY q.script_rev DESC,s.first_pos,r.rowid`
      )
      .all(workId, episodeId);
    if (pending.length) out.push('\n## 当前未解决的录音请求', '请到「核账与续传」逐笔核对。');
    for (const item of pending)
      out.push(
        literal(
          `剧本 v${item.script_rev} · 第 ${item.first_pos}–${item.last_pos} 句 · ${requestStates[String(item.state)]} · ${item.id}`
        )
      );
  }
  if (!partial) {
    out.push('\n## 编导依据');
    const steps = db
      .prepare(
        `SELECT s.model,s.prompt_version,s.chunk_key,s.step_no,s.state,s.phase,s.error_code,s.output_tokens,s.input_tokens,
          s.finished_at-s.started_at AS duration,s.first_response_ms,
          r.updated_at-r.created_at AS run_ms,r.attempt AS attempts,s.started_at-r.created_at AS since_start,
          json_extract(r.base_json,'$.totalChunks') AS initial_chunks,
          coalesce(json_extract(s.context_meta_json,'$.usage.firstLineMs'),json_extract(c.checkpoint_json,'$.firstLineMs')) AS first_line_ms,
          json_extract(s.context_meta_json,'$.usage.firstTextMs') AS first_text_ms,
          json_extract(c.checkpoint_json,'$.ignoredReplies') AS ignored_replies,
          json_extract(c.checkpoint_json,'$.normalizedLayout') AS normalized_layout,
          json_extract(s.context_meta_json,'$.correctionOfStep') AS corrected,
          json_extract(s.context_meta_json,'$.effort') AS effort,
          json_extract(s.context_meta_json,'$.balanced') AS balanced,
          json_extract(s.context_meta_json,'$.usage.reasoningTokens') AS reasoning,
          json_extract(s.context_meta_json,'$.usage.visibleChars') AS chars,
          json_extract(s.context_meta_json,'$.usage.outputLimit') AS limited,
          json_extract(s.context_meta_json,'$.retryOfStep') AS retry,
          json_extract(s.context_meta_json,'$.finalBytes') AS bytes,
          json_extract(s.context_meta_json,'$.budgetBytes') AS budget,
          json_extract(s.context_meta_json,'$.sources.actingMemoryCount') AS memories,
          json_extract(s.context_meta_json,'$.sources.assetCandidateCount') AS assets,
          json_extract(s.context_meta_json,'$.trimmedSections') AS trimmed,
          json_extract(s.context_meta_json,'$.sources.bookRev') AS book FROM ai_steps s JOIN ai_runs r ON r.id=s.run_id
          LEFT JOIN ai_steps c ON c.run_id=s.run_id AND c.step_no=s.step_no+1 AND c.attempt=s.attempt AND c.kind='checkpoint' AND c.chunk_key=s.chunk_key
          WHERE r.work_id=? AND r.episode_id=? AND r.id=? AND r.kind='prepare' AND s.kind='model' ORDER BY s.step_no`
      )
      .all(workId, episodeId, script.context.prepareRunId ?? '');
    if (!steps.length) out.push('编导模型与上下文未记录');
    const plans = steps.filter((s) => s.phase === 'plan');
    if (plans.length) {
      const first = plans.find((s) => typeof s.first_line_ms === 'number');
      const accepted = plans.filter((s) => s.state === 'succeeded');
      const start = accepted[0];
      const firstLine = first ? Number(first.since_start) + Number(first.first_line_ms) : null;
      const firstBlock = start ? Number(start.since_start) + Number(start.duration) : null;
      out.push(
        [
          '准备至发布 ' + elapsed(plans[0].run_ms) + (Number(plans[0].attempts) > 1 ? '（含暂停）' : ''),
          '首句草稿生成 ' + elapsed(firstLine),
          '首块验收 ' + elapsed(firstBlock),
          '初始分块 ' + (plans[0].initial_chunks ?? '未记录'),
          '验收 ' + accepted.length + ' 块',
          '规划调用 ' + plans.length + ' 次',
          '超限重做 ' + plans.filter((s) => s.retry).length + ' 次',
        ].join(' · ')
      );
    }
    for (const step of steps)
      out.push(
        '- ' +
          [
            `步骤 ${step.step_no} · ${step.phase} · ${step.chunk_key} · ${step.state}`,
            ...(step.ignored_replies ? ['已忽略 ' + step.ignored_replies + ' 条无效接话标注，保留原演法'] : []),
            ...(step.normalized_layout ? ['已在本地整理场次格式'] : []),
            ...(step.corrected ? ['按校验反馈续做，原步骤 ' + step.corrected] : []),
            ...(step.retry ? ['超限重做，原步骤 ' + step.retry] : []),
            ...(step.limited ? ['模型输出达上限'] : step.error_code ? [step.error_code] : []),
            '本次耗时 ' + elapsed(step.duration),
            '首响应 ' + elapsed(step.first_response_ms),
            ...(step.phase === 'plan'
              ? [
                  '首个正文片段 ' + elapsed(step.first_text_ms),
                  '首句草稿 ' + elapsed(step.first_line_ms),
                  '思考档位 ' +
                    (step.effort === 'default' ? '模型默认' : (step.effort ?? '未记录')) +
                    (step.balanced ? '（中 · 均衡）' : ''),
                ]
              : []),
            '输入 token ' + (step.input_tokens ?? '未报告'),
            '输出 token ' + (step.output_tokens ?? '未报告'),
            '推理 token ' + (step.reasoning ?? '未报告'),
            '可见正文 ' + (step.chars === null ? '未记录' : step.chars + ' 字符'),
            step.model,
            step.prompt_version,
            '档案 v' + (step.book ?? '未记录'),
            (step.bytes ?? '未记录') + ' / ' + (step.budget ?? '未记录') + ' 字节',
            '演播记忆 ' + (step.memories ?? '未记录'),
            '素材候选 ' + (step.assets ?? '未记录'),
            '裁剪 ' + (step.trimmed ?? '未记录'),
          ].join(' · ')
      );
  }
  const readSource = db.prepare('SELECT body FROM manuscripts WHERE work_id=? AND id=?');
  const readMix = db.prepare(`SELECT request_id,start_ms,end_ms, EXISTS(
         SELECT 1 FROM mix_items old WHERE old.work_id=i.work_id AND old.episode_id=i.episode_id
         AND old.request_id=i.request_id AND old.mix_rev<i.mix_rev
       ) AS reused FROM mix_items i WHERE work_id=? AND episode_id=? AND mix_rev=? AND segment_id=?`);
  const readRequest = db.prepare(
    "SELECT r.id,r.quote_id,r.state,r.model,r.provider_request_id,r.started_at,r.finished_at,r.failure_stage,r.error_code,r.wait_ms,r.headers_ms,r.download_ms,r.save_ms,q.script_rev,json_extract(q.manifest_json,'$.scope') AS scope,json_extract(r.compiled_input_json,'$.textPrompt') AS prompt,json_extract(r.compiled_input_json,'$.seed') AS seed,json_extract(r.compiled_input_json,'$.sampleRate') AS hz,json_extract(r.compiled_input_json,'$.channels') AS channels,json_extract(r.compiled_input_json,'$.format') AS format FROM requests r JOIN quotes q ON q.id=r.quote_id WHERE q.work_id=? AND q.episode_id=? AND r.segment_id=? AND (r.id=? OR (? IS NULL AND q.script_rev=? AND r.state<>'ready')) ORDER BY r.rowid DESC LIMIT 1"
  );
  const readSlots = db.prepare(
    'SELECT l.line_id,l.slot,f.voice_id,f.voice_version,f.ref_id FROM request_lines l JOIN request_refs f ON f.request_id=l.request_id AND f.slot=l.slot WHERE l.request_id=? ORDER BY l.position'
  );
  const positions = new Map(script.lines.map((l) => [l.id, l.position]));
  const sceneById = new Map(script.scenes.map((s) => [s.id, s]));
  const sources = new Map<string, string>();
  for (const [i, seg] of script.segments.entries()) {
    if (segmentId && seg.id !== segmentId) continue;
    if (range && (i + 1 < range[0] || i + 1 > range[1])) continue;
    out.push(
      '\n## 第 ' + (i + 1) + ' 段 · 第 ' + seg.firstPosition + '–' + seg.lastPosition + ' 句',
      literal(
        '切分依据 ' + seg.reason + '\n承接 ' + (seg.carryIn || '未记录') + '\n随段场景声 ' + (seg.sceneSound || '无')
      )
    );
    const mix = mixRev ? readMix.get(workId, episodeId, mixRev, seg.id) : null;
    const chosen = mixRev ? (mix?.request_id ?? null) : (seg.recording?.requestId ?? null);
    const req = mixRev && !chosen ? null : readRequest.get(workId, episodeId, seg.id, chosen, chosen, rev);
    const slots = new Map((req ? readSlots.all(req.id) : []).map((row) => [row.line_id, row]));
    let sceneId = '';
    for (const line of script.lines.slice(seg.firstPosition - 1, seg.lastPosition)) {
      if (line.sceneId !== sceneId) {
        sceneId = line.sceneId;
        const scene = sceneById.get(sceneId);
        const score = script.context?.performance?.[sceneId];
        if (score) {
          out.push(
            literal(
              '本场声源\n' +
                score.voices
                  .map(
                    (v) =>
                      (script.lines.find((l) => l.characterId === v.characterId)?.publicName ?? v.characterId) +
                      ' · ' +
                      v.description
                  )
                  .join('\n') +
                '\n原句分组 ' +
                score.beats.map((b) => b.sourceIds.join('、')).join(' / ') +
                '\n收尾 ' +
                score.ending
            )
          );
        }
        if (scene)
          out.push(
            literal(
              '情境 ' +
                (scene.context || '未记录') +
                '\n听众 ' +
                (scene.listener || '未记录') +
                '\n转折 ' +
                (scene.turningPoint || '未记录') +
                '\n调度 ' +
                scene.direction
            )
          );
      }
      const orig = line.sources
        .map((s) => {
          if (!s.manuscriptId || s.startOffset === null || s.endOffset === null) return '';
          // line_sources 偏移采用 UTF-16，SQLite substr 按码点计数会在 emoji 后错位。
          if (!sources.has(s.manuscriptId))
            sources.set(s.manuscriptId, String(readSource.get(workId, s.manuscriptId)?.body ?? ''));
          return sources.get(s.manuscriptId)?.slice(s.startOffset, s.endOffset);
        })
        .filter(Boolean)
        .join(' … ');
      const origin = line.manualFields.includes('direction')
        ? '人工修改'
        : script.context.acceptedDirections?.includes(line.id)
          ? '已采纳调整'
          : script.context.prepareRunId
            ? 'AI 初稿'
            : '来源未记录';
      const slot = slots.get(line.id);
      const role =
        line.publicName ||
        line.unresolvedName ||
        (line.characterId === 'narrator' ? '旁白' : line.characterId) ||
        '待确认';
      out.push(
        '### 第 ' + line.position + ' 句 · ' + line.id,
        literal(
          [
            '原稿 ' + (orig || '未记录'),
            role + ' · ' + line.body,
            '意图 ' + (line.intent || '未记录') + ' · 演法（' + origin + '）' + (line.direction || '未记录'),
            '句后停顿 ' + (line.gapAfterMs === null ? '未指定' : line.gapAfterMs + ' ms'),
            slot
              ? '参考 @voice' +
                slot.slot +
                ' · 音色 ' +
                slot.voice_id +
                ' v' +
                slot.voice_version +
                ' · 参考音 ' +
                slot.ref_id
              : '参考音未记录',
          ].join('\n')
        )
      );
    }
    out.push('### 千问录制');
    if (!req) out.push('仅导演方案，暂无请求记录。');
    else {
      const failure = describeRecordingFailure(req.failure_stage, req.error_code);
      // 同稿跨报价续作时，上一轮已保存的录音可能还没进入过任何混音。
      const reused = run
        ? req.quote_id !== run.quote_id
        : Number(req.script_rev) !== rev || (mixRev && (req.scope === 'segment' || mix?.reused));
      out.push(
        literal(
          [
            (reused ? '复用原录音 · ' : '') +
              '录制稿 v' +
              req.script_rev +
              ' · ' +
              (requestStates[String(req.state)] ?? '未记录'),
            '本地请求 ' + req.id + ' · 厂商回执 ' + (req.provider_request_id ?? '未记录'),
            '首次请求开始 ' + time(req.started_at) + ' · 结束 ' + time(req.finished_at),
            '等待回执 ' +
              elapsed(req.wait_ms) +
              '（含响应头等待 ' +
              elapsed(req.headers_ms) +
              '） · 下载 ' +
              elapsed(req.download_ms) +
              ' · 保存 ' +
              elapsed(req.save_ms),
            ...(failure ? ['首次请求失败阶段 ' + failure] : []),
            [
              req.model,
              req.format,
              (req.hz ?? '未记录') + ' Hz',
              (req.channels ?? '未记录') + ' 声道',
              'seed ' + (req.seed ?? '未记录'),
            ].join(' · '),
            ...(mix ? ['成片位置 ' + mix.start_ms + '–' + mix.end_ms + ' ms'] : []),
          ].join('\n')
        ),
        '编译快照 text_prompt',
        promptBlock(String(req.prompt ?? '未记录'))
      );
    }
    if (narrationTurn) {
      const lines = script.lines.slice(seg.firstPosition - 1, seg.lastPosition);
      const turn = lines.find((line) => line.position === narrationTurn);
      if (!turn) throw new WorkError(`请输入本段内的转折句序号（第 ${seg.firstPosition} 至 ${seg.lastPosition} 句）。`);
      const protectedIds = new Set(script.context.acceptedDirections ?? []);
      for (const cue of script.soundCues) {
        for (const lineId of [cue.startLineId, cue.endLineId, cue.waitBeforeLineId])
          if (lineId) protectedIds.add(lineId);
      }
      const actualSlots = new Map(lines.map((line) => [line.id, Number(slots.get(line.id)?.slot)]));
      const comparison = req?.prompt
        ? compareNarrationPrompts(
            String(req.prompt),
            lines,
            actualSlots,
            narrationTurn,
            sceneById.get(turn.sceneId)?.turningPoint ?? null,
            protectedIds
          )
        : null;
      out.push('### 旁白演法对照 · 仅文本');
      if (!req?.prompt) out.push('没有该段的编译快照，无法核对实际参考音顺序。未发起录音。');
      else if (!comparison)
        out.push('未找到可安全合并的连续旁白。请核对录制版本、转折前的两句旁白、手改演法、显式停顿和声音落点。');
      else {
        const ids = lines
          .filter((l) => l.position >= comparison.first && l.position <= comparison.last)
          .map((l) => l.id);
        out.push(
          literal(
            `铺垫第 ${comparison.first}–${comparison.last} 句 · @voice${comparison.slot} · ${ids.join(' → ')}\n转折第 ${narrationTurn} 句 · ${turn.id}`
          ),
          'A · 上方录制快照为基准。其余版本仅用于比较提示词，沿用同一组参考音和声音落点，不生成音频。',
          comparison.b1 === req.prompt ? 'B1 · 逐句指导已与基准相同。' : 'B1 · 缩短后续铺垫指导，保留逐句标注',
          promptBlock(comparison.b1),
          'B2 · 将同槽位的铺垫连起来讲',
          promptBlock(comparison.b2)
        );
        if (comparison.b3) out.push('B3 · 将段首转折提示移到指定句', promptBlock(comparison.b3));
      }
    }
    out.push('### 独立混音');
    const cues = script.soundCues.filter(
      (c) =>
        (positions.get(c.startLineId) ?? 0) <= seg.lastPosition &&
        (positions.get(c.endLineId ?? c.startLineId) ?? 0) >= seg.firstPosition
    );
    if (!cues.length) out.push('无独立声音安排');
    for (const c of cues)
      out.push(
        literal(
          [
            c.kind,
            c.label,
            c.decision,
            c.startLineId + '–' + (c.endLineId ?? c.startLineId),
            c.anchorKind,
            c.offsetMs + ' ms',
            c.gainDb + ' dB',
            c.playMode,
            '淡入 / 淡出 ' + c.fadeInMs + ' / ' + c.fadeOutMs + ' ms',
          ].join(' · ')
        )
      );
  }
  return redact(out.join('\n') + '\n');
};
