import type { Ref } from 'vue';
import { formatStoryProfile, type StoryProfile } from '@foleystage/shared';
import { sampleStorySource, splitStorySource } from '@/utils/modules/story-source';
import { getWorksService } from '@/services';
import { useSettingsStore } from '@/stores';
import type { StoryDraft, StoryPrefillController } from '@/types';

/** 公开资料只补空白，保留作者已填写的字段。 */
const supplementProfile = (current: StoryProfile, incoming: StoryProfile): StoryProfile => {
  const people = current.people.map((person) => ({ ...person }));
  for (const person of incoming.people) {
    const match = people.find((existing) => existing.name.trim() === person.name.trim());
    if (!match) people.push({ ...person });
    else {
      if (!match.relation.trim() && !match.evidence.trim()) match.evidence = person.evidence;
      for (const key of ['gender', 'age', 'relation'] as const) if (!match[key].trim()) match[key] = person[key];
    }
  }
  return {
    summary: current.summary.trim() ? current.summary : incoming.summary,
    tone: current.tone.trim() ? current.tone : incoming.tone,
    notes: current.notes.trim() ? current.notes : incoming.notes,
    people,
  };
};

/** 按段累计，全部成功后再交给作者核对。 */
export const useStoryPrefill = (
  props: Readonly<{ title: string; author: string; raw: string; synopsis: string; busy: boolean }>,
  draft: Ref<StoryDraft>,
  updateSynopsis: (value: string) => void
): StoryPrefillController => {
  const settings = useSettingsStore();
  const model = computed(() => settings.activeModel);
  const running = ref(0);
  const searching = ref(false);
  const taskId = ref('');
  const resultSource = ref<{ summary: string; url: string }>();
  const feedback = ref('');
  let autoSynopsis = '';
  let appliedWebDraft = '';
  const handleStop = () => {
    stopped.value = true;
  };
  const stopped = ref(false);
  const error = ref('');
  const reading = ref(false);
  const locked = computed(() => searching.value || !!running.value || props.busy || reading.value);
  const previous = ref<StoryDraft>();
  const content = computed(() => formatStoryProfile(draft.value.profile, draft.value.reference));
  const fullText = ref(false);
  const manuscript = computed(() => props.raw.trim());
  const longBook = computed(() => manuscript.value.length > 30000);
  const sampled = computed(() => longBook.value && !fullText.value);
  const selectedText = computed(() => (sampled.value ? sampleStorySource(manuscript.value) : manuscript.value));
  const source = computed(() => {
    const text = selectedText.value;
    const context = [props.synopsis.trim(), content.value].filter(Boolean).join('\n\n');
    if (text && context.length <= 36000) return { text, outline: context };
    return { text: [context, text].filter(Boolean).join('\n\n'), outline: '' };
  });
  const parts = computed(() => splitStorySource(source.value.text));
  const total = computed(() => parts.value.length);
  let revision = 0;
  const invalidate = () => {
    revision++;
    if (searching.value || running.value) stopped.value = true;
  };
  watch(
    [() => props.title, () => props.author],
    () => {
      resultSource.value = undefined;
      feedback.value = '';
      if (autoSynopsis && props.synopsis === autoSynopsis) updateSynopsis('');
      autoSynopsis = '';
      if (appliedWebDraft && previous.value) {
        if (JSON.stringify(draft.value) === appliedWebDraft) draft.value = previous.value;
        else draft.value.review = '作品名称或作者已变更，已保留你的修改，请重新核对档案。';
        previous.value = undefined;
      }
      appliedWebDraft = '';
    },
    { flush: 'sync' }
  );
  watch(
    [() => props.raw, () => props.title, () => props.author, () => props.synopsis],
    ([raw], [previousRaw]) => {
      invalidate();
      error.value = '';
      if (raw !== previousRaw) {
        fullText.value = false;
        feedback.value = '';
      }
      if (raw !== previousRaw && content.value) {
        draft.value.review = '原稿有改动。已保留现有档案，请核对是否仍然适用。';
      }
    },
    { flush: 'sync' }
  );
  watch(
    () => draft.value.reference,
    () => {
      invalidate();
      if (draft.value.reference) {
        previous.value = undefined;
        draft.value.review = '';
      }
    },
    { flush: 'sync' }
  );
  onScopeDispose(invalidate);

  const handleImport = async (event: Event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || locked.value) return;
    const version = revision;
    reading.value = true;
    error.value = '';
    try {
      if (file.size > 800000 || !/[.](txt|md|markdown)$/i.test(file.name)) throw new Error();
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()).trim();
      if (version !== revision) return;
      if (!text || text.includes('\0')) throw new Error();
      if (content.value.length + text.length + (content.value ? 2 : 0) > 200000) {
        error.value = '故事档案合计不能超过 20 万字。';
        return;
      }
      draft.value.reference = [draft.value.reference, text].filter(Boolean).join('\n\n');
    } catch {
      if (version === revision) error.value = '请选择非空的 TXT 或 MD 文件，使用 UTF-8 编码，最多 20 万字。';
    } finally {
      reading.value = false;
    }
  };

  const organize = async (web: boolean) => {
    const active = model.value;
    if (locked.value || !active?.configured || !props.title.trim()) return;
    if (web ? !props.author.trim() : !total.value) return;
    const version = revision;
    const request = {
      title: props.title.trim(),
      author: props.author.trim() || '未署名',
      providerId: active.id,
      model: active.model,
      effort: active.effort ?? null,
    };
    stopped.value = false;
    error.value = '';
    feedback.value = '';
    resultSource.value = undefined;
    try {
      if (web) {
        searching.value = true;
        taskId.value = crypto.randomUUID();
        const hit = await getWorksService().researchBook({ ...request, operationId: taskId.value, lookupOnly: true });
        if (stopped.value || version !== revision) return;
        if (!hit.ok) {
          error.value = hit.message;
          return;
        }
        if (!hit.found || !hit.summary.trim()) {
          feedback.value = '未找到匹配书名和作者的公开简介。请核对作者，或直接从原稿填写。';
          return;
        }
        resultSource.value = { summary: hit.summary, url: hit.sourceNote };
        searching.value = false;
      }
      const evidence = resultSource.value;
      const chunks = evidence ? ['【公开书目简介】\n' + evidence.summary] : parts.value;
      let outline = evidence ? '' : source.value.outline;
      for (const [index, text] of chunks.entries()) {
        running.value = index + 1;
        taskId.value = crypto.randomUUID();
        const result = await getWorksService().researchBook({
          ...request,
          operationId: taskId.value,
          manuscript: {
            text,
            outline,
            part: index + 1,
            total: chunks.length,
            ...(evidence ? { fromLookup: true } : {}),
          },
        });
        if (stopped.value || version !== revision) return;
        if (!result.ok || !result.profile) {
          error.value = result.ok ? '未获得完整档案，原有内容已保留。' : result.message;
          return;
        }
        outline = result.outlineMd;
        if (index + 1 !== chunks.length) continue;
        const before = draft.value;
        const profile = evidence ? supplementProfile(before.profile, result.profile) : result.profile;
        const reference = evidence ? before.reference : '';
        if (formatStoryProfile(profile, reference).length > 200000) {
          error.value = '合并后超过 20 万字，请精简已有大纲。';
          return;
        }
        const review =
          !web && sampled.value
            ? '仅依据原稿选段和已有资料整理，请核对人物、关系和遗漏。' + result.sourceNote
            : result.sourceNote;
        const next = { profile, reference, review };
        draft.value = next;
        previous.value = before;
        appliedWebDraft = web ? JSON.stringify(next) : '';
        if (web && !props.synopsis.trim() && profile.summary.trim()) {
          autoSynopsis = profile.summary.slice(0, 2000);
          updateSynopsis(autoSynopsis);
        }
        feedback.value = web ? '已根据公开简介补充档案，请核对人物和关系。' : '已整理故事档案，请核对人物和关系。';
      }
    } catch {
      if (!stopped.value && version === revision)
        error.value = searching.value ? '联网搜索失败，请稍后重试。' : '填写未完成，原有资料已保留。';
    } finally {
      if (stopped.value && version === revision) feedback.value = '已停止，原有资料已保留。';
      searching.value = false;
      running.value = 0;
      taskId.value = '';
    }
  };

  const handleRestore = () => {
    if (!previous.value || locked.value) return;
    if (appliedWebDraft && autoSynopsis && props.synopsis === autoSynopsis) {
      updateSynopsis('');
      autoSynopsis = '';
    }
    appliedWebDraft = '';
    resultSource.value = undefined;
    feedback.value = '';
    draft.value = previous.value;
    previous.value = undefined;
    error.value = '';
  };

  return {
    model,
    running,
    stopped,
    error,
    locked,
    previous,
    content,
    total,
    fullText,
    longBook,
    sampled,
    handleImport,
    handleOrganize: () => organize(false),
    handleSearch: () => organize(true),
    handleStop,
    taskId,
    searching,
    resultSource,
    feedback,
    handleRestore,
  };
};
