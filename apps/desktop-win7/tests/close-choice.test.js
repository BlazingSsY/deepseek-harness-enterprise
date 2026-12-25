'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWindowCloseController } = require('../src/close-choice');

const APP_TITLE = '机载Harness办公助手';
const TRAY_DETAIL = '最小化到系统托盘后工作区会话将继续保持，可点击右下角托盘图标恢复窗口；退出应用将安全登出并关闭客户端。';
const TASKBAR_DETAIL = '最小化到任务栏后工作区会话将继续保持，可从任务栏恢复窗口；退出应用将安全登出并关闭客户端。';

function tick() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

function makeEvent() {
  return {
    prevented: false,
    preventDefault() {
      this.prevented = true;
    },
  };
}

function createDialogQueue() {
  const requests = [];
  return {
    requests,
    showMessageBox(options) {
      return new Promise((resolve, reject) => {
        requests.push({ options, resolve, reject });
      });
    },
  };
}

function makeDeps(overrides) {
  const calls = { hide: 0, minimize: 0, quit: 0, focus: 0, errors: [] };
  const state = {
    quitting: false,
    sessionEnding: false,
    installerQuitting: false,
    destroyed: false,
    tray: true,
  };
  const queue = createDialogQueue();
  const deps = Object.assign({
    isQuitting: () => state.quitting,
    isSessionEnding: () => state.sessionEnding,
    isInstallerQuitting: () => state.installerQuitting,
    isWindowDestroyed: () => state.destroyed,
    hasTray: () => state.tray,
    showMessageBox: (options) => queue.showMessageBox(options),
    focusWindow: () => { calls.focus += 1; },
    hideWindow: () => { calls.hide += 1; },
    minimizeWindow: () => { calls.minimize += 1; },
    quitApp: () => { calls.quit += 1; },
    reportError: (err) => { calls.errors.push(err); },
  }, overrides || {});
  return { deps, calls, state, queue };
}

test('T6 tray available shows exact close choice copy and hides or quits', async () => {
  const harness = makeDeps();
  const controller = createWindowCloseController(harness.deps);
  const firstEvent = makeEvent();

  controller.handleClose(firstEvent);
  assert.equal(firstEvent.prevented, true);
  assert.equal(controller.isPending(), true);
  await tick();
  assert.equal(harness.queue.requests.length, 1);
  assert.deepEqual(harness.queue.requests[0].options, {
    type: 'question',
    title: APP_TITLE,
    message: '关闭 机载Harness办公助手？',
    detail: TRAY_DETAIL,
    buttons: ['最小化到托盘', '退出应用', '取消'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });

  harness.queue.requests[0].resolve({ response: 0, checkboxChecked: false });
  await tick();
  assert.equal(harness.calls.hide, 1);
  assert.equal(harness.calls.minimize, 0);
  assert.equal(harness.calls.quit, 0);
  assert.equal(controller.isPending(), false);

  const secondEvent = makeEvent();
  controller.handleClose(secondEvent);
  assert.equal(secondEvent.prevented, true);
  await tick();
  assert.equal(harness.queue.requests.length, 2);
  harness.queue.requests[1].resolve({ response: 1, checkboxChecked: false });
  await tick();
  assert.equal(harness.calls.quit, 1);
  assert.equal(harness.calls.hide, 1);
  assert.equal(harness.calls.minimize, 0);
});

test('T7 without tray falls back to taskbar minimize and cancel keeps the window open', async () => {
  const harness = makeDeps({ hasTray: () => false });
  const controller = createWindowCloseController(harness.deps);
  const event = makeEvent();

  controller.handleClose(event);
  assert.equal(event.prevented, true);
  await tick();
  assert.deepEqual(harness.queue.requests[0].options, {
    type: 'question',
    title: APP_TITLE,
    message: '关闭 机载Harness办公助手？',
    detail: TASKBAR_DETAIL,
    buttons: ['最小化', '退出应用', '取消'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });
  harness.queue.requests[0].resolve({ response: 0, checkboxChecked: false });
  await tick();
  assert.equal(harness.calls.minimize, 1);
  assert.equal(harness.calls.hide, 0);
  assert.equal(harness.calls.quit, 0);

  const cancelEvent = makeEvent();
  controller.handleClose(cancelEvent);
  assert.equal(cancelEvent.prevented, true);
  await tick();
  assert.equal(harness.queue.requests.length, 2);
  harness.queue.requests[1].resolve({ response: 2, checkboxChecked: false });
  await tick();
  assert.equal(harness.calls.minimize, 1);
  assert.equal(harness.calls.hide, 0);
  assert.equal(harness.calls.quit, 0);
  assert.equal(controller.isPending(), false);

  const retryEvent = makeEvent();
  controller.handleClose(retryEvent);
  await tick();
  assert.equal(harness.queue.requests.length, 3);
  harness.queue.requests[2].resolve({ response: 1, checkboxChecked: false });
  await tick();
  assert.equal(harness.calls.quit, 1);
});

test('T7 tray-triggered quit and destroyed window rebuild use independent controllers', async () => {
  const trayQuit = makeDeps();
  const trayQuitController = createWindowCloseController(trayQuit.deps);
  trayQuit.state.quitting = true;
  const trayQuitEvent = makeEvent();
  trayQuitController.handleClose(trayQuitEvent);
  assert.equal(trayQuitEvent.prevented, false);
  assert.equal(trayQuit.queue.requests.length, 0);
  assert.equal(trayQuit.calls.focus, 0);

  const first = makeDeps();
  const firstController = createWindowCloseController(first.deps);
  const firstEvent = makeEvent();
  firstController.handleClose(firstEvent);
  await tick();
  assert.equal(first.queue.requests.length, 1);
  first.state.destroyed = true;
  firstController.dispose();
  first.queue.requests[0].resolve({ response: 0, checkboxChecked: false });
  await tick();
  assert.equal(first.calls.hide, 0);
  assert.equal(first.calls.minimize, 0);
  assert.equal(first.calls.quit, 0);

  const rebuilt = makeDeps();
  const rebuiltController = createWindowCloseController(rebuilt.deps);
  const rebuiltEvent = makeEvent();
  rebuiltController.handleClose(rebuiltEvent);
  assert.equal(rebuiltEvent.prevented, true);
  await tick();
  assert.equal(rebuilt.queue.requests.length, 1);
  rebuilt.queue.requests[0].resolve({ response: 0, checkboxChecked: false });
  await tick();
  assert.equal(rebuilt.calls.hide, 1);
});

test('T8 synchronous dialog throw and async rejection report errors and permit retry', async () => {
  const syncError = new Error('sync dialog failure');
  const sync = makeDeps({
    showMessageBox: () => { throw syncError; },
  });
  const syncController = createWindowCloseController(sync.deps);
  const syncEvent = makeEvent();
  assert.doesNotThrow(() => { syncController.handleClose(syncEvent); });
  assert.equal(syncEvent.prevented, true);
  await tick();
  assert.deepEqual(sync.calls.errors, [syncError]);
  assert.equal(syncController.isPending(), false);

  const asyncError = new Error('async dialog failure');
  let attempts = 0;
  const failingQueue = createDialogQueue();
  const asyncHarness = makeDeps({
    showMessageBox: (options) => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(asyncError);
      return failingQueue.showMessageBox(options);
    },
  });
  const asyncController = createWindowCloseController(asyncHarness.deps);
  const asyncEvent = makeEvent();
  asyncController.handleClose(asyncEvent);
  await tick();
  assert.deepEqual(asyncHarness.calls.errors, [asyncError]);
  assert.equal(asyncController.isPending(), false);

  const retryEvent = makeEvent();
  asyncController.handleClose(retryEvent);
  await tick();
  assert.equal(attempts, 2);
  assert.equal(failingQueue.requests.length, 1);
  failingQueue.requests[0].resolve({ response: 0, checkboxChecked: false });
  await tick();
  assert.equal(asyncHarness.calls.hide, 1);

  const noReporter = makeDeps({
    showMessageBox: () => Promise.reject(new Error('silent failure')),
    reportError: undefined,
  });
  const noReporterController = createWindowCloseController(noReporter.deps);
  const noReporterEvent = makeEvent();
  noReporterController.handleClose(noReporterEvent);
  await tick();
  assert.equal(noReporterController.isPending(), false);
  assert.equal(noReporter.calls.errors.length, 0);
});

test('T9 repeated close while dialog is pending focuses instead of stacking and recovers', async () => {
  const harness = makeDeps();
  const controller = createWindowCloseController(harness.deps);
  const firstEvent = makeEvent();
  controller.handleClose(firstEvent);
  await tick();
  assert.equal(harness.queue.requests.length, 1);

  const secondEvent = makeEvent();
  controller.handleClose(secondEvent);
  assert.equal(secondEvent.prevented, true);
  assert.equal(harness.calls.focus, 1);
  assert.equal(harness.queue.requests.length, 1);
  assert.equal(controller.isPending(), true);

  harness.queue.requests[0].resolve({ response: 1, checkboxChecked: false });
  await tick();
  assert.equal(harness.calls.quit, 1);
  assert.equal(controller.isPending(), false);

  const thirdEvent = makeEvent();
  controller.handleClose(thirdEvent);
  await tick();
  assert.equal(harness.queue.requests.length, 2);
  harness.queue.requests[1].resolve({ response: 2, checkboxChecked: false });
  await tick();
  assert.equal(harness.calls.quit, 1);
});

test('T10 bypass conditions return before preventDefault and never show the dialog', () => {
  const conditions = [
    ['isQuitting', (harness) => { harness.state.quitting = true; }],
    ['isSessionEnding', (harness) => { harness.state.sessionEnding = true; }],
    ['isInstallerQuitting', (harness) => { harness.state.installerQuitting = true; }],
    ['isWindowDestroyed', (harness) => { harness.state.destroyed = true; }],
    ['disposed', (_harness, controller) => { controller.dispose(); }],
  ];
  for (const [name, apply] of conditions) {
    const harness = makeDeps();
    const controller = createWindowCloseController(harness.deps);
    apply(harness, controller);
    const event = makeEvent();
    controller.handleClose(event);
    assert.equal(event.prevented, false, `${name} must pass close through`);
    assert.equal(harness.queue.requests.length, 0, `${name} must not show dialog`);
    assert.equal(harness.calls.focus, 0, `${name} must not focus`);
  }
});

test('T10 late dialog responses are ignored after external quit, session end, destruction, or disposal', async () => {
  const scenarios = [
    ['isQuitting', { type: 'quitting' }, 0],
    ['isSessionEnding', { type: 'sessionEnding' }, 1],
    ['isInstallerQuitting', { type: 'installerQuitting' }, 1],
    ['isWindowDestroyed', { type: 'destroyed' }, 0],
    ['dispose', { type: 'dispose' }, 1],
  ];
  for (const [name, change, response] of scenarios) {
    const harness = makeDeps();
    const controller = createWindowCloseController(harness.deps);
    const event = makeEvent();
    controller.handleClose(event);
    await tick();
    assert.equal(harness.queue.requests.length, 1, `${name} starts pending dialog`);
    if (change.type === 'quitting') harness.state.quitting = true;
    if (change.type === 'sessionEnding') harness.state.sessionEnding = true;
    if (change.type === 'installerQuitting') harness.state.installerQuitting = true;
    if (change.type === 'destroyed') harness.state.destroyed = true;
    if (change.type === 'dispose') controller.dispose();
    harness.queue.requests[0].resolve({ response, checkboxChecked: false });
    await tick();
    assert.equal(harness.calls.hide, 0, `${name} ignores hide`);
    assert.equal(harness.calls.minimize, 0, `${name} ignores minimize`);
    assert.equal(harness.calls.quit, 0, `${name} ignores quit`);
    assert.equal(controller.isPending(), false, `${name} resets pending`);

    const nextEvent = makeEvent();
    controller.handleClose(nextEvent);
    assert.equal(nextEvent.prevented, false, `${name} passes through afterwards`);
  }
});

test('T10 disposed controller ignores a late dialog error without reporting it', async () => {
  const harness = makeDeps();
  const controller = createWindowCloseController(harness.deps);
  const event = makeEvent();
  controller.handleClose(event);
  await tick();
  controller.dispose();
  const lateError = new Error('late failure');
  harness.queue.requests[0].reject(lateError);
  await tick();
  assert.equal(harness.calls.errors.length, 0);
  assert.equal(controller.isPending(), false);
});

test('I5 minimized window restores and focuses before showing close choice dialog', async () => {
  const order = [];
  const minimized = makeDeps({
    isWindowMinimized: () => true,
    focusWindow: () => { order.push('focus'); },
    showMessageBox: (options) => {
      order.push('showMessageBox');
      return minimized.queue.showMessageBox(options);
    },
  });
  const minimizedController = createWindowCloseController(minimized.deps);
  const minimizedEvent = makeEvent();
  minimizedController.handleClose(minimizedEvent);
  assert.equal(minimizedEvent.prevented, true);
  await tick();
  assert.deepEqual(order, ['focus', 'showMessageBox']);
  minimized.queue.requests[0].resolve({ response: 2, checkboxChecked: false });
  await tick();
  assert.equal(minimizedController.isPending(), false);

  const normalOrder = [];
  const normal = makeDeps({
    isWindowMinimized: () => false,
    focusWindow: () => { normalOrder.push('focus'); },
    showMessageBox: (options) => {
      normalOrder.push('showMessageBox');
      return normal.queue.showMessageBox(options);
    },
  });
  const normalController = createWindowCloseController(normal.deps);
  const normalEvent = makeEvent();
  normalController.handleClose(normalEvent);
  await tick();
  assert.deepEqual(normalOrder, ['showMessageBox']);
  normal.queue.requests[0].resolve({ response: 2, checkboxChecked: false });
  await tick();
  assert.equal(normalController.isPending(), false);
});
