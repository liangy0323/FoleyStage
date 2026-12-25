import { transaction } from '@/infrastructure/database';
import { sha, SpeechError, waveInfo } from '@/infrastructure/audio';
import { readAudio } from '@/infrastructure/storage';
import { isCleaningCandidate } from './cloud-delete';
import { manifestOf, receiptOf, requestHash, saveSchema, type SpeechLedger } from './jobs';

/** 只有明确保存才把候选写入全局库。更名、补风格、设分类都不会重新发声。 */
export const saveCandidate = async (ledger: SpeechLedger, raw: unknown): Promise<string> => {
  const { jobId, input, name, profile, effect } = saveSchema.parse(raw);
  const { db } = ledger;
  const job = ledger.row(jobId);
  const state = ledger.settings();
  if (state.workspace !== job.workspace_id) throw new SpeechError('请先切回创建时的百炼业务空间。');
  if (job.state !== 'ready' || !job.result_asset_id || manifestOf(job).requestHash !== requestHash(input))
    throw new SpeechError('候选与当前输入不一致，请先完成本次试听。');
  const sample = await readAudio(db, state.root, job.result_asset_id);
  const duration = Math.round(waveInfo(sample).seconds * 1000);
  const parent = job.parent_id ? ledger.row(job.parent_id) : job;
  const manifest = manifestOf(parent);
  const source = receiptOf(parent).sourceId;
  if (parent.kind !== input.kind || parent.state !== 'ready') throw new SpeechError('找不到原始生成结果。');
  if (input.kind === 'clone') {
    if (!source || !manifest.source || sha(await readAudio(db, state.root, source)) !== manifest.source.sha)
      throw new SpeechError('参考干声已失效。');
  }
  return transaction(db, () => {
    if (ledger.settings().signature !== state.signature) throw new SpeechError('设置已改变，请重新检查。');
    const now = Date.now();
    if (input.kind === 'sfx') {
      if (!effect) throw new SpeechError('请填写音效资料。');
      const old = db.prepare('SELECT id,removed_at FROM library_items WHERE job_id=?').get(jobId);
      if (old) {
        if (old.removed_at !== null) {
          db.prepare(
            "UPDATE library_items SET removed_at=NULL,added_at=?,name=?,group_name=?,keywords=?,loop=? WHERE id=? AND source='qwen'"
          ).run(now, name, effect.category, JSON.stringify(effect.keywords), Number(effect.loop), old.id);
        }
        return String(old.id);
      }
      db.prepare(
        `INSERT INTO library_items(id,kind,source,name,group_name,keywords,description,job_id,loop,duration_ms,file_name,format,size_label,asset_id,added_at)
   VALUES(?,'sfx','qwen',?,?,?,?,?,?,?,?, 'WAV',?,?,?)`
      ).run(
        jobId,
        name,
        effect.category,
        JSON.stringify(effect.keywords),
        input.prompt,
        jobId,
        Number(effect.loop),
        duration,
        jobId + '.wav',
        Math.ceil(sample.length / 1024) + ' KB',
        job.result_asset_id,
        now
      );
      return jobId;
    }
    if (!profile || !parent.remote_id) throw new SpeechError('请填写音色资料。');
    if (isCleaningCandidate(parent.id)) throw new SpeechError('该候选正在清理，无法保存。');
    if (db.prepare('SELECT 1 FROM job_cloud_deletions WHERE job_id=?').get(parent.id))
      throw new SpeechError('该云端候选音色已被清理，请重新生成或选择其他候选。');
    const old = db.prepare('SELECT id,archived_at FROM voices WHERE job_id=?').get(parent.id);
    if (old) {
      if (db.prepare('SELECT 1 FROM voice_cloud_deletions WHERE voice_id=?').get(old.id))
        throw new SpeechError('该音色已从云端删除，请重新设计。');
      if (old.archived_at !== null) {
        db.prepare(
          "UPDATE voices SET archived_at=NULL,name=?,gender=?,age_band=?,style=? WHERE id=? AND kind IN ('designed','cloned')"
        ).run(name, profile.gender, profile.age, profile.style, old.id);
      }
      return String(old.id);
    }
    const clone = input.kind === 'clone';
    db.prepare(
      `INSERT INTO voices(id,kind,name,workspace_id,model,remote_id,version,gender,age_band,style,sample_asset_id,
   created_at,original_prompt,preview_text,job_id,clone_source_id,clone_file_name,clone_duration_ms,clone_bytes,normalized,rights_ref)
   VALUES(?,?,?,?,?,?,'1',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      parent.id,
      clone ? 'cloned' : 'designed',
      name,
      parent.workspace_id,
      parent.model,
      parent.remote_id,
      profile.gender,
      profile.age,
      profile.style,
      job.result_asset_id,
      now,
      clone ? null : input.prompt,
      input.previewText,
      parent.id,
      source ?? null,
      clone ? input.fileName : null,
      manifest.source?.durationMs ?? null,
      clone ? input.audio.byteLength : null,
      clone ? Number(input.normalize) : null,
      clone ? 'generation_jobs/' + parent.id : null
    );
    if (duration >= 1 && duration <= 30_000 && sample.length >= 1 && sample.length <= 10 * 1024 * 1024) {
      db.prepare(
        `INSERT OR IGNORE INTO voice_refs(id, voice_id, asset_id, duration_ms, bytes, mime, source, rights_ref)
         VALUES (?, ?, ?, ?, ?, 'audio/wav', ?, ?)`
      ).run(
        'ref-' + parent.id,
        parent.id,
        job.result_asset_id,
        duration,
        sample.length,
        clone ? 'clone' : 'design',
        'generation_jobs/' + parent.id
      );
    }
    return parent.id;
  });
};
