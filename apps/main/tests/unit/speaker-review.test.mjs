import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { reviewLines } = createRequire(import.meta.url)('../../dist/modules/episodes/speaker-review.js');

// 本地构造的短句，只复现角色关系及声源类型。
const cast = [
  { id: 'narrator', name: '成年宋阳', aliases: ['旁白', '我', '宋阳'] },
  { id: 'young', name: '少年宋阳', aliases: ['宋阳', '小阳'] },
  { id: 'grandfather', name: '爷爷', aliases: ['老先生'] },
  { id: 'driver', name: '宋怀昭', aliases: ['阿昭'] },
  { id: 'navigation', name: '导航电子女声', aliases: [] },
  { id: 'phone', name: '小周', aliases: ['电话里的小周'] },
  { id: 'broadcast', name: '车站广播', aliases: [] },
];

function review(manuscript, body, characterId) {
  const startOffset = manuscript.indexOf(body);
  assert.ok(startOffset >= 0);
  const line = {
    id: 'L1',
    sceneId: 'scene',
    characterId,
    body,
    manualFields: [],
    listeners: [],
    attributionEvidence: '模型确信原判断',
    sources: [{ startOffset, endOffset: startOffset + body.length }],
  };
  const [check] = reviewLines([line], cast, manuscript);
  assert.equal(line.characterId, characterId);
  assert.equal(check.confirmed, false);
  return check;
}

it('P0-03 成年讲述与少年对白分离，称呼、别名和后置动作独立核对', () => {
  const quoted = review('小时候我问：“能看吗？”', '“能看吗？”', 'narrator');
  assert.equal(quoted.level, 'check');
  assert.equal(quoted.suggestedId, 'young');
  assert.equal(review('我都见过。', '我都见过。', 'young').suggestedId, 'narrator');
  assert.equal(review('爷爷问：“你敢吗？”', '爷爷问：', 'narrator').level, 'clear');
  assert.equal(review('爷爷问：“你敢吗？”', '你敢吗？', 'narrator').suggestedId, 'grandfather');
  assert.equal(review('“我不怕。”小阳低声说道。', '“我不怕。”', 'grandfather').suggestedId, 'young');
  assert.match(review('“爷爷，你看！”', '“爷爷，你看！”', 'grandfather').reason, /被称呼/);
  const ambiguous = review('宋阳：出发。', '出发。', 'narrator');
  assert.equal(ambiguous.suggestedId, undefined);
  assert.match(ambiguous.reason, /多个角色/);
  assert.equal(review('小阳：出发。', '出发。', null).level, 'unassigned');
  const combined = review('他小声说：“我知道了。”', '他小声说：“我知道了。”', 'narrator');
  assert.match(combined.reason, /拆开/);
});

it('P0-03 导航、电话、广播与人物分开，来源不明确时不擅自改派', () => {
  const navigation = review('车里的导航提示：“到站了。”', '“到站了。”', 'driver');
  assert.equal(navigation.suggestedId, 'navigation');
  const phone = review('电话那头传来声音：“别动。”', '“别动。”', 'driver');
  assert.equal(phone.suggestedId, 'phone');
  assert.equal(review('“别动。”电话里传来一声警告。', '别动。', 'driver').suggestedId, 'phone');
  assert.equal(review('“别动。”\n电话里传来一声警告。', '别动。', 'driver').suggestedId, undefined);
  assert.equal(review('广播里响起：“请上车。”', '“请上车。”', 'narrator').suggestedId, 'broadcast');
  assert.equal(review('阿昭：知道了。', '知道了。', 'driver').level, 'clear');
  assert.match(review('“知道了。”', '“知道了。”', 'driver').reason, /没有明确署名/);
  assert.equal(review('宋怀昭对小周说：“过来。”', '过来。', 'phone').suggestedId, 'driver');
});
