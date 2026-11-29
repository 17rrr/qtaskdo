import {
  FALSE_OPTION_VALUES,
  multipleChoiceLetters,
  singleChoiceLetter,
  splitBlankAnswer,
  TRUE_OPTION_VALUES,
  trueFalsePolarity,
} from '../../answer-format.ts';
import type { DraftPreviewQuestion } from '../../questions.ts';
import { parseFormStatus } from './form-response.ts';
import {
  loadDraftPages,
  type ChaoxingDraftClientOptions,
  type ChaoxingDraftTarget,
} from './homework-draft-pages.ts';
import {
  buildDraftSaveForm,
  draftSaveUrl,
  previewPhoneQuestion,
  RICH_TEXT_TYPES,
  type PhoneHomeworkQuestion,
} from './homework-page.ts';
import { postChaoxingForm } from './request.ts';
import type { ChaoxingError } from './types.ts';

export type { ChaoxingDraftClientOptions, ChaoxingDraftTarget } from './homework-draft-pages.ts';

export type ChaoxingDraftPreviewResult =
  | { ok: true; questions: DraftPreviewQuestion[] }
  | { ok: false; error: ChaoxingError };

export interface ChaoxingDraftAnswer {
  questionId: string;
  /** 1-based；questionId 匹配不上时按题号兜底 */
  index: number | null;
  answer: string;
}

export interface DraftSaveIssue {
  questionId: string | null;
  index: number | null;
  message: string;
}

export type ChaoxingDraftResult =
  | {
      ok: true;
      saved: number;
      failed: DraftSaveIssue[];
      rejected: DraftSaveIssue[];
      warnings: string[];
    }
  | { ok: false; error: ChaoxingError };

export interface ChaoxingDraftClient {
  preview(target: ChaoxingDraftTarget): Promise<ChaoxingDraftPreviewResult>;
  save(target: ChaoxingDraftTarget, answers: ChaoxingDraftAnswer[]): Promise<ChaoxingDraftResult>;
}

export function createChaoxingDraftClient(
  options: ChaoxingDraftClientOptions,
): ChaoxingDraftClient {
  return {
    async preview(target) {
      const pages = await loadDraftPages(target, options);
      if (!pages.ok) return pages;
      if (pages.incomplete !== undefined) {
        return { ok: false, error: { kind: 'parse', message: pages.incomplete } };
      }
      return { ok: true, questions: pages.questions.map(({ question }) => previewPhoneQuestion(question)) };
    },

    async save(target, answers): Promise<ChaoxingDraftResult> {
      if (answers.length === 0) {
        return {
          ok: false,
          error: { kind: 'parse', message: '没有可保存的答案' },
        };
      }

      const pages = await loadDraftPages(target, options);
      if (!pages.ok) return pages;
      const walked = pages.questions;

      const byId = new Map(walked.map((item) => [item.question.questionId, item]));
      const byIndex = new Map(walked.map((item) => [item.question.index + 1, item]));
      const used = new Set<string>();
      const failed: DraftSaveIssue[] = [];
      const rejected: DraftSaveIssue[] = [];
      const warnings: string[] = [];
      let saved = 0;

      for (const draft of answers) {
        const located = byId.get(draft.questionId) ??
          (draft.index === null ? undefined : byIndex.get(draft.index));
        if (located === undefined) {
          rejected.push({
            questionId: draft.questionId,
            index: draft.index,
            message: '答题页中没有找到对应题目，未保存',
          });
          continue;
        }
        const question = located.question;
        if (used.has(question.questionId)) {
          warnings.push(`题目 ${question.questionId} 有多条答案，保留第一条`);
          continue;
        }
        used.add(question.questionId);

        if (draft.questionId !== question.questionId) {
          warnings.push(
            `题目 ${draft.questionId} 按题号 ${String(question.index + 1)} 匹配到 ${question.questionId}`,
          );
        }

        const mapped = mapAnswer(question, draft.answer);
        if ('error' in mapped) {
          rejected.push({
            questionId: question.questionId,
            index: question.index + 1,
            message: mapped.error,
          });
          continue;
        }

        let form: Record<string, string>;
        try {
          form = buildDraftSaveForm(located.html, mapped);
        } catch (error) {
          rejected.push({
            questionId: question.questionId,
            index: question.index + 1,
            message: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        if (form.tempSave !== 'true') {
          rejected.push({
            questionId: question.questionId,
            index: question.index + 1,
            message: '拒绝保存：表单不是 tempSave=true 草稿',
          });
          continue;
        }

        const saveUrl = draftSaveUrl(new URL(located.url).origin);
        if (!saveUrl.includes('tempSave=true')) {
          rejected.push({
            questionId: question.questionId,
            index: question.index + 1,
            message: '拒绝保存：草稿地址缺少 tempSave=true',
          });
          continue;
        }

        const response = await postChaoxingForm(saveUrl, form, {
          intent: 'save-draft',
          session: options.session,
          fetchImpl: options.fetchImpl,
          timeoutMs: options.timeoutMs,
          userAgent: options.userAgent,
          gate: options.gate,
          referer: located.url,
        });
        if (!response.ok) {
          failed.push({
            questionId: question.questionId,
            index: question.index + 1,
            message: response.error.message,
          });
          continue;
        }

        const saveError = responseError(response.body);
        if (saveError !== null) {
          failed.push({
            questionId: question.questionId,
            index: question.index + 1,
            message: saveError,
          });
          continue;
        }
        saved += 1;
      }

      return { ok: true, saved, failed, rejected, warnings };
    },
  };
}

function mapAnswer(
  question: PhoneHomeworkQuestion,
  raw: string,
): { blanks?: string[]; choice?: string; choices?: string[] } | { error: string } {
  const answer = raw.trim();
  if (answer === '') return { error: '答案为空' };
  if (!question.supportsSave) return { error: '该题型不支持保存草稿' };
  if (RICH_TEXT_TYPES.has(question.type)) {
    return { error: '简答/计算题需要富文本或附件，当前只支持选择、判断、填空草稿' };
  }

  if (question.type === 0) {
    const letter = singleChoiceLetter(answer);
    if (letter === null) return { error: '单选题答案应为单个选项字母' };
    const value = valueOfChoice(question, letter);
    return value === null ? { error: `选项 ${letter} 不存在` } : { choice: value };
  }

  if (question.type === 1 || question.type === 21) {
    const letters = multipleChoiceLetters(answer);
    if (letters.length === 0) return { error: '多选题答案应包含选项字母' };
    const values: string[] = [];
    for (const letter of letters) {
      const value = valueOfChoice(question, letter);
      if (value === null) return { error: `选项 ${letter} 不存在` };
      values.push(value);
    }
    return { choices: values };
  }

  if (question.type === 3) {
    const value = trueFalseValue(question, answer);
    return value === null ? { error: '判断题答案应为「对」或「错」' } : { choice: value };
  }

  // 题型未知但页面有选项时，按答案里的字母数量推断单选/多选；否则继续走填空。
  if (question.choiceOptions.length > 0) {
    const letters = multipleChoiceLetters(answer);
    if (letters.length > 0) {
      const values: string[] = [];
      for (const letter of letters) {
        const value = valueOfChoice(question, letter);
        if (value === null) return { error: `选项 ${letter} 不存在` };
        values.push(value);
      }
      return letters.length === 1 ? { choice: values[0] ?? '' } : { choices: values };
    }
  }

  if (question.blanks.length > 0) {
    const parts = question.blanks.length === 1 ? [answer] : splitBlankAnswer(answer);
    if (parts.length !== question.blanks.length) {
      return {
        error: `题目有 ${String(question.blanks.length)} 个空，答案分成了 ${String(parts.length)} 段`,
      };
    }
    return { blanks: parts };
  }

  return { blanks: [answer] };
}

function valueOfChoice(question: PhoneHomeworkQuestion, letter: string): string | null {
  const index = letter.charCodeAt(0) - 'A'.charCodeAt(0);
  const option = question.choiceOptions[index];
  return option === undefined || option.value === '' ? null : option.value;
}

function trueFalseValue(question: PhoneHomeworkQuestion, answer: string): string | null {
  const polarity = trueFalsePolarity(answer);
  if (polarity === null) return null;

  // 先按选项值本身匹配，避免页面把「错」渲染在「对」前面时写反。
  const wanted = polarity === 'positive' ? TRUE_OPTION_VALUES : FALSE_OPTION_VALUES;
  const matched = question.choiceOptions.find((option) =>
    wanted.has(option.value.trim().toLowerCase()),
  );
  if (matched !== undefined && matched.value !== '') return matched.value;

  const index = polarity === 'positive' ? 0 : 1;
  const option = question.choiceOptions[index];
  return option === undefined || option.value === ''
    ? polarity === 'positive'
      ? 'true'
      : 'false'
    : option.value;
}

/** 只有明确的成功应答才算保存成功；判定规则在 form-response.ts 里共用。 */
function responseError(body: string): string | null {
  const result = parseFormStatus(body, '草稿保存');
  return result.outcome === 'accepted' ? null : result.message;
}
