<template>
  <section aria-label="本次配音人员" class="cast">
    <header>
      <strong>本次配音人员 · {{ cast.members.length }} 人</strong>
      <small>{{ cast.estimatedMs ? '预计录制 ' + Math.ceil(cast.estimatedMs / 1000) + ' 秒' : '暂无时长估算' }}</small>
    </header>
    <p>以下台词归属已确认。每段连续录制，改一句会连带重录同段其他台词。</p>
    <details v-for="member in cast.members" :key="member.characterId">
      <summary>
        <strong>{{ member.name }}</strong>
        <span>{{ member.voiceName }}</span>
        <em v-if="updates(member)">{{ updates(member) }}</em>
        <span>{{ counts(member) }}</span>
      </summary>
      <div class="cast__sample">
        <span>已核对 {{ member.lines.length }} 句</span>
        <base-button
          variant="ghost"
          size="xs"
          :loading="loading === member.voiceId"
          :disabled="busy"
          @click="listen(member.voiceId)"
        >
          <base-icon :icon="playing === member.voiceId ? 'Pause' : 'Play'" :size="13" />{{
            playing === member.voiceId ? '停止试听' : '试听音色样例'
          }}
        </base-button>
        <span v-if="unavailable === member.voiceId" role="status">暂未提供可播放的样例</span>
      </div>
      <div v-for="line in member.lines" :key="line.lineId" class="cast__line">
        <div>
          <span>第 {{ line.position }} 句 · </span>
          <em v-if="line.change">{{ labels[line.change] }} · </em>{{ line.body }}
          <small
            >第 {{ line.segmentNumber }} 段{{
              line.firstPosition === line.lastPosition
                ? '独录'
                : '连录第 ' + line.firstPosition + '–' + line.lastPosition + ' 句'
            }}</small
          >
        </div>
        <base-button size="xs" variant="ghost" :disabled="busy" @click="emit('edit', line.lineId)"
          >定位修改</base-button
        >
      </div>
    </details>
  </section>
</template>
<script setup lang="ts">
import type { RecordingCast } from '@foleystage/shared';
import { audioUrl } from '@/services/modules/desktop-voice';
import { desktopBridge } from '@/services/modules/desktop';
interface Props {
  cast: RecordingCast;
  busy: boolean;
}
interface Emits {
  edit: [lineId: string];
}
const props = defineProps<Props>();
const emit = defineEmits<Emits>();
const labels = { added: '新增台词', reassigned: '改派角色', voice: '更换音色', text: '正文变化' };
const updates = (member: RecordingCast['members'][number]) =>
  [...new Set(member.lines.flatMap((l) => (l.change ? [labels[l.change]] : [])))].join(' · ');
function counts(member: RecordingCast['members'][number]) {
  const recorded = member.lines.filter((l) => l.recorded).length;
  const added = member.lines.length - recorded;
  return [added && '新录 ' + added + ' 句', recorded && '重录 ' + recorded + ' 句'].filter(Boolean).join(' · ');
}
const loading = ref('');
const playing = ref('');
const unavailable = ref('');
let audio: HTMLAudioElement | undefined;
let seq = 0;
function stop() {
  seq++;
  if (audio) {
    audio.pause();
    URL.revokeObjectURL(audio.src);
    audio = undefined;
  }
  playing.value = '';
  loading.value = '';
}
async function listen(voiceId: string) {
  const toggle = playing.value === voiceId;
  stop();
  if (toggle) return;
  const token = seq;
  unavailable.value = '';
  loading.value = voiceId;
  try {
    const bytes = await desktopBridge().speech.sample({ voiceId });
    if (token !== seq) return;
    audio = new Audio(audioUrl(bytes));
    audio.onended = () => {
      if (token === seq) stop();
    };
    await audio.play();
    if (token === seq) playing.value = voiceId;
  } catch {
    if (token === seq) {
      stop();
      unavailable.value = voiceId;
    }
  } finally {
    if (token === seq) loading.value = '';
  }
}
watch(() => props.busy, stop);
onBeforeUnmount(stop);
</script>
<style scoped lang="scss">
.cast {
  display: grid;
  gap: 6px;
  font-size: var(--font-size-sm);
  header,
  &__sample,
  &__line {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  header {
    font-size: var(--font-size-md);
  }
  p,
  small,
  span {
    color: var(--text-secondary);
  }
  small {
    display: block;
    font-size: var(--font-size-xs);
  }
  em {
    font-style: normal;
    color: var(--color-warning);
  }
  details {
    background: var(--bg-subtle);
    padding: 7px 12px;
    border-radius: var(--radius-sm);
  }
  summary {
    cursor: pointer;
  }
  summary > * {
    margin-right: 10px;
  }
  summary > span:last-child {
    float: right;
    margin: 0;
    color: var(--color-primary);
  }
  &__sample {
    flex-wrap: wrap;
    justify-content: flex-start;
    padding: 6px 0;
  }
  &__line {
    border-top: 1px solid var(--border-subtle);
    padding: 6px 0;
  }
}
</style>
