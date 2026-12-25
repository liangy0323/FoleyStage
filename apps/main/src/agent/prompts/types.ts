export type {
  EpisodePlanFormat,
  PromptRegressionSample,
  PromptSpec,
  PromptTaskKind,
  PromptValidationResult,
} from '@/types';

/**
 * 从模型输出中提取最外层 JSON 对象，兼容 Markdown 代码块包裹。
 */
export const extractJsonObject = (rawText: string): unknown => {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('模型未返回有效的结构化 JSON 内容。');
  }
  return JSON.parse(candidate.slice(start, end + 1));
};
