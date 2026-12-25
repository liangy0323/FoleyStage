import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { DirectorReportInput } from '@foleystage/shared';
import { WorkError } from '@/modules/works/shared';
import { readScriptSnapshotByRev } from './snapshot';

const id = z.string().trim().min(1).max(160);
const reportSchema = z.strictObject({
  workId: id,
  episodeId: id,
  segmentId: id.optional(),
  mixRev: z.int().positive().optional(),
});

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
    .replace(/(?:[a-z]:[\\/]|\\\\|\/(?:Users|home|tmp|var|mnt)\/)[^\s<>"'”]+/giu, '[路径已隐藏]')
    .replace(/(?:sk-[\w-]{8,}|Bearer\s+[\w.=-]+|(?:api[_-]?key|token)\s*[:=]\s*\S+)/giu, '[凭据已隐藏]');

/** 只按版本和请求记录取证。历史混音以 mix_items 为准，绝不读取当前角色的声音绑定来补历史。 */
export const buildDirectorReport = (db: DatabaseSync, input: DirectorReportInput): string => {
  const { workId, episodeId, segmentId, mixRev } = reportSchema.parse(input);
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
    '\n## 编导依据',
  ];
  const steps = db
    .prepare(
      `SELECT s.model,s.prompt_version,s.chunk_key,json_extract(s.context_meta_json,'$.finalBytes') AS bytes,
          json_extract(s.context_meta_json,'$.budgetBytes') AS budget,
          json_extract(s.context_meta_json,'$.sources.actingMemoryCount') AS memories,
          json_extract(s.context_meta_json,'$.sources.assetCandidateCount') AS assets,
          json_extract(s.context_meta_json,'$.trimmedSections') AS trimmed,
          json_extract(s.context_meta_json,'$.sources.bookRev') AS book FROM ai_steps s JOIN ai_runs r ON r.id=s.run_id WHERE r.work_id=? AND r.episode_id=? AND r.id=? AND r.kind='prepare' AND s.phase='plan' AND s.kind='model' AND s.state='succeeded' ORDER BY s.step_no`
    )
    .all(workId, episodeId, script.context.prepareRunId ?? '');
  if (!steps.length) out.push('编导模型与上下文未记录');
  for (const step of steps)
    out.push(
      '- ' +
        [
          step.chunk_key,
          step.model,
          step.prompt_version,
          '档案 v' + (step.book ?? '未记录'),
          (step.bytes ?? '未记录') + ' / ' + (step.budget ?? '未记录') + ' 字节',
          '演播记忆 ' + (step.memories ?? '未记录'),
          '素材候选 ' + (step.assets ?? '未记录'),
          '裁剪 ' + (step.trimmed ?? '未记录'),
        ].join(' · ')
    );
  const readSource = db.prepare('SELECT body FROM manuscripts WHERE work_id=? AND id=?');
  const readMix = db.prepare(`SELECT request_id,start_ms,end_ms, EXISTS(
         SELECT 1 FROM mix_items old WHERE old.work_id=i.work_id AND old.episode_id=i.episode_id
         AND old.request_id=i.request_id AND old.mix_rev<i.mix_rev
       ) AS reused FROM mix_items i WHERE work_id=? AND episode_id=? AND mix_rev=? AND segment_id=?`);
  const readRequest = db.prepare(
    "SELECT r.id,r.state,r.model,r.provider_request_id,q.script_rev,json_extract(q.manifest_json,'$.scope') AS scope,json_extract(r.compiled_input_json,'$.textPrompt') AS prompt,json_extract(r.compiled_input_json,'$.seed') AS seed,json_extract(r.compiled_input_json,'$.sampleRate') AS hz,json_extract(r.compiled_input_json,'$.channels') AS channels,json_extract(r.compiled_input_json,'$.format') AS format FROM requests r JOIN quotes q ON q.id=r.quote_id WHERE q.work_id=? AND q.episode_id=? AND r.segment_id=? AND (r.id=? OR (? IS NULL AND q.script_rev=? AND r.state<>'ready')) ORDER BY r.rowid DESC LIMIT 1"
  );
  const readSlots = db.prepare(
    'SELECT l.line_id,l.slot,f.voice_id,f.voice_version,f.ref_id FROM request_lines l JOIN request_refs f ON f.request_id=l.request_id AND f.slot=l.slot WHERE l.request_id=? ORDER BY l.position'
  );
  const positions = new Map(script.lines.map((l) => [l.id, l.position]));
  const sceneById = new Map(script.scenes.map((s) => [s.id, s]));
  const sources = new Map<string, string>();
  for (const [i, seg] of script.segments.entries()) {
    if (segmentId && seg.id !== segmentId) continue;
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
      const reused = Number(req.script_rev) !== rev || (mixRev && (req.scope === 'segment' || mix?.reused));
      out.push(
        literal(
          [
            (reused ? '复用原录音 · ' : '') +
              '录制稿 v' +
              req.script_rev +
              ' · ' +
              (requestStates[String(req.state)] ?? '未记录'),
            '本地请求 ' + req.id + ' · 厂商回执 ' + (req.provider_request_id ?? '未记录'),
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
