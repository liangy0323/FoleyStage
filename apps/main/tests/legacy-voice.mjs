/** 模拟旧库已有音色。 */
export function seedLegacyVoice(db, id) {
  db.prepare(
    `INSERT INTO voices(id,kind,name,model,remote_id,version,created_at)
     VALUES (?,'builtin',?,'qwen-audio-3.1-tts-plus',?,'1',0) ON CONFLICT(id) DO NOTHING`
  ).run(id, id === 'xunanchuan_v3.1' ? '许南川' : '龙安灵心', id);
}
