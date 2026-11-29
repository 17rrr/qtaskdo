import { requestJson } from './http.js';

export function registerTools(ctx, cfg, sidecar) {
  function register(name, description, properties, required, execute) {
    ctx.tools.register({
      name,
      description,
      parameters: { type: 'object', properties, required, additionalProperties: false },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      timeoutMs: 180000,
      async execute(args, exec) {
        await sidecar.ensure();
        try {
          return await execute(args || {}, exec);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(name + ': ' + message);
        }
      },
    });
  }

  register('qtaskdo_status', '查看 qtaskdo 是否在线，以及当前运行状态（学习通登录状态、账号来源、最近错误等）。', {}, [], async () => {
    const status = await requestJson(cfg, '/api/status');
    return JSON.stringify({ ...status, sidecar: sidecar.state() }, null, 2);
  });
  register('qtaskdo_list_assignments', '列出 qtaskdo 中的学习通作业。默认只列未完成（pending）的作业；不会修改任何数据。', {
    status: { type: 'string', enum: ['pending', 'done', 'dismissed', 'all'], description: '作业状态，默认 pending' },
    keyword: { type: 'string', description: '按标题/课程关键字过滤，可选' },
    limit: { type: 'number', description: '最多返回条数，默认 50，最大 200' },
  }, [], async (args) => {
    const params = new URLSearchParams();
    const status = args.status === 'ignored' ? 'dismissed' : (args.status || 'pending');
    params.set('status', status);
    if (args.keyword) params.set('keyword', String(args.keyword));
    params.set('limit', String(Math.max(1, Math.min(200, Number(args.limit) || 50))));
    return JSON.stringify(await requestJson(cfg, '/api/assignments?' + params.toString()), null, 2);
  });
  register('qtaskdo_get_questions', '只读取一份作业的题目（题干、题型、选项、图片 URL），不调用任何模型、不写学习通。答案由 DSH agent 自己生成。', {
    assignmentId: { type: 'number', description: 'qtaskdo 作业 ID（列表里的 id 字段）' },
  }, ['assignmentId'], async (args) => {
    const id = Number(args.assignmentId);
    if (!Number.isInteger(id) || id <= 0) throw new Error('assignmentId 必须是正整数');
    return JSON.stringify(await requestJson(cfg, '/api/assignments/' + id + '/questions'), null, 2);
  });
  register('qtaskdo_sync', '立即同步学习通作业。成功才返回新增/更新/跳过/忽略的条数；失败或已取消不当作零新增。', {}, [], async () => {
    const result = await requestJson(cfg, '/api/sync', { method: 'POST', body: {} });
    if (result?.ok !== true || (result.status !== undefined && result.status !== 'success')) {
      throw new Error('本轮同步没有成功；请检查 qtaskdo 状态。');
    }
    return JSON.stringify(result, null, 2);
  });
  register('qtaskdo_save_draft', '把答案保存为学习通草稿（tempSave=true），不会正式提交。answers 按题目填写：questionId、index、answer；answer 的格式遵循 qtaskdo answer-format。', {
    assignmentId: { type: 'number', description: 'qtaskdo 作业 ID' },
    answers: {
      type: 'array',
      description: '答案数组：[{questionId, index, answer}]',
      items: {
        type: 'object',
        properties: {
          questionId: { type: 'string', description: '题目 externalId' },
          index: { type: 'number', description: '题目序号（从 1 开始）' },
          answer: { type: 'string', description: '答案文本' },
        },
        required: ['index', 'answer'],
        additionalProperties: true,
      },
    },
  }, ['assignmentId', 'answers'], async (args) => {
    const id = Number(args.assignmentId);
    if (!Number.isInteger(id) || id <= 0) throw new Error('assignmentId 必须是正整数');
    if (!Array.isArray(args.answers) || args.answers.length === 0) throw new Error('answers 不能为空');
    return JSON.stringify(await requestJson(cfg, '/api/assignments/' + id + '/draft', {
      method: 'POST',
      body: { confirm: true, answers: args.answers },
    }), null, 2);
  });
}
