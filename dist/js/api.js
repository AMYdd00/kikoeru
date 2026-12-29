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

    // Fetch file text content (subtitles, etc.) with timeout failover
    async fetchText(hash) {
      const token = getToken();
      const headers = {};
      if (token) headers['Authorization'] = 'Bearer ' + token.replace(/^Bearer\s+/i, '');
      const init = { headers };
      const res = (window.NetSwitch && window.NetSwitch.fetchWithFailover)
        ? await window.NetSwitch.fetchWithFailover(() => resolveUrl('/api/media/stream/' + hash), init)
        : await fetch(resolveUrl('/api/media/stream/' + hash), init);
      if (!res.ok) throw new Error('Failed to fetch file');
      return res.text();
    },

    setToken,
    clearToken,
    getToken,
  };
})();
