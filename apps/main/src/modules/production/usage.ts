import type { DatabaseSync } from 'node:sqlite';
import { VOICE_RATES } from '@foleystage/shared';

/** 按接收回执时的公开费率折算。实际扣款只能由账单确认。 */
export function recordingUsage(engine: 'qwen' | 'ark', usage: Record<string, number>): string | null {
  if (!Object.keys(usage).length) return null;
  const { duration_ms, input_tokens, output_tokens } = usage;
  const rated =
    engine === 'ark'
      ? duration_ms > 0
        ? Math.round((duration_ms * VOICE_RATES.arkYuanPerMinute * 1_000_000) / 60000)
        : null
      : input_tokens >= 0 && output_tokens >= 0
        ? input_tokens * VOICE_RATES.nextInputYuanPerMillion + output_tokens * VOICE_RATES.nextOutputYuanPerMillion
        : null;
  return JSON.stringify({ ...usage, rated_micros: rated, rate_version: VOICE_RATES.version });
}

/** 只统计本次已生成的新录段。缺回执时不展示不完整的小计。 */
export function recordingCostNote(db: DatabaseSync, runId: string): string {
  const row = db
    .prepare(
      `SELECT count(*) AS n, count(json_extract(usage_json, '$.rated_micros')) AS rated,
    sum(json_extract(usage_json, '$.rated_micros')) AS micros
    FROM requests WHERE quote_id=(SELECT quote_id FROM production_runs WHERE id=?) AND state='ready'`
    )
    .get(runId);
  if (!row?.n) return '';
  if (row.n !== row.rated) return ' · 新录费用待核对';
  const micros = Number(row.micros);
  return ' · 新录按原价折算' + (micros > 0 && micros < 10000 ? '不足 ¥0.01' : ' ¥' + (micros / 1_000_000).toFixed(2));
}
