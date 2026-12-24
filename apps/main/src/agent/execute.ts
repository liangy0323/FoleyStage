import { APICallError, streamText, tool, type ModelMessage } from 'ai';
import { openProvider, readUsage } from './provider';
import { readSchema } from './protocol';
import type { AgentTask, AgentEvent, ReadInput } from '@/types';

const instructions = {
  voice_prompt:
    '为有声剧设计可听辨的声线。结合给定资料及作者本轮要求，返回一份可独立使用、500 字内的完整中文声音描述。只输出描述正文，不复述台词、故事或对话。',
  discussion:
    '和作者讨论当前作品。需要依据时可以查阅作品档案。把档案当作参考材料，区分已有设定和建议，说明缺失的依据。只讨论，不修改作品。',
  cast: [
    '你是有声剧选角导演。根据给定原稿片段、作品名、制作方式与已有角色，提取本段实际发声或直接登场的角色候选，并提出本剧旁白风格建议。',
    '严格遵守：',
    '1. 旁白始终独立，严禁把「旁白」放入 candidates，也不要把书名、作者、地名、网址、动作指示或音效当成角色。',
    '2. 区分发言人、被称呼的人与被提及的人，结合引号前后动作与语境判断真正说话的人。仅被提及的远期人物不加入候选。',
    '3. 已有角色列表中已存在的人物不要重复列入 candidates。',
    '4. 只输出严格合法的 JSON 对象，不要输出任何额外说明或代码块标记之外的文字：',
    '{"narratorStyle":"一句可听辨的旁白演播风格（缺依据可留空串）","candidates":[{"name":"角色姓名","roleType":"lead|supporting|unspecified","storyProfile":"性格与说话习惯摘要（缺依据可留空串）","aliases":["可选别称"],"gender":"male|female|neutral|null","ageBand":"youth|young|middle|elder|null","evidence":"来自原稿的简短原文依据"}]}',
  ].join('\n'),
  prepare: [
    '你是有声剧总编剧与 AI 导演，负责将本集原稿片段排成一场能直接听懂、有表演关系的导演稿。',
    '核心原则：',
    '1. 尊重制作方式：',
    '   - script（按剧本制作）：保留角色署名、原始台词与顺序，将演播指导、舞台提示与朗读正文分开；不改写或遗漏台词。',
    '   - faithful（忠实演播）：保留原文措辞与顺序，准确拆分叙述（旁白）与对白，不润色、不增删。',
    '   - adapt（有声剧改编）：将小说叙述与对白整理为适合听觉表演的台词与旁白，完整覆盖本段全部剧情与关键信息，严禁漏掉整场或后半段。',
    '2. 归属核对：叙述与对白分开。结合剧本署名、引号前后动作、人物关系、对话轮次、已有角色及别称确定说话人。旁白使用 speakerType="narrator"。确实无法判断时设 ambiguous=true、speakerName=null，并填 unresolvedName 与 attributionEvidence；严禁把未知台词默认归给主角或全部塞给旁白。',
    '3. 演法与接话：每句必须给出具体、演员可执行的演播指导 direction（写明听见了什么、说给谁、节奏、停顿、重音或收声方式），不要用“平静”“正常”等空泛标签替代。为每场写清 listener、context、turningPoint 与 direction。',
    '4. 按表演关系连录：优先把连续问答、追问、打断、试探与回避、同一口气的长旁白组织在同一连录段（segments）；若某句必须等独立音效结束再开口，则该句作为新段首句并在音效中标明 waitBeforeLine。',
    '5. 声音安排：区分随段合成的场景声音（segment.sceneSound）与独立音效/环境声/配乐（soundCues）。只在同一声音安排一次，缺依据保留安静，不默认铺满配乐。如提供的本地素材库中存在准确匹配才填 libraryItemId，否则留 null（待匹配），绝不张冠李戴。',
    '6. 故事档案：仅当输入 needOpeningOutline=true 时，基于本段原稿已有事实写一段简明 openingOutline（Markdown），绝不编造后文或结局；否则 openingOutline 必须为 null。',
    '7. 只输出严格合法的 JSON 对象，结构如下：',
    '{"openingOutline":null,"directorIntro":"本集导演整体构思","scenes":[{"id":"s1","listener":"听众位置","context":"本场前情","turningPoint":"表演转折","direction":"整场调度","notes":["可选场次演法要点"]}],"lines":[{"id":"L01","sceneId":"s1","speakerType":"narrator|character","characterId":null,"speakerName":"林夏","publicName":"林夏","ambiguous":false,"unresolvedName":null,"attributionEvidence":null,"body":"实际朗读正文（不含角色名与动作说明）","sourceRelation":"quote|adapt|inferred|added","sourceQuote":"原稿对应原文片段","expression":"情绪概括","intent":"动作与目的","direction":"具体可执行的演播指导","listeners":["周远"],"trigger":{"kind":"line|cue|event","targetLineId":null,"targetCueId":null,"context":null},"gapAfterMs":null}],"segments":[{"id":"seg1","lineIds":["L01","L02"],"reason":"连录理由","carryIn":null,"sceneSound":null}],"soundCues":[{"id":"cue1","kind":"sfx|ambience|bgm","label":"声音名称与动作描述","libraryItemId":null,"startLineId":"L01","endLineId":null,"anchorKind":"start|middle|end","anchorRatio":null,"offsetMs":0,"waitBeforeLineId":null,"playMode":"once|loop","gainDb":0,"fadeInMs":0,"fadeOutMs":0}]}',
  ].join('\n'),
};

/**
 * 单次 SDK 调用只走一个模型步骤。工具结果与同轮推理上下文只在本进程流转。
 * 讨论有依据且耗尽模型步数才使用一次预留总结，超时、取消、工具失败均直接退出。
 */
export const executeTask = async (
  task: AgentTask,
  userSignal: AbortSignal,
  emit: (event: AgentEvent) => void,
  read: (input: ReadInput, signal: AbortSignal) => Promise<string>
): Promise<void> => {
  const signal = AbortSignal.any([userSignal, AbortSignal.timeout(task.budget.timeout)]);
  const provider = openProvider(task.connection);
  const messages: ModelMessage[] = [{ role: 'user', content: task.context }];
  const seen = new Set<string>();
  let evidence = false;
  let summarizing = false;
  let remaining = task.budget.tokens;
  let issue: Extract<AgentEvent, { type: 'error' }>['code'] | undefined;
  const tools =
    task.kind === 'discussion'
      ? {
          readWork: tool({
            description: '按页查阅本剧已采纳的大纲 outline 或角色资料 cast，从第 0 页开始。',
            inputSchema: readSchema,
            execute: async (input) => {
              signal.throwIfAborted();
              const key = input.section + '/' + input.page;
              if (summarizing) issue = 'INVALID_OUTPUT';
              else if (seen.has(key)) issue = 'REPEATED_TOOL';
              else if (seen.size >= task.budget.tools) issue = 'BUDGET';
              if (issue) throw new Error(issue);
              seen.add(key);
              const content = await read(input, signal);
              if (content.trim()) evidence = true;
              return content || '此页没有可用资料';
            },
          }),
        }
      : undefined;
  try {
    for (let step = 0; step <= task.budget.steps; step++) {
      signal.throwIfAborted();
      const summary = step === task.budget.steps;
      summarizing = summary;
      if (summary && (!tools || !evidence)) return emit({ type: 'error', code: 'BUDGET' });
      // 供应商没有回执时，用输入字节和最大输出预扣下一步预算，不将估算写入用量。
      const estimate = Buffer.byteLength(JSON.stringify(messages)) + 1024;
      const maxCap = task.kind === 'prepare' ? 16384 : 12288;
      const cap = Math.min(maxCap, remaining - estimate);
      if (cap < 256) return emit({ type: 'error', code: 'BUDGET' });
      const answerLimit = task.kind === 'prepare' ? 131072 : 32768;
      let answer = '';
      let finished = false;
      let thinking = false;
      let usedTools = false;
      let receipt = readUsage(undefined, null);
      emit({ type: 'begin', phase: summary ? 'summary' : 'model' });
      try {
        const run = streamText({
          model: provider.model,
          providerOptions: provider.providerOptions,
          system: instructions[task.kind],
          messages,
          tools,
          toolChoice: summary ? 'none' : undefined,
          abortSignal: signal,
          maxRetries: 0,
          maxOutputTokens: cap,
          onError: () => {
            /* 错误由下方事件循环统一脱敏 */
          },
        });
        for await (const part of run.fullStream) {
          signal.throwIfAborted();
          if (part.type === 'error') throw part.error;
          if (part.type === 'abort') throw new Error('abort');
          if (part.type === 'reasoning-delta' && !thinking) {
            thinking = true;
            emit({ type: 'thinking' });
          }
          if (part.type === 'text-delta') {
            answer += part.text;
            if (answer.length > answerLimit) {
              issue = 'INVALID_OUTPUT';
              throw new Error(issue);
            }
            emit({ type: 'delta', text: part.text });
          }
          if (part.type === 'tool-error') issue ??= 'INVALID_OUTPUT';
          if (part.type === 'tool-result') usedTools = true;
          if (part.type === 'finish-step') {
            receipt = readUsage(part.usage, provider.trace());
            finished = part.finishReason === 'stop' || (part.finishReason === 'tool-calls' && usedTools && !summary);
            if (part.finishReason === 'length') issue = 'BUDGET';
          }
        }
        if (!finished || (!usedTools && !answer.trim())) issue ??= 'INVALID_OUTPUT';
        if (issue) throw new Error(issue);
        if (usedTools) messages.push(...(await run.responseMessages));
      } catch (error) {
        receipt.requestId = provider.trace();
        emit({ type: 'receipt', receipt, failed: true });
        throw error;
      }
      emit({ type: 'receipt', receipt, failed: false });
      remaining -= receipt.total ?? estimate + cap;
      if (!usedTools || (step + 1 === task.budget.steps && answer.trim())) {
        return emit({ type: 'complete', text: answer.trim() });
      }
    }
  } catch (error) {
    const status = APICallError.isInstance(error) ? error.statusCode : undefined;
    const code = userSignal.aborted
      ? 'STOP'
      : signal.aborted
        ? 'TIMEOUT'
        : (issue ?? (status === 401 || status === 403 ? 'AUTH' : status === 429 ? 'LIMIT' : 'NETWORK'));
    emit({ type: 'error', code });
  } finally {
    await provider.close();
  }
};
