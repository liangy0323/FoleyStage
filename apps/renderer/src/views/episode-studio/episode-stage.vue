<template>
  <studio-progress
    v-if="produceProgress"
    :mode="produceProgress.mode"
    :title="headerTitle"
    :note="produceProgressNote"
    :step-index="produceProgress.stepIndex"
    status="running"
    :done-segments="produceProgress.doneSegments"
    :total-segments="produceProgress.totalSegments"
    :message="produceProgress.message"
  />

  <studio-progress
    v-else-if="prepareState"
    mode="prepare"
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
            :variant="episode.status === 'ready' ? 'secondary' : 'primary'"
            size="sm"
            :loading="isCheckingGenerate"
            :disabled="isMutating || episode.status === 'ready'"
            @click="handleGeneratePrecheck"
          >
            <base-icon v-if="!isCheckingGenerate" icon="AudioLines" :size="15" aria-hidden="true" />
            {{ generateButtonLabel }}
          </base-button>
          <base-button
            size="sm"
            :variant="episode.status === 'ready' ? 'primary' : 'secondary'"
            :disabled="isMutating || episode.status !== 'ready' || episode.mixRev === null"
            :title="episode.status === 'ready' ? '导出当前完整成片' : '完成当前剧本整集混音后可导出成片'"
            @click="dialog = 'export'"
          >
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
                'is-playing':
                  Boolean(segmentHeads.get(i)!.recording) &&
                  player.isTrackPlaying(`segment-trial-${segmentHeads.get(i)!.recording!.requestId}`),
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
              <span
                v-if="
                  segmentHeads.get(i)!.recording &&
                  player.isTrackPlaying(`segment-trial-${segmentHeads.get(i)!.recording!.requestId}`)
                "
                class="episode-stage__now"
              >
                播放中
              </span>
              <div class="episode-stage__slot">
                <base-button
                  v-if="segmentHeads.get(i)!.recording"
                  variant="ghost"
                  size="xs"
                  :aria-label="`回听第 ${segmentHeads.get(i)!.number} 段`"
                  @click="handlePlaySegmentTrial(segmentHeads.get(i)!)"
                >
                  <base-icon
                    :icon="
                      player.isTrackPlaying(`segment-trial-${segmentHeads.get(i)!.recording!.requestId}`)
                        ? 'Pause'
                        : 'Play'
                    "
                    :size="14"
                    aria-hidden="true"
                  />
                  <span class="episode-stage__expand">
                    {{
                      player.isTrackPlaying(`segment-trial-${segmentHeads.get(i)!.recording!.requestId}`)
                        ? '暂停回听'
                        : '回听本段'
                    }}
                  </span>
                </base-button>
                <base-button
                  v-else
                  class="episode-stage__try"
                  size="xs"
                  variant="ghost"
                  @click="openSegmentTrial(segmentHeads.get(i)!)"
                >
                  试制本段
                </base-button>
              </div>
              <base-button
                variant="icon"
                size="xs"
                :popovertarget="`${segmentMenuPrefix}-${i}`"
                :aria-label="`第 ${segmentHeads.get(i)!.number} 段更多操作`"
              >
                <base-icon icon="Ellipsis" :size="16" aria-hidden="true" />
              </base-button>
              <div :id="`${segmentMenuPrefix}-${i}`" popover="auto" class="episode-stage__menu" @click="closeSegmentMenu">
                <button type="button" @click="openSegmentTrial(segmentHeads.get(i)!, Boolean(segmentHeads.get(i)!.recording))">
                  <base-icon icon="Mic" :size="14" aria-hidden="true" />
                  {{ segmentHeads.get(i)!.recording ? '返录本段' : '试制本段' }}
                </button>
                <button type="button" @click="openSceneSoundDialog(segmentHeads.get(i)!)">
                  <base-icon icon="AudioLines" :size="14" aria-hidden="true" />场景声音
                </button>
              </div>
            </div>

            <button
              v-if="segmentHeads.has(i) && segmentHeads.get(i)!.sceneSound"
              type="button"
              class="episode-stage__soundscape"
              @click="openSceneSoundDialog(segmentHeads.get(i)!)"
            >
              <base-icon icon="AudioLines" :size="14" aria-hidden="true" />
              随段合成 · {{ segmentHeads.get(i)!.sceneSound }}
            </button>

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
                  @click="openMixEditor('bgm', i, cue)"
                >
                  <base-icon icon="Music" :size="14" aria-hidden="true" />
                  {{ cue.libraryItemName || cue.label }} · {{ cue.fadeInMs > 0 ? '淡入' : '开始' }} ·
                  {{ formatCueLevel(cue) }}
                  <span></span>
                  第 {{ i + 1 }}–{{ cueEndIndex(cue) + 1 }} 句 · {{ cue.fadeOutMs > 0 ? '淡出' : '停止' }}
                  {{ cue.decision === 'matched' ? '' : ' · 待匹配' }}
                  <base-icon icon="ChevronRight" :size="13" aria-hidden="true" />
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
                    <button
                      type="button"
                      class="episode-stage__sound-edit"
                      @click="openMixEditor('sfx', i, cue)"
                    >
                      <base-icon v-if="!cue.libraryItemId" icon="AudioWaveform" :size="13" aria-hidden="true" />
                      {{ cue.libraryItemName || cue.label }} · {{ formatCueTiming(cue)
                      }}{{ formatCueLevel(cue) !== '标准' ? ` · ${formatCueLevel(cue)}` : '' }}
                      <em v-if="cue.decision !== 'matched'">待匹配</em>
                      <base-icon icon="ChevronDown" :size="12" aria-hidden="true" />
                    </button>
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
          <base-button size="xs" variant="ghost" :disabled="isMutating" @click="openMixEditor('sfx')">
            <base-icon icon="AudioWaveform" :size="14" aria-hidden="true" />添加音效
            <span v-if="range[0] !== range[1]"> · 第 {{ range[0] + 1 }} 句</span>
          </base-button>
          <base-button size="xs" variant="ghost" :disabled="isMutating" @click="openMixEditor('bgm')">
            <base-icon icon="Music" :size="13" aria-hidden="true" />添加配乐
          </base-button>
          <base-button
            v-if="canToggleBreak"
            size="xs"
            variant="ghost"
            :disabled="isMutating"
            @click="handleToggleSegmentBreak"
          >
            {{ isCurrentLineManualBreak ? '取消拆段' : '从此句拆段' }}
          </base-button>
          <base-button size="xs" variant="ghost" @click="clearSelection">
            <base-icon icon="X" :size="13" aria-hidden="true" />清除
          </base-button>
        </div>

        <div class="episode-stage__player">
          <base-button
            variant="icon"
            :disabled="!selectedMix || mixAudioLoading"
            :aria-label="mixAudioPlaying ? '暂停整集播放' : '播放整集配音'"
            @click="handleToggleMixPlay"
          >
            <base-loading v-if="mixAudioLoading" :size="15" color="currentColor" />
            <base-icon v-else :icon="mixAudioPlaying ? 'Pause' : 'Play'" :size="16" aria-hidden="true" />
          </base-button>

          <span class="u-tabular">
            <template v-if="selectedMix">
              {{ formatAudioDuration(mixAudioElapsedSec) }} / {{ formatAudioDuration(mixAudioDurationSec) }}
            </template>
            <template v-else>尚未生成配音</template>
          </span>

          <input
            v-if="selectedMix"
            class="episode-stage__slider"
            type="range"
            aria-label="整集播放进度"
            :min="0"
            :max="mixAudioDurationSec"
            :step="1"
            :value="mixAudioElapsedSec"
            @input="handleSeekMix(Number(($event.target as HTMLInputElement).value))"
          />

          <span
            v-if="selectedMix && (episode.status === 'changed' || !selectedMix.isCurrent)"
            class="episode-stage__player-note"
          >
            {{ !selectedMix.isCurrent ? `版本 ${selectedMix.rev} · 历史回听` : '剧本已更新，旧录音可回听' }}
          </span>

          <base-button
            v-if="mixes.length"
            variant="ghost"
            size="xs"
            class="episode-stage__history-btn"
            @click="dialog = 'history'"
          >
            <base-icon icon="History" :size="14" aria-hidden="true" />版本 {{ selectedMix?.rev ?? mixes[0].rev }}
          </base-button>
        </div>
      </section>

      <aside class="episode-stage__panel" aria-label="AI 导演">
        <div class="episode-stage__bar">
          <base-icon icon="Sparkles" :size="16" aria-hidden="true" />
          <strong>AI 导演</strong>
        </div>

        <div ref="chat" class="episode-stage__chat">
          <div v-if="!directorMessages.length && !directorBusy" class="episode-stage__intro">
            <template v-if="detail.context?.intro || currentSceneNotes.length">
              <strong><base-icon icon="AudioLines" :size="16" aria-hidden="true" />导演构思</strong>
              <p v-if="detail.context?.intro">{{ detail.context.intro }}</p>
              <small v-if="currentSceneNotes.length">第 {{ currentSceneIndex + 1 }} 场 · 演法</small>
              <p v-for="(note, n) in currentSceneNotes" :key="n">{{ note }}</p>
            </template>
            <strong v-else>想听到怎样的表演？</strong>
            <small>点台词引用一句，按住 Shift 连选。未选时讨论整集。</small>
          </div>

          <div
            v-for="msg in directorMessages"
            :key="msg.id"
            class="episode-stage__message"
            :class="`episode-stage__message--${msg.speaker}`"
          >
            <p v-if="msg.speaker === 'author'">{{ msg.body }}</p>
            <div v-else class="episode-stage__reply">{{ msg.body }}</div>
          </div>

          <div v-if="directorBusy" class="episode-stage__thinking" role="status">
            <base-loading :size="14" />
            <span>{{ directorPhase === 'streaming' ? 'AI 导演正在整理演法回复…' : 'AI 导演正在思考…' }}</span>
          </div>

          <div v-if="directorProposal" class="episode-stage__proposal" role="region" aria-label="演法调整提案">
            <strong>{{ proposalRangeLabel }} · 演播指导</strong>

            <p v-if="proposalIsStale" class="episode-stage__warning">
              剧本在你查看期间已发生修改，此提案已过期，不能覆盖最新内容。
            </p>

            <p v-if="proposalManualChanges.length" class="episode-stage__warning">
              将覆盖手改指导
              <span v-for="item in proposalManualChanges" :key="item.lineId">
                · 第 {{ item.linePosition }} 句「{{ item.previousDirection }}」
              </span>
            </p>

            <p class="episode-stage__proposal-reason">{{ directorProposal.reason }}</p>

            <ul class="episode-stage__proposal-list">
              <li v-for="item in directorProposal.changes" :key="item.lineId">
                <span>第 {{ item.linePosition }} 句 · {{ item.speakerName }}</span>
                <p>{{ item.direction }}</p>
              </li>
            </ul>

            <p v-if="directorProposal.warning" class="episode-stage__warning">{{ directorProposal.warning }}</p>
            <p v-for="(conflict, idx) in directorProposal.conflicts" :key="idx" class="episode-stage__warning">
              {{ conflict }}
            </p>

            <p class="episode-stage__proposal-impact">{{ proposalImpactLabel }}</p>

            <div class="episode-stage__proposal-actions">
              <base-button variant="ghost" size="xs" :disabled="isMutating" @click="handleDiscardProposal">
                放弃
              </base-button>
              <base-button
                v-if="!proposalIsStale"
                variant="primary"
                size="xs"
                :loading="isMutating"
                @click="handleAcceptProposal"
              >
                采纳调整
              </base-button>
            </div>
          </div>
        </div>

        <div class="episode-stage__composer">
          <div class="episode-stage__row">
            <base-button v-if="quoted" size="xs" variant="ghost" :disabled="directorBusy" @click="clearSelection">
              讨论整集
            </base-button>
            <span v-else></span>
            <base-button v-if="canUndoDirector" size="xs" variant="ghost" @click="handleUndoDirector">
              撤销
            </base-button>
          </div>
          <ai-prompt-bar
            v-model="directorDraft"
            class="episode-stage__input"
            label="与 AI 导演讨论表演"
            placeholder="说说你想调整的地方…"
            :busy="directorBusy"
            :disabled="isMutating"
            @send="handleDirectorDiscuss"
            @stop="handleDirectorStop"
          >
            <template #context>{{ quoted ? `引用${rangeLabel}` : '讨论整集' }}</template>
          </ai-prompt-bar>
        </div>
      </aside>
    </div>

    <mix-dialog
      v-if="mixEditor"
      :lines="lines"
      :existing-cues="detail.soundCues"
      :kind="mixEditor.kind"
      :start-index="mixEditor.startIndex"
      :end-index="mixEditor.endIndex"
      :cue="mixEditor.cue"
      :busy="isMutating"
      @close="closeMixEditor"
      @save="handleSaveMixCue"
      @remove="handleRemoveMixCue"
    />

    <trial-dialog
      v-if="trialState"
      :state="trialState"
      @cancel="handleCancelTrial"
      @confirm="handleConfirmTrial"
      @refresh="handleRefreshTrialPlan"
      @play-reused="handlePlayReusedTrial"
      @open-settings="handleOpenSpeechSettings"
      @open-cast="handleOpenCastFromTrial"
    />

    <produce-dialog
      v-if="produceState"
      :state="produceState"
      @cancel="handleCancelProduce"
      @confirm="handleConfirmProduce"
      @refresh="handleRefreshProducePlan"
      @skip-pending="handleSkipPendingCuesInProduce"
      @open-settings="handleOpenSpeechSettingsFromProduce"
      @open-cast="handleOpenCastFromProduce"
    />

    <export-dialog
      v-if="dialog === 'export' && episode.mixRev !== null"
      :work-id="work.id"
      :episode-id="episode.id"
      :work-title="work.title"
      :episode-index="episode.index"
      :episode-title="episode.title"
      :mix-rev="episode.mixRev"
      :duration-ms="selectedMix?.durationMs ?? 1000"
      :history="detail.exports ?? []"
      @close="dialog = ''"
      @exported="handleExportCompleted"
    />

    <voice-dialogs ref="voicesDialog" :work-id="work.id" :title="work.title" @bind="handleBindVoice" />

    <base-dialog
      :model-value="Boolean(dialog) && dialog !== 'export'"
      :title="
        dialog === 'source'
          ? '原稿对照'
          : dialog === 'scene'
            ? '场景声音'
            : dialog === 'history'
              ? '录音版本'
              : '批量确认说话人'
      "
      :width="dialog === 'source' ? 760 : 490"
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

        <template v-else-if="dialog === 'history'">
          <p>选择任一历史混音版本即可在底部播放器直接回听，解绑音色后旧版成片仍完整保留。</p>
          <div class="episode-stage__history-list">
            <base-button
              v-for="item in mixes"
              :key="item.rev"
              :variant="selectedMix?.rev === item.rev ? 'primary' : 'secondary'"
              size="sm"
              @click="handleSelectMixVersion(item.rev)"
            >
              回听版本 {{ item.rev }} · {{ formatAudioDuration(Math.max(1, Math.round(item.durationMs / 1000)))
              }}{{ item.isCurrent ? ' · 最新' : '' }}
            </base-button>
          </div>
        </template>

        <template v-else-if="dialog === 'scene' && sceneSegment">
          <strong>
            第 {{ sceneSegment.number }} 段 · 第 {{ sceneSegment.firstPosition }}–{{ sceneSegment.lastPosition }} 句 ·
            {{ sceneSegment.names }}
          </strong>
          <p>环境音和动作声会随本段人声一起合成。需要单独调整位置或音量时，请改用「添加音效」。</p>
          <textarea
            v-model="sceneSoundDraft"
            class="episode-stage__scene-input"
            maxlength="500"
            aria-label="场景声音描述"
            placeholder="例如：空旷旧宅，远处偶尔有低风声，人物压低声音说话并保留自然室内回响。"
          />
          <p v-if="sceneSegment.recording">修改或移除随段场景声音后，本段需要重新试制或返录。</p>
        </template>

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
        <base-button @click="dialog = ''">{{ dialog === 'source' || dialog === 'history' ? '关闭' : '取消' }}</base-button>
        <base-button
          v-if="dialog === 'scene'"
          variant="primary"
          :loading="isMutating"
          @click="handleSaveSceneSound"
        >
          保存场景声音
        </base-button>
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
import { useAppStore } from '@/stores';
import type { EpisodeSoundCue, EpisodeStudioDetail } from '@/types';
import { formatAudioDuration, formatEpisodeFullTitle, rolePortraits } from '@/utils';

import { useEpisodeStudio } from './composables/use-episode-studio';
import ExportDialog from './export-dialog.vue';
import LineEditors from './line-editors.vue';
import MixDialog from './mix-dialog.vue';
import ProduceDialog from './produce-dialog.vue';
import StudioProgress from './studio-progress.vue';
import TrialDialog from './trial-dialog.vue';

interface Props {
  detail: EpisodeStudioDetail;
}

interface Emits {
  reload: [];
}

const props = defineProps<Props>();
const emits = defineEmits<Emits>();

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
  mixes,
  canRemixOnly,
  selectedMix,
  mixAudioPlaying,
  mixAudioLoading,
  mixAudioElapsedSec,
  mixAudioDurationSec,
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
  directorMessages,
  directorBusy,
  directorPhase,
  directorProposal,
  proposalIsStale,
  proposalRangeLabel,
  proposalImpactLabel,
  proposalManualChanges,
  canUndoDirector,
  mixEditor,
  sceneSegment,
  sceneSoundDraft,
  trialState,
  produceState,
  produceProgress,
  canToggleBreak,
  isCurrentLineManualBreak,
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
  handleRefreshProducePlan,
  handleSkipPendingCuesInProduce,
  handleCancelProduce,
  handleConfirmProduce,
  handleToggleMixPlay,
  handleSeekMix,
  handleSelectMixVersion,
  handleExportCompleted,
  handleStopPrepare,
  handleRetryPrepare,
  handleBackToWork,
  handleOpenModelSettings,
  handleDirectorDiscuss,
  handleDirectorStop,
  handleDiscardProposal,
  handleAcceptProposal,
  handleUndoDirector,
  openMixEditor,
  closeMixEditor,
  handleSaveMixCue,
  handleRemoveMixCue,
  handleToggleSegmentBreak,
  openSceneSoundDialog,
  handleSaveSceneSound,
  openSegmentTrial,
  handleRefreshTrialPlan,
  handleCancelTrial,
  handleConfirmTrial,
  handlePlaySegmentTrial,
} = useEpisodeStudio(detailRef, async () => {
  emits('reload');
});

const appStore = useAppStore();
const voicesDialog = useTemplateRef<InstanceType<typeof VoiceDialogs>>('voicesDialog');
const speakerMenu = useId();
const guideMenu = useId();
const segmentMenuPrefix = useId();

const portraits = computed(() => rolePortraits(work.value.characters));
const headerTitle = computed(() => `${work.value.title}  /  ${formatEpisodeFullTitle(episode.value)}`);
const rangeLabel = computed(
  () => `第 ${range.value[0] + 1}${range.value[0] === range.value[1] ? '' : `–${range.value[1] + 1}`} 句`
);
const generateButtonLabel = computed<string>(() => {
  if (episode.value.status === 'ready') return '已生成';
  if (canRemixOnly.value) return '更新混音';
  return '生成配音';
});
const produceProgressNote = computed<string>(() => {
  const prog = produceProgress.value;
  if (!prog) return '';
  if (prog.mode === 'remix_only') return `复用全部 ${prog.reusedLines} 句人声 · 本地重混`;
  return `新录 ${prog.totalLines} 句 · 复用 ${prog.reusedLines} 句`;
});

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

const formatCueLevel = (cue: EpisodeSoundCue): string => {
  if (cue.kind === 'bgm') {
    if (cue.gainDb <= -11) return '轻衬';
    if (cue.gainDb >= -7) return '突出';
    return '标准';
  }
  if (cue.gainDb <= -4) return '轻衬';
  if (cue.gainDb >= 2) return '突出';
  return '标准';
};

const closeSegmentMenu = (event: MouseEvent): void => {
  const menu = event.currentTarget as HTMLElement | null;
  menu?.hidePopover?.();
};

const handlePlayReusedTrial = (): void => {
  const seg = trialState.value?.segment;
  void handleCancelTrial();
  if (seg) void handlePlaySegmentTrial(seg);
};

const handleOpenSpeechSettings = (): void => {
  void handleCancelTrial();
  appStore.openSettings('speech');
};

const handleOpenCastFromTrial = (): void => {
  void handleCancelTrial();
  showCast.value = true;
};

const handleOpenSpeechSettingsFromProduce = (): void => {
  void handleCancelProduce();
  appStore.openSettings('speech');
};

const handleOpenCastFromProduce = (): void => {
  void handleCancelProduce();
  showCast.value = true;
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
