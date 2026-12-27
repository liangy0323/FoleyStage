<template>
  <base-page editor>
    <template #header>
      <base-page-header
        :title="title"
        :meta="segment ? '第 ' + segment.number + ' 段' : '台词归属校对'"
        :back-label="returnToStage ? '返回导演台' : '返回作品空间'"
        @back="!busy && emit('back')"
      />
    </template>
    <section class="review" aria-label="台词归属校对">
      <header>
        <div>
          <h2>谁说了哪句话？</h2>
          <p>点击台词查看原文和前后句。改派、拆分会自动保存，确认后再选声录制。</p>
        </div>
        <nav aria-label="校对视图">
          <button
            v-for="item in views"
            :key="item.id"
            type="button"
            :aria-pressed="mode === item.id"
            @click="changeView(item.id)"
          >
            {{ item.label }}
          </button>
        </nav>
      </header>
      <div v-if="selected.length" class="review__batch">
        已选 {{ selected.length }} 句
        <select v-model="batchId" aria-label="批量改派角色" :disabled="busy">
          <option value="">选择角色</option>
          <option v-for="role in roles" :key="role.id" :value="role.id">{{ role.name }}</option>
        </select>
        <base-button
          variant="primary"
          size="xs"
          :disabled="busy || !batchId || selected.length > 500"
          @click="assignBatch"
          >批量改派</base-button
        >
        <base-button variant="ghost" size="xs" :disabled="busy" @click="selected = []">清空选择</base-button>
        <span v-if="selected.length > 500">每次最多修改 500 句</span>
      </div>
      <div ref="list" class="review__list">
        <p v-if="!groups.length" class="review__empty">重点核对已完成。可切换至「全部台词」继续检查。</p>
        <details v-for="group in groups" :key="mode + group.key" :open="mode !== 'role'">
          <summary>
            {{ group.name }} <small>{{ group.rows.length }} 句</small>
          </summary>
          <article
            v-for="{ line, check } in group.rows"
            :key="line.id"
            :data-line="line.id"
            :class="{ active: expanded === line.id }"
          >
            <label
              ><input
                v-model="selected"
                type="checkbox"
                :value="line.id"
                :aria-label="'选择第 ' + line.position + ' 句'"
                :disabled="busy"
              />{{ line.position }}</label
            >
            <select
              :value="line.characterId ?? ''"
              :disabled="busy"
              :aria-label="'第 ' + line.position + ' 句说话人'"
              @change="assign(line, $event)"
            >
              <option v-if="!line.characterId" disabled value="">{{ line.unresolvedName || '待确认' }}</option>
              <option v-for="role in roles" :key="role.id" :value="role.id">{{ role.name }}</option>
              <option value="__create">＋ 新建角色</option>
            </select>
            <div class="review__copy">
              <button type="button" class="review__line" :aria-expanded="expanded === line.id" @click="expand(line.id)">
                {{ line.body }}
              </button>
              <p v-if="check.confirmed">已确认{{ line.manualFields.includes('speaker') ? ' · 人工指定' : '' }}</p>
              <p v-else-if="check.kept">已保留原判</p>
              <p v-else-if="check.reason || check.changed" :class="{ warn: check.level !== 'clear' }">
                <strong v-if="required(check)">须处理 · </strong>{{ check.reason || '台词或归属已调整，请核对。' }}
              </p>
              <div v-if="!check.confirmed && !check.kept && check.level !== 'clear'" class="review__tools">
                <base-button
                  v-if="check.suggestedId && names.has(check.suggestedId)"
                  :disabled="busy"
                  variant="secondary"
                  size="xs"
                  @click="update(line.id, check.suggestedId)"
                  >采纳建议 · {{ names.get(check.suggestedId) }}</base-button
                >
                <base-button
                  v-if="check.level !== 'unassigned'"
                  :disabled="busy"
                  variant="ghost"
                  size="xs"
                  @click="keep(line.id)"
                  >保留原判</base-button
                >
              </div>
            </div>
            <div class="review__tools">
              <base-button v-if="mode === 'role'" size="xs" variant="ghost" @click="locate(line.id)"
                >回到场次</base-button
              >
              <base-button size="xs" variant="ghost" @click="expand(line.id)">{{
                expanded === line.id ? '收起' : '原文'
              }}</base-button>
              <base-button size="xs" variant="ghost" :disabled="busy || line.body.length < 2" @click="beginSplit(line)"
                >拆分</base-button
              >
            </div>
            <div v-if="expanded === line.id" class="review__source">
              <template v-if="creating">
                <form @submit.prevent="createRole(line.id)">
                  <input v-model.trim="newRole" placeholder="输入角色名称" maxlength="64" aria-label="新角色名称" />
                  <base-button size="xs" type="submit" variant="primary" :disabled="busy || !newRole"
                    >新建并改派</base-button
                  >
                  <base-button size="xs" variant="ghost" @click="creating = false">取消</base-button>
                </form>
              </template>
              <div v-if="split" class="review__split">
                <strong>点击文字设置分界，也可拖动滑块</strong>
                <div>
                  <button
                    v-for="(char, i) in split.chars"
                    :key="i"
                    type="button"
                    :class="{ left: i < split.cut }"
                    @click="split.cut = Math.min(i + 1, split.chars.length - 1)"
                  >
                    {{ char.segment }}
                  </button>
                </div>
                <input
                  v-model.number="split.cut"
                  type="range"
                  min="1"
                  :max="split.chars.length - 1"
                  aria-label="拆分位置"
                />
                <div v-for="field in halves" :key="field">
                  <select v-model="split[field]" :aria-label="field === 'first' ? '前半句角色' : '后半句角色'">
                    <option value="" disabled>指定角色</option>
                    <option v-for="role in roles" :key="role.id" :value="role.id">{{ role.name }}</option>
                  </select>
                  {{ field === 'first' ? line.body.slice(0, cutOffset) : line.body.slice(cutOffset) }}
                </div>
                <div>
                  <base-button
                    size="xs"
                    variant="primary"
                    :disabled="busy || !split.first || !split.second"
                    @click="saveSplit(line.id)"
                    >确认拆分</base-button
                  >
                  <base-button size="xs" variant="ghost" :disabled="busy" @click="split = null">取消</base-button>
                </div>
              </div>
              <strong>原稿出处</strong>
              <p v-for="(source, idx) in excerpts(line)" :key="idx">
                {{ source.before }}<mark>{{ source.text }}</mark
                >{{ source.after }}
              </p>
              <p v-if="!excerpts(line).length">本句没有逐字原稿引用，请对照前后句核实。</p>
              <p v-if="line.attributionEvidence">编剧依据 · {{ line.attributionEvidence }}</p>
              <p v-for="neighbor in neighbors(line)" :key="neighbor.id">
                第 {{ neighbor.position }} 句 · {{ names.get(neighbor.characterId ?? '') || '待确认' }} ·
                {{ neighbor.body }}
              </p>
            </div>
          </article>
        </details>
      </div>
      <footer>
        <div>
          <p v-if="error" class="warn" role="alert">{{ error }}</p>
          <button v-if="blockers.length" type="button" class="warn" @click="locate(blockers[0].line.id)">
            还有 {{ blockers.length }} 句须处理 · 定位第 {{ blockers[0].line.position }} 句
          </button>
          <p v-else>
            {{ rows.length }} 句 · {{ pending.length ? '确认时将保留其余疑点的当前归属' : '没有未处理的署名冲突' }}
          </p>
        </div>
        <base-button
          variant="primary"
          :loading="busy"
          :disabled="!!blockers.length || !!split || creating || !rows.length"
          @click="confirm"
          >{{ segment ? '确认本段归属，核对试制范围' : '确认台词归属，进入导演台' }}</base-button
        >
      </footer>
    </section>
  </base-page>
</template>
<script setup lang="ts">
import type { EpisodeLine, EpisodeStudioDetail, SpeakerReviewLine } from '@foleystage/shared';
import { getEpisodesService, extractWorkErrorMessage } from '@/services';
import { useWorkbenchStore } from '@/stores';

interface Props {
  detail: EpisodeStudioDetail;
  title: string;
  focus?: string;
  segment?: { id: string; number: number };
  returnToStage: boolean;
}
interface Emits {
  updated: [detail: EpisodeStudioDetail];
  confirmed: [];
  back: [];
}
const props = defineProps<Props>();
const emit = defineEmits<Emits>();
const store = useWorkbenchStore();
const busy = ref(false);
const error = ref('');
const selected = ref<string[]>([]);
const batchId = ref('');
const expanded = ref('');
const creating = ref(false);
const newRole = ref('');
const list = useTemplateRef<HTMLElement>('list');
const roles = computed(() => props.detail.work.characters);
const names = computed(() => new Map(roles.value.map((role) => [role.id, role.name])));
const locator = () => ({
  workId: props.detail.work.id,
  episodeId: props.detail.episode.id,
  baseScriptRev: props.detail.episode.scriptRev!,
});
const rows = computed(() => {
  const target = props.segment && props.detail.segments.find((s) => s.id === props.segment?.id);
  const reviews = new Map(props.detail.speakerReview?.lines.map((r) => [r.lineId, r]));
  return props.detail.lines
    .filter((line) => !props.segment || target?.lineIds.includes(line.id))
    .map((line) => ({ line, check: reviews.get(line.id)! }));
});
const required = (r: SpeakerReviewLine) =>
  !r.confirmed && (r.level === 'unassigned' || (r.level === 'conflict' && !r.kept));
const pending = computed(() =>
  rows.value.filter(({ check }) => !check.confirmed && !check.kept && (check.level !== 'clear' || check.changed))
);
const blockers = computed(() => pending.value.filter(({ check }) => required(check)));
const views = computed(
  () =>
    [
      { id: 'pending', label: '重点核对 ' + pending.value.length },
      { id: 'all', label: '全部台词 ' + rows.value.length },
      { id: 'role', label: '按角色看' },
    ] as const
);
const mode = ref<(typeof views.value)[number]['id']>(!props.focus && pending.value.length ? 'pending' : 'all');
const groups = computed(() => {
  const result = new Map<string, { key: string; name: string; rows: typeof rows.value }>();
  for (const row of mode.value === 'pending' ? pending.value : rows.value) {
    const { line } = row;
    const key = mode.value === 'role' ? (line.characterId ?? '') : line.sceneId;
    if (!result.has(key)) {
      const name =
        mode.value === 'role'
          ? (names.value.get(key) ?? '未指定角色')
          : '第 ' + (props.detail.scenes.findIndex((s) => s.id === key) + 1) + ' 场';
      result.set(key, { key, name, rows: [] });
    }
    result.get(key)!.rows.push(row);
  }
  return [...result.values()];
});
const halves = ['first', 'second'] as const;
const split = ref<{ chars: { index: number; segment: string }[]; cut: number; first: string; second: string } | null>(
  null
);
const cutOffset = computed(() => split.value?.chars[split.value.cut]?.index ?? 0);
function expand(id: string) {
  expanded.value = expanded.value === id ? '' : id;
  creating.value = false;
  split.value = null;
}
function changeView(view: typeof mode.value) {
  expand('');
  mode.value = view;
  if (list.value) list.value.scrollTop = 0;
}
async function locate(id: string) {
  changeView('all');
  expanded.value = id;
  await nextTick();
  const el = list.value?.querySelector<HTMLElement>('article[data-line="' + CSS.escape(id) + '"]');
  if (el?.parentElement instanceof HTMLDetailsElement) el.parentElement.open = true;
  el?.scrollIntoView({ block: 'center' });
}
onMounted(() => {
  if (props.focus) void locate(props.focus);
});
const neighbors = (line: EpisodeLine) =>
  props.detail.lines.slice(Math.max(0, line.position - 2), line.position + 1).filter((l) => l.id !== line.id);
function excerpts(line: EpisodeLine) {
  const text = props.detail.episode.manuscriptBody;
  const offset = props.detail.manuscriptStart ?? 0;
  return line.sources.flatMap((s) => {
    if (s.startOffset === null || s.endOffset === null) return [];
    const start = s.startOffset - offset;
    const end = s.endOffset - offset;
    return [
      {
        before: text.slice(Math.max(0, start - 80), start),
        text: text.slice(start, end),
        after: text.slice(end, end + 80),
      },
    ];
  });
}
async function persist(action: () => Promise<EpisodeStudioDetail>, done = false) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const next = await action();
    emit('updated', next);
    expand('');
    selected.value = [];
    void store.syncAfterEpisodeChange(true, false).catch(() => undefined);
    await nextTick();
    if (mode.value === 'pending' && !pending.value.length) changeView('all');
    if (done) emit('confirmed');
  } catch (e) {
    error.value = extractWorkErrorMessage(e, '保存校对结果失败，请重试。');
  } finally {
    busy.value = false;
  }
}
function assign(line: EpisodeLine, event: Event) {
  const select = event.target as HTMLSelectElement;
  const value = select.value;
  select.value = line.characterId ?? '';
  if (value === '__create') {
    split.value = null;
    expanded.value = line.id;
    newRole.value = line.unresolvedName ?? '';
    creating.value = true;
  } else if (value && value !== line.characterId) void update(line.id, value);
}
const createRole = (lineId: string) =>
  persist(() => getEpisodesService().updateLine({ ...locator(), lineId, newCharacterName: newRole.value }));
const update = (lineId: string, characterId: string) =>
  persist(() => getEpisodesService().updateLine({ ...locator(), lineId, characterId }));
const assignBatch = () =>
  persist(() =>
    getEpisodesService().batchAssignSpeaker({
      ...locator(),
      characterId: batchId.value,
      lineIds: selected.value,
      includeAssigned: true,
    })
  );
const keep = (lineId: string) =>
  persist(() => getEpisodesService().reviewSpeakers({ ...locator(), action: 'keep', lineId }));
const confirm = () =>
  persist(
    () => getEpisodesService().reviewSpeakers({ ...locator(), action: 'confirm', segmentId: props.segment?.id }),
    true
  );
function beginSplit(line: EpisodeLine) {
  const chars = [...new Intl.Segmenter().segment(line.body)].map(({ segment, index }) => ({ segment, index }));
  if (chars.length < 2) return;
  creating.value = false;
  expanded.value = line.id;
  const quote = chars.findIndex((char) => /[“「『"]/u.test(char.segment));
  split.value = {
    chars,
    cut: quote > 0 ? quote : Math.floor(chars.length / 2),
    first: line.characterId ?? '',
    second: '',
  };
}
function saveSplit(lineId: string) {
  const current = split.value;
  if (!current) return;
  void persist(() =>
    getEpisodesService().reviewSpeakers({
      ...locator(),
      action: 'split',
      lineId,
      offset: cutOffset.value,
      firstCharacterId: current.first,
      secondCharacterId: current.second,
    })
  );
}
</script>
<style scoped lang="scss" src="./speaker-review.scss"></style>
