const SDK_ID = "kakao-map-sdk";
export const DEFAULT_SDK_TIMEOUT_MS = 8000;
let sdkPromise = null;

export const DKU_CAMPUS_BOUNDS = {
  north: 37.3265,
  south: 37.316,
  west: 127.1225,
  east: 127.133,
};

export function hasKakaoMapKey() {
  return Boolean(import.meta.env?.VITE_KAKAO_MAP_KEY?.trim());
}

export function isKakaoMapsReady(win = typeof window !== "undefined" ? window : undefined) {
  return (
    typeof win?.kakao?.maps?.Map === "function" &&
    typeof win?.kakao?.maps?.LatLng === "function"
  );
}

export function resetKakaoMapSdkState() {
  sdkPromise = null;
}

function removeScriptElement(scriptEl) {
  if (!scriptEl) return;
  if (typeof scriptEl.remove === "function") {
    scriptEl.remove();
  } else if (scriptEl.parentNode && typeof scriptEl.parentNode.removeChild === "function") {
    scriptEl.parentNode.removeChild(scriptEl);
  }
}

export function loadKakaoMapSdk(options = {}) {
  const win = options.win ?? (typeof window !== "undefined" ? window : undefined);
  const doc = options.doc ?? (typeof document !== "undefined" ? document : undefined);
  const timeoutMs = options.timeoutMs ?? DEFAULT_SDK_TIMEOUT_MS;
  const useSharedCache = !options.win && !options.doc;

  if (isKakaoMapsReady(win)) return Promise.resolve(win.kakao.maps);
  if (useSharedCache && sdkPromise) return sdkPromise;

  const rawKey = options.appKey ?? import.meta.env?.VITE_KAKAO_MAP_KEY;
  const appKey = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!appKey) {
    return Promise.reject(new Error("카카오맵 JavaScript 키가 없습니다."));
  }
  if (!win || !doc?.head) {
    return Promise.reject(new Error("브라우저 환경에서만 카카오맵 SDK를 불러올 수 있습니다."));
  }

  const pending = new Promise((resolve, reject) => {
    let settled = false;
    let activeScript = null;
    let timerId = null;

    const cleanupTimer = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    };

    const fail = (message, scriptToRemove = activeScript) => {
      if (settled) return;
      settled = true;
      cleanupTimer();
      removeScriptElement(scriptToRemove);
      reject(new Error(message));
    };

    const succeed = (maps) => {
      if (settled) return;
      settled = true;
      cleanupTimer();
      resolve(maps);
    };

    const initMapsNamespace = (scriptEl) => {
      if (settled) return;
      if (isKakaoMapsReady(win)) {
        succeed(win.kakao.maps);
        return;
      }
      const mapsLoad = win?.kakao?.maps?.load;
      if (typeof mapsLoad !== "function") {
        fail("카카오맵 SDK가 정상적으로 초기화되지 않았습니다.", scriptEl);
        return;
      }
      try {
        mapsLoad(() => {
          if (settled) return;
          if (!isKakaoMapsReady(win)) {
            fail("카카오맵 지도 모듈을 불러오지 못했습니다.", scriptEl);
            return;
          }
          succeed(win.kakao.maps);
        });
      } catch {
        fail("카카오맵 SDK 초기화 중 오류가 발생했습니다.", scriptEl);
      }
    };

    timerId = setTimeout(() => {
      fail("카카오맵 SDK 응답 시간이 초과되었습니다.", activeScript);
    }, timeoutMs);

    const existing = doc.getElementById?.(SDK_ID);
    if (existing) {
      if (typeof win?.kakao?.maps?.load === "function") {
        activeScript = existing;
        initMapsNamespace(existing);
        return;
      }
      removeScriptElement(existing);
    }

    const script = doc.createElement("script");
    script.id = SDK_ID;
    script.async = true;
    script.src =
      "https://dapi.kakao.com/v2/maps/sdk.js?autoload=false&appkey=" +
      encodeURIComponent(appKey);
    activeScript = script;

    script.onload = () => {
      initMapsNamespace(script);
    };
    script.onerror = () => {
      fail("카카오맵 SDK를 불러오지 못했습니다.", script);
    };
    doc.head.appendChild(script);
  });

  if (useSharedCache) {
    sdkPromise = pending;
    pending.catch(() => {
      if (sdkPromise === pending) {
        sdkPromise = null;
      }
    });
  }
  return pending;
}

// 현재 x/y는 조감도 상대 좌표입니다. 백엔드가 실제 위경도를 제공하면 제거합니다.
export function mockPositionToLatLng(maps, { x, y }) {
  const latitude =
    DKU_CAMPUS_BOUNDS.north -
    (y / 100) * (DKU_CAMPUS_BOUNDS.north - DKU_CAMPUS_BOUNDS.south);
  const longitude =
    DKU_CAMPUS_BOUNDS.west +
    (x / 100) * (DKU_CAMPUS_BOUNDS.east - DKU_CAMPUS_BOUNDS.west);
  return new maps.LatLng(latitude, longitude);
}
