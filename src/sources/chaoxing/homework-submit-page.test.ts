import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDesktopSubmitForm,
  parseDesktopSubmitPage,
} from './homework-submit-page.ts';

const FORM_HTML = `<html><body>
  <form action="/mooc-ans/work/addStudentWorkNewWeb?_classId=8&amp;courseid=7&amp;token=t" method="post" id="submitForm">
    <input type="hidden" name="courseId" value="7" />
    <input type="hidden" name="classId" value="8" />
    <input type="hidden" name="workRelationId" value="42" />
    <input type="hidden" name="workAnswerId" value="99" />
    <input type="hidden" name="standardEnc" value="std" />
    <input type="hidden" name="pyFlag" value="" />
    <input type="hidden" name="answerwqbid" value="" />
    <input type="hidden" name="workTimesEnc" value="" />

    <div class="questionLi" typeName="单选题" id="questionq1" data="q1">
      <input type="hidden" name="answertypeq1" value="0" />
      <input type="hidden" id="answerq1" name="answerq1" value="A" />
      <div class="answerBg" aria-label="A first" qid="q1" qtype="0">
        <span data="A" class="choiceq1 num_option">A</span>
        <div class="answer_p">first</div>
      </div>
      <div class="answerBg" aria-label="B second" qid="q1" qtype="0">
        <span data="B" class="choiceq1 num_option">B</span>
        <div class="answer_p">second</div>
      </div>
    </div>

    <div class="questionLi" typeName="多选题" id="questionq2" data="q2">
      <input type="hidden" name="answertypeq2" value="1" />
      <input type="hidden" id="answerq2" name="answerq2" value="" />
      <div class="answerBg" aria-label="A alpha" qid="q2" qtype="1">
        <span data="A" class="choiceq2 num_option_dx">A</span>
        <div class="answer_p">alpha</div>
      </div>
      <div class="answerBg" aria-label="B beta" qid="q2" qtype="1">
        <span data="B" class="choiceq2 num_option_dx">B</span>
        <div class="answer_p">beta</div>
      </div>
    </div>

    <div class="questionLi" typeName="判断题" id="questionq3" data="q3">
      <input type="hidden" name="answertypeq3" value="3" />
      <input type="hidden" id="answerq3" name="answerq3" value="" />
      <div class="answerBg" aria-label="A 对" qid="q3" qtype="3">
        <span data="true" class="choiceq3 num_option">A</span>
        <div class="answer_p">对</div>
      </div>
      <div class="answerBg" aria-label="B 错" qid="q3" qtype="3">
        <span data="false" class="choiceq3 num_option">B</span>
        <div class="answer_p">错</div>
      </div>
    </div>

    <div class="questionLi" typeName="填空题" id="questionq4" data="q4">
      <input type="hidden" name="answertypeq4" value="2" />
      <input type="hidden" name="tiankongsizeq4" value="2" />
      <textarea name="answerEditorq41" id="answerEditorq41"></textarea>
      <textarea name="answerEditorq42" id="answerEditorq42"></textarea>
    </div>

    <div class="questionLi" typeName="简答题" id="questionq5" data="q5">
      <input type="hidden" name="answertypeq5" value="4" />
      <textarea id="answerq5" name="answerq5"></textarea>
    </div>
  </form>
</body></html>`;

function answers() {
  return [
    { questionId: 'questionq1', index: 1, answer: 'B' },
    { questionId: 'questionq2', index: 2, answer: 'B和A' },
    { questionId: 'questionq3', index: 3, answer: '错' },
    { questionId: 'questionq4', index: 4, answer: 'one\ntwo' },
    { questionId: 'questionq5', index: 5, answer: 'hello' },
  ];
}

test('解析电脑端提交表单的题目、选项、填空与简答字段', () => {
  const page = parseDesktopSubmitPage(FORM_HTML);
  assert.ok(page);
  assert.equal(page.action, '/mooc-ans/work/addStudentWorkNewWeb?_classId=8&courseid=7&token=t');
  assert.equal(page.fields.courseId, '7');
  assert.equal(page.questions.length, 5);

  const single = page.questions[0];
  assert.equal(single?.questionId, 'questionq1');
  assert.equal(single?.rawId, 'q1');
  assert.equal(single?.type, 0);
  assert.equal(single?.answerField, 'answerq1');
  assert.deepEqual(
    single?.options.map((option) => [option.label, option.value, option.text]),
    [
      ['A', 'A', 'first'],
      ['B', 'B', 'second'],
    ],
  );

  const fill = page.questions[3];
  assert.equal(fill?.type, 2);
  assert.deepEqual(fill?.blanks, ['answerEditorq41', 'answerEditorq42']);
  assert.equal(page.questions[4]?.answerField, 'answerq5');
});

test('正式提交表单强制 pyFlag=3，并清空旧答案后写入新答案', () => {
  const page = parseDesktopSubmitPage(FORM_HTML);
  assert.ok(page);

  const built = buildDesktopSubmitForm(page, answers());
  assert.equal(built.ok, true);
  if (!built.ok) return;

  assert.equal(built.fields.pyFlag, '3');
  assert.equal(built.fields.answerwqbid, 'q1,q2,q3,q4,q5,');
  assert.equal(built.fields.answerq1, 'B');
  assert.equal(built.fields.answerq2, 'AB');
  assert.equal(built.fields.answerq3, 'false');
  assert.equal(built.fields.answerEditorq41, 'one');
  assert.equal(built.fields.answerEditorq42, 'two');
  assert.equal(built.fields.answerq5, 'hello');
  assert.equal(built.fields.tempSave, undefined);
  assert.equal(built.submitted, 5);
  assert.deepEqual(built.warnings, []);
});

test('任何一题缺答案都会整单拒绝，不生成部分表单', () => {
  const page = parseDesktopSubmitPage(FORM_HTML);
  assert.ok(page);

  const built = buildDesktopSubmitForm(page, answers().slice(0, 4));
  assert.equal(built.ok, false);
  if (built.ok) return;
  assert.match(built.message, /1 道题/);
  assert.equal(built.issues[0]?.questionId, 'questionq5');
});

test('题目 ID 对不上时整单拒绝，不按题号猜答案', () => {
  const page = parseDesktopSubmitPage(FORM_HTML);
  assert.ok(page);

  const fallback = answers().map((answer, index) =>
    index === 0 ? { ...answer, questionId: 'unknown-id' } : answer,
  );
  const built = buildDesktopSubmitForm(page, fallback);
  assert.equal(built.ok, false);
  if (built.ok) return;
  assert.match(built.issues[0]?.message ?? '', /没有找到该题目 ID/);
  assert.match(built.message, /已取消正式提交/);
});

test('填空题声明空数与实际输入框不一致时拒绝', () => {
  const html = `<form id="submitForm" action="/mooc-ans/work/addStudentWorkNewWeb?token=t">
    <input type="hidden" name="courseId" value="7" />
    <div class="questionLi" typeName="填空题" id="questionq1" data="q1">
      <input type="hidden" name="answertypeq1" value="2" />
      <input type="hidden" name="tiankongsizeq1" value="2" />
      <textarea name="answerEditorq11"></textarea>
    </div>
  </form>`;
  const page = parseDesktopSubmitPage(html);
  assert.ok(page);
  const built = buildDesktopSubmitForm(page, [
    { questionId: 'questionq1', index: 1, answer: 'one\ntwo' },
  ]);
  assert.equal(built.ok, false);
  if (!built.ok) assert.match(built.issues[0]?.message ?? '', /声明了 2 个空/);
});

test('缺少 answertype 时按 typeName 推断题型', () => {
  const html = `<form id="submitForm" action="/mooc-ans/work/addStudentWorkNewWeb?token=t">
    <input type="hidden" name="courseId" value="7" />
    <div class="questionLi" typeName="单项选择题" id="questionq1" data="q1">
      <input type="hidden" id="answerq1" name="answerq1" value="" />
      <div class="answerBg" aria-label="A first"><span data="A">A</span><div class="answer_p">first</div></div>
      <div class="answerBg" aria-label="B second"><span data="B">B</span><div class="answer_p">second</div></div>
    </div>
  </form>`;
  const page = parseDesktopSubmitPage(html);
  assert.ok(page);
  assert.equal(page.questions[0]?.type, 0);
  const built = buildDesktopSubmitForm(page, [
    { questionId: 'questionq1', index: 1, answer: 'A、C' },
  ]);
  assert.equal(built.ok, false);
  if (!built.ok) assert.match(built.issues[0]?.message ?? '', /只能有一个选项字母/);
});

test('多选答案用中文连接词或换行分隔时仍能识别全部选项', () => {
  const page = parseDesktopSubmitPage(FORM_HTML);
  assert.ok(page);
  const built = buildDesktopSubmitForm(
    page,
    answers().map((answer, index) =>
      index === 1 ? { ...answer, answer: 'A. alpha\nB. beta' } : answer,
    ),
  );
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.equal(built.fields.answerq2, 'AB');
});

test('选项值只取选项标记的 data，不取题干富文本里的 data', () => {
  const html = `<form id="submitForm" action="/mooc-ans/work/addStudentWorkNewWeb?token=t">
    <input type="hidden" name="courseId" value="7" />
    <div class="questionLi" typeName="单选题" id="questionq1" data="q1">
      <input type="hidden" name="answertypeq1" value="0" />
      <input type="hidden" name="answerq1" value="" />
      <div class="answerBg" aria-label="A first">
        <span data="A" class="choiceq1 num_option">A</span>
        <div class="answer_p"><span data="latex-77">x</span>first</div>
      </div>
      <div class="answerBg" aria-label="B second">
        <span data="B" class="choiceq1 num_option">B</span>
        <div class="answer_p">second</div>
      </div>
    </div>
  </form>`;
  const page = parseDesktopSubmitPage(html);
  assert.ok(page);
  assert.equal(page.questions[0]?.options[0]?.value, 'A');
  const built = buildDesktopSubmitForm(page, [
    { questionId: 'questionq1', index: 1, answer: 'A' },
  ]);
  assert.equal(built.ok, true);
  if (built.ok) assert.equal(built.fields.answerq1, 'A');
});

test('选项字母不存在或答案格式不对时拒绝', () => {
  const page = parseDesktopSubmitPage(FORM_HTML);
  assert.ok(page);

  const badLetter = answers().map((answer, index) =>
    index === 0 ? { ...answer, answer: 'Z' } : answer,
  );
  const built = buildDesktopSubmitForm(page, badLetter);
  assert.equal(built.ok, false);
  if (!built.ok) assert.match(built.issues[0]?.message ?? '', /选项 Z 不存在/);

  const badTrueFalse = answers().map((answer, index) =>
    index === 2 ? { ...answer, answer: '不确定' } : answer,
  );
  const builtTf = buildDesktopSubmitForm(page, badTrueFalse);
  assert.equal(builtTf.ok, false);
});

test('题号互为前缀时不会清掉另一道题的答案', () => {
  const html = `<form id="submitForm" action="/mooc-ans/work/addStudentWorkNewWeb?token=t">
    <input type="hidden" name="courseId" value="7" />
    <div class="questionLi" typeName="简答题" id="question1" data="1">
      <input type="hidden" name="answertype1" value="4" />
      <textarea id="answer1" name="answer1">old</textarea>
    </div>
    <div class="questionLi" typeName="简答题" id="question10" data="10">
      <input type="hidden" name="answertype10" value="4" />
      <textarea id="answer10" name="answer10"></textarea>
    </div>
  </form>`;
  const page = parseDesktopSubmitPage(html);
  assert.ok(page);
  const built = buildDesktopSubmitForm(page, [
    { questionId: 'question1', index: 1, answer: 'one' },
    { questionId: 'question10', index: 2, answer: 'ten' },
  ]);
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.equal(built.fields.answer1, 'one');
  assert.equal(built.fields.answer10, 'ten');
});

test('有选项但无法推断题型时拒绝，不按多选猜', () => {
  const html = `<form id="submitForm" action="/mooc-ans/work/addStudentWorkNewWeb?token=t">
    <input type="hidden" name="courseId" value="7" />
    <div class="questionLi" typeName="未知题型" id="questionq1" data="q1">
      <input type="hidden" id="answerq1" name="answerq1" value="" />
      <div class="answerBg" aria-label="A first"><span data="A">A</span><div class="answer_p">first</div></div>
      <div class="answerBg" aria-label="B second"><span data="B">B</span><div class="answer_p">second</div></div>
    </div>
  </form>`;
  const page = parseDesktopSubmitPage(html);
  assert.ok(page);
  assert.equal(page.questions[0]?.type, null);
  const built = buildDesktopSubmitForm(page, [
    { questionId: 'questionq1', index: 1, answer: 'A' },
  ]);
  assert.equal(built.ok, false);
  if (!built.ok) assert.match(built.issues[0]?.message ?? '', /未识别题型/);
});

test('使用 answercheck 复选框的题目会拒绝整单提交', () => {
  const html = `<form id="submitForm" action="/mooc-ans/work/addStudentWorkNewWeb?token=t">
    <input type="hidden" name="courseId" value="7" />
    <div class="questionLi" typeName="多选题" id="questionq1" data="q1">
      <input type="hidden" name="answertypeq1" value="1" />
      <input type="checkbox" name="answercheckq1" value="A" checked />
      <input type="checkbox" name="answercheckq1" value="B" />
    </div>
  </form>`;
  const page = parseDesktopSubmitPage(html);
  assert.ok(page);
  assert.equal(page.questions[0]?.usesAnswerCheck, true);
  const built = buildDesktopSubmitForm(page, [
    { questionId: 'questionq1', index: 1, answer: 'A' },
  ]);
  assert.equal(built.ok, false);
  if (!built.ok) assert.match(built.issues[0]?.message ?? '', /answercheck/);
});

test('不支持的题型会拒绝整单提交', () => {
  const html = `<form id="submitForm" action="/mooc-ans/work/addStudentWorkNewWeb?token=t">
    <input type="hidden" name="courseId" value="7" />
    <div class="questionLi" typeName="连线题" id="questionq1" data="q1">
      <input type="hidden" name="answertypeq1" value="99" />
      <input type="hidden" name="answerq1" value="" />
    </div>
  </form>`;
  const page = parseDesktopSubmitPage(html);
  assert.ok(page);
  const built = buildDesktopSubmitForm(page, [
    { questionId: 'questionq1', index: 1, answer: 'A' },
  ]);
  assert.equal(built.ok, false);
  if (!built.ok) assert.match(built.issues[0]?.message ?? '', /暂不支持正式提交/);
});

test('没有 submitForm 或没有题目时返回 null', () => {
  assert.equal(parseDesktopSubmitPage('<html><body>没有表单</body></html>'), null);
  assert.equal(
    parseDesktopSubmitPage('<form id="submitForm" action="/x"></form>'),
    null,
  );
});
