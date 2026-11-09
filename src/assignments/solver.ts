import type { ChatClient } from '../ai/chat.ts';
import { extractJsonArray } from '../ai/validate.ts';
import type { AssignmentQuestion } from './types.ts';
import { AnswerValidationError } from './validate.ts';

/**
 * 答案生成器只负责「把题目发给模型，拿到原始结构」。
 * 结构校验、对回题目、置信度处理统一在 validate.ts；生产实现与测试假实现
 * 共用同一道闸门。和 AI 抽取器一样，`feedback` 只在重试时传入。
 */

export interface AnswerSolver {
  readonly model: string;
  solve(questions: AssignmentQuestion[], feedback?: string): Promise<unknown>;
}

export interface AiAnswerSolverOptions {
  chat: ChatClient;
  model: string;
}

const SYSTEM_PROMPT = `你是一个学习通作业答题助手。用户会给你一组题目（JSON 数组）。
你的任务是给出答案草稿，供人工核对；**不要声称已经提交作业**。

只输出 JSON 数组，不要解释文字或 markdown 围栏。每项字段：
- question_id：必须原样使用输入里的 id（字符串）
- answer：单选返回一个选项字母（如 A）；多选返回逗号分隔的字母（如 A,C）；判断返回「对」或「错」；填空/简答返回文字
- explanation：简要解析，或 null
- confidence：0 到 1 的小数，表示你对答案的把握

规则：
- 只依据题目和选项作答；题目含图片但你看不到图片时，降低 confidence，不要编造。
- 多个小题共用一段材料的，按每个小题分别回答。
- 没有把握时仍给出最佳猜测，但 confidence 必须低。
- 必须覆盖输入里的每一道题。`;

export function createAiAnswerSolver(options: AiAnswerSolverOptions): AnswerSolver {
  return {
    model: options.model,
    async solve(questions, feedback?: string): Promise<unknown> {
      const input = questions.map((question) => ({
        id: question.externalId,
        type: question.type,
        type_label: question.typeLabel,
        stem: question.stem,
        options: question.options,
        image_count: question.images.length,
      }));
      const userContent = JSON.stringify(input, null, 2);
      const { content } = await options.chat.complete([
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content:
            feedback === undefined
              ? userContent
              : `${userContent}\n\n上一次你的返回有错误：${feedback}\n请修正后重新只输出 JSON 数组。`,
        },
      ]);
      try {
        return extractJsonArray(content);
      } catch {
        throw new AnswerValidationError('返回不是合法的 JSON 数组');
      }
    },
  };
}
