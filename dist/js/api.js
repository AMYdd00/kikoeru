// kikoeru API wrapper with timeout-triggered in-place failover & transparent retry
const API = (() => {
  const TOKEN_KEY = 'jwt-token';

  function getBase() {
    return (window.NetSwitch && window.NetSwitch.getApiBase) ? window.NetSwitch.getApiBase() : '';
  }

  function resolveUrl(path) {
    return (window.NetSwitch && window.NetSwitch.resolveUrl) ? window.NetSwitch.resolveUrl(path) : path;
  }

  function getToken() {
    return localStorage.getItem(TOKEN_KEY) || '';
  }

  function setToken(t) {
    localStorage.setItem(TOKEN_KEY, t);
  }

  function clearToken() {
    localStorage.removeItem(TOKEN_KEY);
  }

  async function request(path, options = {}) {
    const { timeoutMs, ...fetchOpts } = options;
    const headers = { 'Content-Type': 'application/json', ...fetchOpts.headers };
    const token = getToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;

    const init = { ...fetchOpts, headers };
    const res = (window.NetSwitch && window.NetSwitch.fetchWithFailover)
      ? await window.NetSwitch.fetchWithFailover(() => resolveUrl(path), init, { timeoutMs })
      : await fetch(resolveUrl(path), init);

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const firstValErr = Array.isArray(body.errors) && body.errors[0] && (body.errors[0].msg || body.errors[0].message);
      const err = new Error(body.error || firstValErr || res.statusText);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  function mapCharsetLabel(raw) {
    const s = String(raw || '').trim().toLowerCase().replace(/^["']|["']$/g, '');
    if (!s) return '';
    if (s === 'gb2312' || s === 'gbk' || s === 'cp936' || s === 'gb_2312-80' || s === 'gb18030') return 'gb18030';
    if (s === 'shift_jis' || s === 'shift-jis' || s === 'sjis' || s === 'cp932' || s === 'ms932' || s === 'windows-31j') return 'shift_jis';
    if (s === 'big5' || s === 'big5-hkscs' || s === 'cp950') return 'big5';
    if (s === 'utf-8' || s === 'utf8') return 'utf-8';
    if (s === 'utf-16le' || s === 'utf16le') return 'utf-16le';
    if (s === 'utf-16be' || s === 'utf16be') return 'utf-16be';
    if (s === 'euc-jp') return 'euc-jp';
    return s;
  }

  function scoreDecodedSubtitle(text) {
    let score = 0;
    const len = Math.min(text.length, 4000);
    for (let i = 0; i < len; i++) {
      const c = text.charCodeAt(i);
      if (c === 0xFFFD) score -= 40;
      else if (c < 0x09 || (c > 0x0D && c < 0x20)) score -= 25;
      else if (c >= 0x4E00 && c <= 0x9FFF) score += 3;
      else if ((c >= 0x3040 && c <= 0x30FF) || (c >= 0x3000 && c <= 0x303F)) score += 4;
      else if (c >= 0xFF00 && c <= 0xFF5E) score += 2;
      else if (c >= 0xFF61 && c <= 0xFF9F) score -= 2; // halfwidth katakana often appears in GBK-as-SJIS mojibake
    }
    return score;
  }

  function decodeTextBuffer(buf, contentType) {
    const bytes = new Uint8Array(buf || 0);
    if (!bytes.length) return '';
    // Check explicit BOM first
    if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
      return new TextDecoder('utf-8').decode(bytes.subarray(3));
    }
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
      return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    }
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
      return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    }
    // Valid strict UTF-8 always wins (zero risk of corrupting UTF-8 subtitles)
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (e) {}

    // Non-UTF-8 file (GBK/GB2312/GB18030, Shift-JIS, Big5, etc.)
    const m = /charset=([^;\s]+)/i.exec(String(contentType || ''));
    const hinted = m ? mapCharsetLabel(m[1]) : '';
    const candidates = [];
    if (hinted && hinted !== 'utf-8') candidates.push(hinted);
    ['gb18030', 'shift_jis', 'big5', 'euc-jp'].forEach(enc => {
      if (candidates.indexOf(enc) === -1) candidates.push(enc);
    });
    let bestText = '';
    let bestScore = -1e9;
    for (let i = 0; i < candidates.length; i++) {
      const enc = candidates[i];
      try {
        const text = new TextDecoder(enc, { fatal: false }).decode(bytes);
        let score = scoreDecodedSubtitle(text);
        if (enc === hinted) score += 20;
        if (score > bestScore) {
          bestScore = score;
          bestText = text;
        }
      } catch (e) {}
    }
    return bestText || new TextDecoder('utf-8').decode(bytes);
  }

  return {
    getBase,
    resolveUrl,

    // Auth
    login(name, password) {
      return request('/api/auth/me', { method: 'POST', body: JSON.stringify({ name, password }) });
    },
    register(name, password) {
      return request('/api/auth/register', { method: 'POST', body: JSON.stringify({ name, password }) });
    },
    getMe() {
      return request('/api/auth/me');
    },

    // Works
    getWorks(params = {}) {
      const qs = new URLSearchParams(params).toString();
      return request('/api/works' + (qs ? '?' + qs : ''));
    },
    getWork(id) {
      return request('/api/work/' + id);
    },
    getTracks(id) {
      return request('/api/tracks/' + id);
    },

    // Cover images
    getCoverUrl(workId, type = 'main') {
      return resolveUrl('/api/cover/' + workId + '?type=' + type);
    },
    getCoverSrcset(workId) {
      return resolveUrl('/api/cover/' + workId + '?type=240x240') + ' 240w, ' + resolveUrl('/api/cover/' + workId + '?type=main') + ' 560w';
    },
    getCoverSizes(cols) {
      var c = Math.max(1, Number(cols) || 6);
      var mc = Math.min(c, 3);
      return '(max-width: 768px) ' + Math.round(100 / mc) + 'vw, ' + Math.round(100 / c) + 'vw';
    },

    // Media
    getStreamUrl(hash) {
      return resolveUrl('/api/media/stream/' + hash);
    },

    // Play history
    getPlayHistory() {
      return request('/api/play-history');
    },

    // Config (admin)
    getConfig() {
      return request('/api/config/admin');
    },
    saveConfig(configObj) {
      return request('/api/config/admin', { method: 'PUT', body: JSON.stringify({ config: configObj }), timeoutMs: 20000 });
    },

    // Scanner (admin)
    triggerScan() {
      return request('/api/scan', { method: 'POST', timeoutMs: 20000 });
    },

    // Reviews
    getReviews(params = {}) {
      const qs = new URLSearchParams(params).toString();
      return request('/api/review' + (qs ? '?' + qs : ''));
    },
    updateReview(workId, rating, progress) {
      const q = (rating && !progress) ? '' : '?starOnly=false';
      return request('/api/review' + q, { method: 'PUT', body: JSON.stringify({ work_id: workId, rating, progress }) });
    },
    deleteReview(workId) {
      return request('/api/review?work_id=' + workId, { method: 'DELETE' });
    },

    // Credentials (admin)
    getUsers() {
      return request('/api/credentials/users');
    },
    createUser(name, password, group) {
      return request('/api/credentials/user', { method: 'POST', body: JSON.stringify({ name, password, group }) });
    },
    updateUserPassword(name, newPassword) {
      return request('/api/credentials/user', { method: 'PUT', body: JSON.stringify({ name, newPassword }) });
    },
    deleteUser(users) {
      return request('/api/credentials/user', { method: 'DELETE', body: JSON.stringify({ users }) });
    },

    // Fetch file text content (subtitles, etc.) with timeout failover and smart charset decoding
    async fetchText(hash) {
      const token = getToken();
      const headers = {};
      if (token) headers['Authorization'] = 'Bearer ' + token.replace(/^Bearer\s+/i, '');
      const init = { headers };
      const res = (window.NetSwitch && window.NetSwitch.fetchWithFailover)
        ? await window.NetSwitch.fetchWithFailover(() => resolveUrl('/api/media/stream/' + hash), init)
        : await fetch(resolveUrl('/api/media/stream/' + hash), init);
      if (!res.ok) throw new Error('Failed to fetch file');
      const buf = await res.arrayBuffer();
      return decodeTextBuffer(buf, res.headers ? res.headers.get('content-type') : '');
    },

    setToken,
    clearToken,
    getToken,
  };
})();
