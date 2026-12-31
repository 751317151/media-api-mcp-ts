import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { receiptRoutes } from '../dist/tasks/routes.js';
import { TaskStore } from '../dist/tasks/store.js';
import { waitForMock } from './ui-support.mjs';

export async function checkActivity(
  {
    page,
    button,
    field,
    capture,
    openStudio,
    system,
    answerConfirm,
    confirmBox,
    readConfig,
    root,
    config,
    calls,
  },
  { davState, requestId, confirm, running },
) {
  await button('能力总览').click();
  await page
    .locator('tbody tr')
    .filter({ hasText: '图生图' })
    .filter({ hasText: 'image-photo-v3' })
    .waitFor();
  const overrides = await readConfig();
  overrides.budget = { daily_usd: 2, monthly_usd: 20 };
  const bridge = overrides.profiles.form_bridge;
  bridge.images.generate.poll.cancel = { method: 'POST', path: 'jobs/{id}/cancel' };
  bridge.images.generate.model_settings = [
    {
      model: 'alternative-a',
      cost_usd: 0,
      size: '768x512',
      sizes: ['512x512', '768x512'],
      tags: ['插画预设'],
    },
    { model: 'alternative-b', enabled: false },
  ];
  bridge.audio = {
    speech: {
      path: 'audio/speech',
      model: 'speaker',
      model_settings: [{ model: 'speaker', voices: ['alto', 'tenor'], voice: 'tenor' }],
    },
  };
  await writeFile(config, JSON.stringify(overrides));
  const store = new TaskStore(config);
  let workflowCode;
  let cancellableCode;
  try {
    for (let i = 0; i < 11; i++)
      store.record(root, { profile: `history-${i}`, action: 'image', count: 1, status: 'completed' }, 30);
    for (let i = 0; i < 11; i++) {
      const job = await store.begin(
        root,
        {
          value: 'local-only',
          output: join(root, overrides.output),
          action: 'image',
          profile: 'form_bridge',
          model: 'bridge-test',
          kind: i === 1 ? 'download' : 'poll',
          ...receiptRoutes(bridge, bridge.images.generate.poll),
          ...([1, 2, 10].includes(i) ? {} : { cancelEndpoint: undefined }),
          n: 1,
          covered: [],
          mapping: { url: '', base64: '' },
        },
        3600,
        i === 0 ? 'workflow-step' : undefined,
      );
      if (i === 0) {
        workflowCode = job.code;
        store.progress(job.code, 10, 42);
      } else if (i === 10) {
        cancellableCode = job.code;
      } else if (i === 2) {
        store.progress(job.code, 10, 65);
        job.entry.contentReady = true;
        await store.update(job);
      }
      store.release(job);
    }
  } finally {
    store.close();
  }
  const before = calls.length;
  await button('刷新工作区').click();
  await page.getByText('插画预设', { exact: true }).waitFor();
  await openStudio();
  await field('测试能力').selectOption('image');
  const pickModel = async (id) => field('接口与模型').selectOption(JSON.stringify(['form_bridge', id]));
  await pickModel('alternative-a');
  assert.equal(await field('输出尺寸').inputValue(), '768x512');
  await field('输出尺寸').selectOption('512x512');
  await pickModel('alternative-b');
  await field('提示词').fill('local check');
  await page.getByText('该模型已停用，请明确选择其他模型。').waitFor();
  assert.ok(await button('检查并测试').isDisabled());
  await pickModel('alternative-a');
  assert.equal(await field('输出尺寸').inputValue(), '768x512');
  await button('检查并测试').click();
  await confirm.getByText('每次提交估价 $0.00').waitFor();
  assert.match(await confirm.innerText(), /今日剩余 \$2.00/);
  assert.ok(await button('确认发送测试').isEnabled());
  await confirm.getByRole('button', { name: '取消' }).click();
  await pickModel('bridge-test');
  await button('检查并测试').click();
  await confirm.getByText('已启用金额上限，请先配置价格。').waitFor();
  assert.ok(await button('确认发送测试').isDisabled());
  await confirm.getByRole('button', { name: '取消' }).click();
  await field('测试能力').selectOption('speech');
  await pickModel('speaker');
  assert.equal(await field('音色').inputValue(), 'tenor');
  await field('音色').selectOption('alto');
  await capture('model-settings');
  await button('能力总览').click();
  let jobPhase = 'recoverable';
  let localChecks = 0;
  const workerStatus = async (route) => {
    localChecks++;
    assert.equal(route.request().postDataJSON().request_id, requestId);
    const pending = jobPhase === 'recoverable';
    await route.fulfill({
      json: {
        phase: jobPhase,
        next_action: pending ? 'check_receipts' : 'none',
        receipts: pending
          ? [
              {
                task_id: cancellableCode,
                status: 'pending',
                resume_with: 'media_get_task',
                expires: Date.now() + 3600000,
              },
            ]
          : [],
      },
    });
  };
  await page.route('**/api/submission', workerStatus);
  await button('任务与用量').click();
  await running.getByText('可恢复', { exact: true }).waitFor();
  await page.getByRole('heading', { name: '共享预算' }).waitFor();
  const receipts = page.getByRole('list', { name: '待恢复任务' });
  const taskRows = receipts.getByRole('listitem');
  const taskPage = page.locator('section').filter({ has: field('筛选任务') });
  const historyPage = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: '最近的提交' }) });
  const taskLoaded = () => page.locator('.task-list[aria-busy="false"]').waitFor();
  await receipts.waitFor();
  assert.equal(await taskRows.count(), 10);
  await taskPage.getByRole('button', { name: '下一页' }).click();
  await taskLoaded();
  assert.equal(await taskRows.count(), 1);
  assert.ok((await receipts.innerText()).includes(workflowCode));
  assert.match(await receipts.innerText(), /media_run_workflow/);
  await historyPage.getByText('history-10', { exact: true }).waitFor();
  await historyPage.getByRole('button', { name: '下一页' }).click();
  await historyPage.getByText('history-0', { exact: true }).waitFor();
  assert.equal(await taskRows.count(), 1);
  await historyPage.getByRole('button', { name: '上一页' }).click();
  await historyPage.getByText('history-10', { exact: true }).waitFor();
  await taskPage.getByRole('button', { name: '上一页' }).click();
  await taskLoaded();
  const holder = new TaskStore(config);
  try {
    await holder.claim(root, cancellableCode);
    await field('筛选任务').selectOption('in_use');
    await taskLoaded();
    assert.equal(await taskRows.count(), 1);
    assert.equal(await receipts.getByRole('button', { name: '取消任务' }).count(), 0);
  } finally {
    holder.close();
  }
  await field('筛选任务').selectOption('download');
  await taskLoaded();
  assert.equal(await taskRows.count(), 1);
  assert.match(await receipts.innerText(), /media_get_task/);
  assert.equal(await receipts.getByRole('button', { name: '取消任务' }).count(), 0);
  jobPhase = 'completed';
  await running.getByText('已保存', { exact: true }).waitFor({ timeout: 12000 });
  assert.ok(localChecks >= 2);
  assert.ok(!(await running.innerText()).includes(cancellableCode));
  assert.equal(await field('筛选任务').inputValue(), 'download');
  await field('筛选任务').selectOption('in_use');
  await page.getByText('没有符合筛选条件的任务。').waitFor();
  await field('筛选任务').selectOption('workflow');
  await taskLoaded();
  assert.equal(await taskRows.count(), 1);
  assert.match(await receipts.innerText(), /recover_only/);
  assert.match(await receipts.innerText(), /到期/);
  assert.equal(await receipts.getByRole('progressbar').getAttribute('value'), '42');
  await capture('workflow');
  await page.setViewportSize({ width: 320, height: 720 });
  await capture('workflow-mobile');
  await field('筛选任务').selectOption('pending');
  await taskLoaded();
  assert.equal(await taskRows.count(), 10);
  assert.match(await receipts.innerText(), /已生成，待取件/);
  assert.doesNotMatch(await receipts.innerText(), /65%/);
  assert.equal(await receipts.getByRole('button', { name: '取消任务' }).count(), 1);
  assert.equal(await taskRows.filter({ hasText: '待取件' }).getByRole('button').count(), 0);
  await field('筛选任务').selectOption('all');
  await taskLoaded();
  jobPhase = 'recoverable';
  await running.getByRole('button', { name: '查询本地状态' }).click();
  await running.getByText('可恢复', { exact: true }).waitFor();
  // 取消任务按钮：二次确认、返回以及请求体校验（接口由路由桩返回，不触发真实请求）。
  let cancelledTask;
  await page.route('**/api/cancel', async (route) => {
    cancelledTask = route.request().postDataJSON();
    jobPhase = 'cancelled';
    await route.fulfill({ json: { status: 'cancelled' } });
  });
  const firstTask = taskRows.first();
  await firstTask.getByRole('button', { name: '取消任务' }).click();
  await firstTask.getByRole('button', { name: '确认取消' }).waitFor();
  await firstTask.getByRole('button', { name: '返回' }).click();
  await firstTask.getByRole('button', { name: '取消任务' }).waitFor();
  await firstTask.getByRole('button', { name: '取消任务' }).click();
  await firstTask.getByRole('button', { name: '确认取消' }).click();
  await page.getByText('已发送取消请求，请核对任务状态和服务商账单。').waitFor();
  assert.equal(cancelledTask.task_id, cancellableCode);
  await running.getByText('已取消', { exact: true }).waitFor({ timeout: 2500 });
  assert.ok(!(await running.innerText()).includes(cancellableCode));
  await page.unroute('**/api/submission', workerStatus);
  await page.unroute('**/api/cancel');
  await page.setViewportSize({ width: 1290, height: 900 });
  await capture('budget');
  await page.setViewportSize({ width: 375, height: 812 });
  await capture('budget-mobile');
  await page.setViewportSize({ width: 1290, height: 900 });

  await system('通用设置');
  assert.equal(await field('每日上限（美元）').inputValue(), '2');
  assert.equal(await field('提交历史保留天数').inputValue(), '31');
  await field('提交历史保留天数').fill('0');
  await button('保存设置').click();
  await confirmBox().waitFor();
  assert.match(await confirmBox().innerText(), /立即清除该配置下所有项目/);
  await answerConfirm('保存并确认清理', false);
  assert.deepEqual(await readConfig(), overrides);
  await field('提交历史保留天数').fill('7');
  await field('单次上限（美元）').fill('0.075');
  await field('单次最多生成图片').fill('2');
  await capture('settings');
  await page.setViewportSize({ width: 375, height: 812 });
  await capture('settings-mobile');
  await page.setViewportSize({ width: 1290, height: 900 });
  await button('保存设置').click();
  await confirmBox().waitFor();
  assert.match(await confirmBox().innerText(), /从 31 天改为 7 天/);
  await answerConfirm('保存并确认清理');
  await page.getByText('系统设置已保存。', { exact: true }).waitFor();
  overrides.history_days = 7;
  overrides.budget.per_request_usd = 0.075;
  overrides.budget.max_count = 2;
  await button('接口配置').click();
  await button('编辑 form_bridge').click();
  await button('复制接口').click();
  assert.equal(await field('接口名称').inputValue(), 'form_bridge_2');
  assert.equal(await field('API Key').inputValue(), '');
  assert.deepEqual(await readConfig(), overrides);
  await system('高级 JSON');
  await button('接口配置').click();
  assert.equal(await field('接口名称').inputValue(), 'form_bridge_2');
  await button('编辑 form_bridge').click();
  await answerConfirm('放弃修改');
  await system('高级 JSON');
  const missing = {
    version: 2,
    default: 'mengma',
    profiles: {
      mengma: {
        base_url: 'https://mengmaai.pro/v1',
        auth: { type: 'none' },
        images: { generate: { path: 'custom' } },
      },
    },
  };
  await field('完整配置 JSON').fill(JSON.stringify(missing));
  await field('服务商预设').selectOption('mengma');
  await button('预览预设更新').click();
  await answerConfirm('填入草稿');
  const updatedDraft = JSON.parse(await field('完整配置 JSON').inputValue());
  assert.equal(updatedDraft.profiles.mengma.images.from_image.transport, 'multipart');
  assert.equal(updatedDraft.profiles.mengma.images.generate.path, 'custom');
  assert.deepEqual(updatedDraft.profiles.mengma.auth, { type: 'none' });
  assert.deepEqual(await readConfig(), overrides);
  // 上传期间切换到任务页。上传响应的默认第一页不能覆盖用户刚选中的筛选条件。
  const uploadStarted = Promise.withResolvers();
  const uploadDone = Promise.withResolvers();
  davState.beforePut = async () => {
    uploadStarted.resolve();
    await uploadDone.promise;
  };
  try {
    await button('WebDAV 同步').click();
    await button('上传到 WebDAV').click();
    await answerConfirm('上传');
    await waitForMock(uploadStarted, 'background WebDAV upload');
    await button('任务与用量').click();
    await field('筛选任务').selectOption('download');
    await taskLoaded();
  } finally {
    uploadDone.resolve();
    delete davState.beforePut;
  }
  await page.locator('.webdav-panel').getByText('已上传配置到 WebDAV。').waitFor({ state: 'attached' });
  await receipts.waitFor({ timeout: 2500 });
  assert.equal(await taskRows.count(), 1);
  assert.equal(await field('筛选任务').inputValue(), 'download');
  // 其他进程更改预算后，从轻量轮询发现修订号变化，刷新余额和上限，但保留 JSON 草稿。
  const externalBudget = { ...overrides, budget: { ...overrides.budget, daily_usd: 9.5 } };
  await writeFile(config, JSON.stringify(externalBudget));
  await page.locator('.summary-strip strong').filter({ hasText: '/ $9.50' }).waitFor({ timeout: 12000 });
  assert.equal(await field('筛选任务').inputValue(), 'download');
  await system('高级 JSON');
  await page.getByText('磁盘配置已变化，草稿已保留。', { exact: false }).waitFor();
  assert.deepEqual(JSON.parse(await field('完整配置 JSON').inputValue()), updatedDraft);
  assert.ok(await button('校验并保存').isDisabled());
  assert.equal(calls.length, before);
}
