import type { DatabaseSync } from 'node:sqlite';
import type { EpisodeStudioDetail, ProduceSegmentPlanItem, RecordingCast } from '@foleystage/shared';

/** 仅比较本人已批准的历史录制，未批准或取消的报价不作为基线。 */
export function recordingCast(
  db: DatabaseSync,
  detail: EpisodeStudioDetail,
  segments: ProduceSegmentPlanItem[]
): RecordingCast | undefined {
  if (!segments.length) return;
  const rows = db
    .prepare(
      `
    WITH history AS (
      SELECT l.line_id,l.character_id,f.voice_id,p.body,s.script_rev,
        row_number() OVER (PARTITION BY l.line_id ORDER BY s.approved_at DESC,l.rowid DESC) AS n,
        max(s.state='ready') OVER (PARTITION BY l.line_id) AS recorded
      FROM request_scope s JOIN request_lines l USING(request_id)
      JOIN request_refs f USING(request_id,slot)
      JOIN lines p ON (p.work_id,p.episode_id,p.script_rev,p.id)=(s.work_id,s.episode_id,s.script_rev,l.line_id)
      WHERE s.work_id=? AND s.episode_id=? AND s.approved_at IS NOT NULL
    ) SELECT * FROM history WHERE n=1
  `
    )
    .all(detail.work.id, detail.episode.id);
  const last = new Map(rows.map((r) => [String(r.line_id), r]));
  const lastRev = rows.reduce((rev, row) => Math.max(rev, Number(row.script_rev)), 0);
  const previousLines = lastRev
    ? new Set(
        db
          .prepare('SELECT id FROM lines WHERE work_id=? AND episode_id=? AND script_rev=?')
          .all(detail.work.id, detail.episode.id, lastRev)
          .map((row) => String(row.id))
      )
    : null;
  const cast = new Map<string, RecordingCast['members'][number]>();
  const roles = new Map(detail.work.characters.map((r) => [r.id, r]));
  let estimatedMs: number | null = 0;
  for (const { firstPosition, lastPosition, segmentNumber } of segments) {
    const duration = detail.segments[segmentNumber - 1].estimatedMs;
    estimatedMs = duration && estimatedMs !== null ? estimatedMs + duration : null;
    for (const line of detail.lines.slice(firstPosition - 1, lastPosition)) {
      const role = roles.get(line.characterId!)!;
      if (!cast.has(role.id))
        cast.set(role.id, {
          characterId: role.id,
          name: role.name,
          voiceId: role.voiceId!,
          voiceName: role.voiceName ?? '已选音色',
          lines: [],
        });
      const old = last.get(line.id);
      const change = !old
        ? previousLines && !previousLines.has(line.id)
          ? 'added'
          : null
        : old.character_id !== role.id
          ? 'reassigned'
          : old.voice_id !== role.voiceId
            ? 'voice'
            : old.body !== line.body
              ? 'text'
              : null;
      cast.get(role.id)!.lines.push({
        lineId: line.id,
        position: line.position,
        body: line.body,
        segmentNumber,
        firstPosition,
        lastPosition,
        recorded: !!old?.recorded,
        change,
      });
    }
  }
  const changed = (member: RecordingCast['members'][number]) => Number(member.lines.some((line) => line.change));
  return { estimatedMs, members: [...cast.values()].sort((a, b) => changed(b) - changed(a)) };
}
