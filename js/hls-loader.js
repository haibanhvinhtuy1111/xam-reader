// js/hls-loader.js — Nạp động hls.js CHỈ KHI phát video .m3u8 trên trình duyệt không hỗ trợ HLS gốc (Chrome/Edge/Firefox PC)

const HLS_CDN = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.18/dist/hls.min.js';
let hlsScriptPromise = null;
let activeHlsInstance = null;

export function isHlsUrl(u) {
  return /\.m3u8(?:[?#]|$)/i.test(String(u || ''));
}

function loadHlsLibrary(timeoutMs = 7000) {
  if (typeof window === 'undefined') return Promise.resolve(null);
  if (window.Hls) return Promise.resolve(window.Hls);
  if (hlsScriptPromise) return hlsScriptPromise;

  hlsScriptPromise = new Promise((resolve) => {
    let settled = false;
    const done = (lib) => { if (!settled) { settled = true; resolve(lib); } };
    const tm = setTimeout(() => { hlsScriptPromise = null; done(null); }, timeoutMs);
    const sc = document.createElement('script');
    sc.async = true;
    sc.src = HLS_CDN;
    sc.onload = () => { clearTimeout(tm); done(window.Hls || null); };
    sc.onerror = () => { clearTimeout(tm); hlsScriptPromise = null; done(null); };
    (document.head || document.documentElement).appendChild(sc);
  });
  return hlsScriptPromise;
}

export function destroyHlsVideo() {
  if (activeHlsInstance) {
    try { activeHlsInstance.destroy(); } catch {}
    activeHlsInstance = null;
  }
}

/**
 * Gắn nguồn phát HLS (.m3u8) vào thẻ <video>.
 * Trả về true nếu đã xử lý qua hls.js, false nếu dùng src gốc của trình duyệt (Safari/iOS).
 */
export async function attachHlsVideo(videoEl, streamSrc, onFatalError = null) {
  destroyHlsVideo();
  if (!videoEl || !streamSrc) return false;
  // Safari/iOS hỗ trợ phát HLS native không cần hls.js
  if (typeof videoEl.canPlayType === 'function' && videoEl.canPlayType('application/vnd.apple.mpegurl')) {
    videoEl.src = streamSrc;
    return false;
  }
  const HlsLib = await loadHlsLibrary();
  if (!HlsLib || !HlsLib.isSupported()) {
    videoEl.src = streamSrc;
    return false;
  }
  const hls = new HlsLib({ enableWorker: true, lowLatencyMode: false });
  activeHlsInstance = hls;
  hls.on(HlsLib.Events.ERROR, (_ev, data) => {
    if (data && data.fatal) {
      destroyHlsVideo();
      if (onFatalError) onFatalError(data.details || 'Lỗi phát luồng HLS');
    }
  });
  hls.loadSource(streamSrc);
  hls.attachMedia(videoEl);
  return true;
}
