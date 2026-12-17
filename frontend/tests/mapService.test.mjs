import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isKakaoMapsReady,
  loadKakaoMapSdk,
  resetKakaoMapSdkState,
} from '../src/services/mapService.js';

function createFakeDom() {
  const scripts = [];
  const doc = {
    head: {
      appendChild(el) {
        el.parentNode = doc.head;
        scripts.push(el);
        return el;
      },
      removeChild(el) {
        const idx = scripts.indexOf(el);
        if (idx >= 0) scripts.splice(idx, 1);
        el.parentNode = null;
      },
    },
    getElementById(id) {
      return scripts.find((s) => s.id === id) || null;
    },
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        id: '',
        async: false,
        src: '',
        onload: null,
        onerror: null,
        parentNode: null,
        remove() {
          doc.head.removeChild(el);
        },
      };
      return el;
    },
  };
  return { doc, scripts };
}

function attachValidMaps(win) {
  win.kakao = {
    maps: {
      load(cb) {
        win.kakao.maps.Map = function FakeMap() {};
        win.kakao.maps.LatLng = function FakeLatLng() {};
        cb();
      },
    },
  };
}

test('rejects cleanly when app key is missing or whitespace', async () => {
  const win = {};
  const { doc, scripts } = createFakeDom();
  await assert.rejects(
    loadKakaoMapSdk({ win, doc, appKey: '   ', timeoutMs: 50 }),
    /JavaScript 키가 없습니다/,
  );
  assert.equal(scripts.length, 0);
});

test('failed script load cleans up script tag and allows subsequent retry to succeed', async () => {
  const win = {};
  const { doc, scripts } = createFakeDom();
  const fakeKey = 'test-key-should-not-leak';

  const first = loadKakaoMapSdk({ win, doc, appKey: fakeKey, timeoutMs: 200 });
  assert.equal(scripts.length, 1);
  scripts[0].onerror();

  await assert.rejects(first, (err) => {
    assert.match(err.message, /불러오지 못했습니다/);
    assert.equal(err.message.includes(fakeKey), false);
    assert.equal(err.message.includes('dapi.kakao.com'), false);
    return true;
  });
  assert.equal(scripts.length, 0, 'failed script tag must be removed before retry');

  const retry = loadKakaoMapSdk({ win, doc, appKey: fakeKey, timeoutMs: 200 });
  assert.equal(scripts.length, 1);
  attachValidMaps(win);
  scripts[0].onload();

  const maps = await retry;
  assert.equal(typeof maps.Map, 'function');
  assert.equal(isKakaoMapsReady(win), true);
});

test('missing window.kakao.maps namespace on onload rejects cleanly and allows retry', async () => {
  const win = {};
  const { doc, scripts } = createFakeDom();

  const first = loadKakaoMapSdk({ win, doc, appKey: 'dummy-key', timeoutMs: 200 });
  assert.equal(scripts.length, 1);
  // Script loads 200 OK but never defines window.kakao.maps
  scripts[0].onload();

  await assert.rejects(first, /정상적으로 초기화되지 않았습니다/);
  assert.equal(scripts.length, 0);

  const retry = loadKakaoMapSdk({ win, doc, appKey: 'dummy-key', timeoutMs: 200 });
  assert.equal(scripts.length, 1);
  attachValidMaps(win);
  scripts[0].onload();

  const maps = await retry;
  assert.equal(typeof maps.LatLng, 'function');
});

test('stalled maps.load callback times out cleanly and recovers on retry', async () => {
  const win = {
    kakao: {
      maps: {
        load() {
          // Intentionally stalled: callback is never invoked
        },
      },
    },
  };
  const { doc, scripts } = createFakeDom();

  const first = loadKakaoMapSdk({ win, doc, appKey: 'dummy-key', timeoutMs: 40 });
  assert.equal(scripts.length, 1);
  scripts[0].onload();

  await assert.rejects(first, /응답 시간이 초과되었습니다/);
  assert.equal(scripts.length, 0);

  // Retry after replacing stalled namespace with working SDK
  delete win.kakao;
  const retry = loadKakaoMapSdk({ win, doc, appKey: 'dummy-key', timeoutMs: 200 });
  assert.equal(scripts.length, 1);
  attachValidMaps(win);
  scripts[0].onload();

  const maps = await retry;
  assert.equal(isKakaoMapsReady(win), true);
  assert.equal(maps, win.kakao.maps);
});

test('partial autoload=false namespace waits for maps.load before resolving', async () => {
  let loadCalled = false;
  const win = {
    kakao: {
      maps: {
        load(cb) {
          loadCalled = true;
          setTimeout(() => {
            win.kakao.maps.Map = function FakeMap() {};
            win.kakao.maps.LatLng = function FakeLatLng() {};
            cb();
          }, 15);
        },
      },
    },
  };
  const { doc, scripts } = createFakeDom();

  assert.equal(isKakaoMapsReady(win), false);
  const promise = loadKakaoMapSdk({ win, doc, appKey: 'dummy-key', timeoutMs: 200 });
  assert.equal(scripts.length, 1);
  scripts[0].onload();

  const maps = await promise;
  assert.equal(loadCalled, true);
  assert.equal(isKakaoMapsReady(win), true);
  assert.equal(maps, win.kakao.maps);
});

test('shared global cache clears after synchronous existing-script maps.load throw so retry works', async () => {
  resetKakaoMapSdkState();
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const fakeWin = {
    kakao: {
      maps: {
        load() {
          throw new Error('sync init failure');
        },
      },
    },
  };
  const { doc, scripts } = createFakeDom();
  const preExisting = doc.createElement('script');
  preExisting.id = 'kakao-map-sdk';
  doc.head.appendChild(preExisting);
  globalThis.window = fakeWin;
  globalThis.document = doc;

  try {
    await assert.rejects(
      loadKakaoMapSdk({ appKey: 'dummy-key', timeoutMs: 200 }),
      /초기화 중 오류가 발생했습니다/,
    );
    assert.equal(scripts.length, 0, 'stale script must be removed after synchronous throw');

    delete fakeWin.kakao;
    const retry = loadKakaoMapSdk({ appKey: 'dummy-key', timeoutMs: 200 });
    assert.equal(scripts.length, 1);
    attachValidMaps(fakeWin);
    scripts[0].onload();
    const maps = await retry;
    assert.equal(typeof maps.Map, 'function');
  } finally {
    resetKakaoMapSdkState();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('shared global cache clears after failure so default retry works', async () => {
  resetKakaoMapSdkState();
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const fakeWin = {};
  const { doc, scripts } = createFakeDom();
  globalThis.window = fakeWin;
  globalThis.document = doc;

  try {
    const first = loadKakaoMapSdk({ appKey: 'dummy-key', timeoutMs: 200 });
    assert.equal(scripts.length, 1);
    scripts[0].onerror();
    await assert.rejects(first, /불러오지 못했습니다/);

    const second = loadKakaoMapSdk({ appKey: 'dummy-key', timeoutMs: 200 });
    assert.equal(scripts.length, 1);
    attachValidMaps(fakeWin);
    scripts[0].onload();
    const maps = await second;
    assert.equal(typeof maps.Map, 'function');
  } finally {
    resetKakaoMapSdkState();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});
