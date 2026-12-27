import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { PlannedVocalSegmentJob, VocalSendingRequest } from '@/types';
import { sha } from '@/infrastructure/audio';
import { logDiagnostic } from '@/infrastructure/logging';
import { isSilentSeparator, SILENT_SEPARATOR_CUE } from './prompt-compiler';

const safe = (value: unknown): string =>
  String(value)
    .replace(/@(voice|音频)(?=\s*\d)/giu, '＠$1')
    .replace(/[\r\n]+/gu, ' ')
    .trim();

/** 对照最终文本中的每个发声块。仅允许同场、同角色的相邻原句连读。 */
function checkSpeech(
  prompt: string,
  engine: VocalSendingRequest['engine'],
  rows: Record<string, SQLOutputValue>[],
  roles: Record<string, SQLOutputValue>[],
  slots: ReadonlyMap<string, number>
): number | undefined {
  const tag = engine === 'ark' ? '@音频' : '@voice';
  const parts = prompt.split('\n');
  const legacy = engine === 'qwen' && parts.some((part) => /^@voice\d+ 说：“/u.test(part));
  const silent = (row: Record<string, SQLOutputValue>) =>
    engine === 'qwen' &&
    isSilentSeparator({
      characterId: String(row.character_id),
      body: String(row.body),
      direction: row.direction == null ? null : String(row.direction),
    });
  if (!legacy) {
    const cast = roles.map((row) => safe(row.name) + '固定使用 ' + tag + slots.get(String(row.voice_id)) + ' 的音色');
    if (parts[0] !== cast.join('，') + '。所有发声者保持各自的音色，按下文演绎。') return 0;
  }
  let cursor = 0;
  for (const [index, part] of parts.entries()) {
    // 静默分隔仍占据原句位置。只能逐一匹配剧本中明确标为不读的纯分隔线。
    if (engine === 'qwen' && part.startsWith(SILENT_SEPARATOR_CUE)) {
      const row = rows[cursor];
      if (!row || !silent(row) || /@(?:音频|voice)\s*\d|[“”"]/iu.test(part)) return Math.min(cursor, rows.length - 1);
      cursor++;
      continue;
    }
    if (!/@(?:音频|voice)\s*\d/iu.test(part) || (!index && !legacy)) continue;
    const row = rows[cursor];
    if (!row) return rows.length - 1;
    if (silent(row)) return cursor;
    if (legacy) {
      const name = String(row.name)
        .replace(/["“”「」『』‘’《》\r\n]/gu, '')
        .trim()
        .replace(/[。！？]$/u, '');
      if (
        !parts[index - 1]?.startsWith('【' + name + ' · 演法：') ||
        part !== tag + row.slot + ' 说：“' + safe(row.body) + '”'
      )
        return cursor;
      cursor++;
      continue;
    }
    const label = safe(row.name) + '（' + tag + row.slot + '）';
    const colon = part.lastIndexOf('：“');
    if (
      !part.startsWith(label) ||
      colon < label.length ||
      !part.endsWith('”') ||
      /@(?:音频|voice)\s*\d/iu.test(part.slice(label.length))
    )
      return cursor;
    const speech = part.slice(colon + 2, -1);
    let joined = '';
    for (;;) {
      const next = rows[cursor];
      if (!next || next.scene_id !== row.scene_id || next.character_id !== row.character_id) return cursor - 1;
      if (silent(next)) return cursor;
      joined += next.body;
      const expected = safe(joined).replace(/[“”]/gu, '');
      if (!speech.startsWith(expected)) return cursor;
      cursor++;
      if (speech === expected) break;
    }
  }
  return cursor === rows.length ? undefined : cursor;
}

/** 接口层已构造好的实际请求与本集确认的录制范围逐句核对。此时没有发出 POST。 */
export function verifySendingRequest(
  db: DatabaseSync,
  id: string,
  request: VocalSendingRequest,
  compiled: { textPrompt: string; lines: { lineId: string; body: string }[] }
): { ok: false; state: 'failed'; code: 'REQUEST_MAPPING'; message: string; providerRequestId: null } | undefined {
  const { engine, body } = request;
  const started = Date.now();
  const scope = db
    .prepare(
      `SELECT q.work_id,q.episode_id,q.script_rev,q.engine,r.segment_id,r.model,r.compiled_input_json,
       (SELECT count(*) FROM segment_ranges x WHERE (x.work_id,x.episode_id,x.script_rev)=(s.work_id,s.episode_id,s.script_rev)
         AND x.first_pos<=s.first_pos) AS segment_index
     FROM requests r JOIN quotes q ON q.id=r.quote_id
     JOIN segment_ranges s ON (s.work_id,s.episode_id,s.script_rev,s.id)=(q.work_id,q.episode_id,q.script_rev,r.segment_id)
     WHERE r.id=? AND r.state='sending' AND r.started_at IS NULL AND q.approved_at IS NOT NULL`
    )
    .get(id);
  const rows = db
    .prepare(
      `SELECT l.id,l.scene_id,l.character_id,l.position,l.ordinal,l.body,l.direction,c.name,c.voice_id,c.rowid AS cast_index,
            rl.position AS request_position,rl.character_id AS request_character,rl.slot
     FROM request_scope q JOIN segment_lines l USING(work_id,episode_id,script_rev,segment_id)
     JOIN characters c ON c.work_id=l.work_id AND c.id=l.character_id
     LEFT JOIN request_lines rl ON rl.request_id=q.request_id AND rl.line_id=l.id
     WHERE q.request_id=? ORDER BY l.position`
    )
    .all(id);
  const refs = db
    .prepare(
      `SELECT f.slot,f.voice_id,f.sha256,f.asset_id,f.ref_id,v.remote_id,v.version,a.mime,a.bytes
     FROM request_refs f JOIN voices v ON v.id=f.voice_id AND v.version=f.voice_version
     LEFT JOIN voice_refs a ON a.id=f.ref_id AND a.revoked_at IS NULL
     WHERE f.request_id=? AND v.speech_engine=? AND v.archived_at IS NULL ORDER BY f.slot`
    )
    .all(id, engine);
  const meta = {
    engine,
    requestId: id,
    workId: scope?.work_id,
    episodeId: scope?.episode_id,
    segmentId: scope?.segment_id,
    segmentIndex: scope?.segment_index,
    lineCount: rows.length,
    refCount: refs.length,
  };
  const reject = (rule: string, index = 0) => {
    const row = rows[index];
    db.prepare(
      "UPDATE requests SET state='failed',failure_stage='mapping',error_code='REQUEST_MAPPING' WHERE id=? AND state='sending' AND started_at IS NULL"
    ).run(id);
    logDiagnostic('production', 'mapping-failed', {
      durationMs: Date.now() - started,
      meta: { ...meta, errorCode: 'REQUEST_MAPPING', rule, lineIndex: row?.position, slot: row?.slot },
    });
    const location = (scope ? '第 ' + scope.segment_index + ' 段' : '') + (row ? '第 ' + row.position + ' 句' : '');
    return {
      ok: false,
      state: 'failed',
      code: 'REQUEST_MAPPING',
      providerRequestId: null,
      message: location + '的实际配音请求与确认内容不一致，未发送。请返回台词校对和角色选声后重新确认。',
    } as const;
  };
  if (!scope || !rows.length || scope.engine !== engine || scope.model !== body?.model) return reject('scope');
  const frozen = JSON.parse(String(scope.compiled_input_json)) as PlannedVocalSegmentJob['compiledInput'];
  if (rows.length !== frozen?.lines?.length || rows.length !== compiled?.lines?.length) return reject('count');

  // 独立从剧本和作品选角还原顺序，不能把适配器自己生成的角色表当成校验基准。
  const roles = [...new Map(rows.map((row) => [row.character_id, row])).values()];
  if (engine === 'ark') {
    roles.sort(
      (a, b) =>
        Number(b.character_id === 'narrator') - Number(a.character_id === 'narrator') ||
        Number(a.cast_index) - Number(b.cast_index)
    );
  }
  const slots = new Map<string, number>();
  for (const row of roles) {
    const voice = String(row.voice_id);
    if (!slots.has(voice)) slots.set(voice, slots.size + 1);
  }
  if (refs.length !== slots.size) return reject('references');
  for (const [i, row] of rows.entries()) {
    const slot = slots.get(String(row.voice_id))!;
    const line = frozen.lines[i];
    if (
      row.ordinal !== i + 1 ||
      row.request_position !== i + 1 ||
      line?.ordinal !== i + 1 ||
      line.lineId !== row.id ||
      compiled.lines[i]?.lineId !== row.id ||
      line.body !== row.body ||
      compiled.lines[i].body !== row.body
    )
      return reject('line', i);
    if (
      row.character_id !== row.request_character ||
      row.character_id !== line.characterId ||
      slot !== row.slot ||
      line.slot !== slot ||
      refs[slot - 1].voice_id !== row.voice_id ||
      refs[slot - 1].slot !== slot
    )
      return reject('speaker', i);
  }
  const prompt =
    engine === 'qwen' ? body.input?.text_prompt : body.content?.[0]?.type === 'text' ? body.content[0].text : null;
  if (typeof prompt !== 'string') return reject('prompt');
  const mismatch = checkSpeech(prompt, engine, rows, roles, slots);
  if (mismatch !== undefined) return reject('speech', mismatch);
  if (prompt !== frozen.textPrompt || prompt !== compiled.textPrompt) return reject('prompt');
  if (engine === 'ark') {
    if (body.content.length !== refs.length + 1) return reject('references');
    for (const [i, ref] of refs.entries()) {
      const audio = body.content[i + 1];
      if (
        audio?.type !== 'audio_url' ||
        audio.role !== 'reference_audio' ||
        audio.audio_url?.url !== 'speaker://' + ref.remote_id
      )
        return reject(
          'speaker_id',
          rows.findIndex((row) => row.slot === ref.slot)
        );
    }
  } else {
    const audio = body.input.references;
    if (!Array.isArray(audio) || audio.length !== refs.length || frozen.refs?.length !== refs.length)
      return reject('references');
    for (const [i, ref] of refs.entries()) {
      const url: unknown = audio[i]?.audio_data;
      const prefix = 'data:' + ref.mime + ';base64,';
      const saved = frozen.refs[i];
      if (
        saved?.slot !== ref.slot ||
        saved.voiceId !== ref.voice_id ||
        saved.refId !== ref.ref_id ||
        saved.assetId !== ref.asset_id ||
        saved.sha256 !== ref.sha256 ||
        saved.voiceVersion !== ref.version ||
        typeof url !== 'string' ||
        !url.startsWith(prefix) ||
        url.length !== prefix.length + Math.ceil(Number(ref.bytes) / 3) * 4 ||
        sha(Buffer.from(url.slice(prefix.length), 'base64')) !== ref.sha256
      )
        return reject(
          'reference_data',
          rows.findIndex((row) => row.slot === ref.slot)
        );
    }
  }
  logDiagnostic('production', 'mapping-verified', { durationMs: Date.now() - started, meta });
}
