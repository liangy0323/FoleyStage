/** 只生成制作视图。遮掉的 UTF-16 单元等长替换，原稿、换行和选区均不变。 */
const domain = /(?:https?:\/\/|www\.|[\da-z-]+\.(?:com|net|org|cn|cc|txt|me|biz|top|info)\b)/i;
const station =
  /(?:书网|小说网|文学网|书屋|书库|阅读网|书阁|书城|电子书|(?<!原)本站|本网站|下载站|本书来自|本书由|本书为|本章由|手机阅读|收藏本站|最新章节|首发于|免费阅读|扫描二维码|更多精彩|本章未完)/;
const direct =
  /(?:本站|本书|本章|小说|原载|电子书|版权|作者|TXT|下载|网址|手机|整理|访问|阅读|首发|收藏|记住|章节|更新|上传|提供|书友|连载|更多精彩|全本)/i;

export function cleanManuscript(
  body: string,
  reviewed: ReadonlySet<string> = new Set()
): { text: string; removed: number; candidates: string[] } {
  const candidates = new Set<string>();
  let removed = 0;
  let content = false;
  const text = body.replace(/[^\r\n]+/g, (original: string) => {
    const line = original.trim();
    if (!line || line.length > 320 || /[“”「」『』"]/.test(line)) return original;
    const compact = line.normalize('NFKC').replace(/[\s＊*·_|\x60]/gu, '');
    const site = station.test(compact);
    const link = domain.test(compact);
    const header =
      !content && /^(?:《[^》]{1,70}》(?:全集|全本|完结|完整版)?|(?:作者|原著|著者)[:：].{1,40})$/u.test(compact);
    // 只在独立水印形态内折叠形似字符，避免变动正文。
    const domainText = compact.replace(/ω/giu, 'w').replace(/ο/giu, 'o').replace(/°/g, '');
    const watermark =
      /^[\p{Script=Han}]{1,14}(?:网|網|閣|阁|站|库|庫|屋)www[.。][\p{L}\p{N}().。-]{2,50}[.。](?:com|cn|org|net|cc|me|top)$/iu.test(
        domainText
      );
    const ad =
      watermark ||
      header ||
      /^[-=—]+用户上传之内容(?:开始|结束)[-=—]+$/u.test(compact) ||
      /^(?:声明|版权声明):.*(?:版权|网络收集|仅供|本站)/.test(compact) ||
      /^(?:https?:\/\/|www\.)[a-z\d./?&%=#:~+-]+$/i.test(compact) ||
      /^(?:[\da-z-]+\.)+(?:com|net|org|cn|cc|me|biz|top|info)\/?$/i.test(compact) ||
      /^[[【(][^\]】)]{1,20}(?:网|阁|库|站|屋)[\]】)](?:[\d:./-]+)?(?:字数:?\d+)?$/u.test(compact) ||
      (link &&
        direct.test(compact) &&
        /^(?:本书|声明|版权|下载|更多精彩|请记住|访问|欢迎|本站|电子书|小说下载|手机阅读|最新章节|网址|来源|TXT|全本|免费阅读|[[【(])/i.test(
          compact
        )) ||
      (site &&
        /^(?:本书[由为]|本章[由为]|更多精彩|欢迎访问|请记住|本站提供|首发于|下载地址|小说下载|免费阅读|请收藏|本书来自)/.test(
          compact
        ) &&
        /(?:书网|小说网|文学网|书屋|书库|阅读网|书阁|书城|电子书|下载站|本站提供|网址|首发平台)/.test(compact));
    if (ad || ((link || site) && reviewed.has(line))) {
      removed++;
      return ' '.repeat(original.length);
    }
    if (link || site) candidates.add(line);
    else if (!/^[-=—]+$/u.test(compact)) content = true;
    return original;
  });
  return { text, removed, candidates: [...candidates] };
}

export const productionText = (body: string): string =>
  cleanManuscript(body)
    .text.replace(/^[ \t]+$/gm, '')
    .replace(/(?:\r?\n){3,}/g, '\n\n')
    .trim();
