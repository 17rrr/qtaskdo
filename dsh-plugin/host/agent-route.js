import { requestJson } from './http.js';
import { resolveSessionTarget } from './workspace.js';

/** 「交给 agent 作答」的入口；由 Host 侧创建会话并投喂 prompt。 */
const AGENT_ROUTE = '/qtaskdo-plugin/agent';

function buildAssignmentPrompt(assignmentId, questions) {
  const list = Array.isArray(questions.questions) ? questions.questions : [];
  const questionsBlock = list
    .map((q) => {
      const options = (q.options || [])
        .map((o) => String(o.label) + '. ' + String(o.text))
        .join('\n   ');
      return (
        String(q.index) +
        '. [' +
        String(q.typeLabel || q.type) +
        '] ' +
        String(q.stem) +
        (options === '' ? '' : '\n   ' + options)
      );
    })
    .join('\n');

  return [
    '请完成这份学习通作业（qtaskdo 作业 ID：' + String(assignmentId) + '）。',
    '',
    '题目已经取好在下面，不必再调 qtaskdo_get_questions 查一遍：',
    '',
    questionsBlock === '' ? '（题目为空，请先用 qtaskdo_get_questions 读取。）' : questionsBlock,
    '',
    '要求：',
    '1. 直接逐题作答。题型格式：单选写字母（A），多选写字母逗号分隔（A,C），判断写 对/错，',
    '   简答/填空写答案正文。',
    '2. 答完调用 `qtaskdo_save_draft` 保存为学习通草稿，answers 数组每项形如',
    '   { questionId: <题目的 externalId>, index: <题号>, answer: "<答案>" }。',
    '3. 如果这是实验作业、需要真的操作电脑（跑脚本、处理文件、做图），就去做——',
    '   产物放在当前工作目录下，再在答案里写清楚你做了什么、结果在哪。',
    '   不需要操作电脑的作业，直接答题即可。',
    '4. 不要尝试正式提交——正式提交只能由用户在作业面板里二次确认。',
    '5. 完成后简短说明每题答案要点，以及（如适用）产出的文件路径。',
  ].join('\n');
}

/** Host 的 create/prompt 没有内置超时；不给上限就会一直挂着。 */
function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(label)), Math.max(1000, ms));
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * 创建一个新会话，并把「请做这份作业」投给它。
 *
 * 为什么用 sessionController 而不是 agents.create：
 *   - 它走完整的 Host 路径（建会话 + 挂 preset + 装模型选择 + 绑工作区），
 *     不用插件自己 import `@deepseek-ai/dsh-llm`（那在本机会解析失败）；
 *   - 插件卸载不会连带销毁用户会话；
 *   - 会话出现在 Web GUI 的会话列表里，用户能看见 agent 的作答过程。
 *
 * 必须真的发一条 prompt：新建但空白的会话在列表里对用户是隐藏的
 * （blank 只有在 turn/start 之后才变 false）。
 */
export function registerAgentRoute(ctx, cfg, sidecar) {
  /** 正在交给 agent 的作业 id，防止连点派两遍活 */
  const pending = new Set();
  return ctx.webServer.register({
    kind: 'prefix',
    path: AGENT_ROUTE,
    handler: async (req, res) => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };

      if (req.method !== 'POST') {
        send(405, { ok: false, error: { code: 'method-not-allowed', message: 'POST only' } });
        return;
      }

      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch {
          send(400, { ok: false, error: { code: 'invalid-json', message: 'body must be JSON' } });
          return;
        }

        const assignmentId = Number(body.assignmentId);
        if (!Number.isInteger(assignmentId) || assignmentId <= 0) {
          send(400, {
            ok: false,
            error: { code: 'invalid-assignment-id', message: 'assignmentId 必须是正整数' },
          });
          return;
        }

        // sessionController 是可选的 Host 能力：没有它时明确报错，
        // 而不是让用户点了按钮什么都没发生。
        const sessionController = ctx.get('sessionController');
        if (sessionController === undefined || sessionController === null) {
          send(503, {
            ok: false,
            error: {
              code: 'agent-unavailable',
              message: '当前 DSH 没有会话服务，无法唤醒 agent；请用「取题作答」手动完成。',
            },
          });
          return;
        }

        // 同一份作业连点两次不应该派两遍活：第一次还没送完 prompt 时直接拒绝。
        if (pending.has(assignmentId)) {
          send(409, {
            ok: false,
            error: { code: 'agent-busy', message: '这份作业正在交给 agent，请稍候。' },
          });
          return;
        }
        pending.add(assignmentId);

        try {
          // 先把作业题目取回来塞进 prompt：agent 一睁眼就有题目，不必自己再查一次。
          await sidecar.ensure();
          let prompt;
          try {
            // 此流程会让 agent 写草稿。不能只信界面上一次看到的状态。
            const path = '/api/assignments/' + String(assignmentId);
            const assignment = await requestJson(cfg, path);
            const draft = assignment?.actions?.draft;
            if (draft?.allowed !== true) {
              send(409, { ok: false, error: {
                code: draft?.code || 'actions_unavailable',
                message: draft?.message || '未获得作业操作规则，请先更新 qtaskdo 服务。',
              } });
              return;
            }
            const questions = await requestJson(cfg, path + '/questions');
            prompt = buildAssignmentPrompt(assignmentId, questions);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            send(502, {
              ok: false,
              error: { code: 'questions-unavailable', message: '取题失败：' + message },
            });
            return;
          }

          // 会话要落到 qtaskdo 这个工作区分组下，否则会掉进 Ungrouped。
          // 传 workspaceId 时 Host 会自动 attachSession；拿不到才退回 cwd。
          const target = await resolveSessionTarget(ctx, cfg);
          // 默认不指定预设：作业可能要求操控电脑（实验作业），限制工具会直接废掉那类作业。
          // 只有用户显式配了 agentPreset 才用。
          if (cfg.agentPreset) target.agentPreset = cfg.agentPreset;
          const created = await withTimeout(
            sessionController.create(target),
            cfg.requestTimeoutMs,
            '创建会话超时',
          );

          try {
            await withTimeout(
              sessionController.prompt(
                {
                  requestId: 'qtaskdo-' + String(assignmentId) + '-' + String(Date.now()),
                  sessionId: created.sessionId,
                  mode: 'queue',
                  content: [{ type: 'text', text: prompt }],
                },
                // prompt 的第二个参数是必需的 AbortSignal：不传会在内部
                // `signal.throwIfAborted()` 上炸成 "Cannot read properties of undefined"。
                AbortSignal.timeout(Math.max(1000, cfg.requestTimeoutMs)),
              ),
              cfg.requestTimeoutMs,
              '送入提示超时',
            );
          } catch (error) {
            // create 成功但 prompt 失败会留下一个 blank 会话：它在 GUI 里不可见，
            // 但日志已落盘。必须把 sessionId 报出来，用户才知道发生了什么。
            const message = error instanceof Error ? error.message : String(error);
            send(502, {
              ok: false,
              error: {
                code: 'agent-prompt-failed',
                message: '会话 ' + String(created.sessionId) + ' 已创建，但送入提示失败：' + message,
                sessionId: created.sessionId,
              },
            });
            return;
          }

          send(200, { ok: true, sessionId: created.sessionId });
        } finally {
          pending.delete(assignmentId);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        send(500, { ok: false, error: { code: 'agent-wake-failed', message } });
      }
    },
  });
}
