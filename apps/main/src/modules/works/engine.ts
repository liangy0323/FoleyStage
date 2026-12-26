import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { SpeechEngine } from '@foleystage/shared';
import { z } from 'zod';
import { transaction } from '@/infrastructure/database';
import { WorkError, workIdSchema } from './shared';

const engine = z.enum(['qwen', 'ark']);
const actionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('copy'), workId: workIdSchema, engine }),
  z.strictObject({
    action: z.literal('change'),
    workId: workIdSchema,
    from: engine,
    engine,
    bindings: z.array(z.strictObject({ characterId: z.string().min(1), voiceId: z.string().min(1) })),
  }),
]);

/** 只复制白名单中的创作资料。角色、剧集和句段 ID 在作品内唯一，副本保留它们的内部关联。 */
const copyWork = (db: DatabaseSync, source: string, selected: SpeechEngine): string => {
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    `INSERT INTO works(id,title,author,synopsis,default_mode,speech_engine,cover_asset_id,
    research_json,outline_md,book_rev,book_evidence_json,book_saved_at,created_at,updated_at)
    SELECT ?,substr(title,1,115)||' · 副本',author,synopsis,default_mode,?,cover_asset_id,
      research_json,outline_md,book_rev,book_evidence_json,book_saved_at,?,? FROM works WHERE id=?`
  ).run(id, selected, now, now, source);
  const copy = (table: string, columns: string, condition = '', projection = columns): void => {
    db.prepare(
      `INSERT INTO ${table}(work_id,${columns}) SELECT ?,${projection} FROM ${table} WHERE work_id=? ${condition}`
    ).run(id, source);
  };
  copy('manuscripts', 'id,kind,title,import_scope,file_name,body,pending_review,created_at');
  copy('book_history', 'rev,body_md,evidence_json,created_at');
  copy('book_drafts', 'base_rev,preview_md,evidence_json,updated_at');
  copy('episodes', 'id,number,title,mode,updated_at,archived_at,last_edited_at');
  copy('sources', 'episode_id,rev,manuscript_id,start_offset,end_offset,created_at');
  copy('reading_plan', 'manuscript_id,start_offset,end_offset,title,episode_id,excluded');
  copy(
    'story_notes',
    'id,kind,body,book_rev,manuscript_id,start_offset,end_offset,source_url,evidence_episode,resolved_episode,updated_at',
    'AND book_rev=(SELECT book_rev FROM works WHERE id=story_notes.work_id)'
  );
  const characterFields =
    'name,role_type,story_profile,gender,age_band,evidence,evidence_manuscript_id,evidence_start,evidence_end,avatar_asset_id';
  copy('characters', 'id,' + characterFields, "AND id<>'narrator'");
  db.prepare(
    `UPDATE characters SET (${characterFields})=(SELECT ${characterFields} FROM characters WHERE work_id=? AND id='narrator')
    WHERE work_id=? AND id='narrator'`
  ).run(source, id);
  copy('character_aliases', 'character_id,alias');
  copy('character_voice_advice', 'character_id,prompt,preview,used_outline');
  copy('acting_memory', 'character_id,rev,guidance,evidence,approved_at,related_character_id,revoked_at,revoke_reason');

  // 剧本按原有发布顺序入库，不能绕过原稿出处、台词连续和连录段覆盖校验。
  copy('scripts', 'episode_id,rev,source_rev,book_rev,mode,context_json,created_at', 'AND published_at IS NOT NULL');
  const content = (table: string, fields: string, projection = fields): void => {
    copy(
      table,
      'episode_id,script_rev,' + fields,
      'AND EXISTS(SELECT 1 FROM scripts s WHERE s.work_id=' +
        table +
        '.work_id AND s.episode_id=' +
        table +
        '.episode_id AND s.rev=' +
        table +
        '.script_rev AND s.published_at IS NOT NULL)',
      'episode_id,script_rev,' + projection
    );
  };
  content('scenes', 'id,listener,context,turning_point,direction');
  content(
    'lines',
    'id,position,character_id,body,public_name,expression,intent,unresolved_name,attribution_evidence,scene_id,direction,gap_after_ms,manual_fields'
  );
  content('line_sources', 'line_id,ordinal,relation,manuscript_id,start_offset,end_offset');
  content('line_listeners', 'line_id,character_id');
  const cue =
    'id,kind,label,start_line,end_line,anchor_kind,anchor_ratio,offset_ms,wait_before_line,play_mode,manual_fields,gain_db,fade_in_ms,fade_out_ms,';
  content('sound_cues', cue + 'decision', cue + "CASE WHEN decision='matched' THEN 'pending' ELSE decision END");
  content('line_triggers', 'line_id,ordinal,kind,target_line_id,target_cue_id,context');
  content('segments', 'id,first_line,last_line,reason,carry_in,scene_sound,locked_before,estimated_ms');
  db.prepare(
    `UPDATE scripts AS dest SET published_at=src.published_at FROM scripts AS src
    WHERE dest.work_id=? AND src.work_id=? AND dest.episode_id=src.episode_id AND dest.rev=src.rev`
  ).run(id, source);
  db.prepare(
    `UPDATE episodes AS dest SET script_rev=src.script_rev,studio_opened_at=src.studio_opened_at FROM episodes AS src
    WHERE dest.work_id=? AND src.work_id=? AND dest.id=src.id`
  ).run(id, source);
  copy('episode_drafts', 'episode_id,base_rev,body,updated_at');
  return id;
};

/** 改选前再次核对用户看到的绑定和在途状态，原子撤销尚未发送的旧方案。 */
export const configureWorkEngine = (db: DatabaseSync, raw: unknown): string => {
  const parsed = actionSchema.safeParse(raw);
  if (!parsed.success) throw new WorkError('请选择整部有声剧使用的配音引擎。');
  const input = parsed.data;
  const id = input.workId;
  return transaction(db, () => {
    const work = db.prepare('SELECT speech_engine,speech_engine_locked FROM works WHERE id=?').get(id);
    if (!work) throw new WorkError('作品已不存在，请刷新列表。');
    const busy = db
      .prepare(
        `SELECT 1 FROM production_runs WHERE work_id=? AND state IN ('running_sfx','verifying_scope','running_speech','mixing')
      UNION ALL SELECT 1 FROM ai_runs WHERE work_id=? AND kind='prepare' AND state='running'
      UNION ALL SELECT 1 FROM requests r JOIN quotes q ON q.id=r.quote_id WHERE q.work_id=? AND r.state IN ('sending','received','unknown')
      UNION ALL SELECT 1 FROM production_run_effects f JOIN production_runs p ON f.run_id=p.id
        LEFT JOIN generation_jobs g ON g.id=f.generation_job_id
        WHERE p.work_id=? AND coalesce(g.state,f.state) IN ('sending','received','unknown') LIMIT 1`
      )
      .get(id, id, id, id);
    if (busy) throw new WorkError('请先完成制作或处理待核账请求，再更换引擎或复制。');
    if (input.action === 'copy') return copyWork(db, id, input.engine);
    if (work.speech_engine_locked) throw new WorkError('配音引擎已锁定，请复制作品并重新选声。');
    if (input.from !== work.speech_engine || input.engine === input.from)
      throw new WorkError('当前引擎已变更，请刷新作品。');
    // 暂停的导演稿沿用原引擎声源上限，切换后不可再从该检查点续做。
    db.prepare(
      `UPDATE ai_runs SET state='cancelled',reason_code='REPLACED',updated_at=max(updated_at,?)
      WHERE work_id=? AND kind='prepare' AND state='paused'`
    ).run(Date.now(), id);
    const bound = db.prepare('SELECT id,voice_id FROM characters WHERE work_id=? AND voice_id IS NOT NULL').all(id);
    const confirmed = new Map(input.bindings.map((b) => [b.characterId, b.voiceId]));
    if (bound.length !== confirmed.size || bound.some((row) => confirmed.get(String(row.id)) !== row.voice_id))
      throw new WorkError('角色绑定已变更，请刷新后重新确认。');
    const now = Date.now();
    db.prepare(
      "UPDATE requests SET state='cancelled' WHERE state='planned' AND quote_id IN (SELECT id FROM quotes WHERE work_id=?)"
    ).run(id);
    db.prepare(
      `UPDATE generation_jobs SET state='cancelled' WHERE state='planned' AND id IN
      (SELECT f.generation_job_id FROM production_run_effects f JOIN production_runs p ON p.id=f.run_id
        WHERE p.work_id=? AND f.state='planned')`
    ).run(id);
    db.prepare(
      `UPDATE production_run_effects SET state='cancelled',updated_at=max(updated_at,?)
      WHERE state='planned' AND run_id IN (SELECT id FROM production_runs WHERE work_id=?)`
    ).run(now, id);
    db.prepare(
      `UPDATE production_runs SET state='cancelled',updated_at=max(updated_at,?),finished_at=max(created_at,?)
      WHERE work_id=? AND state IN ('planned','paused','stopped','scope_changed','failed')`
    ).run(now, now, id);
    db.prepare('UPDATE characters SET voice_id=NULL WHERE work_id=? AND voice_id IS NOT NULL').run(id);
    db.prepare('UPDATE works SET speech_engine=?,updated_at=? WHERE id=?').run(input.engine, now, id);
    return id;
  });
};
