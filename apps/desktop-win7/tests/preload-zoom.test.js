'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PRELOAD_PATH = path.join(__dirname, '..', 'src', 'preload.js');

function loadPreload(options) {
  const exposed = {};
  const setCalls = [];
  let zoomFactor = options.zoomFactor === undefined ? 1 : options.zoomFactor;
  const electron = {
    contextBridge: {
      exposeInMainWorld(name, value) {
        exposed[name] = value;
      },
    },
    ipcRenderer: {
      invoke() {
        return Promise.resolve();
      },
      on() {},
    },
    webFrame: {
      getZoomFactor() {
        return zoomFactor;
      },
      setZoomFactor(value) {
        zoomFactor = value;
        setCalls.push(value);
      },
    },
  };
  const context = {
    window: { location: options.location },
    process: { isMainFrame: options.isMainFrame },
    require(id) {
      if (id === 'electron') return electron;
      throw new Error(`unexpected require: ${id}`);
    },
    module: { exports: {} },
    exports: {},
  };
  vm.runInNewContext(fs.readFileSync(PRELOAD_PATH, 'utf8'), context, { filename: PRELOAD_PATH });
  return {
    exposed,
    setCalls,
    getZoomFactor: () => zoomFactor,
  };
}

test('T11/T13 exposes clamped dshDesktopZoom on https and http /app main frames only', () => {
  for (const protocol of ['https:', 'http:']) {
    for (const pathname of ['/app', '/app/workspace']) {
      const loaded = loadPreload({
        isMainFrame: true,
        location: { protocol, pathname },
        zoomFactor: 1.25,
      });
      const zoom = loaded.exposed.dshDesktopZoom;
      assert.equal(typeof zoom.getZoomFactor, 'function', `${protocol}${pathname} getZoomFactor`);
      assert.equal(typeof zoom.setZoomFactor, 'function', `${protocol}${pathname} setZoomFactor`);
      assert.equal(zoom.getZoomFactor(), 1.25);
      assert.equal(Object.prototype.hasOwnProperty.call(loaded.exposed, 'win7Client'), false);
      assert.equal(zoom.setZoomFactor(0.1), 0.8);
      assert.equal(zoom.setZoomFactor(5.0), 1.5);
      assert.equal(zoom.setZoomFactor(1.2), 1.2);
      assert.equal(zoom.setZoomFactor(NaN), 1);
      assert.equal(zoom.setZoomFactor(Infinity), 1);
      assert.equal(zoom.setZoomFactor(-Infinity), 1);
      assert.equal(zoom.setZoomFactor('1.2'), 1);
      assert.equal(zoom.setZoomFactor(undefined), 1);
      assert.deepEqual(loaded.setCalls, [0.8, 1.5, 1.2, 1, 1, 1, 1, 1]);
      assert.equal(loaded.getZoomFactor(), 1);
    }
  }
});

test('T13 file: login page keeps only win7Client and never exposes dshDesktopZoom', () => {
  const loaded = loadPreload({
    isMainFrame: true,
    location: { protocol: 'file:', pathname: '/app/renderer/login.html' },
  });
  assert.equal(typeof loaded.exposed.win7Client, 'object');
  assert.equal(Object.prototype.hasOwnProperty.call(loaded.exposed, 'dshDesktopZoom'), false);
});

test('T13 child frames never expose dshDesktopZoom even on trusted /app origins', () => {
  for (const protocol of ['https:', 'http:']) {
    const loaded = loadPreload({
      isMainFrame: false,
      location: { protocol, pathname: '/app/workspace' },
    });
    assert.equal(Object.prototype.hasOwnProperty.call(loaded.exposed, 'dshDesktopZoom'), false);
  }
});

test('T13 non-/app paths never expose dshDesktopZoom on main frames', () => {
  const locations = [
    { protocol: 'https:', pathname: '/' },
    { protocol: 'https:', pathname: '/login' },
    { protocol: 'https:', pathname: '/workspace' },
    { protocol: 'https:', pathname: '/apple' },
    { protocol: 'http:', pathname: '/apple' },
    { protocol: 'https:', pathname: '/app-evil' },
    { protocol: 'http:', pathname: '/app-evil/workspace' },
    { protocol: 'http:', pathname: '' },
    { protocol: 'https:', pathname: undefined },
  ];
  for (const location of locations) {
    const loaded = loadPreload({ isMainFrame: true, location });
    assert.equal(
      Object.prototype.hasOwnProperty.call(loaded.exposed, 'dshDesktopZoom'),
      false,
      `${location.protocol}${String(location.pathname)} must not expose zoom`,
    );
  }
});
