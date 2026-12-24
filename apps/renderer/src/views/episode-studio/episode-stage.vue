<template>
  <studio-progress
    v-if="prepareState"
    :title="headerTitle"
    :note="`原稿 ${episode.charCount.toLocaleString()} 字`"
    :step-index="prepareState.stepIndex"
    :status="prepareState.status"
    :completed-chunks="prepareState.completedChunks"
    :total-chunks="prepareState.totalChunks"
    :reason="prepareState.reason"
    :message="prepareState.message"
    @stop="handleStopPrepare"
    @retry="handleRetryPrepare"
    @back="handleBackToWork"
    @open-settings="handleOpenModelSettings"
  />

  <base-page v-else editor>
    <template #header>
      <base-page-header :title="headerTitle" back-label="返回作品空间" @back="handleBackToWork">
        <template #actions>
          <base-button size="sm" :disabled="isMutating" @click="showCast = true">
            <base-icon icon="Users" :size="15" aria-hidden="true" />角色管理
          </base-button>
          <base-button
            variant="primary"
            size="sm"
            :loading="isCheckingGenerate"
            :disabled="isMutating"
            @click="handleGeneratePrecheck"
          >
            <base-icon v-if="!isCheckingGenerate" icon="AudioLines" :size="15" aria-hidden="true" />生成配音
          </base-button>
          <base-button size="sm" variant="secondary" disabled title="完成整集混音后可导出成片">
            <base-icon icon="Download" :size="14" aria-hidden="true" />导出成片
          </base-button>
        </template>
      </base-page-header>
    </template>

    <div class="episode-stage">
      <section class="episode-stage__script" aria-label="表演剧本">
        <div class="episode-stage__bar">
          <strong>表演剧本</strong>
          <span class="episode-stage__summary u-tabular">
            <span>{{ segments.length }} 段 · {{ lines.length }} 句</span>
            <span><base-icon icon="AudioWaveform" :size="14" aria-hidden="true" />音效 {{ soundSummary.effects }} 处</span>
            <span><base-icon icon="Music" :size="13" aria-hidden="true" />配乐 {{ soundSummary.segments }} 段</span>
          </span>
          <base-button size="xs" variant="ghost" @click="dialog = 'source'">
            <base-icon icon="BookOpenText" :size="14" aria-hidden="true" />原稿对照
          </base-button>
        </div>

        <div v-if="issues.length" class="episode-stage__notice" role="status">
          <button type="button" class="episode-stage__pending" @click="locate(issues[0])">
            <base-icon icon="CircleAlert" :size="14" aria-hidden="true" />待处理 {{ issues.length }} 句
          </button>
          <div class="episode-stage__issues">
            <button
              v-for="group in groups"
              :key="group.kind"
              type="button"
              :class="{ 'is-active': flags[current]?.includes(group.kind) }"
              @click="focusIssue(group.kind)"
            >
              {{ group.label }} {{ group.count }}{{ group.unit }}
            </button>
          </div>
          <base-button size="xs" variant="ghost" @click="jump(-1)">
            <base-icon icon="ChevronLeft" :size="14" aria-hidden="true" />上一处
          </base-button>
          <base-button size="xs" variant="ghost" @click="jump(1)">
            下一处<base-icon icon="ChevronRight" :size="14" aria-hidden="true" />
          </base-button>
        </div>

        <div v-if="batch && batchRows.length && batchRole" class="episode-stage__batch">
          <base-icon icon="Users" :size="14" aria-hidden="true" />
          另有 {{ batchRows.length }} 句署名「{{ batch.speaker }}」
          <base-button size="xs" variant="ghost" @click="openBatch">
            一起指给{{ batchRole.name }} <base-icon icon="ChevronRight" :size="13" aria-hidden="true" />
          </base-button>
          <base-button size="xs" variant="ghost" @click="batch = null">忽略</base-button>
        </div>

        <div
          ref="scroll"
          class="episode-stage__scroll"
          @pointerdown.capture="extending = false"
          @mousedown.left.shift.prevent
          @mouseup.left="extending = false"
        >
          <template v-for="(line, i) in lines" :key="line.id">
            <div
              v-if="segmentHeads.has(i)"
              class="episode-stage__segment"
              :class="{
                'is-current':
                  current >= i && current <= i + segmentHeads.get(i)!.lineIds.length - 1,
              }"
            >
              <base-icon icon="AudioLines" :size="15" aria-hidden="true" />
              <strong>第 {{ segmentHeads.get(i)!.number }} 段</strong>
              <span class="episode-stage__people">{{ segmentHeads.get(i)!.names }}</span>
              <small class="u-tabular">
                {{
                  segmentHeads.get(i)!.lineIds.length === 1
                    ? '独录'
                    : `${segmentHeads.get(i)!.lineIds.length} 句连录`
                }}
                · 约 {{ segmentHeads.get(i)!.durationSec }} 秒
              </small>
            </div>

            <div
              v-if="segmentHeads.has(i) && segmentHeads.get(i)!.sceneSound"
              class="episode-stage__soundscape"
            >
              <base-icon icon="AudioLines" :size="14" aria-hidden="true" />
              随段合成 · {{ segmentHeads.get(i)!.sceneSound }}
            </div>

            <article
              :data-line="i"
              class="episode-stage__line"
              :class="{
                'episode-stage__line--active': i === current && (!quoted || Boolean(flags[i]?.length)),
                'episode-stage__line--quoted': quoted && i >= range[0] && i <= range[1],
                'episode-stage__line--issue': Boolean(flags[i]?.length),
                'episode-stage__line--ready': !flags[i]?.length,
              }"
              @mouseenter="extending && $event.buttons === 1 && quote(i, true)"
            >
              <template v-for="cue in cuesByLineIndex.get(i) ?? []" :key="cue.id">
                <button
                  v-if="cue.kind === 'bgm'"
                  type="button"
                  class="episode-stage__music"
                  :disabled="!cue.libraryItemId"
                  @click="handlePreviewCue(cue)"
                >
                  <base-icon icon="Music" :size="14" aria-hidden="true" />
                  {{ cue.libraryItemName || cue.label }}
                  <span></span>
                  第 {{ i + 1 }}–{{ cueEndIndex(cue) + 1 }} 句
                  {{ cue.decision === 'matched' ? '' : ' · 待匹配' }}
                </button>
              </template>

              <div class="episode-stage__read">
                <span class="episode-stage__number u-tabular" :title="`第 ${i + 1} 句`">
                  {{ String(i + 1).padStart(2, '0') }}
                </span>

                <button
                  type="button"
                  class="episode-stage__byline"
                  :class="{ 'episode-stage__byline--unknown': !who(line) }"
                  :popovertarget="speakerMenu"
                  :aria-label="`第 ${i + 1} 句，选择说话人，${who(line)?.name || line.unresolvedName || '待确认'}`"
                  @click="selectLine(i)"
                >
                  <img
                    v-if="line.characterId && portraits.has(line.characterId)"
                    class="episode-stage__avatar"
                    :class="{ 'episode-stage__avatar--narrator': who(line)?.roleType === 'narrator' }"
                    :src="portraits.get(line.characterId)"
                    alt=""
                    loading="lazy"
                  />
                  <span v-else class="episode-stage__unknown">
                    <base-icon icon="CircleHelp" :size="16" aria-hidden="true" />
                  </span>
                  <strong :title="who(line)?.name || line.unresolvedName || '待确认'">
                    {{ who(line)?.name || line.unresolvedName || '待确认' }}
                  </strong>
                  <base-icon class="episode-stage__chevron" icon="ChevronDown" :size="13" aria-hidden="true" />
                </button>

                <div class="episode-stage__copy">
                  <button
                    type="button"
                    class="episode-stage__text"
                    :aria-pressed="quoted && i >= range[0] && i <= range[1]"
                    @mousedown.left.prevent="beginQuote(i, $event)"
                    @click="quote(i, $event.shiftKey)"
                  >
                    {{ line.body }}
                  </button>
                  <button
                    v-if="line.direction?.trim()"
                    type="button"
                    class="episode-stage__delivery"
                    title="修改演播指导"
                    :popovertarget="guideMenu"
                    @click="selectLine(i)"
                  >
                    <base-icon icon="AudioLines" :size="14" aria-hidden="true" />
                    <span>{{ line.direction.trim() }}</span>
                  </button>
                </div>

                <div class="episode-stage__status">
                  <span class="episode-stage__summary-tag">
                    <base-icon :icon="lineStatus[i] ? 'CircleAlert' : 'Check'" :size="13" aria-hidden="true" />
                    {{ lineStatus[i] || '可配音' }}
                  </span>

                  <div class="episode-stage__actions">
                    <button
                      v-if="flags[i]?.includes('speaker')"
                      type="button"
                      :popovertarget="speakerMenu"
                      data-align="end"
                      @click="selectLine(i)"
                    >
                      <base-icon icon="UserPlus" :size="13" aria-hidden="true" />确认说话人
                    </button>
                    <template v-else-if="flags[i]?.includes('unbound') || flags[i]?.includes('unavailable')">
                      <button type="button" @click="pickVoice(i, 'choose')">
                        <base-icon icon="Mic" :size="13" aria-hidden="true" />
                        {{ flags[i]?.includes('unavailable') ? '更换失效音色' : '选配音' }}
                      </button>
                      <button type="button" aria-label="设计音色" title="设计音色" @click="pickVoice(i, 'design')">
                        <base-icon icon="WandSparkles" :size="14" aria-hidden="true" />
                      </button>
                    </template>
                    <button
                      v-else
                      type="button"
                      :title="`更换音色 · ${who(line)?.voiceName || ''}`"
                      aria-label="更换音色"
                      @click="pickVoice(i, 'choose')"
                    >
                      <base-icon icon="Mic" :size="14" aria-hidden="true" />
                      <span class="episode-stage__voice">{{ who(line)?.voiceName || '更换音色' }}</span>
                    </button>

                    <button
                      v-if="flags[i]?.includes('delivery')"
                      type="button"
                      class="episode-stage__guide"
                      :popovertarget="guideMenu"
                      @click="selectLine(i)"
                    >
                      <base-icon icon="AudioLines" :size="14" aria-hidden="true" />补演播指导
                    </button>
                  </div>
                </div>
              </div>

              <div v-if="(cuesByLineIndex.get(i) ?? []).some((c) => c.kind !== 'bgm')" class="episode-stage__sounds">
                <template v-for="cue in cuesByLineIndex.get(i) ?? []" :key="cue.id">
                  <div v-if="cue.kind !== 'bgm'" class="episode-stage__sound">
                    <button
                      v-if="cue.libraryItemId"
                      type="button"
                      :aria-label="`试听${cue.libraryItemName || cue.label}`"
                      @click="handlePreviewCue(cue)"
                    >
                      <base-icon
                        :icon="player.isTrackPlaying(`asset-sfx-${cue.libraryItemId}`) ? 'Pause' : 'Play'"
                        :size="12"
                        aria-hidden="true"
                      />
                    </button>
                    <span class="episode-stage__sound-label">
                      <base-icon v-if="!cue.libraryItemId" icon="AudioWaveform" :size="13" aria-hidden="true" />
                      {{ cue.libraryItemName || cue.label }} · {{ formatCueTiming(cue) }}
                      <em v-if="cue.decision !== 'matched'">待匹配</em>
                    </span>
                  </div>
                </template>
              </div>
            </article>
          </template>
        </div>

        <line-editors
          :speaker-menu="speakerMenu"
          :guide-menu="guideMenu"
          :roles="work.characters"
          :portraits="portraits"
          :selected="lines[current]?.characterId"
          :index="current"
          :delivery="lines[current]?.direction"
          @assign="handleAssign(current, $event)"
          @add="handleAddSpeaker(current, $event)"
          @delivery="confirmDelivery"
        />

        <div v-if="quoted" class="episode-stage__tools" role="toolbar" aria-label="选中台词操作">
          <strong>{{ rangeLabel }}</strong>
          <base-button size="xs" variant="ghost" @click="clearSelection">
            <base-icon icon="X" :size="13" aria-hidden="true" />清除
          </base-button>
        </div>

        <div class="episode-stage__player">
          <base-button variant="icon" disabled aria-label="播放配音">
            <base-icon icon="Play" :size="16" aria-hidden="true" />
          </base-button>
          <span class="u-tabular">尚未生成配音</span>
        </div>
      </section>

      <aside class="episode-stage__panel" aria-label="AI 导演">
        <div class="episode-stage__bar">
          <base-icon icon="Sparkles" :size="16" aria-hidden="true" />
          <strong>AI 导演</strong>
        </div>

        <div class="episode-stage__chat">
          <div class="episode-stage__intro">
            <template v-if="detail.context?.intro || currentSceneNotes.length">
              <strong><base-icon icon="AudioLines" :size="16" aria-hidden="true" />导演构思</strong>
              <p v-if="detail.context?.intro">{{ detail.context.intro }}</p>
              <small v-if="currentSceneNotes.length">第 {{ currentSceneIndex + 1 }} 场 · 演法</small>
              <p v-for="(note, n) in currentSceneNotes" :key="n">{{ note }}</p>
            </template>
            <strong v-else>想听到怎样的表演？</strong>
            <small>点台词引用一句，按住 Shift 连选。未选时讨论整集。</small>
          </div>
        </div>

        <div class="episode-stage__composer">
          <div class="episode-stage__row">
            <base-button v-if="quoted" size="xs" variant="ghost" @click="clearSelection">讨论整集</base-button>
            <span v-else></span>
          </div>
          <ai-prompt-bar
            v-model="directorDraft"
            class="episode-stage__input"
            label="与 AI 导演讨论表演"
            placeholder="说说你想调整的地方…"
            disabled
          >
            <template #context>{{ quoted ? `引用${rangeLabel}` : '讨论整集' }}</template>
          </ai-prompt-bar>
        </div>
      </aside>
    </div>

    <voice-dialogs ref="voicesDialog" :work-id="work.id" :title="work.title" @bind="handleBindVoice" />

    <base-dialog
      :model-value="Boolean(dialog)"
      :title="dialog === 'source' ? '原稿对照' : '批量确认说话人'"
      :width="dialog === 'source' ? 760 : 470"
      align-center
      @update:model-value="!$event && (dialog = '')"
    >
      <div class="episode-stage__dialog">
        <div v-if="dialog === 'source'" class="episode-stage__compare">
          <div>
            <strong>留存原稿</strong>
            <p>{{ episode.manuscriptBody }}</p>
          </div>
          <div>
            <strong>当前剧本</strong>
            <p>{{ formattedScriptText }}</p>
          </div>
        </div>

        <template v-else-if="dialog === 'batch' && batchRole">
          <strong>将勾选的台词指给{{ batchRole.name }}</strong>
          <p>只处理本集待确认的「{{ batch?.speaker }}」，保留原称呼，不修改角色别名。</p>
          <label v-for="idx in batchRows" :key="lines[idx].id" class="episode-stage__candidate">
            <input v-model="checkedBatchIds" type="checkbox" :value="lines[idx].id" />
            <span>
              <small v-if="lines[idx - 1]">{{ lines[idx - 1].body }}</small>
              第 {{ idx + 1 }} 句 · {{ lines[idx].body }}
              <small v-if="lines[idx + 1]">{{ lines[idx + 1].body }}</small>
            </span>
          </label>
        </template>
      </div>

      <template #footer>
        <base-button @click="dialog = ''">{{ dialog === 'source' ? '关闭' : '取消' }}</base-button>
        <base-button
          v-if="dialog === 'batch'"
          variant="primary"
          :loading="isMutating"
          :disabled="!checkedBatchIds.length"
          @click="applyBatch"
        >
          确认归属 {{ checkedBatchIds.length }} 句
        </base-button>
      </template>
    </base-dialog>

    <base-dialog v-model="showCast" title="角色管理" :width="1024" align-center>
      <work-cast :work="work" @updated="handleCastUpdated" />
    </base-dialog>
  </base-page>
</template>

<script setup lang="ts">
import AiPromptBar from '@/components/business/ai-prompt-bar/index.vue';
import VoiceDialogs from '@/components/business/role-card/voice-dialogs.vue';
import WorkCast from '@/components/business/work-cast/index.vue';
import type { EpisodeSoundCue, EpisodeStudioDetail } from '@/types';
import { formatEpisodeFullTitle, rolePortraits } from '@/utils';

import { useEpisodeStudio } from './composables/use-episode-studio';
import LineEditors from './line-editors.vue';
import StudioProgress from './studio-progress.vue';

interface Props {
  detail: EpisodeStudioDetail;
}

const props = defineProps<Props>();
const emits = defineEmits<{ reload: [] }>();

const detailRef = ref<EpisodeStudioDetail>(props.detail);
watch(
  () => props.detail,
  (next) => {
    detailRef.value = next;
  }
);

const {
  work,
  episode,
  lines,
  segments,
  segmentHeads,
  soundSummary,
  cuesByLineIndex,
  cueEndIndex,
  currentSceneIndex,
  currentSceneNotes,
  formattedScriptText,
  who,
  flags,
  issues,
  lineStatus,
  groups,
  current,
  quoted,
  range,
  dialog,
  showCast,
  isMutating,
  isCheckingGenerate,
  directorDraft,
  batch,
  batchRows,
  batchRole,
  checkedBatchIds,
  prepareState,
  player,
  locate,
  quote,
  clearSelection,
  jump,
  focusIssue,
  openBatch,
  applyBatch,
  handleAssign,
  handleAddSpeaker,
  confirmDelivery,
  handleBindVoice,
  handleCastUpdated,
  handlePreviewCue,
  handleGeneratePrecheck,
  handleStopPrepare,
  handleRetryPrepare,
  handleBackToWork,
  handleOpenModelSettings,
} = useEpisodeStudio(detailRef, async () => {
  emits('reload');
});

const voicesDialog = useTemplateRef<InstanceType<typeof VoiceDialogs>>('voicesDialog');
const speakerMenu = useId();
const guideMenu = useId();

const portraits = computed(() => rolePortraits(work.value.characters));
const headerTitle = computed(() => `${work.value.title}  /  ${formatEpisodeFullTitle(episode.value)}`);
const rangeLabel = computed(
  () => `第 ${range.value[0] + 1}${range.value[0] === range.value[1] ? '' : `–${range.value[1] + 1}`} 句`
);

let extending = false;
const beginQuote = (i: number, event: MouseEvent): void => {
  if (!event.shiftKey) return;
  extending = true;
  quote(i, true);
};

const selectLine = (i: number): void => locate(i, false);

const pickVoice = (i: number, mode: 'choose' | 'design'): void => {
  selectLine(i);
  const role = who(lines.value[i]);
  if (role) voicesDialog.value?.open(role, mode);
};

const formatCueTiming = (cue: EpisodeSoundCue): string => {
  if (cue.waitBeforeLineId) return '等音效结束再接';
  if (cue.anchorKind === 'middle') return '句中';
  if (cue.anchorKind === 'end') return '句尾';
  return '句前';
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
