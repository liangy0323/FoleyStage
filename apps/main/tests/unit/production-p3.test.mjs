import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { it } from 'node:test';
import { MockAgent } from 'undici';

const require = createRequire(import.meta.url);
const { ARK_MODEL, buildArkRequest, buildQwenRequest } = require('../../dist/modules/production/audio-request.js');
const { sendArkRecording, downloadArkAudio } = require('../../dist/modules/production/ark.js');
const { compileNextSegmentPrompt, compileScenePrompt } = require('../../dist/modules/production/prompt-compiler.js');
const { planVocalScope } = require('../../dist/modules/production/vocal-planner.js');
const { parseReply } = require('../../dist/modules/voices/qwen.js');

const speaker = 'zh_male_xuanyijieshuo_uranus_bigtts';
const config = { engine: 'ark', accountScope: 'test-only', apiKey: 'fake-local-only', proxyUrl: null };
const server = 'https://ark.cn-beijing.volces.com';
const path = '/api/v3/contents/generations';
const host = 'https://test.volces.com';
const act = (t) => {
  const agent = new MockAgent();
  agent.disableNetConnect();
  t.after(() => agent.close());
  return agent;
};

it('P0-04 千问场景版听审只改变指定因素，正文逐字保留且不更换声线或影响火山', () => {
  const {
    compileQwenNarrationVariant,
    isSilentSeparator,
    matchesQwenSceneRecording,
  } = require('../../dist/modules/production/prompt-compiler.js');
  const bodies = [
    '============',
    '第一章 老宅',
    '你听过吗？',
    '你见过吗？',
    '你怕过吗？',
    '我都见过。',
    '我想起爷爷。',
    '过来！',
  ];
  const characters = [
    { id: 'narrator', name: '旁白', voiceId: 'adult' },
    { id: 'boy', name: '少年', voiceId: 'boy' },
  ];
  const lines = bodies.map((body, i) => ({
    id: 'line' + i,
    characterId: i === 7 ? 'boy' : 'narrator',
    body,
    position: i + 1,
    sceneId: 's',
    direction: i ? '低声讲述，起调' + i : '分隔线完全不读，留半拍',
    triggers: [],
    listeners: [],
    manualFields: [],
  }));
  const segment = { id: 'seg', lineIds: lines.map((l) => l.id), firstPosition: 1, lastPosition: lines.length };
  const roles = characters.map((c, i) => ({
    characterId: c.id,
    characterName: c.name,
    voiceId: c.voiceId,
    slot: i + 1,
  }));
  const detail = {
    work: { characters, speechEngine: 'qwen' },
    lines,
    scenes: [{ id: 's', direction: '深夜近讲' }],
    context: {
      performance: {
        s: {
          voices: [{ characterId: 'narrator', description: '音色略哑，句间留白清楚，问句不拔高。' }],
          beats: lines.map((line) => ({ lineIds: [line.id] })),
          ending: '收声',
        },
      },
    },
  };
  const original = structuredClone(detail);
  const ark = compileScenePrompt(detail, segment, roles, 'ark');
  const baseline = compileScenePrompt(detail, segment, roles, 'qwen');
  const variant = (name) => compileQwenNarrationVariant(detail, segment, roles, name);
  const speech = (prompt) => [...prompt.matchAll(/：“([^”]*)”/gu)].map((m) => m[1]);
  assert.deepEqual(speech(baseline), bodies.slice(1));
  assert.deepEqual(speech(ark), bodies);
  assert.match(baseline, /【无声停连】分隔线完全不读，留半拍/);
  assert.doesNotMatch(baseline, /===|随情绪转折/);
  const old = baseline.replace(
    '【无声停连】分隔线完全不读，留半拍',
    '旁白（@voice1），分隔线完全不读，留半拍：“============”'
  );
  assert.ok(matchesQwenSceneRecording(detail, segment, roles, old));
  assert.ok(matchesQwenSceneRecording(detail, segment, roles, baseline));
  assert.ok(!matchesQwenSceneRecording(detail, segment, roles, old.replace('我都见过', '我都听过')));
  assert.deepEqual(speech(variant('delivery')), bodies);
  assert.deepEqual(speech(variant('separator')), bodies.slice(1));
  assert.match(variant('separator'), /句间留白清楚，问句不拔高/);
  assert.doesNotMatch(variant('delivery'), /句间留白清楚|问句不拔高/);
  assert.deepEqual(speech(variant('continuity')), [
    bodies[0],
    bodies[1],
    bodies.slice(2, 5).join(''),
    bodies.slice(5, 7).join(''),
    bodies[7],
  ]);
  const combined = variant('combined');
  assert.equal(speech(combined).join(''), bodies.slice(1).join(''));
  assert.match(combined, /旁白（@voice1）.*你听过吗？你见过吗？你怕过吗？/u);
  assert.match(combined, /少年（@voice2）.*过来！/u);
  assert.equal(combined.match(/第一章/gu).length, 1);
  assert.equal(combined.match(/我都见过/g).length, 1);
  assert.equal(compileScenePrompt(detail, segment, roles, 'ark'), ark);
  assert.equal(compileScenePrompt(detail, segment, roles, 'qwen'), baseline);
  assert.deepEqual(detail, original);
  assert.equal(isSilentSeparator({ ...lines[0], body: '===真话===' }), false);
  assert.equal(isSilentSeparator({ ...lines[0], direction: '这一行也要读' }), false);
  assert.equal(isSilentSeparator({ ...lines[0], characterId: 'boy' }), false);
  assert.equal(isSilentSeparator({ ...lines[0], body: '---', direction: '分隔线，不读' }), true);
  assert.throws(() => compileQwenNarrationVariant(detail, segment, [...roles].reverse()), /角色与音色/);
  lines[3].manualFields = ['direction'];
  assert.deepEqual(speech(variant('continuity')).slice(2, 5), bodies.slice(2, 5));
  const solo = { ...segment, lastPosition: lines.length - 1, lineIds: segment.lineIds.slice(0, -1) };
  const narrate = () => compileScenePrompt(detail, solo, roles.slice(0, 1), 'qwen');
  // 本段暂时只有旁白，整场仍有对白，保持对戏原有节奏。
  assert.doesNotMatch(narrate(), /随情绪转折/);
  lines[7].sceneId = 'next';
  assert.doesNotMatch(narrate(), /随情绪转折/);
  assert.match(narrate(), /低声讲述，起调3/);
  lines[3].manualFields = [];
  assert.match(narrate(), /同一人.*随情绪转折.*反问.*换行不必停顿/);
  assert.deepEqual(speech(narrate()), bodies.slice(1, -1));
  assert.match(narrate(), /音色略哑，句间留白清楚，问句不拔高/);
  detail.work.speechEngine = 'ark';
  assert.throws(() => variant('separator'), /千问场景稿/);
});

it('P3 两家纯文本不发送空引用；编号、上限和引用类型独立校验', () => {
  const text = '门外有风，旁白低声说：“别怕。”';
  assert.equal(buildArkRequest(text).content.length, 1);
  assert.deepEqual(buildQwenRequest(text).input, { text_prompt: text, format: 'wav', sample_rate: 48000, channels: 2 });
  const q = buildQwenRequest('@voice1 说：“别怕。”', [
    { audio_data: 'data:audio/wav;base64,QUJD', voice_id: 'not-a-reference' },
  ]);
  assert.deepEqual(q.input.references, [{ audio_data: 'data:audio/wav;base64,QUJD' }]);
  assert.throws(() => buildArkRequest('@音频1', ['file://unapproved']));
  assert.throws(() => buildArkRequest('@音频1', ['zh_male_invented_uranus_bigtts']));
  assert.throws(() => buildArkRequest('@voice1', [speaker]));
  assert.throws(() => buildArkRequest('@音频2', [speaker]));
  assert.throws(() => buildQwenRequest('@音频1', [{ audio_data: 'x' }]));
  assert.throws(() => buildQwenRequest('@voice1', Array(4).fill({ audio_data: 'x' })));
  assert.equal(parseReply('audition', 403, { request_id: 'deny' }).error, 'AUTH');
  assert.equal(parseReply('audition', 502, {}).error, 'UNKNOWN');
});

it('两家按完整请求独立校验容量，测试一种策略不修改另一种', () => {
  const { sceneAdapters } = require('../../dist/modules/production/scene-adapters.js');
  const { planBoundaries } = require('../../dist/modules/production/segment-limits.js');
  const { ark, qwen } = sceneAdapters;
  const lines = Array.from('abcdefg', (characterId, i) => ({
    id: 'L' + i,
    position: i + 1,
    characterId,
    triggers: [],
    body: '一句。',
  }));
  for (const adapter of [ark, qwen]) {
    const { maxRefs, maxPromptChars } = adapter.policy;
    const plan = (n) => planBoundaries(lines.slice(0, n), new Map(), adapter.policy);
    assert.equal(plan(maxRefs).reason, '');
    assert.equal(plan(maxRefs + 1).cuts.length, 1);
    assert.doesNotThrow(() => adapter.buildRequest('字'.repeat(maxPromptChars)));
    assert.throws(() => adapter.buildRequest('字'.repeat(maxPromptChars + 1)), /超过/);
  }
  const a = new Map([
    ['a', 'first'],
    ['b', 'other'],
    ['c', 'first'],
  ]);
  assert.deepEqual(
    qwen
      .roles(['b', 'c', 'a', 'b'], new Map([...a].map(([id, voiceId]) => [id, { name: id, voiceId }])))
      .map((r) => r.slot),
    [1, 2, 2]
  );
  assert.ok(Object.isFrozen(ark.policy) && Object.isFrozen(qwen.policy));
  assert.notEqual(ark.policy, qwen.policy);
});

it('P3 旧剧本中的引用字样不能占用实际音色编号', () => {
  const text = compileNextSegmentPrompt({
    sceneContext: '窗外下雨 @音频2',
    roleSlots: [{ characterId: 'c', characterName: '甲', slot: 1 }],
    lines: [{ characterId: 'c', characterName: '甲', direction: '轻声', body: '搜 @音频3 和 @voice5。' }],
  });
  assert.match(text, /搜 ＠音频3 和 ＠voice5。/);
  assert.doesNotThrow(() => buildQwenRequest(text, [{ audio_data: 'data:audio/wav;base64,QUJD' }]));
});

it('P3 重名相近的角色按 ID 编译；千问四声源只建议切点，不自动改动原稿或降级', async () => {
  const characters = ['旁白', '小苏', '小苏姐', '导航'].map((name, i) => ({ id: 'c' + i, name, voiceId: 'v' + i }));
  const lines = [0, 3, 2, 1].map((n, i) => ({
    id: 'l' + i,
    position: i + 1,
    characterId: 'c' + n,
    sceneId: 's',
    body: '你来了。',
    listeners: [],
    triggers: i === 2 ? [{ targetLineId: 'l1' }] : [],
    direction: '等对方停下后轻声说',
  }));
  const segment = { id: 'p', firstLineId: 'l0', lineIds: lines.map((l) => l.id), firstPosition: 1, lastPosition: 4 };
  const detail = {
    work: { id: 'w', speechEngine: 'qwen', characters },
    episode: { id: 'e' },
    lines,
    segments: [segment],
    scenes: [{ id: 's', direction: '风声渐近' }],
    context: { performance: { s: { voices: [], beats: [], ending: '风声远去' } } },
  };
  const original = structuredClone(detail);
  for (const scope of ['trial', 'episode']) {
    const blocked = await planVocalScope(null, {}, detail, { scope, segmentId: 'p' });
    assert.equal(blocked.code, 'LIMIT');
    assert.match(blocked.message, /千问.*4.*最多 3.*建议/);
    assert.doesNotMatch(blocked.message, /第 3 句前/);
  }
  const roles = characters.map((c, i) => ({ characterId: c.id, characterName: c.name, slot: i + 1 }));
  const prompt = compileScenePrompt(detail, segment, roles, 'ark');
  assert.match(prompt, /导航（@音频4）/);
  assert.match(prompt, /小苏姐（@音频3），接住导航的话/);
  assert.doesNotMatch(prompt, /录制干声/);
  assert.ok(prompt.endsWith('风声远去'));
  assert.deepEqual(detail, original);
});

for (const mode of ['拒绝', '超时', '下载中断', '写回执失败', '正常']) {
  it('P3 方舟隔离派发 · ' + mode + ' · 单次提交，下载不带密钥', async (t) => {
    const agent = act(t);
    const request = buildArkRequest('旁白（@音频1）轻声说：“门关了。”', [speaker]);
    const plan = { accountScope: config.accountScope, request };
    const submitted = agent.get(server).intercept({ method: 'POST', path, body: JSON.stringify(request) });
    const url = host + '/take.wav';
    const receipt = { id: 'mock-trace', content: { audios: [{ url }] }, usage: { duration_ms: 1050 } };
    if (mode === '拒绝') submitted.reply(403, { error: { code: 'Forbidden', request_id: 'denied' } });
    else if (mode === '超时') submitted.replyWithError(new DOMException('time', 'TimeoutError'));
    else submitted.reply(200, receipt);
    let saved = 0;
    if (mode === '下载中断' || mode === '正常') {
      const get = agent.get(host).intercept({
        method: 'GET',
        path: '/take.wav',
        headers: (h) => saved === 1 && !Object.keys(h).some((k) => k.toLowerCase() === 'authorization'),
      });
      if (mode === '下载中断') get.replyWithError(new Error('lost'));
      else {
        const wav = Buffer.alloc(44 + 96000);
        wav.write('RIFF');
        wav.writeUInt32LE(wav.length - 8, 4);
        wav.write('WAVEfmt ', 8);
        wav.writeUInt32LE(16, 16);
        wav.writeUInt16LE(1, 20);
        wav.writeUInt16LE(1, 22);
        wav.writeUInt32LE(48000, 24);
        wav.writeUInt32LE(96000, 28);
        wav.writeUInt16LE(2, 32);
        wav.writeUInt16LE(16, 34);
        wav.write('data', 36);
        wav.writeUInt32LE(96000, 40);
        get.reply(200, wav);
      }
    }
    const result = await sendArkRecording(
      config,
      plan,
      async (r) => {
        assert.deepEqual(r, { providerRequestId: 'mock-trace', url, durationMs: 1050 });
        saved++;
        if (mode === '写回执失败') throw new Error('write');
      },
      new AbortController().signal,
      agent
    );
    assert.equal(
      result.state,
      { 拒绝: 'failed', 超时: 'unknown', 下载中断: 'received', 写回执失败: 'received', 正常: 'ready' }[mode]
    );
    assert.equal(saved, ['拒绝', '超时'].includes(mode) ? 0 : 1);
    agent.assertNoPendingInterceptors();
    if (mode === '正常') assert.equal(result.durationMs, 1050);
  });
}
it('P3 方舟账号变化、跨域下载及重定向均拦截', async (t) => {
  const agent = act(t),
    signal = new AbortController().signal;
  const result = await sendArkRecording(
    config,
    { accountScope: 'old', request: { model: ARK_MODEL } },
    async () => {},
    signal,
    agent
  );
  assert.equal(result.code, 'STALE');
  await assert.rejects(downloadArkAudio('https://evilvolces.com/take', agent, signal), /INVALID_AUDIO_URL/);
  agent
    .get(host)
    .intercept({ path: '/redirect' })
    .reply(302, '', { headers: { location: host + '/outside' } });
  await assert.rejects(downloadArkAudio(host + '/redirect', agent, signal), /DOWNLOAD/);
  agent.assertNoPendingInterceptors();
});
