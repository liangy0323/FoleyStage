import type { DatabaseSync } from 'node:sqlite';
import type { ConfirmProductionJobInput } from '@foleystage/shared';

// retryJobId 只标明核过账的原请求。新请求必须来自同一空间、模型和音效输入。
const sameRetry = `
  next.kind='sfx' AND next.workspace_id=j.workspace_id AND next.model=j.model
  AND json_extract(next.manifest_json,'$.retryJobId')=j.id
  AND json_extract(next.manifest_json,'$.requestHash')=coalesce(json_extract(j.manifest_json,'$.requestHash'),j.input_hash)`;

/**
 * 每集最多一行。报价可能引用其他剧集或独立生成的音效，仅关联实际由本单派发的生成请求。
 * SpeechLedger.claim 在发送时写入批准时间。后续明确批准的同一回执重试会保留旧账单原状。
 * $plan 仅在本次制作确认时提供，免费续传及明确确认的重试可处理自己对应的旧单。
 * 查列表、删除和任务结束时均不接受报价作为已核账的凭据。
 */
export const UNSETTLED_EPISODES_SQL = `
  SELECT episode_id FROM request_scope
   WHERE work_id=$work AND ($episode IS NULL OR episode_id=$episode) AND state IN ('sending','unknown','received')
  UNION
  SELECT r.episode_id FROM production_run_effects f
    JOIN production_runs r ON r.id=f.run_id
    LEFT JOIN generation_jobs j ON j.id=f.generation_job_id
   WHERE r.work_id=$work AND ($episode IS NULL OR r.episode_id=$episode)
     AND r.approved_at IS NOT NULL AND f.state IN ('sending','unknown','received')
     AND (f.generation_job_id IS NULL OR (
       j.kind='sfx' AND j.approved_at>=r.approved_at AND j.state IN ('sending','unknown','received')
       AND (j.state='sending' OR (
         NOT EXISTS(SELECT 1 FROM generation_jobs next
                     WHERE next.approved_at>=j.approved_at AND next.state NOT IN ('planned','cancelled')
                       AND ${sameRetry})
         AND ($plan IS NULL OR NOT EXISTS(
           SELECT 1 FROM production_runs p
             JOIN production_run_effects candidate ON candidate.run_id=p.id
             JOIN generation_jobs next ON next.id=candidate.generation_job_id
            WHERE p.id=$plan AND p.state='planned' AND p.work_id=r.work_id AND p.episode_id=r.episode_id
              AND ((j.state='received' AND candidate.state='received' AND next.id=j.id)
                OR ($cost=1 AND candidate.retry_job_id=j.id AND candidate.state='planned'
                    AND next.state='planned' AND ${sameRetry}))
         ))
       ))
     ))`;

export const receiptScope = (
  workId: string,
  episodeId: string | null = null,
  approval?: ConfirmProductionJobInput
): { $work: string; $episode: string | null; $plan: string | null; $cost: number } => ({
  $work: workId,
  $episode: episodeId,
  $plan: approval?.jobId ?? null,
  $cost: Number(!!approval?.approveCost),
});

export const hasUnsettledReceipts = (
  db: DatabaseSync,
  workId: string,
  episodeId: string | null = null,
  approval?: ConfirmProductionJobInput
): boolean => !!db.prepare(UNSETTLED_EPISODES_SQL + ' LIMIT 1').get(receiptScope(workId, episodeId, approval));
