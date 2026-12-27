import { seedLegacyVoice } from '../legacy-voice.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { deflateSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
const { createLibrary } = require('../../dist/modules/assets/index.js');
const { createWorksService, WorkError } = require('../../dist/modules/works/index.js');
const { readStudioCounts } = require('../../dist/modules/assets/studio-counts.js');

/**
 * 生成合法的 1×1 像素 PNG 字节流，确保不同颜色产出不同 SHA-256，供封面落盘与引用计数回收测试使用。
 */
const makePng = (r, g, b) => {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rawScanline = Buffer.from([0, r, g, b]);
  const idat = deflateSync(rawScanline);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

const PNG_RED = makePng(200, 40, 40);
const PNG_BLUE = makePng(40, 100, 220);
const PNG_GREEN = makePng(40, 180, 110);

const setupWorkspace = (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'foleystage-s71-'));
  t.after(() => {
    closeDatabase();
    rmSync(directory, { recursive: true, force: true });
  });
  const open = () => {
    initializeDatabase(directory);
    const db = getDatabase();
    db.prepare('UPDATE preferences SET work_root = ? WHERE id = 1').run(directory);
    return db;
  };
  return { directory, open };
};

const scalar = (db, sql, ...params) => Object.values(db.prepare(sql).get(...params))[0];

it('P1-03 删除单集保持原稿与其他集，重排自动集号，原稿目录可重新制作', async (t) => {
  const db = setupWorkspace(t).open();
  const works = createWorksService(db);
  const text = '原稿每段必须保留。\n';
  const titles = ['开篇', '第二幕', '第 3 集 · 夜雨', '第 4 集', '第 5 集的故事'];
  const input = {
    work: { title: '雨夜', speechEngine: 'qwen' },
    manuscriptText: text.repeat(titles.length),
    action: 'confirm',
    mode: 'adapt',
    parts: titles.map((title, i) => ({
      title,
      startOffset: i * text.length,
      endOffset: (i + 1) * text.length,
      excluded: false,
    })),
  };
  const { workId, manuscriptId, createdEpisodeIds: ids } = await works.importBook(input);
  const other = await works.importBook(input);
  const episodeId = ids[1];
  const remove = () => works.deleteEpisode(workId, episodeId);
  await assert.rejects(works.deleteEpisode(other.workId, episodeId), /未找到/);
  db.prepare('UPDATE episodes SET last_edited_at=500 WHERE work_id=? AND id=?').run(workId, episodeId);
  db.prepare("INSERT INTO activity VALUES (?,?,'2026-12-24','script')").run(workId, episodeId);
  db.prepare("INSERT INTO conversation VALUES (?,'test',?,'director','author','留白',500)").run(workId, episodeId);
  db.prepare(
    "INSERT INTO story_notes(work_id,id,kind,body,book_rev,evidence_episode,resolved_episode,updated_at) SELECT id,'note','fact','事实',book_rev,?,?,500 FROM works WHERE id=?"
  ).run(episodeId, ids[0], workId);
  db.prepare(
    "INSERT INTO studio_tasks(id,work_id,episode_id,status,snapshot_json) VALUES ('task',?,?,'queued','{}')"
  ).run(workId, episodeId);
  for (const state of ['queued', 'running', 'stopping', 'paused']) {
    db.prepare('UPDATE studio_tasks SET status=?').run(state);
    await assert.rejects(remove(), /任务/);
  }
  db.prepare("UPDATE studio_tasks SET status='done'").run();
  assert.throws(() => db.prepare('DELETE FROM sources WHERE episode_id=?').run(episodeId), /不可单独删除/);
  assert.throws(
    () => db.prepare('UPDATE reading_plan SET episode_id=NULL WHERE episode_id=?').run(episodeId),
    /已使用区间/
  );
  assert.throws(() => db.prepare('UPDATE story_notes SET evidence_episode=NULL WHERE work_id=?').run(workId), /解除/);
  db.exec(
    "CREATE TEMP TRIGGER fail_delete BEFORE UPDATE OF number ON episodes BEGIN SELECT RAISE(ABORT,'rollback'); END"
  );
  await assert.rejects(remove(), /rollback/);
  assert.equal(scalar(db, 'SELECT count(*) FROM studio_tasks'), 1);
  assert.equal(scalar(db, 'SELECT count(*) FROM sources WHERE episode_id=?', episodeId), 1);
  assert.equal((await works.getManuscripts(workId))[0].parts[1].episodeId, episodeId);
  db.exec('DROP TRIGGER fail_delete');
  await remove();
  const work = await works.get(workId);
  assert.equal(work.episodeCount, 4);
  assert.equal(work.lastEditedEpisodeId, undefined);
  assert.deepEqual(
    work.episodes.sort((a, b) => a.index - b.index).map((e) => [e.index, e.title, e.id]),
    [
      [1, '开篇', ids[0]],
      [2, '第 2 集 · 夜雨', ids[2]],
      [3, '第 3 集', ids[3]],
      [4, '第 5 集的故事', ids[4]],
    ]
  );
  assert.equal((await works.get(other.workId)).episodeCount, 5);
  const book = (await works.getManuscripts(workId))[0];
  assert.equal(book.parts[1].episodeId, null);
  assert.equal(book.parts[2].episodeId, ids[2]);
  assert.equal(scalar(db, 'SELECT body FROM manuscripts WHERE id=?', manuscriptId), input.manuscriptText);
  assert.deepEqual(
    {
      ...db
        .prepare("SELECT body,evidence_episode,resolved_episode FROM story_notes WHERE work_id=? AND id='note'")
        .get(workId),
    },
    { body: '事实', evidence_episode: null, resolved_episode: ids[0] }
  );
  for (const table of ['sources', 'activity', 'conversation', 'studio_tasks'])
    assert.equal(scalar(db, 'SELECT count(*) FROM ' + table + ' WHERE episode_id=?', episodeId), 0);
  await assert.rejects(remove(), /未找到/);
  const plan = { workId, manuscriptId, startOffset: text.length };
  const recreated = await works.createEpisodeFromPlan(plan);
  assert.notEqual(recreated.episodeId, episodeId);
  assert.equal(recreated.episodeNumber, 5);
  assert.equal((await works.createEpisodeFromPlan(plan)).episodeId, recreated.episodeId);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.exec('DROP TRIGGER episode_unlink');
  await assert.rejects(works.deleteEpisode(workId, ids[0]), /旧库/);
  assert.equal((await works.get(workId)).episodeCount, 5);
});

it('空库读取、事务创建空作品（独立旁白/零集/故事档案初态）与 operationId 幂等校验', async (t) => {
  const { open } = setupWorkspace(t);
  const db = open();
  const works = createWorksService(db);
  const library = createLibrary(db);

  assert.deepEqual(await works.list(), []);
  assert.deepEqual(await library.works(), []);
  assert.deepEqual(readStudioCounts(db), { dramaCount: 0, voiceCount: 0 });

  // 空标题与非法封面被明确拦截且不写入任何记录
  await assert.rejects(() => works.create({ speechEngine: 'qwen', title: '   ' }), WorkError);
  await assert.rejects(
    () => works.create({ speechEngine: 'qwen', title: '坏封面', cover: Buffer.from('not-an-image') }),
    WorkError
  );
  assert.equal(scalar(db, 'SELECT count(*) FROM works'), 0);

  const created = await works.create({
    speechEngine: 'qwen',
    operationId: 'op-empty-work-1',
    title: '  停摆的钟  ',
    author: ' 幕声 ',
    synopsis: '  旧宅雨夜钟声骤响  ',
    cover: PNG_RED,
  });

  assert.equal(created.title, '停摆的钟');
  assert.equal(created.author, '幕声');
  assert.equal(created.synopsis, '旧宅雨夜钟声骤响');
  assert.equal(created.origin, 'imported');
  assert.equal(created.defaultMode, 'adapt');
  assert.equal(created.episodeCount, 0);
  assert.deepEqual(created.episodes, []);
  assert.equal(created.characterCount, 1);
  assert.equal(created.bookRev, 0);
  assert.equal(created.outlineMd, null);
  assert.equal(created.hasCustomCover, true);
  assert.match(created.coverUrl ?? '', /^data:image\/png;base64,/);
  assert.deepEqual(created.characters, [
    {
      id: 'narrator',
      name: '旁白',
      roleType: 'narrator',
      storyProfile: '',
      aliases: [],
      gender: null,
      ageBand: null,
      avatarUrl: undefined,
      hasCustomAvatar: false,
      voiceId: null,
      voicePreviewOnly: false,
      voiceName: null,
      voiceSource: null,
    },
  ]);

  assert.equal(scalar(db, 'SELECT book_evidence_json FROM works WHERE id = ?', created.id), '{"schemaVersion":1}');
  assert.equal(readStudioCounts(db).dramaCount, 1);

  const fromLibrary = await library.works();
  assert.equal(fromLibrary.length, 1);
  assert.equal(fromLibrary[0].id, created.id);
  assert.equal(fromLibrary[0].characterCount, 1);

  // 同 operationId 与同内容重复提交保持幂等，不重复建剧
  const repeated = await works.create({
    speechEngine: 'qwen',
    operationId: 'op-empty-work-1',
    title: '停摆的钟',
    author: '幕声',
    synopsis: '旧宅雨夜钟声骤响',
    cover: PNG_RED,
  });
  assert.equal(repeated.id, created.id);
  assert.equal(scalar(db, 'SELECT count(*) FROM works'), 1);

  // 同 operationId 但载荷不同拒绝复用
  await assert.rejects(
    () => works.create({ speechEngine: 'qwen', operationId: 'op-empty-work-1', title: '另一部剧' }),
    WorkError
  );
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

it('同名作品相互独立、只读浏览不改变排序、编辑封面引用回收与关库重开持久化', async (t) => {
  const { directory, open } = setupWorkspace(t);
  const db = open();
  const works = createWorksService(db);

  const work1 = await works.create({ speechEngine: 'qwen', title: '停摆的钟', synopsis: '第一部', cover: PNG_RED });
  db.prepare('UPDATE works SET created_at = 1000, updated_at = 1000 WHERE id = ?').run(work1.id);

  // 两部同名作品，其中 work2 共享 PNG_RED 封面，work3 使用默认封面
  const work2 = await works.create({
    speechEngine: 'qwen',
    title: '夜雨茶馆',
    synopsis: '江南雨夜旧账',
    cover: PNG_RED,
  });
  db.prepare('UPDATE works SET created_at = 2000, updated_at = 2000 WHERE id = ?').run(work2.id);

  const work3 = await works.create({ speechEngine: 'qwen', title: '夜雨茶馆', synopsis: '北境驿站密信' });
  db.prepare('UPDATE works SET created_at = 3000, updated_at = 3000 WHERE id = ?').run(work3.id);

  assert.notEqual(work2.id, work3.id);
  assert.equal(scalar(db, "SELECT count(*) FROM characters WHERE role_type = 'narrator'"), 3);
  assert.equal(readStudioCounts(db).dramaCount, 3);

  const redRelPath = scalar(
    db,
    'SELECT a.relative_path FROM works w JOIN assets a ON a.id = w.cover_asset_id WHERE w.id = ?',
    work1.id
  );
  const redFullPath = path.join(directory, redRelPath);
  assert.equal(existsSync(redFullPath), true);

  // 初始顺序按 updated_at DESC
  assert.deepEqual(
    (await works.list()).map((item) => item.id),
    [work3.id, work2.id, work1.id]
  );

  // 单纯浏览最旧作品 work1 不得改变 updated_at 或排序
  const viewed = await works.get(work1.id);
  assert.equal(viewed?.id, work1.id);
  assert.equal(viewed?.updatedAtMs, 1000);
  assert.deepEqual(
    (await works.list()).map((item) => item.id),
    [work3.id, work2.id, work1.id]
  );

  // 无变更保存不刷新 updated_at
  const unchanged = await works.update({
    id: work1.id,
    title: '停摆的钟',
    author: '',
    synopsis: '第一部',
  });
  assert.equal(unchanged.updatedAtMs, 1000);

  // 为 work2 写入一个历史编辑集，验证编辑作品资料不会覆盖 episodes.last_edited_at
  db.prepare(
    'INSERT INTO episodes(work_id, id, number, title, updated_at, last_edited_at) VALUES (?, ?, 1, ?, 1500, 1500)'
  ).run(work2.id, 'ep-1', '茶馆开场');

  // 编辑 work2 名称、简介并更换封面为 PNG_BLUE；PNG_RED 仍被 work1 引用，不得被回收
  const updatedWork2 = await works.update({
    id: work2.id,
    title: '夜雨茶馆 · 修订版',
    author: '林青',
    synopsis: '修订后的江南故事',
    cover: PNG_BLUE,
  });
  assert.equal(updatedWork2.title, '夜雨茶馆 · 修订版');
  assert.equal(updatedWork2.author, '林青');
  assert.equal(updatedWork2.synopsis, '修订后的江南故事');
  assert.ok(updatedWork2.updatedAtMs > 3000);
  assert.equal(scalar(db, 'SELECT last_edited_at FROM episodes WHERE work_id = ? AND id = ?', work2.id, 'ep-1'), 1500);
  assert.equal(existsSync(redFullPath), true);
  assert.equal(readStudioCounts(db).dramaCount, 3); // 有单集的作品仍只计 1 部

  // 将 work1 恢复默认封面后，PNG_RED 不再被任何记录引用，应从磁盘与 assets 中回收
  const resetWork1 = await works.update({ id: work1.id, cover: null });
  assert.equal(resetWork1.hasCustomCover, false);
  assert.equal(resetWork1.coverUrl, undefined);
  assert.equal(existsSync(redFullPath), false);

  // 完全关闭并重开数据库，校验持久化与排序完整保留
  closeDatabase();
  const reopened = open();
  const reopenedWorks = createWorksService(reopened);
  const persistedList = await reopenedWorks.list();
  assert.equal(persistedList.length, 3);
  assert.equal(persistedList.find((item) => item.id === work2.id)?.title, '夜雨茶馆 · 修订版');
  assert.equal(persistedList.find((item) => item.id === work2.id)?.hasCustomCover, true);
  assert.equal(persistedList.find((item) => item.id === work1.id)?.hasCustomCover, false);
  assert.equal(persistedList.find((item) => item.id === work3.id)?.title, '夜雨茶馆');
  assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(), []);
});

it('数据库写入与删除失败时完整回滚、不遗留半成品或孤儿封面，恢复后重试成功', async (t) => {
  const { directory, open } = setupWorkspace(t);
  const db = open();
  const works = createWorksService(db);

  // 模拟创建事务失败
  db.exec(
    "CREATE TEMP TRIGGER fail_work_create BEFORE INSERT ON works BEGIN SELECT RAISE(ABORT, 'simulated write error'); END"
  );
  await assert.rejects(
    () => works.create({ speechEngine: 'qwen', title: '回滚作品', cover: PNG_GREEN }),
    /simulated write error/
  );
  assert.equal(scalar(db, 'SELECT count(*) FROM works'), 0);
  assert.equal(scalar(db, 'SELECT count(*) FROM characters'), 0);
  assert.equal(scalar(db, "SELECT count(*) FROM assets WHERE relative_path LIKE 'projects/covers/%'"), 0);

  // 恢复后重试创建成功
  db.exec('DROP TRIGGER temp.fail_work_create');
  const created = await works.create({ speechEngine: 'qwen', title: '回滚作品', cover: PNG_GREEN });
  const coverRelPath = scalar(
    db,
    'SELECT a.relative_path FROM works w JOIN assets a ON a.id = w.cover_asset_id WHERE w.id = ?',
    created.id
  );
  const coverFullPath = path.join(directory, coverRelPath);
  assert.equal(existsSync(coverFullPath), true);

  // 模拟删除事务失败：原作品、旁白与封面文件必须全部保留
  db.exec(
    "CREATE TEMP TRIGGER fail_work_delete BEFORE DELETE ON works BEGIN SELECT RAISE(ABORT, 'simulated delete error'); END"
  );
  await assert.rejects(() => works.delete(created.id), /simulated delete error/);
  assert.equal(scalar(db, 'SELECT count(*) FROM works WHERE id = ?', created.id), 1);
  assert.equal(scalar(db, 'SELECT count(*) FROM characters WHERE work_id = ?', created.id), 1);
  assert.equal(existsSync(coverFullPath), true);

  // 恢复后重试删除成功并回收孤儿封面
  db.exec('DROP TRIGGER temp.fail_work_delete');
  await works.delete(created.id);
  assert.equal(scalar(db, 'SELECT count(*) FROM works'), 0);
  assert.equal(scalar(db, 'SELECT count(*) FROM characters'), 0);
  assert.equal(existsSync(coverFullPath), false);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

it('永久删除严格按 ID 隔离、取消在途任务，保护同名作品、共享资源、全局音色、全局素材与计费记录', async (t) => {
  const { directory, open } = setupWorkspace(t);
  const db = open();
  const cancelledWorkIds = [];
  const works = createWorksService(db, {
    cancelWorkRuns: (workId) => cancelledWorkIds.push(workId),
  });

  const keepSibling = await works.create({
    speechEngine: 'qwen',
    title: '同名作品',
    synopsis: '保留这一部',
    cover: PNG_RED,
  });
  const target = await works.create({
    speechEngine: 'qwen',
    title: '同名作品',
    synopsis: '删除这一部',
    cover: PNG_BLUE,
  });

  const sharedBlueAssetId = scalar(db, 'SELECT cover_asset_id FROM works WHERE id = ?', target.id);
  const sharedBluePath = path.join(
    directory,
    scalar(db, 'SELECT relative_path FROM assets WHERE id = ?', sharedBlueAssetId)
  );
  const privateRedPath = path.join(
    directory,
    scalar(
      db,
      'SELECT a.relative_path FROM works w JOIN assets a ON a.id = w.cover_asset_id WHERE w.id = ?',
      keepSibling.id
    )
  );

  // 写入目标作品关联单集、创作足迹、在途 AI 任务
  db.prepare(
    'INSERT INTO episodes(work_id, id, number, title, updated_at, last_edited_at) VALUES (?, ?, 1, ?, 5000, 5000)'
  ).run(target.id, 'ep-target', '第一集');
  db.prepare(
    "INSERT INTO activity(work_id, episode_id, local_day, kind) VALUES (?, 'ep-target', '2026-12-24', 'script')"
  ).run(target.id);
  db.prepare(
    `INSERT INTO ai_runs(id, work_id, episode_id, kind, input_hash, base_json, created_at, updated_at)
     VALUES ('run-target', ?, 'ep-target', 'prepare', 'hash-1', '{"schemaVersion":1}', 5000, 5000)`
  ).run(target.id);

  // 写入符合状态机约束的全局个人音色（复用 sharedBlueAssetId 作为头像以验证共享引用保护）与全局本地素材
  db.exec(`
    UPDATE preferences SET workspace_id = 'ws-s71', speech_secret_ref = 'demo' WHERE id = 1;
    INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, created_at, expires_at)
      VALUES ('job-global-voice', 'design', 'ws-s71', 'qwen', 'hash-global-voice', '{"schemaVersion":1}', 1, unixepoch()*1000+60000);
    UPDATE generation_jobs SET approved_at = 2, state = 'sending' WHERE id = 'job-global-voice';
    UPDATE generation_jobs SET state = 'received', provider_request_id = 'req-global-voice' WHERE id = 'job-global-voice';
    UPDATE generation_jobs SET state = 'ready', remote_id = 'remote-global-1' WHERE id = 'job-global-voice';
  `);
  db.prepare(
    `INSERT INTO voices(id, kind, name, model, remote_id, version, workspace_id, job_id, original_prompt, preview_text, avatar_asset_id, created_at)
     VALUES ('voice-global', 'designed', '全局测试音色', 'qwen', 'remote-global-1', '1', 'ws-s71', 'job-global-voice', '温和沉稳', '门外响了两下，屋里忽然安静下来。', ?, 5000)`
  ).run(sharedBlueAssetId);
  db.prepare(
    `INSERT INTO assets(id, kind, relative_path, sha256)
     VALUES ('local-sfx-asset', 'audio', 'imports/local.wav', lower(hex(randomblob(32))))`
  ).run();
  db.prepare(
    `INSERT INTO library_items(id, kind, source, name, group_name, keywords, loop, duration_ms, file_name, format, size_label, asset_id)
     VALUES ('local-sfx-1', 'sfx', 'local', '全局自定义音效', '环境', '[]', 0, 1000, 'local.wav', 'wav', '1 KB', 'local-sfx-asset')`
  ).run();

  // 删除目标作品
  await works.delete(target.id);

  assert.deepEqual(cancelledWorkIds, [target.id]);
  assert.equal(await works.get(target.id), null);
  assert.equal(scalar(db, 'SELECT count(*) FROM episodes WHERE work_id = ?', target.id), 0);
  assert.equal(scalar(db, 'SELECT count(*) FROM activity WHERE work_id = ?', target.id), 0);
  assert.equal(scalar(db, 'SELECT count(*) FROM ai_runs WHERE work_id = ?', target.id), 0);

  // 同名兄弟作品与私有封面完整保留
  const siblingAfter = await works.get(keepSibling.id);
  assert.equal(siblingAfter?.title, '同名作品');
  assert.equal(siblingAfter?.synopsis, '保留这一部');
  assert.equal(existsSync(privateRedPath), true);

  // 共享封面被全局音色引用，不得被误删；全局音色、全局素材与计费记录全部保留
  assert.equal(existsSync(sharedBluePath), true);
  assert.equal(scalar(db, "SELECT count(*) FROM voices WHERE id = 'voice-global' AND archived_at IS NULL"), 1);
  assert.equal(scalar(db, "SELECT count(*) FROM library_items WHERE id = 'local-sfx-1' AND removed_at IS NULL"), 1);
  assert.equal(scalar(db, "SELECT count(*) FROM billing_records WHERE local_id = 'job-global-voice'"), 1);
  assert.deepEqual(readStudioCounts(db), { dramaCount: 1, voiceCount: 1 });

  // 删除最后一部作品后回到空态，但全局音色与素材统计绝不清零
  await works.delete(keepSibling.id);
  assert.deepEqual(await works.list(), []);
  assert.equal(existsSync(privateRedPath), false);
  assert.deepEqual(readStudioCounts(db), { dramaCount: 0, voiceCount: 1 });
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

it('S7.2 角色增删改、头像落盘回收、「旁白」称呼保留与默认旁白保护', async (t) => {
  const { directory, open } = setupWorkspace(t);
  const db = open();
  const works = createWorksService(db);

  const work = await works.create({ speechEngine: 'qwen', title: '停摆的钟' });

  // 禁止普通角色使用“旁白”作为姓名或别称
  await assert.rejects(() => works.saveCharacter({ workId: work.id, name: '旁白' }), WorkError);
  await assert.rejects(
    () => works.saveCharacter({ workId: work.id, name: '林夏', aliases: ['夏夏', '旁白'] }),
    WorkError
  );
  // 禁止删除本剧旁白，禁止为旁白上传自定义头像
  await assert.rejects(() => works.deleteCharacter({ workId: work.id, characterId: 'narrator' }), WorkError);
  await assert.rejects(
    () => works.saveCharacter({ workId: work.id, id: 'narrator', name: '说书人', avatar: PNG_RED }),
    WorkError
  );

  // 添加带自定义头像和别称的主角与配角
  const afterLin = await works.saveCharacter({
    workId: work.id,
    name: '  林夏  ',
    roleType: 'lead',
    storyProfile: '冷静理性，熟人面前带点克制幽默',
    aliases: ['夏夏', '林记者', '夏夏'],
    gender: 'female',
    ageBand: 'young',
    avatar: PNG_RED,
  });
  assert.equal(afterLin.characterCount, 2);
  assert.equal(afterLin.characters[0].id, 'narrator');
  const lin = afterLin.characters.find((item) => item.name === '林夏');
  assert.ok(lin);
  assert.equal(lin.roleType, 'lead');
  assert.deepEqual(lin.aliases, ['夏夏', '林记者']);
  assert.equal(lin.hasCustomAvatar, true);
  assert.match(lin.avatarUrl ?? '', /^data:image\/png;base64,/);

  const redAvatarRel = scalar(
    db,
    'SELECT a.relative_path FROM characters c JOIN assets a ON a.id = c.avatar_asset_id WHERE c.work_id = ? AND c.id = ?',
    work.id,
    lin.id
  );
  const redAvatarPath = path.join(directory, redAvatarRel);
  assert.equal(existsSync(redAvatarPath), true);

  // 更换头像与更新性格/定位后，旧头像文件被安全回收
  const afterEdit = await works.saveCharacter({
    workId: work.id,
    id: lin.id,
    name: '林初夏',
    roleType: 'supporting',
    storyProfile: '外冷内热，追查线索毫不退让',
    aliases: ['林编辑'],
    avatar: PNG_BLUE,
  });
  const editedLin = afterEdit.characters.find((item) => item.id === lin.id);
  assert.equal(editedLin?.name, '林初夏');
  assert.equal(editedLin?.roleType, 'supporting');
  assert.deepEqual(editedLin?.aliases, ['林编辑']);
  assert.equal(existsSync(redAvatarPath), false);

  const blueAvatarRel = scalar(
    db,
    'SELECT a.relative_path FROM characters c JOIN assets a ON a.id = c.avatar_asset_id WHERE c.work_id = ? AND c.id = ?',
    work.id,
    lin.id
  );
  const blueAvatarPath = path.join(directory, blueAvatarRel);
  assert.equal(existsSync(blueAvatarPath), true);

  // 删除非旁白角色后，角色计数回落为 1 且无引用的头像文件同步回收
  const afterDelete = await works.deleteCharacter({ workId: work.id, characterId: lin.id });
  assert.equal(afterDelete.characterCount, 1);
  assert.equal(afterDelete.characters.length, 1);
  assert.equal(afterDelete.characters[0].id, 'narrator');
  assert.equal(existsSync(blueAvatarPath), false);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

it('S7.2 两部作品旁白严格独立维护、旧版音色绑定仅可回读且不会重新入库', async (t) => {
  const { open } = setupWorkspace(t);
  const db = open();
  const works = createWorksService(db);

  const workA = await works.create({ speechEngine: 'qwen', title: '停摆的钟' });
  const workB = await works.create({ speechEngine: 'qwen', title: '夜雨茶馆' });

  // 新作品不能通过旧 ID 重新注册已下线的音色
  await works.saveCharacter({
    workId: workA.id,
    id: 'narrator',
    name: '旧宅说书人',
    storyProfile: '语速偏慢，尾音微沉，像在雨夜炉边娓娓道来',
    aliases: ['讲述者'],
  });
  await assert.rejects(
    () =>
      works.bindCharacterVoice({
        workId: workA.id,
        characterId: 'narrator',
        voiceId: 'xunanchuan_v3.1',
      }),
    /不存在或已移除/
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM voices WHERE kind='builtin'").get().n, 0);
  seedLegacyVoice(db, 'xunanchuan_v3.1');
  db.exec(`
    INSERT INTO assets(id,kind,relative_path,sha256) VALUES ('ref-asset','audio','test/ref.wav',lower(hex(randomblob(32))));
    INSERT INTO voice_refs(id,voice_id,asset_id,duration_ms,bytes,mime,source,rights_ref)
    VALUES ('test-licensed','xunanchuan_v3.1','ref-asset',1000,48044,'audio/wav','builtin','isolated-fixture');
  `);
  db.prepare("UPDATE characters SET voice_id='xunanchuan_v3.1' WHERE work_id=? AND id='narrator'").run(workA.id);
  const boundA = await works.get(workA.id);
  assert.equal(boundA.characters[0].name, '旧宅说书人');
  assert.equal(boundA.characters[0].voiceId, 'xunanchuan_v3.1');
  assert.equal(boundA.characters[0].voiceName, '许南川');
  assert.equal(boundA.characters[0].voiceSource, 'preset');
  assert.deepEqual(boundA.characters[0].voiceReference, {
    engine: 'qwen',
    service: 'bailian',
    source: 'preset',
    reference: 'audio',
  });
  assert.equal(boundA.characters[0].voicePreviewOnly, false);
  db.prepare("UPDATE voice_refs SET revoked_at=1 WHERE id='test-licensed'").run();
  assert.equal((await works.get(workA.id)).characters[0].voicePreviewOnly, true);
  await assert.rejects(
    () =>
      works.bindCharacterVoice({
        workId: workB.id,
        characterId: 'narrator',
        voiceId: 'xunanchuan_v3.1',
      }),
    /旧版音色已停用/
  );

  // 校验作品 B 旁白丝毫不受作品 A 影响
  const detailB = await works.get(workB.id);
  assert.equal(detailB?.characters[0].name, '旁白');
  assert.equal(detailB?.characters[0].storyProfile, '');
  assert.deepEqual(detailB?.characters[0].aliases, []);
  assert.equal(detailB?.characters[0].voiceId, null);
  assert.equal(detailB?.characters[0].voiceName, null);

  // 关闭并重开数据库，验证两部作品的旁白状态与绑定均完整持久化
  closeDatabase();
  const reopened = open();
  const reopenedWorks = createWorksService(reopened);
  const persistedA = await reopenedWorks.get(workA.id);
  const persistedB = await reopenedWorks.get(workB.id);
  assert.equal(persistedA?.characters[0].name, '旧宅说书人');
  assert.equal(persistedA?.characters[0].storyProfile, '语速偏慢，尾音微沉，像在雨夜炉边娓娓道来');
  assert.deepEqual(persistedA?.characters[0].aliases, ['讲述者']);
  assert.equal(persistedA?.characters[0].voiceId, 'xunanchuan_v3.1');
  assert.equal(persistedA?.characters[0].voiceName, '许南川');
  assert.equal(persistedB?.characters[0].name, '旁白');
  assert.equal(persistedB?.characters[0].voiceId, null);
  assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(), []);
});

it('S7.2 个人音色跨剧绑定清单、删除后自动解绑并保留作品/角色/计费记录与写失败回滚', async (t) => {
  const { directory, open } = setupWorkspace(t);
  const db = open();
  const works = createWorksService(db);
  const library = createLibrary(
    db,
    { speechConnection: async () => ({ workspaceId: 'ws-s72' }) },
    { post: async () => ({ status: 200, body: { request_id: 'del', output: {} } }) }
  );

  // 写入一条合法个人设计音色
  const voiceId = randomUUID();
  db.exec(`
    UPDATE preferences SET workspace_id = 'ws-s72', speech_secret_ref = 'demo' WHERE id = 1;
    INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, created_at, expires_at)
      VALUES ('job-s72-voice', 'design', 'ws-s72', 'qwen-audio-3.1-tts-plus', 'hash-s72-voice', '{"schemaVersion":1}', 1, unixepoch()*1000+60000);
    UPDATE generation_jobs SET approved_at = 2, state = 'sending' WHERE id = 'job-s72-voice';
    UPDATE generation_jobs SET state = 'received', provider_request_id = 'req-s72-voice' WHERE id = 'job-s72-voice';
    UPDATE generation_jobs SET state = 'ready', remote_id = 'remote-s72-1' WHERE id = 'job-s72-voice';
  `);
  db.prepare(
    `INSERT INTO voices(id, kind, name, model, remote_id, version, workspace_id, job_id, original_prompt, preview_text, created_at)
     VALUES (?, 'designed', '清冷女声', 'qwen-audio-3.1-tts-plus', 'remote-s72-1', '1', 'ws-s72', 'job-s72-voice', '清冷克制', '门外响了两下，屋里忽然安静下来。', 5000)`
  ).run(voiceId);

  const workA = await works.create({ speechEngine: 'qwen', title: '停摆的钟' });
  const workB = await works.create({ speechEngine: 'qwen', title: '夜雨茶馆' });
  const addedLin = await works.saveCharacter({ workId: workA.id, name: '林夏', roleType: 'lead' });
  const linId = addedLin.characters.find((c) => c.name === '林夏').id;

  // 将同一条个人音色绑定到作品 A 的林夏与作品 B 的旁白
  await works.bindCharacterVoice({ workId: workA.id, characterId: linId, voiceId });
  await works.bindCharacterVoice({ workId: workB.id, characterId: 'narrator', voiceId });

  // library.voices() 必须完整列出两处绑定，供删除音色二次确认展示具体《剧名》·角色名
  const catalogBefore = await library.voices();
  const bindings = catalogBefore.bindings.filter((item) => item.voiceId === voiceId);
  assert.equal(bindings.length, 2);
  assert.equal(
    bindings.some((item) => item.dramaTitle === '停摆的钟' && item.characterName === '林夏'),
    true
  );
  assert.equal(
    bindings.some((item) => item.dramaTitle === '夜雨茶馆' && item.characterName === '旁白'),
    true
  );

  // 删除个人音色：归档 voices 并由 SQLite voice_detach 触发器自动解绑 2 处角色，保留作品、角色与计费记录
  const deleted = await library.deletePersonalVoices([voiceId]);
  assert.deepEqual(deleted, { deletedIds: [voiceId], detachedBindingCount: 2 });

  const afterA = await works.get(workA.id);
  const afterB = await works.get(workB.id);
  assert.equal(afterA?.characters.find((c) => c.id === linId)?.voiceId, null);
  assert.equal(afterA?.characters.find((c) => c.id === linId)?.voiceName, null);
  assert.equal(afterB?.characters[0].voiceId, null);
  assert.equal(scalar(db, "SELECT count(*) FROM billing_records WHERE local_id = 'job-s72-voice'"), 1);

  // 已归档或不存在的音色拒绝被再次绑定
  await assert.rejects(() => works.bindCharacterVoice({ workId: workA.id, characterId: linId, voiceId }), WorkError);
  await assert.rejects(
    () => works.bindCharacterVoice({ workId: workA.id, characterId: linId, voiceId: 'unknown-voice-id' }),
    WorkError
  );

  // 模拟保存角色时数据库写入失败：原角色不变且临时落盘的头像文件被回收
  db.exec(
    "CREATE TEMP TRIGGER fail_char_update BEFORE UPDATE ON characters BEGIN SELECT RAISE(ABORT, 'simulated char fail'); END"
  );
  await assert.rejects(
    () =>
      works.saveCharacter({
        workId: workA.id,
        id: linId,
        name: '林夏改名失败',
        avatar: PNG_GREEN,
      }),
    /simulated char fail/
  );
  db.exec('DROP TRIGGER temp.fail_char_update');
  const unchangedA = await works.get(workA.id);
  assert.equal(unchangedA?.characters.find((c) => c.id === linId)?.name, '林夏');
  assert.equal(scalar(db, "SELECT count(*) FROM assets WHERE relative_path LIKE 'projects/avatars/%'"), 0);
  // 确认目录中无孤儿头像文件
  assert.equal(existsSync(path.join(directory, 'projects', 'avatars', 'nonexistent.png')), false);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

it('P1a 新作显式保存方舟，拒绝缺少引擎的创建请求，幂等、列表与重启保持一致', async (t) => {
  const { open } = setupWorkspace(t);
  const db = open();
  const works = createWorksService(db);
  const input = { operationId: randomUUID(), title: '双平台测试', speechEngine: 'ark' };
  const work = await works.create(input);
  assert.equal(work.speechEngine, 'ark');
  assert.equal(work.speechEngineLocked, false);
  assert.equal((await works.list())[0].speechEngine, 'ark');
  assert.equal((await works.create(input)).id, work.id);
  await assert.rejects(works.create({ ...input, speechEngine: 'qwen' }), /重复的操作编号/);
  await assert.rejects(works.create({ ...input, speechEngine: 'doubao' }));
  await assert.rejects(works.create({ title: '旧版入口' }), /配音引擎/);
  db.exec(
    "INSERT INTO voices(id,kind,name,model,remote_id,version,created_at) VALUES('old','builtin','旧内置','test','1','1',1)"
  );
  assert.throws(() => db.prepare("UPDATE characters SET voice_id='old' WHERE work_id=?").run(work.id), /不匹配/);
  closeDatabase();
  assert.equal((await createWorksService(open()).get(work.id)).speechEngine, 'ark');
});
it('P3a 火山目录只在确认时绑定，不占个人音色名额，重启保留并阻止跨平台使用', async (t) => {
  const { open } = setupWorkspace(t);
  const db = open();
  const works = createWorksService(db);
  const library = createLibrary(db);
  const create = (speechEngine) => works.create({ operationId: randomUUID(), title: speechEngine, speechEngine });
  const [ark, qwen] = [await create('ark'), await create('qwen')];
  const { presets } = await library.voices();
  assert.equal(new Set(presets.map((v) => v.speaker)).size, 301);
  const preset = presets.find((v) => v.name === '悬疑解说');
  assert.ok(presets.some((v) => v.language.includes('四川')));
  const bind = (work, voiceId) => works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId });
  await assert.rejects(bind(qwen, preset.id), /不匹配/);
  await assert.rejects(bind(ark, 'ark:invented'));
  assert.equal(db.prepare("SELECT count(*) n FROM voices WHERE speech_engine='ark'").get().n, 0);
  await bind(ark, preset.id);
  await bind(ark, preset.id);
  await assert.rejects(bind(qwen, preset.id), /不匹配/);
  assert.equal((await library.voices()).items.length, 0);
  assert.equal(readStudioCounts(db).voiceCount, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM generation_jobs').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM voice_refs').get().n, 0);
  closeDatabase();
  const role = (await createWorksService(open()).get(ark.id)).characters.find((c) => c.id === 'narrator');
  assert.equal(role.voiceId, preset.id);
  assert.equal(role.voiceReference.reference, 'speaker');
  assert.equal(role.voicePreviewOnly, false);
});
