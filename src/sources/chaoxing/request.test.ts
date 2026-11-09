import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChaoxingRequestGate } from './request.ts';

test('共享 gate 串行执行学习通请求', async () => {
  const gate = createChaoxingRequestGate();
  let active = 0;
  let maxActive = 0;

  await Promise.all(
    [0, 1, 2].map((index) =>
      gate.run(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return index;
      }),
    ),
  );

  assert.equal(maxActive, 1);
});

test('gate 中一个任务失败不会阻断后续任务', async () => {
  const gate = createChaoxingRequestGate();
  await assert.rejects(
    () =>
      gate.run(async () => {
        throw new Error('boom');
      }),
    /boom/,
  );
  assert.equal(await gate.run(async () => 42), 42);
});
