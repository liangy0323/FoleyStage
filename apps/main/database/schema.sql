-- FoleyStage 作品空间建表脚本。仅在空库执行一次。应用每次打开连接都要启用外键。
-- 密钥由桌面安全存储管理。金额用微元，音频位置用毫秒，时间用 Unix 毫秒。
PRAGMA foreign_keys = ON;
PRAGMA recursive_triggers = ON;
BEGIN IMMEDIATE;
-- 应用标识与初始结构版本和业务表同事务写入，失败时一并回滚。
PRAGMA application_id = 0x464F4C59;
PRAGMA user_version = 6;

-- 文件由主进程导入受管目录。替换内容产生新资产。引用路径永远相对该目录。
CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('image','audio')),
  relative_path TEXT NOT NULL UNIQUE CHECK (length(trim(relative_path)) > 0),
  sha256 TEXT NOT NULL UNIQUE CHECK (length(sha256) = 64)
) STRICT;

CREATE TRIGGER asset_identity BEFORE UPDATE OF id,kind,sha256 ON assets
BEGIN SELECT RAISE(ABORT,'替换文件须新建资产'); END;

-- 核账只保留调用标识和金额。整剧删除后仍可按服务商回执核查，不留原稿、样音或临时 URL。
CREATE TABLE billing_records (
  scope TEXT NOT NULL CHECK(scope IN ('requests','generation_jobs')),
  local_id TEXT NOT NULL,
  provider_request_id TEXT,
  state TEXT NOT NULL CHECK(state IN ('sending','received','ready','failed','unknown')),
  actual_micros INTEGER CHECK(actual_micros>=0),
  PRIMARY KEY(scope,local_id)
) STRICT;

-- 全局付费操作允许先于建剧。复刻与试镜分开核账，试镜失败不重复创建声音。
CREATE TABLE generation_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('design','clone','audition','sfx')),
  parent_id TEXT REFERENCES generation_jobs(id),
  workspace_id TEXT NOT NULL CHECK(length(trim(workspace_id))>0),
  model TEXT NOT NULL,
  input_hash TEXT NOT NULL CHECK(length(input_hash)>0),
  manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json) AND json_extract(manifest_json,'$.schemaVersion') IS 1 AND length(manifest_json)<=1048576),
  approved_at INTEGER,
  consent_at INTEGER,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'planned' CHECK(state IN ('planned','sending','received','ready','failed','unknown','cancelled')),
  provider_request_id TEXT,
  receipt_json TEXT CHECK(receipt_json IS NULL OR (json_valid(receipt_json) AND json_type(receipt_json)='object')),
  result_asset_id TEXT REFERENCES assets(id),
  remote_id TEXT,
  estimated_micros INTEGER CHECK(estimated_micros>=0),
  actual_micros INTEGER CHECK(actual_micros>=0),
  CHECK (approved_at IS NULL OR approved_at<expires_at),
  CHECK (consent_at IS NULL OR approved_at IS NULL OR consent_at<=approved_at),
  CHECK (state<>'ready' OR (kind IN ('design','clone') AND length(trim(coalesce(remote_id,'')))>0)
    OR (kind IN ('audition','sfx') AND result_asset_id IS NOT NULL)),
  CHECK (parent_id IS NULL OR (kind='audition' AND parent_id<>id))
) STRICT;
CREATE UNIQUE INDEX jobs_in_flight ON generation_jobs(workspace_id,model,kind,input_hash)
  WHERE state IN ('sending','unknown','received');
CREATE TRIGGER job_start BEFORE INSERT ON generation_jobs
WHEN NEW.state<>'planned' OR (NEW.parent_id IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM generation_jobs WHERE id=NEW.parent_id AND kind IN ('design','clone')
    AND workspace_id=NEW.workspace_id AND state='ready'))
BEGIN SELECT RAISE(ABORT,'请核对任务和上游音色'); END;
CREATE TRIGGER job_unresolved BEFORE DELETE ON generation_jobs
WHEN OLD.state IN ('sending','unknown','received')
BEGIN SELECT RAISE(ABORT,'请先核实服务回执'); END;
CREATE TRIGGER job_frozen BEFORE UPDATE OF id,kind,parent_id,workspace_id,model,input_hash,
  manifest_json,expires_at,created_at,estimated_micros ON generation_jobs
BEGIN SELECT RAISE(ABORT,'输入变动须新建任务'); END;
CREATE TRIGGER job_approval BEFORE UPDATE OF approved_at,consent_at ON generation_jobs
WHEN OLD.state<>'planned' OR OLD.approved_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'不能覆盖原授权'); END;
CREATE TRIGGER job_result BEFORE UPDATE OF result_asset_id,remote_id ON generation_jobs
WHEN OLD.state='ready'
BEGIN SELECT RAISE(ABORT,'已完成任务不可替换结果'); END;
CREATE TRIGGER job_send BEFORE UPDATE OF state ON generation_jobs
WHEN NEW.state='sending' AND (NEW.approved_at IS NULL
  OR (NEW.expires_at<=unixepoch('subsec')*1000 AND NOT EXISTS (
    SELECT 1 FROM production_run_effects f JOIN production_runs r ON r.id=f.run_id
    WHERE NEW.kind='sfx' AND f.generation_job_id=NEW.id AND f.state='sending'
      AND r.state='running_sfx' AND r.approved_at=NEW.approved_at AND r.approved_at<r.expires_at
      AND r.workspace_id=NEW.workspace_id))
  OR (NEW.kind='clone' AND NEW.consent_at IS NULL)
  OR NOT EXISTS(SELECT 1 FROM preferences WHERE id=1 AND workspace_id=NEW.workspace_id))
BEGIN SELECT RAISE(ABORT,'请先确认费用和原声授权'); END;
CREATE TRIGGER job_transitions BEFORE UPDATE OF state ON generation_jobs WHEN NOT (
  (OLD.state='planned' AND NEW.state IN ('sending','cancelled')) OR
  (OLD.state='sending' AND NEW.state IN ('received','failed','unknown')) OR
  (OLD.state='unknown' AND NEW.state IN ('received','failed')) OR
  (OLD.state='received' AND NEW.state IN ('ready','failed'))
) BEGIN
  SELECT RAISE(ABORT,'无效的录制状态变更');
END;
CREATE TRIGGER generation_jobs_billing AFTER UPDATE OF state,actual_micros,provider_request_id ON generation_jobs
WHEN NEW.state IN ('sending','received','ready','unknown','failed') BEGIN
  INSERT INTO billing_records(scope,local_id,provider_request_id,state,actual_micros)
  VALUES ('generation_jobs',NEW.id,NEW.provider_request_id,NEW.state,NEW.actual_micros)
  ON CONFLICT(scope,local_id) DO UPDATE SET provider_request_id=excluded.provider_request_id,
    state=excluded.state, actual_micros=excluded.actual_micros;
END;

-- 素材目录与音频文件分开。首次初始化登记基础包原有文件，不伪造音频内容摘要。
CREATE TABLE library_items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('sfx','bgm')),
  source TEXT NOT NULL CHECK(source IN ('builtin','local','qwen')),
  name TEXT NOT NULL CHECK(length(trim(name)) > 0),
  group_name TEXT NOT NULL,
  keywords TEXT NOT NULL CHECK(json_valid(keywords) AND json_type(keywords)='array'),
  scene_hint TEXT,
  description TEXT,
  object_name TEXT,
  action_name TEXT,
  job_id TEXT UNIQUE REFERENCES generation_jobs(id),
  loop INTEGER NOT NULL CHECK(loop IN (0,1)),
  duration_ms INTEGER NOT NULL CHECK(duration_ms > 0),
  file_name TEXT NOT NULL,
  format TEXT NOT NULL,
  size_label TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  asset_id TEXT REFERENCES assets(id),
  added_at INTEGER NOT NULL DEFAULT 0,
  removed_at INTEGER,
  CHECK((source='qwen')=(job_id IS NOT NULL)),
  CHECK(source<>'qwen' OR kind='sfx'),
  CHECK(source='builtin' OR asset_id IS NOT NULL)
) STRICT;
CREATE INDEX library_page ON library_items(kind, added_at DESC, sort_order, id) WHERE removed_at IS NULL;
CREATE TRIGGER library_audio_insert BEFORE INSERT ON library_items
WHEN NEW.asset_id IS NOT NULL AND (SELECT kind FROM assets WHERE id=NEW.asset_id)<>'audio'
BEGIN SELECT RAISE(ABORT,'library item requires audio'); END;
CREATE TRIGGER library_audio_update BEFORE UPDATE OF asset_id ON library_items
WHEN NEW.asset_id IS NOT NULL AND (SELECT kind FROM assets WHERE id=NEW.asset_id)<>'audio'
BEGIN SELECT RAISE(ABORT,'library item requires audio'); END;

-- 基础包由主进程按 resources/assets/manifest.json 登记，保留已移出的记录。
CREATE TRIGGER library_job BEFORE INSERT ON library_items
WHEN NEW.source='qwen' AND NOT EXISTS (
  SELECT 1 FROM generation_jobs WHERE id=NEW.job_id AND state='ready'
    AND kind='sfx' AND result_asset_id=NEW.asset_id)
BEGIN SELECT RAISE(ABORT,'生成音效需匹配已完成任务'); END;
CREATE TRIGGER library_origin BEFORE UPDATE OF source,job_id,asset_id ON library_items
WHEN NEW.source<>OLD.source OR NEW.job_id IS NOT OLD.job_id OR OLD.source='qwen'
BEGIN SELECT RAISE(ABORT,'入库来源不可替换'); END;

-- 一条记录对应一个可辨识的声音版本。更换实际声音另建 ID，改展示名不换 ID。
CREATE TABLE voices (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('builtin','designed','cloned')),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  workspace_id TEXT,
  model TEXT NOT NULL,
  remote_id TEXT NOT NULL,
  version TEXT NOT NULL,
  gender TEXT,
  age_band TEXT,
  style TEXT,
  sample_asset_id TEXT REFERENCES assets(id),
  avatar_asset_id TEXT REFERENCES assets(id),
  created_at INTEGER NOT NULL,
  language TEXT,
  original_prompt TEXT,
  preview_text TEXT,
  job_id TEXT UNIQUE REFERENCES generation_jobs(id),
  clone_source_id TEXT REFERENCES assets(id),
  clone_file_name TEXT,
  clone_duration_ms INTEGER,
  clone_bytes INTEGER,
  normalized INTEGER CHECK(normalized IN (0,1)),
  rights_ref TEXT,
  archived_at INTEGER,
  CHECK (kind<>'designed' OR (length(trim(coalesce(original_prompt,''))) BETWEEN 1 AND 500
    AND length(trim(coalesce(preview_text,''))) BETWEEN 15 AND 200)),
  CHECK (kind<>'cloned' OR (clone_source_id IS NOT NULL AND length(trim(coalesce(clone_file_name,'')))>0
    AND coalesce(clone_duration_ms,0) BETWEEN 5000 AND 60000 AND coalesce(clone_bytes,0) BETWEEN 1 AND 10485760
    AND normalized IS NOT NULL AND length(trim(coalesce(rights_ref,'')))>0
    AND length(trim(coalesce(preview_text,''))) BETWEEN 1 AND 200)),
  CHECK ((kind = 'builtin' AND workspace_id IS NULL) OR
         (kind <> 'builtin' AND workspace_id IS NOT NULL AND length(trim(workspace_id)) > 0))
) STRICT;
CREATE UNIQUE INDEX voices_identity ON voices(coalesce(workspace_id,''),model,remote_id,version);


CREATE TRIGGER voice_job BEFORE INSERT ON voices
WHEN NEW.kind<>'builtin' AND NOT EXISTS (
  SELECT 1 FROM generation_jobs WHERE id=NEW.job_id AND state='ready' AND workspace_id=NEW.workspace_id
    AND remote_id=NEW.remote_id AND kind=CASE NEW.kind WHEN 'cloned' THEN 'clone' ELSE 'design' END)
BEGIN SELECT RAISE(ABORT,'音色与创建回执不符'); END;
CREATE TRIGGER voice_version BEFORE UPDATE OF id,kind,workspace_id,model,remote_id,version,job_id,
  original_prompt,preview_text,clone_source_id,clone_file_name,clone_duration_ms,clone_bytes,normalized,rights_ref ON voices
BEGIN SELECT RAISE(ABORT,'实际声音改变须新建版本'); END;

-- 可上传的参考干声与列表试听文件独立。撤销只阻止后续使用。
CREATE TABLE IF NOT EXISTS voice_cloud_deletions (voice_id TEXT PRIMARY KEY REFERENCES voices(id), request_id TEXT NOT NULL, deleted_at INTEGER NOT NULL) STRICT;

CREATE TABLE voice_refs (
  id TEXT PRIMARY KEY,
  voice_id TEXT NOT NULL REFERENCES voices(id),
  asset_id TEXT NOT NULL REFERENCES assets(id),
  duration_ms INTEGER NOT NULL CHECK(duration_ms BETWEEN 1 AND 30000),
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 10485760),
  mime TEXT NOT NULL CHECK(mime IN ('audio/wav','audio/mpeg','audio/ogg;codecs=opus')),
  source TEXT NOT NULL CHECK(source IN ('design','clone','builtin','derived')),
  rights_ref TEXT NOT NULL CHECK(length(trim(rights_ref))>0),
  revoked_at INTEGER,
  UNIQUE(id,voice_id,asset_id)
) STRICT;
CREATE INDEX voice_refs_active ON voice_refs(voice_id) WHERE revoked_at IS NULL;
CREATE TRIGGER ref_frozen BEFORE UPDATE OF id,voice_id,asset_id,duration_ms,bytes,mime,source,rights_ref ON voice_refs
BEGIN SELECT RAISE(ABORT,'变更参考干声须重新授权'); END;
CREATE TRIGGER ref_revoked BEFORE UPDATE OF revoked_at ON voice_refs WHEN OLD.revoked_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'撤销后须新建授权'); END;

CREATE TABLE works (
  id TEXT PRIMARY KEY,
  origin TEXT NOT NULL DEFAULT 'imported' CHECK(origin='imported'),
  default_mode TEXT NOT NULL DEFAULT 'adapt' CHECK(default_mode IN ('adapt','faithful','script')),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  author TEXT,
  cover_asset_id TEXT REFERENCES assets(id),
  synopsis TEXT,
  updated_at INTEGER NOT NULL,
  -- 已采用的查书摘要与来源只在确认后记录。outline_md 是当前 book.md。
  research_json TEXT CHECK(research_json IS NULL OR (json_valid(research_json) AND json_type(research_json)='object')),
  outline_md TEXT,
  book_rev INTEGER NOT NULL DEFAULT 0 CHECK(book_rev>=0),
  book_evidence_json TEXT NOT NULL DEFAULT '{"schemaVersion":1}' CHECK(json_valid(book_evidence_json) AND json_extract(book_evidence_json,'$.schemaVersion') IS 1 AND length(book_evidence_json)<=1048576),
  book_saved_at INTEGER,
  created_at INTEGER NOT NULL,
  CHECK((book_rev=0 AND outline_md IS NULL) OR (book_rev>0 AND outline_md IS NOT NULL))
) STRICT;

-- 当前故事只有一份。采纳时使用 WHERE id=? AND book_rev=? 条件写入。
CREATE TABLE book_history (
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  rev INTEGER NOT NULL CHECK(rev>=0),
  body_md TEXT,
  evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json) AND json_extract(evidence_json,'$.schemaVersion') IS 1 AND length(evidence_json)<=1048576),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(work_id,rev)
) STRICT;
CREATE TRIGGER book_history_fixed BEFORE UPDATE ON book_history
BEGIN SELECT RAISE(ABORT,'book_history 只能追加新版本'); END;
CREATE TRIGGER book_history_kept BEFORE DELETE ON book_history
WHEN EXISTS(SELECT 1 FROM works WHERE id=OLD.work_id)
BEGIN SELECT RAISE(ABORT,'book_history 不可单独删除'); END;
CREATE TABLE book_drafts (
  work_id TEXT PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
  base_rev INTEGER NOT NULL,
  preview_md TEXT NOT NULL,
  evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json) AND json_extract(evidence_json,'$.schemaVersion') IS 1 AND length(evidence_json)<=1048576),
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER draft_base_insert BEFORE INSERT ON book_drafts
WHEN NEW.base_rev<>(SELECT book_rev FROM works WHERE id=NEW.work_id)
BEGIN SELECT RAISE(ABORT,'故事档案基线已变更'); END;
CREATE TRIGGER draft_base_update BEFORE UPDATE ON book_drafts
WHEN NEW.base_rev<>(SELECT book_rev FROM works WHERE id=NEW.work_id)
BEGIN SELECT RAISE(ABORT,'故事档案基线已变更'); END;
CREATE TRIGGER book_advance BEFORE UPDATE OF outline_md,book_rev,book_evidence_json ON works
WHEN NEW.book_rev<>OLD.book_rev+1 OR NEW.id<>OLD.id
BEGIN SELECT RAISE(ABORT,'故事档案须递增一个版本'); END;
CREATE TRIGGER book_archive AFTER UPDATE OF book_rev ON works BEGIN
  INSERT INTO book_history(work_id,rev,body_md,evidence_json,created_at)
  VALUES(OLD.id,OLD.book_rev,OLD.outline_md,OLD.book_evidence_json,coalesce(OLD.book_saved_at,OLD.created_at));
  DELETE FROM book_drafts WHERE work_id=OLD.id;
END;

CREATE TABLE operation_results (
  operation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('create_work','create_episode','confirm_plan')),
  input_hash TEXT NOT NULL CHECK(length(input_hash)>0),
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  result_json TEXT NOT NULL CHECK(json_valid(result_json) AND json_extract(result_json,'$.schemaVersion') IS 1 AND length(result_json)<=1048576)
) STRICT;
CREATE TRIGGER operation_results_fixed BEFORE UPDATE ON operation_results
BEGIN SELECT RAISE(ABORT,'operation_results 只能追加新版本'); END;
CREATE TRIGGER operation_results_kept BEFORE DELETE ON operation_results
WHEN EXISTS(SELECT 1 FROM works WHERE id=OLD.work_id)
BEGIN SELECT RAISE(ABORT,'operation_results 不可单独删除'); END;

-- 局部 ID 只在所属作品内有效。同名人物可共存，消歧按 ID。
CREATE TABLE characters (
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  role_type TEXT NOT NULL CHECK (role_type IN ('narrator','lead','supporting','unspecified')),
  story_profile TEXT, -- 人物性格或本剧旁白风格
  gender TEXT,
  age_band TEXT,
  evidence TEXT, -- 提取依据的短引文，可为空
  evidence_manuscript_id TEXT,
  evidence_start INTEGER,
  evidence_end INTEGER,
  avatar_asset_id TEXT REFERENCES assets(id),
  voice_id TEXT REFERENCES voices(id) ON DELETE RESTRICT,
  PRIMARY KEY (work_id,id),
  FOREIGN KEY(work_id,evidence_manuscript_id) REFERENCES manuscripts(work_id,id),
  CHECK ((evidence_manuscript_id IS NULL AND evidence_start IS NULL AND evidence_end IS NULL)
    OR (evidence_manuscript_id IS NOT NULL AND evidence_start IS NOT NULL AND evidence_end IS NOT NULL
        AND evidence_start>=0 AND evidence_end>evidence_start)),
  CHECK (id='narrator' OR trim(name)<>'旁白'),
  CHECK ((id = 'narrator') = (role_type = 'narrator'))
) STRICT;
CREATE INDEX characters_voice ON characters(voice_id) WHERE voice_id IS NOT NULL;
CREATE TRIGGER works_add_narrator AFTER INSERT ON works BEGIN
  INSERT INTO characters(work_id,id,name,role_type) VALUES (NEW.id,'narrator','旁白','narrator');
END;
CREATE TRIGGER keep_narrator BEFORE DELETE ON characters
WHEN OLD.id = 'narrator' AND EXISTS (SELECT 1 FROM works WHERE id = OLD.work_id) BEGIN
  SELECT RAISE(ABORT,'请保留作品旁白');
END;
CREATE TRIGGER character_identity BEFORE UPDATE OF work_id,id ON characters
WHEN OLD.id <> NEW.id OR OLD.work_id <> NEW.work_id BEGIN
  SELECT RAISE(ABORT,'角色不可跨作品移动或更换身份');
END;

-- 同一个别名可能指向多人。查到多个候选时须由作者消歧。
CREATE TABLE IF NOT EXISTS character_voice_advice (
  work_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  preview TEXT NOT NULL,
  used_outline INTEGER NOT NULL CHECK(used_outline IN (0,1)),
  PRIMARY KEY(work_id,character_id),
  FOREIGN KEY(work_id,character_id) REFERENCES characters(work_id,id) ON DELETE CASCADE
) STRICT;

CREATE TABLE character_aliases (
  work_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  alias TEXT NOT NULL CHECK(length(trim(alias))>0 AND (character_id='narrator' OR trim(alias)<>'旁白')),
  PRIMARY KEY(work_id,character_id,alias),
  FOREIGN KEY(work_id,character_id) REFERENCES characters(work_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX alias_lookup ON character_aliases(work_id,alias);
CREATE TABLE acting_memory (
  work_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK(rev>0),
  guidance TEXT NOT NULL,
  evidence TEXT NOT NULL,
  approved_at INTEGER NOT NULL,
  related_character_id TEXT,
  revoked_at INTEGER CHECK(revoked_at>=approved_at),
  revoke_reason TEXT,
  FOREIGN KEY(work_id,related_character_id) REFERENCES characters(work_id,id),
  PRIMARY KEY(work_id,character_id,rev),
  FOREIGN KEY(work_id,character_id) REFERENCES characters(work_id,id) ON DELETE CASCADE
) STRICT;


CREATE TRIGGER memory_fixed BEFORE UPDATE OF work_id,character_id,rev,guidance,evidence,approved_at,related_character_id ON acting_memory
BEGIN SELECT RAISE(ABORT,'修订长期演法请保留旧版'); END;
CREATE TRIGGER memory_revoked BEFORE UPDATE ON acting_memory WHEN OLD.revoked_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'已撤销的演法不可修改'); END;
CREATE TRIGGER memory_kept BEFORE DELETE ON acting_memory WHEN EXISTS(SELECT 1 FROM works WHERE id=OLD.work_id)
BEGIN SELECT RAISE(ABORT,'请记录撤销而非删除'); END;
CREATE TRIGGER voice_detach AFTER UPDATE OF archived_at ON voices WHEN NEW.archived_at IS NOT NULL BEGIN
  UPDATE characters SET voice_id=NULL WHERE voice_id=NEW.id;
END;
CREATE TRIGGER active_voice_insert BEFORE INSERT ON characters
WHEN (SELECT archived_at FROM voices WHERE id=NEW.voice_id) IS NOT NULL
BEGIN SELECT RAISE(ABORT,'不可选用已移除音色'); END;
CREATE TRIGGER active_voice_update BEFORE UPDATE OF voice_id ON characters
WHEN (SELECT archived_at FROM voices WHERE id=NEW.voice_id) IS NOT NULL
BEGIN SELECT RAISE(ABORT,'不可选用已移除音色'); END;
-- 一份原稿可以横跨多集。坐标为原字符串的 UTF-16 区间 [start,end)。
CREATE TABLE manuscripts (
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('prose','script','mixed')),
  title TEXT NOT NULL,
  import_scope TEXT NOT NULL CHECK(import_scope IN ('book','episode')),
  file_name TEXT,
  body TEXT NOT NULL CHECK(length(trim(body))>0),
  pending_review INTEGER NOT NULL DEFAULT 0 CHECK(pending_review IN (0,1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(work_id,id)
) STRICT;
CREATE TRIGGER manuscript_fixed BEFORE UPDATE OF work_id,id,kind,title,file_name,import_scope,body,created_at ON manuscripts BEGIN
  SELECT RAISE(ABORT,'校订请新建原稿版本');
END;
CREATE TRIGGER manuscript_kept BEFORE DELETE ON manuscripts
WHEN EXISTS (SELECT 1 FROM works WHERE id=OLD.work_id) BEGIN
  SELECT RAISE(ABORT,'作品内的原稿不可单独删除');
END;

-- 单集就是制作单元。两个可空指针分别指向生效剧本和最近选定的混音版本。
-- 新剧本可以先于新录音生效，旧混音保留供回听。导出需另行校验。
CREATE TABLE episodes (
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  number INTEGER NOT NULL CHECK (number > 0),
  title TEXT NOT NULL,
  mode TEXT CHECK(mode IN ('adapt','faithful','script')),
  script_rev INTEGER,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER,
  last_edited_at INTEGER, -- 实际编辑单集时写入，批量预建集保持空值
  studio_opened_at INTEGER,
  mix_rev INTEGER,
  PRIMARY KEY (work_id,id),
  UNIQUE (work_id,number),
  CHECK (studio_opened_at IS NULL OR script_rev IS NOT NULL),
  CHECK (mix_rev IS NULL OR studio_opened_at IS NOT NULL),
  FOREIGN KEY (work_id,id,script_rev) REFERENCES scripts(work_id,episode_id,rev),
  FOREIGN KEY (work_id,id,mix_rev) REFERENCES mixes(work_id,episode_id,rev)
) STRICT;

CREATE TRIGGER episode_mode AFTER INSERT ON episodes WHEN NEW.mode IS NULL BEGIN
  UPDATE episodes SET mode=(SELECT default_mode FROM works WHERE id=NEW.work_id)
  WHERE work_id=NEW.work_id AND id=NEW.id;
END;
CREATE TRIGGER episode_mode_required BEFORE UPDATE OF mode ON episodes WHEN NEW.mode IS NULL
BEGIN SELECT RAISE(ABORT,'单集须指定制作方式'); END;

CREATE TABLE reading_plan (
  work_id TEXT NOT NULL,
  manuscript_id TEXT NOT NULL,
  start_offset INTEGER NOT NULL CHECK(start_offset>=0),
  end_offset INTEGER NOT NULL CHECK(end_offset>start_offset),
  title TEXT NOT NULL,
  episode_id TEXT,
  excluded INTEGER NOT NULL DEFAULT 0 CHECK(excluded IN (0,1)),
  CHECK(episode_id IS NULL OR excluded=0),
  PRIMARY KEY(work_id,manuscript_id,start_offset),
  FOREIGN KEY(work_id,manuscript_id) REFERENCES manuscripts(work_id,id) ON DELETE CASCADE,
  FOREIGN KEY(work_id,episode_id) REFERENCES episodes(work_id,id)
) STRICT;
CREATE UNIQUE INDEX one_plan_per_episode ON reading_plan(work_id,episode_id) WHERE episode_id IS NOT NULL;
CREATE TRIGGER plan_book BEFORE INSERT ON reading_plan
WHEN (SELECT import_scope FROM manuscripts WHERE work_id=NEW.work_id AND id=NEW.manuscript_id)<>'book'
BEGIN SELECT RAISE(ABORT,'仅整本导入可建立分集目录'); END;
CREATE TRIGGER plan_disjoint BEFORE INSERT ON reading_plan WHEN EXISTS (
  SELECT 1 FROM reading_plan p WHERE p.work_id=NEW.work_id AND p.manuscript_id=NEW.manuscript_id
    AND NEW.start_offset<p.end_offset AND p.start_offset<NEW.end_offset
) BEGIN SELECT RAISE(ABORT,'原稿范围重叠'); END;
CREATE TRIGGER plan_fixed BEFORE UPDATE ON reading_plan
WHEN (OLD.episode_id IS NOT NULL AND (NEW.episode_id IS NOT NULL OR OLD.title<>NEW.title OR OLD.excluded<>NEW.excluded
  OR EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)))
  OR OLD.work_id<>NEW.work_id OR OLD.manuscript_id<>NEW.manuscript_id
  OR OLD.start_offset<>NEW.start_offset OR OLD.end_offset<>NEW.end_offset
BEGIN SELECT RAISE(ABORT,'已使用区间不可移动，调整未使用边界请在事务内重新插入'); END;
CREATE TRIGGER plan_used BEFORE DELETE ON reading_plan WHEN OLD.episode_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM works WHERE id=OLD.work_id)
BEGIN SELECT RAISE(ABORT,'保留已使用的分集范围'); END;

-- 定稿所依据的原文与演播台词职责不同。草稿暂存不改变已发布的来源版本。
CREATE TABLE sources (
  work_id TEXT NOT NULL,
  episode_id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev > 0),
  manuscript_id TEXT NOT NULL,
  start_offset INTEGER NOT NULL CHECK(start_offset>=0),
  end_offset INTEGER NOT NULL CHECK(end_offset>start_offset),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (work_id,episode_id,rev),
  FOREIGN KEY(work_id,manuscript_id) REFERENCES manuscripts(work_id,id),
  FOREIGN KEY (work_id,episode_id) REFERENCES episodes(work_id,id) ON DELETE CASCADE
) STRICT;

CREATE TABLE episode_drafts (
  work_id TEXT NOT NULL,
  episode_id TEXT NOT NULL,
  base_rev INTEGER,
  body TEXT NOT NULL,
  pending_json TEXT CHECK(json_valid(pending_json)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(work_id,episode_id),
  FOREIGN KEY(work_id,episode_id) REFERENCES episodes(work_id,id) ON DELETE CASCADE,
  FOREIGN KEY(work_id,episode_id,base_rev) REFERENCES scripts(work_id,episode_id,rev)
) STRICT;

CREATE TRIGGER sources_fixed BEFORE UPDATE ON sources
BEGIN SELECT RAISE(ABORT,'sources 只能追加新版本'); END;
CREATE TRIGGER sources_kept BEFORE DELETE ON sources
WHEN EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)
BEGIN SELECT RAISE(ABORT,'sources 不可单独删除'); END;

-- 仅存已确认的版本。修订沿用原文引用，不复制上游角色或选声。
CREATE TABLE scripts (
  work_id TEXT NOT NULL,
  episode_id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev > 0),
  source_rev INTEGER NOT NULL,
  book_rev INTEGER NOT NULL CHECK(book_rev>=0),
  mode TEXT NOT NULL CHECK(mode IN ('script','faithful','adapt')),
  context_json TEXT NOT NULL CHECK(json_valid(context_json) AND json_extract(context_json,'$.schemaVersion') IS 1 AND length(context_json)<=4194304),
  published_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (work_id,episode_id,rev),
  FOREIGN KEY (work_id,episode_id,source_rev) REFERENCES sources(work_id,episode_id,rev) ON DELETE CASCADE
) STRICT;

-- 校对只对本版逐句生效，不为确认动作创建新剧本或使已有录音失效。
CREATE TABLE IF NOT EXISTS episode_speaker_reviews (
  work_id TEXT NOT NULL,
  episode_id TEXT NOT NULL,
  script_rev INTEGER NOT NULL,
  confirmed INTEGER NOT NULL CHECK(confirmed IN (0,1)),
  flagged_count INTEGER NOT NULL CHECK(flagged_count>=0),
  lines_json TEXT NOT NULL CHECK(json_valid(lines_json) AND json_type(lines_json)='array'),
  PRIMARY KEY(work_id,episode_id,script_rev),
  FOREIGN KEY(work_id,episode_id,script_rev) REFERENCES scripts(work_id,episode_id,rev) ON DELETE CASCADE
) STRICT;

-- 行 ID 在同集重排、文字微调时稳定，序号只负责展示。未确认的说话人留空。
CREATE TABLE lines (
  work_id TEXT NOT NULL,
  episode_id TEXT NOT NULL,
  script_rev INTEGER NOT NULL,
  id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position > 0),
  character_id TEXT,
  body TEXT NOT NULL CHECK (length(trim(body)) > 0),
  public_name TEXT,
  expression TEXT,
  intent TEXT,
  unresolved_name TEXT,
  attribution_evidence TEXT,
  scene_id TEXT NOT NULL,
  direction TEXT,
  gap_after_ms INTEGER CHECK (gap_after_ms >= 0),
  manual_fields TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(manual_fields) AND json_type(manual_fields)='array'),
  PRIMARY KEY (work_id,episode_id,script_rev,id),
  UNIQUE (work_id,episode_id,script_rev,position),
  FOREIGN KEY (work_id,episode_id,script_rev) REFERENCES scripts(work_id,episode_id,rev) ON DELETE CASCADE,
  FOREIGN KEY (work_id,character_id) REFERENCES characters(work_id,id),
  FOREIGN KEY(work_id,episode_id,script_rev,scene_id) REFERENCES scenes(work_id,episode_id,script_rev,id)
) STRICT;
CREATE INDEX lines_character ON lines(work_id,character_id,episode_id);

-- 一个场景可对应多个录制请求。演法文本不受固定标签约束。
CREATE TABLE scenes (
  work_id TEXT NOT NULL,
  episode_id TEXT NOT NULL,
  script_rev INTEGER NOT NULL,
  id TEXT NOT NULL,
  listener TEXT,
  context TEXT,
  turning_point TEXT,
  direction TEXT NOT NULL,
  PRIMARY KEY(work_id,episode_id,script_rev,id),
  FOREIGN KEY(work_id,episode_id,script_rev) REFERENCES scripts(work_id,episode_id,rev) ON DELETE CASCADE
) STRICT;

-- 负偏移可用于提前入声。区间两端必须来自同一版。缺素材保留意图，不能凭空播放。
CREATE TABLE sound_cues (
  work_id TEXT NOT NULL,
  episode_id TEXT NOT NULL,
  script_rev INTEGER NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('sfx','ambience','bgm')),
  label TEXT NOT NULL CHECK (length(trim(label)) > 0),
  asset_id TEXT REFERENCES assets(id),
  start_line TEXT NOT NULL,
  end_line TEXT,
  anchor_kind TEXT NOT NULL DEFAULT 'start' CHECK(anchor_kind IN ('start','middle','end')),
  anchor_ratio REAL CHECK(anchor_ratio BETWEEN 0 AND 1),
  offset_ms INTEGER NOT NULL DEFAULT 0,
  wait_before_line TEXT,
  play_mode TEXT NOT NULL DEFAULT 'once' CHECK(play_mode IN ('once','loop')),
  trim_in_ms INTEGER NOT NULL DEFAULT 0 CHECK(trim_in_ms>=0),
  trim_out_ms INTEGER CHECK(trim_out_ms>trim_in_ms),
  decision TEXT NOT NULL DEFAULT 'pending' CHECK(decision IN ('pending','matched','skipped')),
  manual_fields TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(manual_fields) AND json_type(manual_fields)='array'),
  gain_db REAL NOT NULL DEFAULT 0,
  fade_in_ms INTEGER NOT NULL DEFAULT 0 CHECK (fade_in_ms >= 0),
  fade_out_ms INTEGER NOT NULL DEFAULT 0 CHECK (fade_out_ms >= 0),
  PRIMARY KEY (work_id,episode_id,script_rev,id),
  CHECK (kind = 'sfx' OR end_line IS NOT NULL),
  CHECK (play_mode='once' OR end_line IS NOT NULL),
  CHECK (anchor_kind='middle' OR anchor_ratio IS NULL),
  CHECK (wait_before_line IS NULL OR kind='sfx'),
  CHECK ((decision='matched')=(asset_id IS NOT NULL)),
  FOREIGN KEY(work_id,episode_id,script_rev,wait_before_line) REFERENCES lines(work_id,episode_id,script_rev,id),
  FOREIGN KEY (work_id,episode_id,script_rev,start_line) REFERENCES lines(work_id,episode_id,script_rev,id) ON DELETE CASCADE,
  FOREIGN KEY (work_id,episode_id,script_rev,end_line) REFERENCES lines(work_id,episode_id,script_rev,id)
) STRICT;
CREATE TRIGGER ordered_cues BEFORE INSERT ON sound_cues
WHEN NEW.end_line IS NOT NULL AND EXISTS (
  SELECT 1 FROM lines a JOIN lines b USING(work_id,episode_id,script_rev)
  WHERE a.work_id=NEW.work_id AND a.episode_id=NEW.episode_id AND a.script_rev=NEW.script_rev
    AND a.id=NEW.start_line AND b.id=NEW.end_line AND a.position>b.position
) BEGIN
  SELECT RAISE(ABORT,'声音结束位置早于开始位置');
END;


CREATE TABLE line_sources (
  work_id TEXT NOT NULL, episode_id TEXT NOT NULL, script_rev INTEGER NOT NULL,
  line_id TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal>0),
  relation TEXT NOT NULL CHECK(relation IN ('quote','adapt','inferred','added')),
  manuscript_id TEXT, start_offset INTEGER, end_offset INTEGER,
  PRIMARY KEY(work_id,episode_id,script_rev,line_id,ordinal),
  CHECK ((relation IN ('added','inferred') AND manuscript_id IS NULL AND start_offset IS NULL AND end_offset IS NULL)
    OR (relation<>'added' AND manuscript_id IS NOT NULL AND start_offset IS NOT NULL AND end_offset IS NOT NULL
      AND start_offset>=0 AND end_offset>start_offset)),
  FOREIGN KEY(work_id,episode_id,script_rev,line_id) REFERENCES lines(work_id,episode_id,script_rev,id) ON DELETE CASCADE,
  FOREIGN KEY(work_id,manuscript_id) REFERENCES manuscripts(work_id,id)
) STRICT;
CREATE TRIGGER source_in_episode BEFORE INSERT ON line_sources
WHEN NEW.manuscript_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM scripts s JOIN sources r ON (r.work_id,r.episode_id,r.rev)=(s.work_id,s.episode_id,s.source_rev)
  WHERE (s.work_id,s.episode_id,s.rev)=(NEW.work_id,NEW.episode_id,NEW.script_rev)
    AND r.manuscript_id=NEW.manuscript_id AND NEW.start_offset>=r.start_offset AND NEW.end_offset<=r.end_offset)
BEGIN SELECT RAISE(ABORT,'台词出处超出本版原稿'); END;

CREATE TABLE line_listeners (
  work_id TEXT NOT NULL, episode_id TEXT NOT NULL, script_rev INTEGER NOT NULL,
  line_id TEXT NOT NULL, character_id TEXT NOT NULL,
  PRIMARY KEY(work_id,episode_id,script_rev,line_id,character_id),
  FOREIGN KEY(work_id,episode_id,script_rev,line_id) REFERENCES lines(work_id,episode_id,script_rev,id) ON DELETE CASCADE,
  FOREIGN KEY(work_id,character_id) REFERENCES characters(work_id,id)
) STRICT;
CREATE TABLE line_triggers (
  work_id TEXT NOT NULL, episode_id TEXT NOT NULL, script_rev INTEGER NOT NULL,
  line_id TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal>0),
  kind TEXT NOT NULL CHECK(kind IN ('line','cue','event')),
  target_line_id TEXT, target_cue_id TEXT, context TEXT,
  PRIMARY KEY(work_id,episode_id,script_rev,line_id,ordinal),
  CHECK ((kind='line')=(target_line_id IS NOT NULL) AND (kind='cue')=(target_cue_id IS NOT NULL)),
  CHECK (kind<>'event' OR length(trim(coalesce(context,'')))>0),
  FOREIGN KEY(work_id,episode_id,script_rev,line_id) REFERENCES lines(work_id,episode_id,script_rev,id) ON DELETE CASCADE,
  FOREIGN KEY(work_id,episode_id,script_rev,target_line_id) REFERENCES lines(work_id,episode_id,script_rev,id),
  FOREIGN KEY(work_id,episode_id,script_rev,target_cue_id) REFERENCES sound_cues(work_id,episode_id,script_rev,id)
) STRICT;
CREATE TRIGGER trigger_order BEFORE INSERT ON line_triggers
WHEN NEW.kind='line' AND EXISTS (
  SELECT 1 FROM lines l JOIN lines prev USING(work_id,episode_id,script_rev)
  WHERE (l.work_id,l.episode_id,l.script_rev,l.id)=(NEW.work_id,NEW.episode_id,NEW.script_rev,NEW.line_id)
    AND prev.id=NEW.target_line_id AND prev.position>=l.position)
BEGIN SELECT RAISE(ABORT,'回应必须指向此前台词'); END;

CREATE TABLE segments (
  work_id TEXT NOT NULL, episode_id TEXT NOT NULL, script_rev INTEGER NOT NULL,
  id TEXT NOT NULL, first_line TEXT NOT NULL, last_line TEXT NOT NULL,
  reason TEXT NOT NULL, carry_in TEXT, scene_sound TEXT,
  locked_before INTEGER NOT NULL DEFAULT 0 CHECK(locked_before IN (0,1)),
  estimated_ms INTEGER CHECK(estimated_ms>0),
  PRIMARY KEY(work_id,episode_id,script_rev,id),
  FOREIGN KEY(work_id,episode_id,script_rev) REFERENCES scripts(work_id,episode_id,rev) ON DELETE CASCADE,
  FOREIGN KEY(work_id,episode_id,script_rev,first_line) REFERENCES lines(work_id,episode_id,script_rev,id),
  FOREIGN KEY(work_id,episode_id,script_rev,last_line) REFERENCES lines(work_id,episode_id,script_rev,id)
) STRICT;
CREATE VIEW segment_ranges AS
  SELECT s.*,a.position AS first_pos,b.position AS last_pos
  FROM segments s JOIN lines a USING(work_id,episode_id,script_rev)
  JOIN lines b USING(work_id,episode_id,script_rev)
  WHERE a.id=s.first_line AND b.id=s.last_line;
CREATE VIEW segment_lines AS
  SELECT l.*,s.id AS segment_id,l.position-s.first_pos+1 AS ordinal
  FROM segment_ranges s JOIN lines l USING(work_id,episode_id,script_rev)
  WHERE l.position BETWEEN s.first_pos AND s.last_pos;

-- 在一个事务内组装，校验后发布。发布检查不要求已配齐声音，允许进导演台补疑点。
CREATE TRIGGER script_start BEFORE INSERT ON scripts
WHEN NEW.published_at IS NOT NULL OR NOT (
  EXISTS(SELECT 1 FROM works WHERE id=NEW.work_id AND book_rev=NEW.book_rev)
  OR EXISTS(SELECT 1 FROM book_history WHERE work_id=NEW.work_id AND rev=NEW.book_rev))
BEGIN SELECT RAISE(ABORT,'先组装剧本并核对故事档案版本'); END;
CREATE TRIGGER script_identity BEFORE UPDATE OF work_id,episode_id,rev,source_rev,book_rev,mode,context_json,created_at ON scripts
BEGIN SELECT RAISE(ABORT,'剧本修订须新建版本'); END;
CREATE TRIGGER script_kept BEFORE DELETE ON scripts WHEN EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)
BEGIN SELECT RAISE(ABORT,'保留剧本版本'); END;
CREATE TRIGGER script_publish BEFORE UPDATE OF published_at ON scripts BEGIN
  SELECT RAISE(ABORT,'剧本已发布或时间无效') WHERE OLD.published_at IS NOT NULL OR NEW.published_at IS NULL;
  SELECT RAISE(ABORT,'句序须从 1 连续，剧本不可为空') WHERE NOT EXISTS (
    SELECT 1 FROM lines WHERE (work_id,episode_id,script_rev)=(NEW.work_id,NEW.episode_id,NEW.rev)
    GROUP BY work_id,episode_id,script_rev HAVING max(position)=count(*));
  SELECT RAISE(ABORT,'缺少台词出处或新增标注') WHERE EXISTS (
    SELECT 1 FROM lines l WHERE (l.work_id,l.episode_id,l.script_rev)=(NEW.work_id,NEW.episode_id,NEW.rev)
    AND NOT EXISTS(SELECT 1 FROM line_sources x WHERE (x.work_id,x.episode_id,x.script_rev,x.line_id)
      =(l.work_id,l.episode_id,l.script_rev,l.id)));
  SELECT RAISE(ABORT,'连录段未按句序完整覆盖') WHERE EXISTS (
    SELECT 1 FROM (
      SELECT first_pos,last_pos,lag(last_pos,1,0) OVER(ORDER BY first_pos) AS previous_end,
        max(last_pos) OVER() AS final_end
      FROM segment_ranges WHERE (work_id,episode_id,script_rev)=(NEW.work_id,NEW.episode_id,NEW.rev)
    ) WHERE first_pos<>previous_end+1 OR first_pos>last_pos OR final_end<>(
      SELECT max(position) FROM lines WHERE (work_id,episode_id,script_rev)=(NEW.work_id,NEW.episode_id,NEW.rev)))
    OR NOT EXISTS(SELECT 1 FROM segments WHERE (work_id,episode_id,script_rev)=(NEW.work_id,NEW.episode_id,NEW.rev));
  SELECT RAISE(ABORT,'等待音效结束的台词必须位于后续段首') WHERE EXISTS (
    SELECT 1 FROM sound_cues c JOIN lines a USING(work_id,episode_id,script_rev)
    JOIN lines b USING(work_id,episode_id,script_rev)
    WHERE (c.work_id,c.episode_id,c.script_rev)=(NEW.work_id,NEW.episode_id,NEW.rev)
      AND a.id=coalesce(c.end_line,c.start_line) AND b.id=c.wait_before_line
      AND (a.position>=b.position OR NOT EXISTS(SELECT 1 FROM segments s
        WHERE (s.work_id,s.episode_id,s.script_rev,s.first_line)=(c.work_id,c.episode_id,c.script_rev,b.id))));
END;
CREATE TRIGGER published_episode_insert BEFORE INSERT ON episodes
WHEN NEW.script_rev IS NOT NULL AND NOT EXISTS(SELECT 1 FROM scripts
  WHERE (work_id,episode_id,rev)=(NEW.work_id,NEW.id,NEW.script_rev) AND published_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'不能使用未发布的剧本'); END;
CREATE TRIGGER published_episode_update BEFORE UPDATE OF script_rev ON episodes
WHEN NEW.script_rev IS NOT NULL AND NOT EXISTS(SELECT 1 FROM scripts
  WHERE (work_id,episode_id,rev)=(NEW.work_id,NEW.id,NEW.script_rev) AND published_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'不能使用未发布的剧本'); END;

-- 作者修改先在 episode_drafts 完成。正式内容禁止原位改动和向已发布版本追加记录。
CREATE TRIGGER scenes_open BEFORE INSERT ON scenes
WHEN EXISTS(SELECT 1 FROM scripts WHERE (work_id,episode_id,rev)=(NEW.work_id,NEW.episode_id,NEW.script_rev) AND published_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'已发布的剧本不可追加'); END;
CREATE TRIGGER scenes_fixed BEFORE UPDATE ON scenes
BEGIN SELECT RAISE(ABORT,'scenes 只能追加新版本'); END;
CREATE TRIGGER scenes_kept BEFORE DELETE ON scenes
WHEN EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)
BEGIN SELECT RAISE(ABORT,'scenes 不可单独删除'); END;
CREATE TRIGGER lines_open BEFORE INSERT ON lines
WHEN EXISTS(SELECT 1 FROM scripts WHERE (work_id,episode_id,rev)=(NEW.work_id,NEW.episode_id,NEW.script_rev) AND published_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'已发布的剧本不可追加'); END;
CREATE TRIGGER lines_fixed BEFORE UPDATE ON lines
BEGIN SELECT RAISE(ABORT,'lines 只能追加新版本'); END;
CREATE TRIGGER lines_kept BEFORE DELETE ON lines
WHEN EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)
BEGIN SELECT RAISE(ABORT,'lines 不可单独删除'); END;
CREATE TRIGGER line_sources_open BEFORE INSERT ON line_sources
WHEN EXISTS(SELECT 1 FROM scripts WHERE (work_id,episode_id,rev)=(NEW.work_id,NEW.episode_id,NEW.script_rev) AND published_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'已发布的剧本不可追加'); END;
CREATE TRIGGER line_sources_fixed BEFORE UPDATE ON line_sources
BEGIN SELECT RAISE(ABORT,'line_sources 只能追加新版本'); END;
CREATE TRIGGER line_sources_kept BEFORE DELETE ON line_sources
WHEN EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)
BEGIN SELECT RAISE(ABORT,'line_sources 不可单独删除'); END;
CREATE TRIGGER line_listeners_open BEFORE INSERT ON line_listeners
WHEN EXISTS(SELECT 1 FROM scripts WHERE (work_id,episode_id,rev)=(NEW.work_id,NEW.episode_id,NEW.script_rev) AND published_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'已发布的剧本不可追加'); END;
CREATE TRIGGER line_listeners_fixed BEFORE UPDATE ON line_listeners
BEGIN SELECT RAISE(ABORT,'line_listeners 只能追加新版本'); END;
CREATE TRIGGER line_listeners_kept BEFORE DELETE ON line_listeners
WHEN EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)
BEGIN SELECT RAISE(ABORT,'line_listeners 不可单独删除'); END;
CREATE TRIGGER line_triggers_open BEFORE INSERT ON line_triggers
WHEN EXISTS(SELECT 1 FROM scripts WHERE (work_id,episode_id,rev)=(NEW.work_id,NEW.episode_id,NEW.script_rev) AND published_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'已发布的剧本不可追加'); END;
CREATE TRIGGER line_triggers_fixed BEFORE UPDATE ON line_triggers
BEGIN SELECT RAISE(ABORT,'line_triggers 只能追加新版本'); END;
CREATE TRIGGER line_triggers_kept BEFORE DELETE ON line_triggers
WHEN EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)
BEGIN SELECT RAISE(ABORT,'line_triggers 不可单独删除'); END;
CREATE TRIGGER segments_open BEFORE INSERT ON segments
WHEN EXISTS(SELECT 1 FROM scripts WHERE (work_id,episode_id,rev)=(NEW.work_id,NEW.episode_id,NEW.script_rev) AND published_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'已发布的剧本不可追加'); END;
CREATE TRIGGER segments_fixed BEFORE UPDATE ON segments
BEGIN SELECT RAISE(ABORT,'segments 只能追加新版本'); END;
CREATE TRIGGER segments_kept BEFORE DELETE ON segments
WHEN EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)
BEGIN SELECT RAISE(ABORT,'segments 不可单独删除'); END;
CREATE TRIGGER sound_cues_open BEFORE INSERT ON sound_cues
WHEN EXISTS(SELECT 1 FROM scripts WHERE (work_id,episode_id,rev)=(NEW.work_id,NEW.episode_id,NEW.script_rev) AND published_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'已发布的剧本不可追加'); END;
CREATE TRIGGER sound_cues_fixed BEFORE UPDATE ON sound_cues
BEGIN SELECT RAISE(ABORT,'sound_cues 只能追加新版本'); END;
CREATE TRIGGER sound_cues_kept BEFORE DELETE ON sound_cues
WHEN EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)
BEGIN SELECT RAISE(ABORT,'sound_cues 不可单独删除'); END;

-- 一份确认覆盖明确列出的新请求。复用录音不产生请求。报价签名覆盖有序清单和披露内容。
CREATE TABLE quotes (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL,
  episode_id TEXT NOT NULL,
  script_rev INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  engine TEXT GENERATED ALWAYS AS (coalesce(json_extract(manifest_json,'$.engine'),'qwen')) VIRTUAL,
  account_scope TEXT GENERATED ALWAYS AS (coalesce(json_extract(manifest_json,'$.accountScope'),workspace_id)) VIRTUAL,
  manifest_hash TEXT NOT NULL,
  manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json) AND json_extract(manifest_json,'$.schemaVersion') IS 1 AND length(manifest_json)<=4194304),
  price_version TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  approved_at INTEGER CHECK (approved_at < expires_at),
  reference_consent_at INTEGER,
  CHECK ((engine='ark' AND workspace_id='' AND length(trim(account_scope))>0)
      OR (engine='qwen' AND length(trim(workspace_id))>0 AND account_scope=workspace_id)),
  CHECK (reference_consent_at IS NULL OR (approved_at IS NOT NULL AND reference_consent_at <= approved_at)),
  FOREIGN KEY (work_id,episode_id,script_rev) REFERENCES scripts(work_id,episode_id,rev) ON DELETE CASCADE
) STRICT;
CREATE INDEX quotes_episode ON quotes(work_id,episode_id,script_rev);
CREATE TABLE requests (
  id TEXT PRIMARY KEY,
  quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  model TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  segment_id TEXT NOT NULL,
  scene_direction TEXT,
  compiled_input_json TEXT NOT NULL CHECK(json_valid(compiled_input_json) AND json_extract(compiled_input_json,'$.schemaVersion') IS 1 AND length(compiled_input_json)<=1048576),
  provider_request_id TEXT,
  usage_json TEXT CHECK(usage_json IS NULL OR (json_valid(usage_json) AND json_type(usage_json)='object')),
  estimated_micros INTEGER CHECK (estimated_micros >= 0),
  state TEXT NOT NULL DEFAULT 'planned' CHECK (state IN ('planned','sending','received','ready','failed','unknown','cancelled')),
  remote_receipt TEXT,
  trial_choice TEXT CHECK(trial_choice IN ('pending','adopted','discarded')),
  started_at INTEGER,
  finished_at INTEGER,
  failure_stage TEXT,
  error_code TEXT,
  wait_ms INTEGER CHECK(wait_ms >= 0),
  headers_ms INTEGER CHECK(headers_ms >= 0),
  download_ms INTEGER CHECK(download_ms >= 0),
  save_ms INTEGER CHECK(save_ms >= 0),
  actual_micros INTEGER CHECK (actual_micros >= 0),
  UNIQUE (quote_id,ordinal),
  UNIQUE (quote_id,segment_id)
) STRICT;
CREATE INDEX requests_reuse ON requests(input_hash,state);
CREATE UNIQUE INDEX requests_in_flight ON requests(input_hash) WHERE state IN ('sending','unknown','received');


-- 引用的是本请求上传的文件版本，不依赖列表试听文件。
CREATE TABLE request_refs (
  request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  slot INTEGER NOT NULL CHECK(slot BETWEEN 1 AND 6),
  ref_id TEXT,
  voice_id TEXT NOT NULL,
  voice_version TEXT NOT NULL,
  asset_id TEXT,
  sha256 TEXT,
  CHECK((ref_id IS NULL AND asset_id IS NULL AND sha256 IS NULL)
     OR (ref_id IS NOT NULL AND asset_id IS NOT NULL AND sha256 IS NOT NULL AND slot<=3)),
  PRIMARY KEY(request_id,slot),
  UNIQUE(request_id,ref_id),
  FOREIGN KEY(ref_id,voice_id,asset_id) REFERENCES voice_refs(id,voice_id,asset_id)
) STRICT;
CREATE TABLE request_lines (
  request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  line_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK(position>0),
  character_id TEXT NOT NULL,
  slot INTEGER NOT NULL,
  PRIMARY KEY(request_id,line_id),
  UNIQUE(request_id,position),
  FOREIGN KEY(request_id,slot) REFERENCES request_refs(request_id,slot)
) STRICT;
CREATE VIEW request_scope AS
  SELECT r.id AS request_id,r.state,r.segment_id,q.work_id,q.episode_id,q.script_rev,q.workspace_id,q.approved_at
  FROM requests r JOIN quotes q ON q.id=r.quote_id;
CREATE TRIGGER check_request_ref BEFORE INSERT ON request_refs WHEN NOT EXISTS (
  SELECT 1 FROM request_scope q JOIN voice_refs f ON f.id=NEW.ref_id
  JOIN voices v ON v.id=f.voice_id JOIN assets a ON a.id=f.asset_id
  WHERE q.request_id=NEW.request_id AND q.approved_at IS NULL AND q.state='planned'
    AND v.version=NEW.voice_version AND v.archived_at IS NULL AND f.revoked_at IS NULL
    AND q.workspace_id<>'' AND a.sha256=NEW.sha256 AND a.kind='audio' AND (v.workspace_id IS NULL OR v.workspace_id=q.workspace_id)
  UNION ALL
  SELECT 1 FROM request_scope q JOIN voices v ON v.id=NEW.voice_id
  JOIN requests r ON r.id=q.request_id
  WHERE q.request_id=NEW.request_id AND q.approved_at IS NULL AND q.state='planned'
    AND q.workspace_id='' AND NEW.ref_id IS NULL AND v.kind='builtin' AND v.model=r.model
    AND v.version=NEW.voice_version AND v.archived_at IS NULL
    AND json_extract(r.compiled_input_json,'$.request.content['||NEW.slot||'].audio_url.url')='speaker://'||v.remote_id
) BEGIN SELECT RAISE(ABORT,'参考干声、授权或空间无效'); END;
CREATE TRIGGER check_request_line BEFORE INSERT ON request_lines WHEN NOT EXISTS (
  SELECT 1 FROM request_scope q JOIN segment_lines l USING(work_id,episode_id,script_rev,segment_id)
  JOIN characters c ON c.work_id=l.work_id AND c.id=l.character_id
  JOIN request_refs f ON f.request_id=q.request_id AND f.slot=NEW.slot
  WHERE q.request_id=NEW.request_id AND q.state='planned' AND q.approved_at IS NULL
    AND l.id=NEW.line_id AND l.character_id=NEW.character_id AND l.ordinal=NEW.position AND c.voice_id=f.voice_id
) BEGIN SELECT RAISE(ABORT,'请核对录制段、台词顺序和角色选声'); END;
CREATE TRIGGER freeze_request_ref BEFORE UPDATE ON request_refs
BEGIN SELECT RAISE(ABORT,'请求参考不可替换'); END;
CREATE TRIGGER keep_request_ref BEFORE DELETE ON request_refs
WHEN EXISTS(SELECT 1 FROM request_scope WHERE request_id=OLD.request_id AND approved_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'确认后不可删除请求参考'); END;
CREATE TRIGGER quote_initial BEFORE INSERT ON quotes WHEN NEW.approved_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'须先登记待确认报价'); END;
CREATE TRIGGER quote_inputs BEFORE UPDATE OF id,work_id,episode_id,script_rev,workspace_id,manifest_json,
  manifest_hash,price_version,expires_at ON quotes
BEGIN SELECT RAISE(ABORT,'清单变更须重新报价'); END;
CREATE TRIGGER request_starts_planned BEFORE INSERT ON requests
WHEN NEW.state<>'planned' OR NOT EXISTS (
  SELECT 1 FROM quotes q JOIN segments s USING(work_id,episode_id,script_rev)
  JOIN scripts p ON (p.work_id,p.episode_id,p.rev)=(q.work_id,q.episode_id,q.script_rev)
  WHERE q.id=NEW.quote_id AND q.approved_at IS NULL AND s.id=NEW.segment_id AND p.published_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'请求须在授权前绑定已发布的录制段'); END;
CREATE TRIGGER freeze_approval BEFORE UPDATE ON quotes WHEN OLD.approved_at IS NOT NULL BEGIN
  SELECT RAISE(ABORT,'确认后不可变更报价');
END;
CREATE TRIGGER freeze_request BEFORE UPDATE OF id,quote_id,ordinal,segment_id,compiled_input_json,model,input_hash,scene_direction,estimated_micros ON requests BEGIN
  SELECT RAISE(ABORT,'请求变动须重新报价');
END;
CREATE TRIGGER freeze_request_line BEFORE UPDATE ON request_lines BEGIN
  SELECT RAISE(ABORT,'请求明细不可替换');
END;
-- 仅随所属剧集级联清理。剧集存在时仍禁止单独删除已批准的报价、请求和录音。
CREATE TRIGGER keep_approved_quote BEFORE DELETE ON quotes
WHEN OLD.approved_at IS NOT NULL AND EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)
BEGIN SELECT RAISE(ABORT,'确认后不可单独删除报价'); END;
CREATE TRIGGER keep_approved_request BEFORE DELETE ON requests
WHEN EXISTS(SELECT 1 FROM quotes WHERE id=OLD.quote_id AND approved_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'确认后不可单独删除请求'); END;
CREATE TRIGGER keep_request_line BEFORE DELETE ON request_lines WHEN EXISTS (
  SELECT 1 FROM requests r JOIN quotes q ON q.id=r.quote_id WHERE r.id=OLD.request_id AND q.approved_at IS NOT NULL
) BEGIN
  SELECT RAISE(ABORT,'确认后不可删除请求明细');
END;
CREATE TRIGGER request_transitions BEFORE UPDATE OF state ON requests WHEN NOT (
  (OLD.state='planned' AND NEW.state IN ('sending','cancelled')) OR
  (OLD.state='sending' AND NEW.state IN ('received','failed','unknown')) OR
  (OLD.state='unknown' AND NEW.state IN ('received','failed')) OR
  (OLD.state='received' AND NEW.state IN ('ready','failed'))
) BEGIN
  SELECT RAISE(ABORT,'无效的录制状态变更');
END;

CREATE TRIGGER guard_send BEFORE UPDATE OF state ON requests WHEN NEW.state='sending' BEGIN
  SELECT RAISE(ABORT,'未授权或报价已失效') WHERE NOT EXISTS (
    SELECT 1 FROM quotes q JOIN episodes e ON e.work_id=q.work_id AND e.id=q.episode_id
    JOIN preferences p ON p.id=1 AND (q.workspace_id='' OR p.workspace_id=q.workspace_id)
    WHERE q.id=NEW.quote_id AND q.approved_at IS NOT NULL AND q.reference_consent_at IS NOT NULL
      AND q.script_rev=e.script_rev AND e.studio_opened_at IS NOT NULL AND e.archived_at IS NULL
      AND q.approved_at<q.expires_at AND q.reference_consent_at<q.expires_at
      AND (json_extract(q.manifest_json,'$.productionRunId') IS NULL OR EXISTS (
        SELECT 1 FROM production_runs r
        WHERE r.id=json_extract(q.manifest_json,'$.productionRunId') AND r.quote_id=q.id
          AND r.state='running_speech' AND r.work_id=q.work_id AND r.episode_id=q.episode_id
          AND r.workspace_id=q.workspace_id
          AND coalesce(json_extract(r.manifest_json,'$.accountScope'),r.workspace_id)=q.account_scope
          AND r.current_script_rev=q.script_rev
          AND r.approved_at=q.approved_at AND r.consent_at=q.reference_consent_at
          AND r.expires_at=q.expires_at)));
  SELECT RAISE(ABORT,'参考槽须从 1 连续，且每个样音均被使用') WHERE NOT EXISTS (
    SELECT 1 FROM request_refs WHERE request_id=NEW.id GROUP BY request_id HAVING max(slot)=count(*))
    OR EXISTS (SELECT 1 FROM request_refs f WHERE f.request_id=NEW.id AND NOT EXISTS(
      SELECT 1 FROM request_lines r WHERE r.request_id=NEW.id AND r.slot=f.slot));
  SELECT RAISE(ABORT,'录制段缺句、缺演播指导、选声变动或授权失效') WHERE EXISTS (
    SELECT 1 FROM request_scope q JOIN segment_lines l USING(work_id,episode_id,script_rev,segment_id)
    LEFT JOIN request_lines r ON r.request_id=q.request_id AND r.line_id=l.id
    LEFT JOIN request_refs f ON f.request_id=q.request_id AND f.slot=r.slot
    LEFT JOIN characters c ON c.work_id=q.work_id AND c.id=l.character_id
    LEFT JOIN voice_refs a ON a.id=f.ref_id LEFT JOIN voices v ON v.id=f.voice_id
    WHERE q.request_id=NEW.id AND (r.line_id IS NULL OR length(trim(coalesce(l.direction,'')))=0
      OR c.voice_id IS NOT f.voice_id OR v.archived_at IS NOT NULL OR a.revoked_at IS NOT NULL
      OR (v.workspace_id IS NOT NULL AND v.workspace_id<>q.workspace_id)));
END;
CREATE TRIGGER requests_billing AFTER UPDATE OF state,actual_micros,provider_request_id ON requests
WHEN NEW.state IN ('sending','received','ready','unknown','failed') BEGIN
  INSERT INTO billing_records(scope,local_id,provider_request_id,state,actual_micros)
  VALUES ('requests',NEW.id,NEW.provider_request_id,NEW.state,NEW.actual_micros)
  ON CONFLICT(scope,local_id) DO UPDATE SET provider_request_id=excluded.provider_request_id,
    state=excluded.state, actual_micros=excluded.actual_micros;
END;

-- 资源先原子落盘。整段是一条录音，每句位置只用于定位，不能据此切掉呼吸。
CREATE TABLE recordings (
  request_id TEXT PRIMARY KEY REFERENCES requests(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES assets(id),
  duration_ms INTEGER NOT NULL CHECK (duration_ms > 0)
) STRICT;
CREATE TRIGGER ready_requires_audio BEFORE UPDATE OF state ON requests
WHEN NEW.state='ready' AND NOT EXISTS (SELECT 1 FROM recordings WHERE request_id=NEW.id) BEGIN
  SELECT RAISE(ABORT,'录音尚未落盘');
END;
CREATE TABLE marks (
  request_id TEXT NOT NULL REFERENCES recordings(request_id) ON DELETE CASCADE,
  line_id TEXT NOT NULL,
  start_ms INTEGER NOT NULL CHECK (start_ms >= 0),
  end_ms INTEGER NOT NULL CHECK (end_ms > start_ms),
  quality TEXT NOT NULL CHECK (quality IN ('estimated','aligned','verified')),
  PRIMARY KEY (request_id,line_id),
  FOREIGN KEY (request_id,line_id) REFERENCES request_lines(request_id,line_id)
) STRICT;


CREATE TRIGGER recording_state BEFORE INSERT ON recordings
WHEN (SELECT state FROM requests WHERE id=NEW.request_id)<>'received'
BEGIN SELECT RAISE(ABORT,'收到回执后才可保存录音'); END;
CREATE TRIGGER recording_fixed BEFORE UPDATE ON recordings
BEGIN SELECT RAISE(ABORT,'历史录音不可替换'); END;
CREATE TRIGGER recording_kept BEFORE DELETE ON recordings
WHEN EXISTS(SELECT 1 FROM requests WHERE id=OLD.request_id)
BEGIN SELECT RAISE(ABORT,'历史录音不可单独删除'); END;
CREATE TRIGGER mark_insert BEFORE INSERT ON marks
WHEN NEW.end_ms>(SELECT duration_ms FROM recordings WHERE request_id=NEW.request_id)
BEGIN SELECT RAISE(ABORT,'句级标记超出录音时长'); END;
CREATE TRIGGER mark_update BEFORE UPDATE ON marks
WHEN NEW.end_ms>(SELECT duration_ms FROM recordings WHERE request_id=NEW.request_id)
BEGIN SELECT RAISE(ABORT,'句级标记超出录音时长'); END;

-- 复用旧版前校验同集、完整句序及表演输入。完整指纹由主进程重新计算。
CREATE TABLE segment_picks (
  work_id TEXT NOT NULL, episode_id TEXT NOT NULL, script_rev INTEGER NOT NULL,
  segment_id TEXT NOT NULL,
  request_id TEXT NOT NULL REFERENCES recordings(request_id),
  PRIMARY KEY(work_id,episode_id,script_rev,segment_id),
  FOREIGN KEY(work_id,episode_id,script_rev,segment_id) REFERENCES segments(work_id,episode_id,script_rev,id) ON DELETE CASCADE
) STRICT;
-- 旧版录音可复用，但必须逐句对应同一段的正文、演法和角色。空间声变化要求返录。
CREATE VIEW compatible_takes AS
  SELECT s.work_id,s.episode_id,s.script_rev,s.id AS segment_id,q.request_id
  FROM segment_ranges s JOIN request_scope q USING(work_id,episode_id)
  JOIN segments old_segment ON (old_segment.work_id,old_segment.episode_id,old_segment.script_rev,old_segment.id)
    =(q.work_id,q.episode_id,q.script_rev,q.segment_id)
  WHERE q.state='ready' AND old_segment.scene_sound IS s.scene_sound
    AND (SELECT count(*) FROM request_lines WHERE request_id=q.request_id)=s.last_pos-s.first_pos+1
    AND NOT EXISTS (
      SELECT 1 FROM segment_lines l
      LEFT JOIN request_lines rl ON rl.request_id=q.request_id AND rl.position=l.ordinal
      LEFT JOIN lines original ON (original.work_id,original.episode_id,original.script_rev,original.id)
        =(q.work_id,q.episode_id,q.script_rev,rl.line_id)
      WHERE (l.work_id,l.episode_id,l.script_rev,l.segment_id)=(s.work_id,s.episode_id,s.script_rev,s.id)
        AND (l.id IS NOT rl.line_id OR l.character_id IS NOT rl.character_id
          OR l.body IS NOT original.body OR l.direction IS NOT original.direction)
    );
CREATE TRIGGER pick_insert BEFORE INSERT ON segment_picks
WHEN NOT EXISTS(SELECT 1 FROM compatible_takes WHERE (work_id,episode_id,script_rev,segment_id,request_id)
  =(NEW.work_id,NEW.episode_id,NEW.script_rev,NEW.segment_id,NEW.request_id))
BEGIN SELECT RAISE(ABORT,'只可选择本集可用录音'); END;
CREATE TRIGGER pick_update BEFORE UPDATE ON segment_picks
WHEN NOT EXISTS(SELECT 1 FROM compatible_takes WHERE (work_id,episode_id,script_rev,segment_id,request_id)
  =(NEW.work_id,NEW.episode_id,NEW.script_rev,NEW.segment_id,NEW.request_id))
BEGIN SELECT RAISE(ABORT,'只可选择本集可用录音'); END;

-- 成片计划是时间轴快照。按计划在同一条语句内生成可外键校验的录音索引。
CREATE TABLE mixes (
  work_id TEXT NOT NULL, episode_id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK(rev>0),
  script_rev INTEGER NOT NULL,
  render_plan_json TEXT NOT NULL CHECK(json_valid(render_plan_json) AND json_extract(render_plan_json,'$.schemaVersion') IS 1 AND length(render_plan_json)<=16777216),
  render_hash TEXT NOT NULL CHECK(length(render_hash)>0),
  master_asset_id TEXT NOT NULL REFERENCES assets(id),
  duration_ms INTEGER NOT NULL CHECK(duration_ms>0),
  renderer_version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(work_id,episode_id,rev),
  FOREIGN KEY(work_id,episode_id,script_rev) REFERENCES scripts(work_id,episode_id,rev) ON DELETE CASCADE,
  CHECK (json_extract(render_plan_json,'$.workId') IS work_id
    AND json_extract(render_plan_json,'$.episodeId') IS episode_id
    AND json_extract(render_plan_json,'$.scriptRev') IS script_rev
    AND json_extract(render_plan_json,'$.mixRev') IS rev
    AND json_extract(render_plan_json,'$.durationMs') IS duration_ms
    AND json_extract(render_plan_json,'$.rendererVersion') IS renderer_version
    AND json_type(render_plan_json,'$.speech') IS 'array'
    AND json_array_length(render_plan_json,'$.speech')>0
    AND json_type(render_plan_json,'$.cues') IS 'array'
    AND json_type(render_plan_json,'$.skippedCueIds') IS 'array')
) STRICT;
CREATE TABLE mix_items (
  work_id TEXT NOT NULL, episode_id TEXT NOT NULL, mix_rev INTEGER NOT NULL,
  slot INTEGER NOT NULL CHECK(slot>0),
  segment_id TEXT NOT NULL,
  request_id TEXT NOT NULL REFERENCES recordings(request_id),
  start_ms INTEGER NOT NULL CHECK(start_ms>=0),
  end_ms INTEGER NOT NULL CHECK(end_ms>start_ms),
  PRIMARY KEY(work_id,episode_id,mix_rev,slot),
  UNIQUE(work_id,episode_id,mix_rev,segment_id),
  UNIQUE(work_id,episode_id,mix_rev,request_id),
  FOREIGN KEY(work_id,episode_id,mix_rev) REFERENCES mixes(work_id,episode_id,rev) ON DELETE CASCADE
) STRICT;
CREATE TRIGGER mix_same_episode BEFORE INSERT ON mix_items WHEN NOT EXISTS (
  SELECT 1 FROM mixes m JOIN segment_ranges s USING(work_id,episode_id,script_rev)
  JOIN compatible_takes q ON (q.work_id,q.episode_id,q.script_rev,q.segment_id,q.request_id)
    =(s.work_id,s.episode_id,s.script_rev,s.id,NEW.request_id)
  JOIN recordings r ON r.request_id=q.request_id
  JOIN json_each(m.render_plan_json,'$.speech') p ON p.key=NEW.slot-1
  WHERE (m.work_id,m.episode_id,m.rev)=(NEW.work_id,NEW.episode_id,NEW.mix_rev)
    AND s.id=NEW.segment_id AND (
       (m.renderer_version<>'scene-pcm-v1' AND r.duration_ms=NEW.end_ms-NEW.start_ms)
       OR (m.renderer_version='scene-pcm-v1'
         AND r.duration_ms=round((json_extract(p.value,'$.endFrame')-json_extract(p.value,'$.startFrame'))/48.0)
         AND NEW.start_ms=round(json_extract(p.value,'$.startFrame')/48.0)
         AND NEW.end_ms=round(json_extract(p.value,'$.endFrame')/48.0)
         AND json_extract(p.value,'$.startFrame')=CASE WHEN NEW.slot=1 THEN 0 ELSE
           json_extract(m.render_plan_json,'$.speech['||(NEW.slot-2)||'].endFrame') END))
    AND NEW.end_ms<=m.duration_ms AND json_extract(p.value,'$.assetId')=r.asset_id
    AND json_array_length(p.value,'$.lineIds')=s.last_pos-s.first_pos+1
    AND NOT EXISTS (SELECT 1 FROM request_lines rl WHERE rl.request_id=q.request_id
      AND rl.line_id IS NOT json_extract(p.value,'$.lineIds['||(rl.position-1)||']'))
) BEGIN SELECT RAISE(ABORT,'混音录音跨集、不可用、句序或时长不符'); END;
CREATE TRIGGER expand_mix AFTER INSERT ON mixes BEGIN
  SELECT RAISE(ABORT,'制作计划未完成或仍有待匹配素材') WHERE
    NOT EXISTS(SELECT 1 FROM scripts WHERE (work_id,episode_id,rev)=(NEW.work_id,NEW.episode_id,NEW.script_rev)
      AND published_at IS NOT NULL)
    OR EXISTS(SELECT 1 FROM sound_cues c WHERE (c.work_id,c.episode_id,c.script_rev)=(NEW.work_id,NEW.episode_id,NEW.script_rev)
      AND (c.decision='pending'
        OR (c.decision='matched' AND NOT EXISTS (SELECT 1 FROM json_each(NEW.render_plan_json,'$.cues') x
          WHERE json_extract(x.value,'$.cueId')=c.id AND json_extract(x.value,'$.assetId')=c.asset_id
            AND json_extract(x.value,'$.kind')=c.kind AND json_extract(x.value,'$.startMs')>=0
            AND json_extract(x.value,'$.endMs')>json_extract(x.value,'$.startMs')
            AND json_extract(x.value,'$.endMs')<=NEW.duration_ms))
        OR (c.decision='skipped' AND NOT EXISTS (SELECT 1 FROM json_each(NEW.render_plan_json,'$.skippedCueIds') x WHERE x.value=c.id))))
    OR (SELECT count(*) FROM sound_cues WHERE (work_id,episode_id,script_rev)=(NEW.work_id,NEW.episode_id,NEW.script_rev))
      <>json_array_length(NEW.render_plan_json,'$.cues')+json_array_length(NEW.render_plan_json,'$.skippedCueIds');
  SELECT RAISE(ABORT,'配乐时间重叠') WHERE EXISTS (
    SELECT 1 FROM (
      SELECT json_extract(value,'$.startMs') AS starts,
        lag(json_extract(value,'$.endMs')) OVER(ORDER BY json_extract(value,'$.startMs')) AS prior_end
      FROM json_each(NEW.render_plan_json,'$.cues') WHERE json_extract(value,'$.kind')='bgm'
    ) WHERE starts<prior_end);
  SELECT RAISE(ABORT,'未等音效结束就接话') WHERE EXISTS (
    SELECT 1 FROM sound_cues c JOIN segments s USING(work_id,episode_id,script_rev)
    JOIN json_each(NEW.render_plan_json,'$.cues') x ON json_extract(x.value,'$.cueId')=c.id
    JOIN json_each(NEW.render_plan_json,'$.speech') p ON json_extract(p.value,'$.segmentId')=s.id
    WHERE (c.work_id,c.episode_id,c.script_rev)=(NEW.work_id,NEW.episode_id,NEW.script_rev)
      AND c.wait_before_line=s.first_line AND json_extract(p.value,'$.startMs')<json_extract(x.value,'$.endMs'));
  INSERT INTO mix_items(work_id,episode_id,mix_rev,slot,segment_id,request_id,start_ms,end_ms)
    SELECT NEW.work_id,NEW.episode_id,NEW.rev,key+1,json_extract(value,'$.segmentId'),
      json_extract(value,'$.requestId'),json_extract(value,'$.startMs'),json_extract(value,'$.endMs')
    FROM json_each(NEW.render_plan_json,'$.speech');
  SELECT RAISE(ABORT,'成片须完整覆盖所有段并按序排列') WHERE
    (SELECT count(*) FROM segments WHERE (work_id,episode_id,script_rev)=(NEW.work_id,NEW.episode_id,NEW.script_rev))
      <>json_array_length(NEW.render_plan_json,'$.speech')
    OR EXISTS (
      SELECT 1 FROM (
        SELECT i.start_ms,s.first_pos,lag(i.end_ms,1,0) OVER(ORDER BY i.slot) AS prev_end,
          lag(s.last_pos,1,0) OVER(ORDER BY i.slot) AS prev_pos
        FROM mix_items i JOIN segment_ranges s ON (s.work_id,s.episode_id,s.script_rev,s.id)
          =(i.work_id,i.episode_id,NEW.script_rev,i.segment_id)
        WHERE (i.work_id,i.episode_id,i.mix_rev)=(NEW.work_id,NEW.episode_id,NEW.rev)
      ) WHERE start_ms<prev_end OR first_pos<>prev_pos+1);
END;
CREATE TRIGGER mixes_fixed BEFORE UPDATE ON mixes
BEGIN SELECT RAISE(ABORT,'mixes 只能追加新版本'); END;
CREATE TRIGGER mixes_kept BEFORE DELETE ON mixes
WHEN EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)
BEGIN SELECT RAISE(ABORT,'mixes 不可单独删除'); END;
CREATE TRIGGER mix_items_fixed BEFORE UPDATE ON mix_items
BEGIN SELECT RAISE(ABORT,'mix_items 只能追加新版本'); END;
CREATE TRIGGER mix_items_kept BEFORE DELETE ON mix_items
WHEN EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)
BEGIN SELECT RAISE(ABORT,'mix_items 不可单独删除'); END;

-- 分轨包关联本版受管母带，外部交付文件清单单独登记。
CREATE TABLE exports (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  episode_id TEXT NOT NULL,
  mix_rev INTEGER NOT NULL,
  audio_asset_id TEXT NOT NULL REFERENCES assets(id),
  format TEXT NOT NULL CHECK(format IN ('wav','mp3_320','flac','stems')),
  loudness_target INTEGER CHECK(loudness_target IN (-16,-14)),
  with_lrc INTEGER NOT NULL CHECK(with_lrc IN (0,1)),
  subtitle_path TEXT,
  output_manifest_json TEXT NOT NULL CHECK(json_valid(output_manifest_json) AND json_extract(output_manifest_json,'$.schemaVersion') IS 1 AND length(output_manifest_json)<=1048576),
  created_at INTEGER NOT NULL,
  CHECK((with_lrc=1)=(subtitle_path IS NOT NULL)),
  CHECK(json_type(output_manifest_json,'$.files') IS 'array' AND json_array_length(output_manifest_json,'$.files')>0),
  FOREIGN KEY(work_id,episode_id,mix_rev) REFERENCES mixes(work_id,episode_id,rev) ON DELETE CASCADE
) STRICT;

CREATE TRIGGER export_files BEFORE INSERT ON exports WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.output_manifest_json,'$.files')
  WHERE coalesce(length(trim(json_extract(value,'$.type'))),0)=0
     OR coalesce(length(trim(json_extract(value,'$.path'))),0)=0
     OR json_type(value,'$.bytes') IS NOT 'integer' OR json_extract(value,'$.bytes')<=0
     OR length(json_extract(value,'$.sha256')) IS NOT 64
) BEGIN SELECT RAISE(ABORT,'交付清单缺少类型、相对路径、字节数或摘要'); END;
CREATE TRIGGER export_current BEFORE INSERT ON exports WHEN NOT EXISTS(
  SELECT 1 FROM episodes e JOIN mixes m ON (m.work_id,m.episode_id,m.rev)=(e.work_id,e.id,e.mix_rev)
  WHERE (e.work_id,e.id,e.mix_rev)=(NEW.work_id,NEW.episode_id,NEW.mix_rev)
    AND e.script_rev=m.script_rev AND (NEW.format<>'stems' OR NEW.audio_asset_id=m.master_asset_id))
BEGIN SELECT RAISE(ABORT,'只能导出当前剧本的完整成片'); END;
CREATE TRIGGER exports_fixed BEFORE UPDATE ON exports
BEGIN SELECT RAISE(ABORT,'exports 只能追加新版本'); END;
CREATE TRIGGER exports_kept BEFORE DELETE ON exports
WHEN EXISTS(SELECT 1 FROM works WHERE id=OLD.work_id)
  AND EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id)
BEGIN SELECT RAISE(ABORT,'exports 不可单独删除'); END;

CREATE TABLE story_notes (
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('fact','thread','outline','adaptation')),
  body TEXT NOT NULL,
  book_rev INTEGER NOT NULL CHECK(book_rev>=0),
  manuscript_id TEXT,
  start_offset INTEGER,
  end_offset INTEGER,
  source_url TEXT,
  evidence_episode TEXT,
  resolved_episode TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(work_id,book_rev,id),
  CHECK ((manuscript_id IS NULL AND start_offset IS NULL AND end_offset IS NULL)
    OR (manuscript_id IS NOT NULL AND start_offset IS NOT NULL AND end_offset IS NOT NULL
      AND start_offset>=0 AND end_offset>start_offset)),
  FOREIGN KEY(work_id,manuscript_id) REFERENCES manuscripts(work_id,id),
  FOREIGN KEY(work_id,evidence_episode) REFERENCES episodes(work_id,id),
  FOREIGN KEY(work_id,resolved_episode) REFERENCES episodes(work_id,id)
) STRICT;
CREATE TABLE conversation (
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  episode_id TEXT,
  scope TEXT NOT NULL CHECK(scope IN ('story','script','director')),
  speaker TEXT NOT NULL CHECK(speaker IN ('author','assistant')),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(work_id,id),
  FOREIGN KEY(work_id,episode_id) REFERENCES episodes(work_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX conversation_lookup ON conversation(work_id,episode_id,scope,created_at);
CREATE INDEX recent_works ON works(updated_at DESC,id);
CREATE INDEX recent_episodes ON episodes(work_id,last_edited_at DESC,number DESC)
  WHERE archived_at IS NULL AND last_edited_at IS NOT NULL;

CREATE TRIGGER note_version BEFORE INSERT ON story_notes
WHEN NEW.book_rev<>(SELECT book_rev FROM works WHERE id=NEW.work_id)
BEGIN SELECT RAISE(ABORT,'条目应属于当前故事档案'); END;
CREATE TRIGGER story_notes_fixed BEFORE UPDATE OF work_id,id,kind,body,book_rev,manuscript_id,start_offset,end_offset,source_url,updated_at ON story_notes
BEGIN SELECT RAISE(ABORT,'story_notes 只能追加新版本'); END;
CREATE TRIGGER story_note_links_fixed BEFORE UPDATE OF evidence_episode,resolved_episode ON story_notes
WHEN (NEW.evidence_episode IS NOT OLD.evidence_episode AND (NEW.evidence_episode IS NOT NULL
  OR EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.evidence_episode)))
  OR (NEW.resolved_episode IS NOT OLD.resolved_episode AND (NEW.resolved_episode IS NOT NULL
  OR EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.resolved_episode)))
BEGIN SELECT RAISE(ABORT,'仅可解除已删除剧集的关联'); END;
-- 只在原剧集已删除后解除目录和故事资料的引用。保留整本原稿、原坐标和其他集的资料。
CREATE TRIGGER episode_unlink AFTER DELETE ON episodes BEGIN
  UPDATE reading_plan SET episode_id=NULL WHERE work_id=OLD.work_id AND episode_id=OLD.id;
  UPDATE story_notes SET evidence_episode=NULL WHERE work_id=OLD.work_id AND evidence_episode=OLD.id;
  UPDATE story_notes SET resolved_episode=NULL WHERE work_id=OLD.work_id AND resolved_episode=OLD.id;
END;
CREATE TRIGGER episode_pending_receipt BEFORE DELETE ON episodes
WHEN EXISTS (SELECT 1 FROM request_scope WHERE work_id=OLD.work_id AND episode_id=OLD.id
  AND state IN ('sending','received','unknown'))
BEGIN SELECT RAISE(ABORT,'删除前请先处理在途录音与待核账回执'); END;
CREATE TRIGGER story_notes_kept BEFORE DELETE ON story_notes
WHEN EXISTS(SELECT 1 FROM works WHERE id=OLD.work_id)
BEGIN SELECT RAISE(ABORT,'story_notes 不可单独删除'); END;

CREATE TABLE activity (
  work_id TEXT NOT NULL, episode_id TEXT NOT NULL,
  local_day TEXT NOT NULL CHECK(date(local_day) IS local_day),
  kind TEXT NOT NULL CHECK(kind IN ('script','production')),
  PRIMARY KEY(work_id,episode_id,local_day,kind),
  FOREIGN KEY(work_id,episode_id) REFERENCES episodes(work_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX activity_days ON activity(local_day,kind);

-- 只保存安全存储引用。切换模型只更新 default_chat，不在各个会话中分别存默认值。
CREATE TABLE chat_models (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  provider TEXT NOT NULL,
  preset_key TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  model TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  secret_ref TEXT,
  proxy_mode TEXT NOT NULL DEFAULT 'direct' CHECK(proxy_mode IN ('direct','global','independent')),
  proxy_address TEXT,
  CHECK(proxy_mode<>'independent' OR length(trim(coalesce(proxy_address,'')))>0)
) STRICT;
CREATE TABLE preferences (
  id INTEGER PRIMARY KEY CHECK(id=1),
  default_chat TEXT REFERENCES chat_models(id),
  global_proxy TEXT,
  workspace_id TEXT,
  speech_secret_ref TEXT,
  speech_proxy_mode TEXT NOT NULL DEFAULT 'direct' CHECK(speech_proxy_mode IN ('direct','global','independent')),
  speech_proxy_address TEXT,
  work_root TEXT NOT NULL DEFAULT 'D:\FoleyStage' CHECK(length(trim(work_root))>0),
  export_format TEXT NOT NULL DEFAULT 'wav' CHECK(export_format IN ('wav','mp3_320','flac','stems')),
  loudness_target INTEGER DEFAULT -16 CHECK(loudness_target IN (-16,-14)),
  with_lrc INTEGER NOT NULL DEFAULT 1 CHECK(with_lrc IN (0,1)),
  cache_cleared_at INTEGER,
  skip_startup_check INTEGER NOT NULL DEFAULT 0 CHECK(skip_startup_check IN (0,1)),
  CHECK((workspace_id IS NULL AND speech_secret_ref IS NULL) OR
    (length(trim(coalesce(workspace_id,'')))>0 AND length(trim(coalesce(speech_secret_ref,'')))>0)),
  CHECK(speech_proxy_mode<>'independent' OR length(trim(coalesce(speech_proxy_address,'')))>0)
) STRICT;
INSERT INTO preferences(id) VALUES(1);
CREATE TRIGGER first_default AFTER INSERT ON chat_models BEGIN
  UPDATE preferences SET default_chat=NEW.id WHERE default_chat IS NULL;
END;

CREATE TRIGGER replace_default BEFORE DELETE ON chat_models
WHEN OLD.id=(SELECT default_chat FROM preferences WHERE id=1) BEGIN
  UPDATE preferences SET default_chat=(
    SELECT id FROM chat_models WHERE id<>OLD.id
    ORDER BY CASE WHEN preset_key IS NULL THEN 0 WHEN provider='deepseek' THEN 1 ELSE 2 END,sort_order,id LIMIT 1
  ) WHERE id=1;
END;

-- 外键保证文件存在，以下检查约束资产种类。不可变的历史记录只需拦截 INSERT。
CREATE TRIGGER generation_jobs_asset_insert BEFORE INSERT ON generation_jobs
WHEN (SELECT kind FROM assets WHERE id=NEW.result_asset_id)<>'audio'
BEGIN SELECT RAISE(ABORT,'generation_jobs 资产类型不符'); END;
CREATE TRIGGER generation_jobs_asset_update BEFORE UPDATE OF result_asset_id ON generation_jobs
WHEN (SELECT kind FROM assets WHERE id=NEW.result_asset_id)<>'audio'
BEGIN SELECT RAISE(ABORT,'generation_jobs 资产类型不符'); END;
CREATE TRIGGER voices_asset_insert BEFORE INSERT ON voices
WHEN (SELECT kind FROM assets WHERE id=NEW.sample_asset_id)<>'audio'
  OR (SELECT kind FROM assets WHERE id=NEW.clone_source_id)<>'audio'
  OR (SELECT kind FROM assets WHERE id=NEW.avatar_asset_id)<>'image'
BEGIN SELECT RAISE(ABORT,'voices 资产类型不符'); END;
CREATE TRIGGER voices_asset_update BEFORE UPDATE OF sample_asset_id,clone_source_id,avatar_asset_id ON voices
WHEN (SELECT kind FROM assets WHERE id=NEW.sample_asset_id)<>'audio'
  OR (SELECT kind FROM assets WHERE id=NEW.clone_source_id)<>'audio'
  OR (SELECT kind FROM assets WHERE id=NEW.avatar_asset_id)<>'image'
BEGIN SELECT RAISE(ABORT,'voices 资产类型不符'); END;
CREATE TRIGGER characters_asset_insert BEFORE INSERT ON characters
WHEN (SELECT kind FROM assets WHERE id=NEW.avatar_asset_id)<>'image'
BEGIN SELECT RAISE(ABORT,'characters 资产类型不符'); END;
CREATE TRIGGER characters_asset_update BEFORE UPDATE OF avatar_asset_id ON characters
WHEN (SELECT kind FROM assets WHERE id=NEW.avatar_asset_id)<>'image'
BEGIN SELECT RAISE(ABORT,'characters 资产类型不符'); END;
CREATE TRIGGER works_asset_insert BEFORE INSERT ON works
WHEN (SELECT kind FROM assets WHERE id=NEW.cover_asset_id)<>'image'
BEGIN SELECT RAISE(ABORT,'works 资产类型不符'); END;
CREATE TRIGGER works_asset_update BEFORE UPDATE OF cover_asset_id ON works
WHEN (SELECT kind FROM assets WHERE id=NEW.cover_asset_id)<>'image'
BEGIN SELECT RAISE(ABORT,'works 资产类型不符'); END;
CREATE TRIGGER voice_refs_asset_insert BEFORE INSERT ON voice_refs
WHEN (SELECT kind FROM assets WHERE id=NEW.asset_id)<>'audio'
BEGIN SELECT RAISE(ABORT,'voice_refs 资产类型不符'); END;
CREATE TRIGGER sound_cues_asset_insert BEFORE INSERT ON sound_cues
WHEN (SELECT kind FROM assets WHERE id=NEW.asset_id)<>'audio'
BEGIN SELECT RAISE(ABORT,'sound_cues 资产类型不符'); END;
CREATE TRIGGER recordings_asset_insert BEFORE INSERT ON recordings
WHEN (SELECT kind FROM assets WHERE id=NEW.asset_id)<>'audio'
BEGIN SELECT RAISE(ABORT,'recordings 资产类型不符'); END;
CREATE TRIGGER mixes_asset_insert BEFORE INSERT ON mixes
WHEN (SELECT kind FROM assets WHERE id=NEW.master_asset_id)<>'audio'
BEGIN SELECT RAISE(ABORT,'mixes 资产类型不符'); END;
CREATE TRIGGER exports_asset_insert BEFORE INSERT ON exports
WHEN (SELECT kind FROM assets WHERE id=NEW.audio_asset_id)<>'audio'
BEGIN SELECT RAISE(ABORT,'exports 资产类型不符'); END;

-- 作品内的聊天和创作任务。id 即 operationId。付费音频只由 requests / generation_jobs 调度。
-- 基线只留版本、选择范围和依赖摘要。正文及候选改动留在对应业务草稿中。
CREATE TABLE ai_runs (
  id TEXT PRIMARY KEY CHECK(length(trim(id))>0),
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  episode_id TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('discussion','story','cast','voice_prompt','prepare','director')),
  input_hash TEXT NOT NULL CHECK(length(trim(input_hash))>0),
  base_json TEXT NOT NULL CHECK(json_valid(base_json) AND json_extract(base_json,'$.schemaVersion') IS 1
    AND length(base_json)<=262144),
  attempt INTEGER NOT NULL DEFAULT 1 CHECK(attempt>=1),
  state TEXT NOT NULL DEFAULT 'running' CHECK(state IN ('running','paused','succeeded','failed','cancelled','stale')),
  reason_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL CHECK(updated_at>=created_at),
  CHECK(kind NOT IN ('prepare','director') OR episode_id IS NOT NULL),
  FOREIGN KEY(work_id,episode_id) REFERENCES episodes(work_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX ai_runs_scope ON ai_runs(work_id,episode_id,updated_at DESC);
CREATE INDEX ai_runs_pending ON ai_runs(state,updated_at) WHERE state IN ('running','paused');
-- 同集只允许一个准备任务占用草稿，重新规划前须终止旧任务。
CREATE UNIQUE INDEX ai_prepare_owner ON ai_runs(work_id,episode_id)
  WHERE kind='prepare' AND state IN ('running','paused');

-- 每次实际调用独立留痕。step_no 在同一 run 内递增，恢复后沿用序列。
-- checkpoint 是已验收分块的索引。单次模型返回成功不代表该分块已落稿。
CREATE TABLE ai_steps (
  run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE,
  step_no INTEGER NOT NULL CHECK(step_no>0),
  attempt INTEGER NOT NULL CHECK(attempt>=1),
  phase TEXT NOT NULL CHECK(length(trim(phase))>0),
  chunk_key TEXT NOT NULL CHECK(length(trim(chunk_key))>0),
  kind TEXT NOT NULL CHECK(kind IN ('model','tool','summary','checkpoint')),
  provider TEXT,
  model TEXT,
  tool_name TEXT,
  request_id TEXT,
  state TEXT NOT NULL DEFAULT 'running' CHECK(state IN ('running','succeeded','failed','cancelled','interrupted')),
  input_tokens INTEGER CHECK(input_tokens>=0),
  output_tokens INTEGER CHECK(output_tokens>=0),
  total_tokens INTEGER CHECK(total_tokens>=0),
  checkpoint_json TEXT CHECK(checkpoint_json IS NULL OR (json_valid(checkpoint_json)
    AND json_extract(checkpoint_json,'$.schemaVersion') IS 1 AND length(checkpoint_json)<=65536)),
  error_code TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER CHECK(finished_at>=started_at),
  prompt_version TEXT,
  first_response_ms INTEGER CHECK(first_response_ms IS NULL OR first_response_ms>=0),
  context_meta_json TEXT CHECK(context_meta_json IS NULL OR json_valid(context_meta_json)),
  PRIMARY KEY(run_id,step_no),
  CHECK((state='running')=(finished_at IS NULL)),
  CHECK((kind='checkpoint')=(checkpoint_json IS NOT NULL)),
  CHECK(kind<>'checkpoint' OR state='succeeded'),
  CHECK((kind='tool' AND length(trim(coalesce(tool_name,'')))>0) OR (kind<>'tool' AND tool_name IS NULL)),
  CHECK((kind IN ('model','summary') AND length(trim(coalesce(provider,'')))>0 AND length(trim(coalesce(model,'')))>0)
    OR (kind IN ('tool','checkpoint') AND provider IS NULL AND model IS NULL AND request_id IS NULL
      AND input_tokens IS NULL AND output_tokens IS NULL AND total_tokens IS NULL))
) STRICT;
CREATE UNIQUE INDEX ai_completed_chunks ON ai_steps(run_id,phase,chunk_key) WHERE kind='checkpoint';
CREATE INDEX ai_open_steps ON ai_steps(run_id) WHERE state='running';

CREATE TRIGGER ai_runs_start BEFORE INSERT ON ai_runs
WHEN NEW.state<>'running' OR NEW.attempt<>1
BEGIN SELECT RAISE(ABORT,'AI 任务须从首次执行开始'); END;
-- 避免 INSERT OR REPLACE 通过隐式删除绕开同集互斥或覆盖已有调用记录。
CREATE TRIGGER ai_runs_kept BEFORE DELETE ON ai_runs
WHEN EXISTS(SELECT 1 FROM works WHERE id=OLD.work_id) AND (OLD.episode_id IS NULL OR
  EXISTS(SELECT 1 FROM episodes WHERE work_id=OLD.work_id AND id=OLD.episode_id))
BEGIN SELECT RAISE(ABORT,'AI 任务随作品或单集清理'); END;
CREATE TRIGGER ai_runs_transition BEFORE UPDATE ON ai_runs BEGIN
  SELECT CASE WHEN NEW.id<>OLD.id OR NEW.work_id<>OLD.work_id OR NEW.episode_id IS NOT OLD.episode_id
    OR NEW.kind<>OLD.kind OR NEW.input_hash<>OLD.input_hash OR NEW.base_json<>OLD.base_json
    OR NEW.created_at<>OLD.created_at OR NEW.updated_at<OLD.updated_at
    THEN RAISE(ABORT,'AI 任务身份或基线不可变，时间不可回退') END;
  SELECT CASE WHEN NOT (
    (OLD.state='running' AND NEW.attempt=OLD.attempt)
    OR (OLD.state='paused' AND NEW.state='running' AND NEW.attempt=OLD.attempt+1)
    OR (OLD.state='paused' AND NEW.state IN ('cancelled','stale','failed') AND NEW.attempt=OLD.attempt)
  ) THEN RAISE(ABORT,'AI 任务状态或执行轮次无效') END;
  SELECT CASE WHEN NEW.state<>'running' AND EXISTS(
    SELECT 1 FROM ai_steps WHERE run_id=OLD.id AND state='running'
  ) THEN RAISE(ABORT,'请先结束执行中的 AI 步骤') END;
END;
CREATE TRIGGER ai_steps_start BEFORE INSERT ON ai_steps BEGIN
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM ai_runs WHERE id=NEW.run_id AND state='running' AND attempt=NEW.attempt
  ) THEN RAISE(ABORT,'AI 任务已停止或执行轮次过期') END;
  SELECT CASE WHEN NEW.step_no<=coalesce((SELECT max(step_no) FROM ai_steps WHERE run_id=NEW.run_id),0)
    THEN RAISE(ABORT,'AI 步骤序号须递增') END;
END;
CREATE TRIGGER ai_steps_finish BEFORE UPDATE ON ai_steps
WHEN OLD.state<>'running' OR NEW.run_id<>OLD.run_id OR NEW.step_no<>OLD.step_no OR NEW.attempt<>OLD.attempt
  OR NEW.phase<>OLD.phase OR NEW.chunk_key<>OLD.chunk_key OR NEW.kind<>OLD.kind
  OR NEW.provider IS NOT OLD.provider OR NEW.model IS NOT OLD.model OR NEW.tool_name IS NOT OLD.tool_name
  OR NEW.started_at<>OLD.started_at
BEGIN SELECT RAISE(ABORT,'AI 步骤身份与已结束的记录不可改写'); END;
CREATE TRIGGER ai_steps_kept BEFORE DELETE ON ai_steps
WHEN EXISTS(SELECT 1 FROM ai_runs WHERE id=OLD.run_id)
BEGIN SELECT RAISE(ABORT,'AI 步骤随任务清理'); END;

-- 统一后台制作流水线主表（涵盖单段试制、整集制作、局部返录与纯混音）。
-- 同集同时仅允许存在一条活跃制作任务，防止并发提交与重复计费。
CREATE TABLE production_runs (
  id TEXT PRIMARY KEY CHECK(length(trim(id)) > 0),
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  episode_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('trial','episode')),
  segment_id TEXT,
  force_rerecord INTEGER NOT NULL DEFAULT 0 CHECK(force_rerecord IN (0,1)),
  mode TEXT NOT NULL CHECK(mode IN ('record_and_mix','remix_only','trial_record','trial_reuse')),
  workspace_id TEXT NOT NULL DEFAULT '',
  base_script_rev INTEGER NOT NULL CHECK(base_script_rev > 0),
  current_script_rev INTEGER NOT NULL CHECK(current_script_rev >= base_script_rev),
  approved_scope_hash TEXT NOT NULL CHECK(length(trim(approved_scope_hash)) > 0),
  manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json) AND json_extract(manifest_json,'$.schemaVersion') IS 1),
  quote_id TEXT REFERENCES quotes(id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'planned' CHECK(state IN (
    'planned','running_sfx','verifying_scope','running_speech','mixing',
    'succeeded','paused','stopped','scope_changed','failed','cancelled'
  )),
  approved_at INTEGER,
  consent_at INTEGER,
  expires_at INTEGER NOT NULL,
  reason_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL CHECK(updated_at >= created_at),
  finished_at INTEGER CHECK(finished_at IS NULL OR finished_at >= created_at),
  CHECK((scope = 'trial') = (segment_id IS NOT NULL)),
  FOREIGN KEY(work_id, episode_id) REFERENCES episodes(work_id, id) ON DELETE CASCADE
) STRICT;

CREATE UNIQUE INDEX production_runs_active ON production_runs(work_id, episode_id)
  WHERE state IN ('running_sfx','verifying_scope','running_speech','mixing');

CREATE INDEX production_runs_episode ON production_runs(work_id, episode_id, updated_at DESC);

CREATE TABLE production_run_effects (
  run_id TEXT NOT NULL REFERENCES production_runs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK(ordinal > 0),
  prompt_key TEXT NOT NULL CHECK(length(trim(prompt_key)) > 0),
  cue_ids_json TEXT NOT NULL CHECK(json_valid(cue_ids_json) AND json_type(cue_ids_json) IS 'array'),
  prompt TEXT NOT NULL CHECK(length(trim(prompt)) > 0),
  seconds INTEGER NOT NULL CHECK(seconds > 0),
  generation_job_id TEXT REFERENCES generation_jobs(id) ON DELETE SET NULL,
  retry_job_id TEXT REFERENCES generation_jobs(id) ON DELETE SET NULL,
  library_item_id TEXT REFERENCES library_items(id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'planned' CHECK(state IN ('planned','sending','received','ready','attached','failed','unknown','cancelled')),
  error_message TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(run_id, ordinal)
) STRICT;

-- 未落库云端候选音色的安全清理审计表（避免误删已保存、已绑定或仍被引用的音色）。
CREATE TABLE job_cloud_deletions (
  job_id TEXT PRIMARY KEY REFERENCES generation_jobs(id),
  remote_id TEXT NOT NULL CHECK(length(trim(remote_id)) > 0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id)) > 0),
  deleted_at INTEGER NOT NULL
) STRICT;

-- v5 speech engines
-- 旧版内置音色也属于千问历史工程，不能按 builtin 推断成方舟。
ALTER TABLE works ADD COLUMN speech_engine TEXT NOT NULL DEFAULT 'qwen' CHECK(speech_engine IN ('qwen','ark'));
ALTER TABLE works ADD COLUMN speech_engine_locked INTEGER NOT NULL DEFAULT 0 CHECK(speech_engine_locked IN (0,1));
ALTER TABLE voices ADD COLUMN speech_engine TEXT NOT NULL DEFAULT 'qwen'
  CHECK(speech_engine='qwen' OR (speech_engine='ark' AND kind='builtin'));
DROP INDEX voices_identity;
CREATE UNIQUE INDEX voices_identity ON voices(speech_engine,coalesce(workspace_id,''),model,remote_id,version);
CREATE TRIGGER voice_engine_fixed BEFORE UPDATE OF speech_engine ON voices
BEGIN SELECT RAISE(ABORT,'音色平台不可变更'); END;
CREATE TRIGGER character_engine_insert BEFORE INSERT ON characters WHEN NEW.voice_id IS NOT NULL
  AND (SELECT speech_engine FROM voices WHERE id=NEW.voice_id)<>(SELECT speech_engine FROM works WHERE id=NEW.work_id)
BEGIN SELECT RAISE(ABORT,'音色与作品配音引擎不匹配'); END;
CREATE TRIGGER character_engine_update BEFORE UPDATE OF voice_id ON characters WHEN NEW.voice_id IS NOT NULL
  AND (SELECT speech_engine FROM voices WHERE id=NEW.voice_id)<>(SELECT speech_engine FROM works WHERE id=NEW.work_id)
BEGIN SELECT RAISE(ABORT,'音色与作品配音引擎不匹配'); END;

UPDATE works SET speech_engine_locked=1 WHERE id IN (
  SELECT q.work_id FROM recordings a JOIN requests r ON a.request_id=r.id JOIN quotes q ON r.quote_id=q.id
);
CREATE TRIGGER lock_recorded_engine AFTER UPDATE OF state ON requests WHEN NEW.state='ready'
BEGIN
  UPDATE works SET speech_engine_locked=1
    WHERE id=(SELECT work_id FROM quotes WHERE id=NEW.quote_id) AND speech_engine_locked=0;
END;
CREATE TRIGGER keep_recorded_engine BEFORE UPDATE OF speech_engine_locked,speech_engine ON works
WHEN OLD.speech_engine_locked=1 AND (NEW.speech_engine_locked=0 OR NEW.speech_engine<>OLD.speech_engine)
BEGIN SELECT RAISE(ABORT,'首段录音完成后不可更换配音引擎'); END;
CREATE TRIGGER check_engine_change BEFORE UPDATE OF speech_engine ON works
WHEN NEW.speech_engine<>OLD.speech_engine AND (
  EXISTS(SELECT 1 FROM characters WHERE work_id=OLD.id AND voice_id IS NOT NULL)
  OR EXISTS(SELECT 1 FROM production_runs WHERE work_id=OLD.id
    AND state IN ('running_sfx','verifying_scope','running_speech','mixing'))
  OR EXISTS(SELECT 1 FROM requests r JOIN quotes q ON r.quote_id=q.id
    WHERE q.work_id=OLD.id AND r.state IN ('sending','unknown','received')))
BEGIN SELECT RAISE(ABORT,'请先处理在途录音并解除原引擎的音色绑定'); END;

-- 现有报价、参考干声和制作单只支持百炼。方舟编译器接入前不可借用千问通道。
CREATE TRIGGER qwen_quote_engine BEFORE INSERT ON quotes
WHEN (SELECT speech_engine FROM works WHERE id=NEW.work_id)<>NEW.engine
BEGIN SELECT RAISE(ABORT,'作品与千问报价不匹配'); END;
CREATE TRIGGER qwen_run_engine BEFORE INSERT ON production_runs
WHEN (SELECT speech_engine FROM works WHERE id=NEW.work_id)<>coalesce(json_extract(NEW.manifest_json,'$.engine'),'qwen')
BEGIN SELECT RAISE(ABORT,'作品与千问制作单不匹配'); END;
CREATE TRIGGER qwen_dispatch_engine BEFORE UPDATE OF state ON requests WHEN NEW.state='sending'
  AND NOT EXISTS(SELECT 1 FROM works w JOIN quotes q ON w.id=q.work_id
    WHERE q.id=NEW.quote_id AND w.speech_engine=q.engine
      AND (q.engine='qwen' OR (NEW.model=json_extract(q.manifest_json,'$.model')
        AND NEW.model=json_extract(NEW.compiled_input_json,'$.request.model')
        AND q.account_scope=json_extract(NEW.compiled_input_json,'$.accountScope'))))
BEGIN SELECT RAISE(ABORT,'配音引擎已变更，请重新预检'); END;
-- end v5
COMMIT;
