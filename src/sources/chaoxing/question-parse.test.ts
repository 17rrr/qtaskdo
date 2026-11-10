import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseQuestionPage } from './question-parse.ts';

const BASE = 'https://mooc1.chaoxing.com';

test('解析 TiMu 题目：题型、题干、选项、图片与稳定 ID', () => {
  const html = `
    <div class="TiMu" data-question-id="q-101">
      <div class="Zy_TItle"><span>【单选题】</span>1. 下列哪个是线性结构？</div>
      <ul class="Zy_ulTop">
        <li><i class="fl">A</i><a><p>数组</p></a></li>
        <li><i class="fl">B</i><a><p>链表</p></a></li>
        <li><i class="fl">C</i><a><p>两者都是</p></a></li>
      </ul>
      <img src="/images/stem.png" />
    </div>`;

  const result = parseQuestionPage(html, { baseUrl: BASE });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.questions.length, 1);
  const question = result.questions[0];
  assert.ok(question);
  assert.equal(question.externalId, 'q-101');
  assert.equal(question.index, 1);
  assert.equal(question.type, 'single_choice');
  assert.equal(question.typeLabel, '单选题');
  assert.match(question.stem, /线性结构/);
  assert.doesNotMatch(question.stem, /选项|数组|链表/);
  assert.deepEqual(question.options, [
    { label: 'A', text: '数组' },
    { label: 'B', text: '链表' },
    { label: 'C', text: '两者都是' },
  ]);
  assert.deepEqual(question.images, ['https://mooc1.chaoxing.com/images/stem.png']);
  assert.ok(result.warnings.some((w) => w.includes('图片')));
});

test('解析 questionLi 题目：无题型标签时保留 unknown', () => {
  const html = `
    <div class="questionLi" data-qid="q-202">
      <div class="q_content">2. 请说明进程与线程的区别。</div>
      <ul class="question-options">
        <li><span class="option-label">A</span><p>进程是资源分配单位</p></li>
        <li><span class="option-label">B</span><p>线程是调度单位</p></li>
      </ul>
    </div>`;

  const result = parseQuestionPage(html, { baseUrl: BASE });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const question = result.questions[0];
  assert.ok(question);
  assert.equal(question.externalId, 'q-202');
  assert.equal(question.type, 'unknown');
  assert.equal(question.typeLabel, null);
  assert.match(question.stem, /进程与线程/);
  assert.equal(question.options.length, 2);
});

test('两个选项为对/错时推断为判断题', () => {
  const html = `
    <div class="TiMu">
      <div class="Zy_TItle">3. 栈是先进先出的数据结构。</div>
      <ul class="Zy_ulTop">
        <li><i class="fl">A</i><p>对</p></li>
        <li><i class="fl">B</i><p>错</p></li>
      </ul>
    </div>`;

  const result = parseQuestionPage(html, { baseUrl: BASE });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.questions[0]?.type, 'true_false');
});

test('重复题目 ID 会被加后缀，且不会撞上已有的真实 ID', () => {
  const html = `
    <div class="TiMu" data-question-id="same-2"><div class="Zy_TItle">已有后缀</div></div>
    <div class="TiMu" data-question-id="same"><div class="Zy_TItle">第一题</div></div>
    <div class="TiMu" data-question-id="same"><div class="Zy_TItle">第二题</div></div>`;

  const result = parseQuestionPage(html, { baseUrl: BASE });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(
    result.questions.map((q) => q.externalId),
    ['same-2', 'same', 'same-3'],
  );
});

test('推断选项标签时不会删掉选项首字母', () => {
  const html = `
    <div class="TiMu">
      <div class="Zy_TItle">4. 选一个水果</div>
      <ul class="Zy_ulTop">
        <li><p>Apple</p></li>
        <li><p>Banana</p></li>
      </ul>
    </div>`;

  const result = parseQuestionPage(html, { baseUrl: BASE });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.questions[0]?.options, [
    { label: 'A', text: 'Apple' },
    { label: 'B', text: 'Banana' },
  ]);
});

test('图片选项保留占位，后续选项字母不会错位', () => {
  const html = `
    <div class="TiMu">
      <div class="Zy_TItle">5. 看图选择</div>
      <ul class="Zy_ulTop">
        <li><img src="/a.png" /></li>
        <li><p>乙</p></li>
      </ul>
    </div>`;

  const result = parseQuestionPage(html, { baseUrl: BASE });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.questions[0]?.options, [
    { label: 'A', text: '[图片]' },
    { label: 'B', text: '乙' },
  ]);
});

test('混合 TiMu 与 questionLi 结构时两题都保留', () => {
  const html = `
    <div class="TiMu"><div class="Zy_TItle">第一题</div></div>
    <div class="questionLi"><div class="q_content">第二题</div></div>`;

  const result = parseQuestionPage(html, { baseUrl: BASE });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.questions.length, 2);
  assert.match(result.questions[0]?.stem ?? '', /第一题/);
  assert.match(result.questions[1]?.stem ?? '', /第二题/);
});

test('解析电脑端 dowork：typeName 题型 + answerBg 选项', () => {
  const html = `
    <div class="fanyaMarking TiMu">
      <div class="padBom50 questionLi fontLabel" typeName="单选题" id="question1" data="1">
        <h3 class="mark_name colorDeep"><span class="colorShallow">(单选题, 2分)</span>操作系统作业管理的主要功能是（ ）。</h3>
        <input type="hidden" id="answer1" name="answer1" value="B" />
        <div class="stem_answer qtDetail">
          <div class="answerBg workTextWrap" role="radio" aria-label="A 作业调度与控制选择">
            <span data="A" class="choice1 num_option">A</span><div class="answer_p">作业调度与控制</div>
          </div>
          <div class="answerBg workTextWrap" role="radio" aria-label="B 作业提交选择">
            <span data="B" class="choice1 num_option">B</span><div class="answer_p">作业提交</div>
          </div>
        </div>
      </div>
    </div>`;

  const result = parseQuestionPage(html, { baseUrl: BASE });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.questions.length, 1);
  const question = result.questions[0];
  assert.ok(question);
  assert.equal(question.type, 'single_choice');
  assert.equal(question.typeLabel, '单选题');
  assert.equal(question.stem, '操作系统作业管理的主要功能是（ ）。');
  assert.deepEqual(question.options, [
    { label: 'A', text: '作业调度与控制' },
    { label: 'B', text: '作业提交' },
  ]);
});

test('外层 TiMu 容器包住多个 questionLi 时保留每个子题', () => {
  const html = `
    <div class="fanyaMarking TiMu">
      <div class="questionLi" data="q1"><div class="Zy_TItle">第一题</div></div>
      <div class="questionLi" data="q2"><div class="Zy_TItle">第二题</div></div>
    </div>`;

  const result = parseQuestionPage(html, { baseUrl: BASE });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.questions.length, 2);
  assert.deepEqual(
    result.questions.map((question) => question.externalId),
    ['q1', 'q2'],
  );
});

test('加密字体页面明确报错，不把乱码当题目', () => {
  const html = '<style>@font-face{font-family:font-cxsecret}</style><div class="TiMu"></div>';
  const result = parseQuestionPage(html, { baseUrl: BASE });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.kind, 'parse');
  assert.match(result.error.message, /加密字体/);
});

test('没有题目块时返回 parse 错误', () => {
  const result = parseQuestionPage('<html><body>请完成作业</body></html>', { baseUrl: BASE });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.kind, 'parse');
  assert.match(result.error.message, /未识别到题目/);
});
