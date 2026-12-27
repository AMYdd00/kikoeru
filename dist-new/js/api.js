// kikoeru API wrapper
const API = (() => {
  const BASE = '';
  const TOKEN_KEY = 'jwt-token';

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
    const url = BASE + path;
    const headers = { 'Content-Type': 'application/json', ...options.headers };
    const token = getToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;

    const res = await fetch(url, { ...options, headers });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const err = new Error(body.error || res.statusText);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  return {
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

    // Cover images (public route, no JWT in URL so browser/CDN cache stays valid across logins)
    getCoverUrl(workId, type = 'main') {
      return BASE + '/api/cover/' + workId + '?type=' + type;
    },
    getCoverSrcset(workId) {
      return BASE + '/api/cover/' + workId + '?type=240x240 240w, ' + BASE + '/api/cover/' + workId + '?type=main 560w';
    },
    getCoverSizes(cols) {
      var c = Math.max(1, Number(cols) || 6);
      var mc = Math.min(c, 3);
      return '(max-width: 768px) ' + Math.round(100 / mc) + 'vw, ' + Math.round(100 / c) + 'vw';
    },

    // Media
    getStreamUrl(hash) {
      return BASE + '/api/media/stream/' + hash;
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
      return request('/api/config/admin', { method: 'PUT', body: JSON.stringify({ config: configObj }) });
    },

    // Scanner (admin)
    triggerScan() {
      return request('/api/scan', { method: 'POST' });
    },

    // Reviews
    getReviews(params = {}) {
      const qs = new URLSearchParams(params).toString();
      return request('/api/review' + (qs ? '?' + qs : ''));
    },
    updateReview(workId, rating, progress) {
      // Always use starOnly=false when progress is involved, so the backend creates a review record
      // even if no review exists yet. progressOnly=true prevents creation and causes silent failure.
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

    // Fetch file text content (subtitles, etc.)
    async fetchText(hash) {
      const token = getToken();
      const url = '/api/media/stream/' + hash + (token ? '?token=' + token.replace('Bearer ', '') : '');
      const res = await fetch(url);
      if (!res.ok) throw new Error('Failed to fetch file');
      return res.text();
    },

    // Utility
    setToken,
    clearToken,
    getToken,
  };
})();