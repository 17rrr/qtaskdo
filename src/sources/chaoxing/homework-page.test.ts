import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDraftSaveForm,
  doHomeworkUrl,
  draftSaveUrl,
  extractDoHomeworkUrls,
  parseHomeworkSession,
  parsePhoneQuestion,
  previewPhoneQuestion,
} from './homework-page.ts';

const SESSION_INPUTS = `
  <input id="courseId" value="7" />
  <input id="classId" value="8" />
  <input id="workRelationId" value="42" />
  <input id="workRelationAnswerId" value="99" />
  <input id="enc" value="enc-1" />
  <input id="cpi" value="cpi-1" />`;

const SINGLE_PAGE = `<!doctype html><html><body>
  ${SESSION_INPUTS}
  <input id="questionId" value="q1" />
  <input id="index" value="0" />
  <input name="typeq1" value="0" />
  <div class="titType">【单选题】1 + 1 = ?</div>
  <div class="workWrap">1 + 1 = ?</div>
  <form id="submitTest">
    <input type="radio" name="answerq1" value="A" />
    <input type="radio" name="answerq1" value="B" />
    <input type="hidden" name="questionId" value="q1" />
  </form>
</body></html>`;

test('解析手机端 session 与单选题', () => {
  const session = parseHomeworkSession(SINGLE_PAGE);
  assert.equal(session.courseId, '7');
  assert.equal(session.workRelationAnswerId, '99');
  assert.equal(session.enc, 'enc-1');
  assert.equal(session.cpi, 'cpi-1');

  const question = parsePhoneQuestion(SINGLE_PAGE);
  assert.equal(question.questionId, 'q1');
  assert.equal(question.index, 0);
  assert.equal(question.type, 0);
  assert.match(question.title, /单选题/);
  assert.deepEqual(
    question.choiceOptions.map((option) => option.value),
    ['A', 'B'],
  );
  assert.equal(question.supportsSave, true);
});

test('构造草稿表单时强制 tempSave=true，并写入单选值', () => {
  const form = buildDraftSaveForm(SINGLE_PAGE, { choice: 'B' });
  assert.equal(form.tempSave, 'true');
  assert.equal(form.answerq1, 'B');
  assert.equal(form.questionId, 'q1');
  assert.equal(form.courseId, '7');
  assert.equal(form.enc, 'enc-1');
});

test('页面里的 tempSave=false 会被覆盖，缺少提交表单时拒绝保存', () => {
  const hostile = `<html><body>
    ${SESSION_INPUTS}
    <input id="questionId" value="q1" />
    <form id="submitTest">
      <input type="hidden" name="tempSave" value="false" />
      <input type="radio" name="answerq1" value="B" />
    </form>
  </body></html>`;
  const form = buildDraftSaveForm(hostile, { choice: 'B' });
  assert.equal(form.tempSave, 'true');
  assert.equal(form.answerq1, 'B');

  assert.throws(
    () => buildDraftSaveForm('<html><input name="foo" value="bar"></html>', { choice: 'B' }),
    /submitTest/,
  );
});

test('识别手机端 span.choose 选项结构并写回隐藏 answer 字段', () => {
  const html = `<!doctype html><html><body>
    ${SESSION_INPUTS}
    <h2 class="titType">1. 单选题</h2>
    <div class="ans-cc timuStyle fontLabel workWrap">操作系统作业管理的主要功能是（ ）。</div>
    <div class="Answer workTextWrap"><span data="answerq1" class="choose check" aria-label="选项A.作业调度与控制" orichoice="A">A</span><div class="centerSpan workWrap">作业调度与控制</div></div>
    <div class="Answer workTextWrap"><span data="answerq1" class="choose check" aria-label="选项B.作业提交" orichoice="B">B</span><div class="centerSpan workWrap">作业提交</div></div>
    <div class="Answer workTextWrap"><span data="answerq1" class="choose check" aria-label="选项C.作业准备" orichoice="C">C</span><div class="centerSpan workWrap">作业准备</div></div>
    <div class="Answer workTextWrap"><span data="answerq1" class="choose check" aria-label="选项D.编制程序" orichoice="D">D</span><div class="centerSpan workWrap">编制程序</div></div>
    <input type="hidden" name="answerq1" id="answerq1" value="" class="answerInput"/>
    <input type="hidden" name="typeq1" value="0"/>
    <input type="hidden" name="questionId" id="questionId" value="q1"/>
    <input type="hidden" name="index" id="index" value="0"/>
    <form id="submitTest"><input type="hidden" name="questionId" value="q1"/></form>
  </body></html>`;

  const question = parsePhoneQuestion(html);
  assert.equal(question.type, 0);
  assert.deepEqual(
    question.choiceOptions.map((option) => option.value),
    ['A', 'B', 'C', 'D'],
  );

  const form = buildDraftSaveForm(html, { choice: 'B' });
  assert.equal(form.answerq1, 'B');
  assert.equal(form.tempSave, 'true');
});

test('填空题把每个空映射到 answer{qid}{slot}', () => {
  const html = `<!doctype html><html><body>
    ${SESSION_INPUTS}
    <input id="questionId" value="q2" />
    <input id="index" value="1" />
    <input name="typeq2" value="2" />
    <input id="blankNumq2" value="1,2" />
    <div class="titType">【填空题】两个空</div>
    <form id="submitTest"><input name="questionId" value="q2" /></form>
  </body></html>`;

  const question = parsePhoneQuestion(html);
  assert.deepEqual(
    question.blanks.map((blank) => blank.name),
    ['answerq21', 'answerq22'],
  );
  const form = buildDraftSaveForm(html, { blanks: ['甲', '乙'] });
  assert.equal(form.tempSave, 'true');
  assert.equal(form.answerq21, '甲');
  assert.equal(form.answerq22, '乙');
});

test('预览区分候选值和已存的选项，并用本页的可见字母展示答案', () => {
  const page = `<input id="questionId" value="q1"><input name="typeq1" value="1">
    <div class="workWrap">请选择两个城市。</div>
    <span class="choose check" data="answersq1" orichoice="10" aria-label="选项A.上海">A</span>
    <span class="choose check" data="answersq1" orichoice="20">B</span><div class="centerSpan workWrap">北京</div>
    <input type="checkbox" name="answersq1" value="10" aria-checked="false">
    <input type="hidden" name="answersq1" value="10,20">`;
  const preview = previewPhoneQuestion(parsePhoneQuestion(page));
  assert.equal(preview.stem, '请选择两个城市。');
  assert.deepEqual(preview.options, [{ label: 'A', text: '上海' }, { label: 'B', text: '北京' }]);
  assert.deepEqual(preview.answers, ['A,B']);
  assert.deepEqual(previewPhoneQuestion(parsePhoneQuestion(page.replace('value="10,20"', 'value=""'))).answers, []);
  assert.deepEqual(previewPhoneQuestion(parsePhoneQuestion(SINGLE_PAGE)).answers, []);
});

test('预览保留每个填空的位置，并将判断题的平台值显示为对错', () => {
  const fields = `<input id="questionId" value="q2"><input name="typeq2" value="2">
    <input id="blankNumq2" value="1,2,3"><textarea name="answerq21">甲 &amp; 乙</textarea>
    <textarea name="answerq23">丙</textarea>`;
  assert.deepEqual(previewPhoneQuestion(parsePhoneQuestion(fields)).answers, ['甲 & 乙', '', '丙']);
  const judgment = `<input id="questionId" value="q3"><input name="typeq3" value="3">
    <input type="radio" name="answerq3" value="true"><input type="radio" name="answerq3" value="false" checked>`;
  assert.deepEqual(previewPhoneQuestion(parsePhoneQuestion(judgment)).answers, ['错']);
});

test('文本草稿保留字面尖括号与富文本段落', () => {
  const preview = (text: string) => previewPhoneQuestion(parsePhoneQuestion(
    `<input id="questionId" value="q4"><textarea name="answerq4">${text}</textarea>`,
  )).answers;
  assert.deepEqual(preview('List&lt;T&gt;'), ['List<T>']);
  assert.deepEqual(preview('&lt;p&gt;第一段&lt;/p&gt;&lt;p&gt;第二段&lt;/p&gt;'), ['第一段\n第二段']);
});

test('doHomeWork / draft save 地址带正确参数，且草稿地址只含 tempSave=true', () => {
  const session = parseHomeworkSession(SINGLE_PAGE);
  const homework = new URL(doHomeworkUrl(session, 0));
  assert.equal(homework.pathname, '/mooc-ans/work/phone/doHomeWork');
  assert.equal(homework.searchParams.get('workId'), '42');
  assert.equal(homework.searchParams.get('workAnswerId'), '99');
  assert.equal(homework.searchParams.get('index'), '0');

  const save = draftSaveUrl('https://mooc1-api.chaoxing.com');
  assert.match(save, /\?tempSave=true$/);
  assert.doesNotMatch(save, /tempSave=false/);
});

test('从任务页提取 doHomeWork 链接', () => {
  const html = `<a href="https://mooc1-api.chaoxing.com/mooc-ans/work/phone/doHomeWork?workId=42&index=0">开始</a>`;
  assert.deepEqual(extractDoHomeworkUrls(html), [
    'https://mooc1-api.chaoxing.com/mooc-ans/work/phone/doHomeWork?workId=42&index=0',
  ]);
});

test('配置基址的主机被信任，外部主机与 https→http 降级被拒绝', () => {
  const mirror = `<a href="http://127.0.0.1:9000/mooc-ans/work/phone/doHomeWork?workId=42">镜像</a>`;
  assert.deepEqual(extractDoHomeworkUrls(mirror, 'http://127.0.0.1:9000'), [
    'http://127.0.0.1:9000/mooc-ans/work/phone/doHomeWork?workId=42',
  ]);

  const external = `<a href="http://evil.example/mooc-ans/work/phone/doHomeWork?workId=42">外部</a>`;
  assert.deepEqual(extractDoHomeworkUrls(external, 'http://127.0.0.1:9000'), []);

  const otherPort = `<a href="http://127.0.0.1:9001/mooc-ans/work/phone/doHomeWork?workId=42">别的端口</a>`;
  assert.deepEqual(extractDoHomeworkUrls(otherPort, 'http://127.0.0.1:9000'), []);

  const downgraded = `<a href="http://mooc1.chaoxing.com/mooc-ans/work/phone/doHomeWork?workId=42">明文</a>`;
  assert.deepEqual(extractDoHomeworkUrls(downgraded, 'https://mooc1.chaoxing.com'), []);
});
