const speakerLine = /^([\p{L}\d·]{1,16})(?:[（(][^）)]{1,40}[）)])?\s*[：:]\s*(.+)$/u;
const stageLabel = /^(?:音效|配乐|背景音乐|环境音|场景|时间|地点|作者|角色表?|人物|标题|BGM|SFX|动作|说明)$/iu;

/** 舞台提示不当作角色署名，也不参与配音。 */
export const isStageNote = (text: string): boolean => {
  const separator = text.search(/[：:]/u);
  return (
    (separator > 0 && stageLabel.test(text.slice(0, separator).trim())) ||
    /^(?:（[^）]+）|\([^)]+\)|【[^】]+】)$/u.test(text)
  );
};

/**
 * 只锁定明确的剧本署名。捕获组 1 是角色名，2 是台词。
 * 引语前的叙事动作须留在原稿里，由导演分开安排旁白与对白。
 */
export const matchScriptLine = (text: string, knownNames?: ReadonlySet<string>): RegExpExecArray | null => {
  const match = speakerLine.exec(text.trim());
  if (!match) return null;
  const [, name, body] = match;
  if (stageLabel.test(name)) return null;
  if (knownNames?.has(name) || /^[（(]/u.test(match[0].slice(name.length))) return match;

  if (/^[“「『"]/u.test(body)) {
    // 小说常把“他问”“她低声道”等短叙述也写在冒号前。
    if (
      /.(?:说|问|答|喊|叫|叹|道|回应|回答|开口|出声|提醒|嘀咕|补充|打断|接话|皱眉|点头|摇头|盯着[他她我]|笑了|一愣|一怔|一抖)$/u.test(
        name
      )
    )
      return null;
    if (/^[\p{Script=Han}]{5,}$/u.test(name) && !/(?:男声|女声|播报|提示音|画外音|旁白)$/u.test(name)) return null;
  }
  return match;
};
