import type { ExtractedTodo } from '../ai/validate.ts';
import { extractJsonArray, validateExtractedTodos } from '../ai/validate.ts';
import type { Extractor } from '../ai/extractor.ts';
import { extractByRules } from '../rules/fallback.ts';
import type { Batch } from '../pipeline/batcher.ts';
import type { Store } from '../store/index.ts';
import { normalizeTitle } from '../store/index.ts';
import { toSnippet, type NewTodo, type Todo } from '../domain.ts';

/**
 * 抽取编排：批次 → 抽取 → 校验 → 去重 → 入库。
 *
 * 失败路径（spec 7.3）：
 *   1. AI 调用或 JSON 解析失败 → 附错误信息重试一次
 *   2. 仍失败，或根本没配 AI → 规则兜底，产出一律 needs_review
 * 任何一条路径都不会让整批消息静默消失。
 */

export type ExtractionSource = 'ai' | 'ai-retry' | 'rules';

export interface ProcessBatchResult {
  /** 本次产出的待办（已入库） */
  inserted: Todo[];
  /** 因去重被跳过的条数 */
  skipped: number;
  /** 实际生效的抽取来源 */
  source: ExtractionSource;
  /** 降级或重试时的原因，供日志与面板 */
  note: string | null;
}

export interface ProcessorOptions {
  store: Store;
  /** null 表示未配置 AI，直接走规则 */
  extractor: Extractor | null;
  timeZone: string;
  /** 去重窗口（毫秒） */
  dedupWindowMs: number;
  now?: () => Date;
  onError?: (message: string) => void;
  onInfo?: (message: string) => void;
}

export interface Processor {
  process(batch: Batch): Promise<ProcessBatchResult>;
}

export function createProcessor(options: ProcessorOptions): Processor {
  const now = options.now ?? ((): Date => new Date());

  return {
    async process(batch: Batch): Promise<ProcessBatchResult> {
      const { todos, source, note } = await extractWithFallback(batch, options);

      const inserted: Todo[] = [];
      let skipped = 0;

      for (const item of todos) {
        const sourceMessage =
          item.sourceMessageIndex === null ? undefined : batch.messages[item.sourceMessageIndex];

        const newTodo: NewTodo = {
          title: item.title,
          detail: item.detail,
          dueAt: item.dueAt,
          priority: item.priority,
          // 规则产出与校验降级一律要人工复核
          needsReview: item.needsReview || source === 'rules',
          sourceGroupId: batch.groupId,
          sourceSenderId: sourceMessage?.senderId ?? null,
          sourceSenderName: sourceMessage?.senderName ?? null,
          sourceMessageId: sourceMessage?.messageId ?? null,
          sourceSnippet: sourceMessage === undefined ? null : toSnippet(sourceMessage.text),
          sourceKind: 'qq_group',
          sourceUrl: null,
          aiConfidence: item.confidence,
        };

        // 去重：同群 + 归一化标题 + 时间窗内已存在 → 跳过。
        // 传瞬时值而非格式化后的字符串：格式化由 store 统一负责，
        // 否则调用方拼出的 `+08:00` 串会与库里的 `Z` 串比较而错位（窗口缩短 8 小时）。
        const since = new Date(now().getTime() - options.dedupWindowMs);
        const duplicate = options.store.findRecentByNormalizedTitle(
          batch.groupId,
          normalizeTitle(newTodo.title),
          since,
        );
        if (duplicate !== null) {
          skipped += 1;
          options.onInfo?.(`去重跳过：${newTodo.title}（已存在 #${duplicate.id}）`);
          continue;
        }

        // insertTodo 失败会抛错（而不是返回 null），因此这里拿到的必然是新行。
        inserted.push(options.store.insertTodo(newTodo));
      }

      return { inserted, skipped, source, note };
    },
  };
}

/** 抽取主路径 + 降级路径。拆出来便于单独测试。 */
async function extractWithFallback(
  batch: Batch,
  options: ProcessorOptions,
): Promise<{ todos: ExtractedTodo[]; source: ExtractionSource; note: string | null }> {
  if (options.extractor === null) {
    options.onInfo?.('未配置 AI，本批走规则抽取');
    return {
      todos: extractByRules(batch.messages, { timeZone: options.timeZone, batchStartedAt: batch.startedAt }),
      source: 'rules',
      note: '未配置 AI，使用规则抽取',
    };
  }

  // 第一次尝试
  const first = await attemptExtraction(batch, options.extractor, options.timeZone);
  if (first.ok) return { todos: first.todos, source: 'ai', note: null };

  options.onError?.(`AI 抽取失败，重试一次：${first.reason}`);

  // 第二次尝试：把上次的错误原因回传给模型（规格 §7.3 要求「附错误信息要求修正」）。
  // 不带反馈的重试等于把同一个错误再犯一遍，价值接近于零。
  const second = await attemptExtraction(batch, options.extractor, options.timeZone, first.reason);
  if (second.ok) {
    return { todos: second.todos, source: 'ai-retry', note: `首次失败已重试成功（${first.reason}）` };
  }

  options.onError?.(`AI 抽取重试仍失败，降级为规则抽取：${second.reason}`);

  // 降级
  return {
    todos: extractByRules(batch.messages, { timeZone: options.timeZone, batchStartedAt: batch.startedAt }),
    source: 'rules',
    note: `AI 失败（${second.reason}），已降级为规则抽取`,
  };
}

type AttemptResult =
  | { ok: true; todos: ExtractedTodo[] }
  | { ok: false; reason: string };

async function attemptExtraction(
  batch: Batch,
  extractor: Extractor,
  timeZone: string,
  feedback?: string,
): Promise<AttemptResult> {
  let raw: unknown;
  try {
    raw = await extractor.extract(batch.messages, feedback);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }

  // 假实现（测试）可能直返已解析的数组；生产实现返回原始 JSON 文本。
  if (typeof raw === 'string') {
    try {
      raw = extractJsonArray(raw);
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  const validated = validateExtractedTodos(raw, {
    timeZone,
    messageCount: batch.messages.length,
  });
  if (!validated.ok) return { ok: false, reason: validated.reason };
  return { ok: true, todos: validated.todos };
}
