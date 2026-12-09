// js/ui-enhance.js — Tiện ích UI thuần (phân màu nhãn tiền tố, bôi đậm từ khóa tiếng Việt, lọc kết quả tìm kiếm & theo dõi trang mới)

const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

export function foldVi(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

/** Tách nhãn tiền tố XenForo đầu tiêu đề kết quả web (VD: "Có ảnh - ...", "Review - ...", "Hỏi - ...") */
export function splitTitlePrefix(rawTitle) {
  const s = String(rawTitle || '').trim();
  const m = s.match(/^((?:Có\s+(?:ảnh|hình|video|clip)|Ảnh|Hình|Video|Clip|Review|Check|Chia\s+sẻ|Kinh\s+nghiệm|Hỏi|Xin|Thắc\s+mắc|Tư\s+vấn|Thảo\s+luận|Tìm|Thông\s+báo|Chú\s+ý|Tin\s+tức|Tâm\s+sự|Kể\s+chuyện))\s*(?:[-–—:|])\s*(.+)$/i);
  if (!m) return { prefix: '', title: s };
  return { prefix: m[1].trim(), title: m[2].trim() || s };
}

/** Phân loại màu sắc ngữ nghĩa cho nhãn prefix của chủ đề */
export function classifyPrefix(prefix, title = '') {
  const p = foldVi(prefix || '');
  const t = foldVi(title || '');
  if (!p) return '';
  if (/luu tru|archive/.test(p)) return 'arc';
  if (/google xamvn/.test(p)) return 'cse';
  if (/domain cu/.test(p)) return 'leg';
  if (/video|clip/.test(p) || (!p && /\b(video|clip)\b/.test(t))) return 'vid';
  if (/anh|hinh|album|photo/.test(p)) return 'img';
  if (/review|check|chia se|kinh nghiem|tam su|ke chuyen/.test(p)) return 'rev';
  if (/hoi|xin|thac mac|tu van|tim|thao luan/.test(p)) return 'ask';
  if (/thong bao|chu y|noi quy|ghim|tin tuc/.test(p)) return 'pin';
  return '';
}

/**
 * Bôi đậm an toàn các từ khóa tìm kiếm (hỗ trợ khớp không dấu tiếng Việt, giữ nguyên chữ có dấu gốc).
 * Đầu vào là text thô (chưa escape) -> trả về HTML đã escape an toàn với thẻ <mark class="hl">.
 */
export function highlightKeywords(rawText, rawQuery) {
  const text = String(rawText || '');
  const q = String(rawQuery || '').trim();
  if (!text || !q) return escHtml(text);

  const tokens = [...new Set(
    foldVi(q)
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 2),
  )].sort((a, b) => b.length - a.length);
  if (!tokens.length) return escHtml(text);

  // Ánh xạ từng ký tự gốc sang dạng bỏ dấu để khớp chính xác vị trí chuỗi gốc
  const foldedChars = [];
  const origIdx = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const f = foldVi(ch);
    for (let k = 0; k < f.length; k++) {
      foldedChars.push(f[k]);
      origIdx.push(i);
    }
  }
  const folded = foldedChars.join('');
  const marks = new Uint8Array(text.length);

  for (const tk of tokens) {
    let from = 0;
    while (from < folded.length) {
      const idx = folded.indexOf(tk, from);
      if (idx < 0) break;
      const before = idx > 0 ? folded[idx - 1] : ' ';
      const after = idx + tk.length < folded.length ? folded[idx + tk.length] : ' ';
      const wholeWord = !/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after);
      if (wholeWord || tk.length >= 4) {
        const startOrig = origIdx[idx];
        const endOrig = origIdx[idx + tk.length - 1];
        for (let p = startOrig; p <= endOrig; p++) marks[p] = 1;
      }
      from = idx + tk.length;
    }
  }

  let out = '';
  let inMark = false;
  for (let i = 0; i < text.length; i++) {
    if (marks[i] && !inMark) { out += '<mark class="hl">'; inMark = true; }
    else if (!marks[i] && inMark) { out += '</mark>'; inMark = false; }
    out += escHtml(text[i]);
  }
  if (inMark) out += '</mark>';
  return out;
}

/** Nhận diện chủ đề có khả năng chứa ảnh/video dựa trên prefix/tiêu đề/mô tả */
export function isMediaLikeThread(item) {
  const hay = foldVi(`${item?.prefix || ''} ${item?.title || ''} ${item?.snippet || ''}`);
  return /\b(co anh|co hinh|co video|full anh|bo anh|album|clip|anh dep|hinh anh|video)\b/.test(hay);
}

/** Lọc danh sách kết quả tìm kiếm theo chip nhanh */
export function filterSearchResults(list, filterMode = 'all', curHost = '') {
  const arr = Array.isArray(list) ? list : [];
  const lowCur = String(curHost || '').toLowerCase().replace(/^www\./, '');
  if (!filterMode || filterMode === 'all') return arr;
  if (filterMode === 'media') return arr.filter(isMediaLikeThread);
  if (filterMode === 'current') {
    return arr.filter((it) => {
      if (it._sameDomain === false) return false;
      const orig = String(it._origHost || '').toLowerCase().replace(/^www\./, '');
      return !orig || !lowCur || orig === lowCur;
    });
  }
  if (filterMode === 'legacy') {
    return arr.filter((it) => {
      const orig = String(it._origHost || '').toLowerCase().replace(/^www\./, '');
      return !!(orig && lowCur && orig !== lowCur);
    });
  }
  return arr;
}

/** Tính số trang mới cho bài viết trong Watchlist (Đã lưu) */
export function computeWatchlistDiff(knownPages, latestPages) {
  const prev = Math.max(1, Number(knownPages) || 1);
  const next = Math.max(1, Number(latestPages) || 1);
  const delta = Math.max(0, next - prev);
  return {
    knownPages: prev,
    latestPages: next,
    newPages: delta,
    nextUnreadPage: delta > 0 ? prev + 1 : next,
  };
}
