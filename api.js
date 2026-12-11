/**
 * Biomass Sampling — Data Access Layer (api.js)  —  v2 "secure" edition
 *
 * SECURITY MODEL (read this before changing anything):
 *   - The browser holds NO trust. Roles are NOT read from sessionStorage for security;
 *     every call carries the user's signed Supabase Auth token, and the DATABASE decides
 *     what that user may see (see db/01_schema_v2.sql).
 *   - There is no table access from the browser at all. Every operation is a call to a
 *     role-checked database function (public.bm_*). Those functions return ONLY the fields
 *     the caller's role may see. In particular, no non-admin login is ever sent a supplier /
 *     truck identity together with a sample barcode, composite code or mixing-group code.
 *   - The anon key below is public by design; with this schema it grants nothing.
 *
 * getCurrentUser() below only drives which SCREEN is shown. Forging it gets you a screen
 * whose every data call is then refused by the database.
 */
(function () {

    // =====================================================================
    //  CONFIGURATION
    // =====================================================================
    const SUPABASE_URL      = 'https://jarfhyraxjvtimradvbp.supabase.co';
    const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImphcmZoeXJheGp2dGltcmFkdmJwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODYyNDg3MDUsImV4cCI6MjEwMTgyNDcwNX0.F894ZMZrgUKY3Ef4yzN0gRVMdELC1NkIKRi29JT00zU';
    // Logins are stored in Supabase Auth as <username>@<LOGIN_EMAIL_DOMAIN>. ".invalid" can never be
    // registered by anyone, so a password-recovery e-mail can never reach a stranger. Must match db/02_link_users.sql.
    const LOGIN_EMAIL_DOMAIN = 'biomass.invalid';
    const MOISTURE_REJECT_LIMIT = 14;      // >= 14.000 % is REJECTED (the database enforces the same rule)
    const NETWORK_TIMEOUT_MS = 25000;
    const SESSION_KEY = 'BIOMASS_AUTH';
    // Evidence photos (gate / meter / scale) go to a PRIVATE Supabase Storage bucket instead of being stored as ~100 KB of
    // base64 text inside the database; the database keeps only the short path 'ev/<name>'. Set to false to go back to the old
    // way (photo inside the record). If an upload fails for any reason the photo is saved the old way, so work never stops.
    const STORE_PHOTOS_IN_STORAGE = true;
    const EVIDENCE_BUCKET = 'evidence';
    // The lots (Lot 2, 3, 4, 4A, 4B ...) live in the database table bm.lots (the Super Admin creates new ones). This list is used until the real one is loaded.
    // rules LOT4 = no moisture rejection, sulphur + VM recorded; rules LOT23 = moisture >= 14 % rejected.
    const BM_LOTS_DEFAULT = [
        { code: 'LOT2/3', label: 'Lot 2/3', rules: 'LOT23', sort: 5 }, { code: 'LOT2', label: 'Lot 2', rules: 'LOT23', sort: 10 }, { code: 'LOT3', label: 'Lot 3', rules: 'LOT23', sort: 20 },
        { code: 'LOT4', label: 'Lot 4', rules: 'LOT4', sort: 30 }, { code: 'LOT4A', label: 'Lot 4A', rules: 'LOT4', sort: 40 }, { code: 'LOT4B', label: 'Lot 4B', rules: 'LOT4', sort: 50 }];
    const BMLots = window.BMLots = {
        list: BM_LOTS_DEFAULT.slice(), map: {}, listeners: [],
        set(rows) { this.list = (rows && rows.length ? rows : BM_LOTS_DEFAULT).slice().sort((a, b) => (a.sort - b.sort) || String(a.code).localeCompare(String(b.code))); this.map = {}; this.list.forEach(l => { this.map[l.code] = l; }); this.listeners.forEach(f => { try { f(); } catch (e) { /* a screen that is not there */ } }); },
        label(c) { const l = this.map[c]; return l ? l.label : String(c || ''); },
        isLot4(c) { const l = this.map[c]; return !!l && l.rules === 'LOT4'; },
        // the lots a person may choose from: the real lots (not the old combined "Lot 2/3", unless asked)
        choices(withLegacy) { return this.list.filter(l => l.active !== false && (withLegacy || l.code !== 'LOT2/3')); },
        // the style class of a lot (colour): the old lots keep theirs, a new lot gets one of six extra colours by its position
        cls(c) { const k = { 'LOT4A': 'lot-4a', 'LOT4': 'lot-4', 'LOT3': 'lot-3', 'LOT2': 'lot-2', 'LOT2/3': 'lot-23' }[c]; if (k) return k; const i = Math.max(0, this.list.findIndex(l => l.code === c)); return 'lot-e' + (i % 6); },
        vdCls(c) { const k = { 'LOT4A': 'l4a', 'LOT4': 'l4', 'LOT3': 'l3', 'LOT2': 'l2', 'LOT2/3': 'l23' }[c]; if (k) return k; const i = Math.max(0, this.list.findIndex(l => l.code === c)); return 'le' + (i % 6); },
        color(c) { return { 'LOT2': '#0288D1', 'LOT3': '#1565C0', 'LOT4': '#6A1B9A', 'LOT4A': '#AD1457', 'LOT2/3': '#00897B' }[c] || ['#F57C00', '#2E7D32', '#455A64', '#C2185B', '#00838F', '#6D4C41'][Math.max(0, this.list.findIndex(l => l.code === c)) % 6]; },
        // "4b", "Lot 4B", "lot04b" -> LOT4B (null when no such lot)
        norm(t) { const x = String(t || '').toUpperCase().replace(/[^A-Z0-9/]/g, '').replace(/^(LOT)?0*/, ''); const y = x === '23' ? '2/3' : x; const l = this.list.find(l => l.code.replace(/^LOT/, '') === y); return y && l ? l.code : null; },
        async load() { try { const r = await window.BiomassAPI.getLots(); if (Array.isArray(r) && r.length) this.set(r); } catch (e) { /* the built-in list stays */ } }
    };
    BMLots.set(BM_LOTS_DEFAULT);
    const isLot4 = (l) => BMLots.isLot4(l);
    const STORAGE_LIMIT_BYTES = 1024 * 1024 * 1024;      // Supabase free plan: 1 GB of Storage

    const REST = `${SUPABASE_URL}/rest/v1`;

    // --- Network timeout wrapper ------------------------------------------
    const _nativeFetch = window.fetch.bind(window);
    function fetch(input, init) {
        init = init || {};
        if (init.signal) return _nativeFetch(input, init);
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), NETWORK_TIMEOUT_MS);
        return _nativeFetch(input, Object.assign({}, init, { signal: ctrl.signal }))
            .catch(err => {
                if (err && err.name === 'AbortError') {
                    throw new Error('Network timeout — server did not respond. Check your internet connection and try again.');
                }
                throw err;
            })
            .finally(() => clearTimeout(timer));
    }

    // =====================================================================
    //  IST (UTC+05:30, no daylight saving) date helpers — independent of the device time zone
    // =====================================================================
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const pad2 = n => String(n).padStart(2, '0');
    function ymdFromUTCFields(d) { return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`; }
    function todayIST() { return ymdFromUTCFields(new Date(Date.now() + IST_OFFSET_MS)); }
    function addDaysYMD(ymd, n) {
        const [y, m, d] = ymd.split('-').map(Number);
        return ymdFromUTCFields(new Date(Date.UTC(y, m - 1, d + n)));
    }
    function toYMD(v) {
        if (!v) return '';
        if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
        const d = (v instanceof Date) ? v : new Date(v);
        if (isNaN(d.getTime())) return String(v).slice(0, 10);
        return ymdFromUTCFields(new Date(d.getTime() + IST_OFFSET_MS));
    }

    // =====================================================================
    //  SESSION + AUTH (Supabase Auth)
    // =====================================================================
    // The signed-in session is kept in localStorage so a worker stays signed in when the app / browser is closed and
    // reopened (no password re-typing). The access token is renewed in the background with the refresh token until the
    // worker presses Logout. (sessionStorage is only a fallback for browsers that block localStorage.)
    function loadSession() {
        try { const v = localStorage.getItem(SESSION_KEY); if (v) return JSON.parse(v); } catch (e) { /* fall through */ }
        try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); } catch (e) { return null; }
    }
    function saveSession(s) {
        const v = JSON.stringify(s);
        try { localStorage.setItem(SESSION_KEY, v); return; } catch (e) { /* storage blocked: fall back */ }
        try { sessionStorage.setItem(SESSION_KEY, v); } catch (e) { /* private mode */ }
    }
    function clearSession() {
        try { localStorage.removeItem(SESSION_KEY); } catch (e) { /* ignore */ }
        try { sessionStorage.removeItem(SESSION_KEY); sessionStorage.removeItem('BIOMASS_SESSION'); } catch (e) { /* ignore */ }
    }
    function announceExpiry() {
        clearSession();
        try { window.dispatchEvent(new Event('biomass-session-expired')); } catch (e) { /* ignore */ }
    }

    async function authRequest(path, body, token) {
        const headers = { 'apikey': SUPABASE_ANON_KEY, 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;
        const res = await fetch(`${SUPABASE_URL}/auth/v1/${path}`, { method: 'POST', headers, body: JSON.stringify(body || {}) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            const err = new Error(data.error_description || data.msg || data.message || res.statusText || 'Authentication failed');
            err.status = res.status;
            err.code = data.error_code || data.error;
            throw err;
        }
        return data;
    }

    // GET / DELETE / POST to the Auth service (second-step factors)
    async function authCall(method, path, token, body) {
        const headers = { 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${token}` };
        if (body) headers['Content-Type'] = 'application/json';
        const res = await fetch(`${SUPABASE_URL}/auth/v1/${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { const err = new Error(data.msg || data.message || data.error_description || res.statusText || 'Request failed'); err.status = res.status; err.code = data.error_code || data.error; throw err; }
        return data;
    }
    // The secret kept in THIS browser. Only its SHA-256 is stored on the server (Super Admin trusted devices).
    function deviceToken() {
        try {
            let t = localStorage.getItem('BIOMASS_DEVICE');
            if (!t || t.length < 40) {
                t = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
                localStorage.setItem('BIOMASS_DEVICE', t);
            }
            return t;
        } catch (e) { return ''; }
    }
    // the web address this copy of the app was opened from: another address (localhost / the office IP / the GitHub page) keeps its own browser storage, so it counts as another computer
    function siteName() { try { return String(location.host || '').slice(0, 80); } catch (e) { return ''; } }
    // SHA-256 (the server keeps only this hash of the device code); the first 6 characters are the ID shown on the computer and in the Super Admin's list
    function sha256hex(str) {
        const K = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
        const bytes = Array.from(new TextEncoder().encode(str)), l = bytes.length;
        bytes.push(0x80); while (bytes.length % 64 !== 56) bytes.push(0);
        const hi = Math.floor(l * 8 / 4294967296), lo = (l * 8) >>> 0; for (let i = 3; i >= 0; i--) bytes.push((hi >>> (8 * i)) & 255); for (let i = 3; i >= 0; i--) bytes.push((lo >>> (8 * i)) & 255);
        const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19], W = new Array(64), rr = (x, n) => (x >>> n) | (x << (32 - n));
        for (let o = 0; o < bytes.length; o += 64) {
            for (let i = 0; i < 16; i++) W[i] = (bytes[o + 4 * i] << 24) | (bytes[o + 4 * i + 1] << 16) | (bytes[o + 4 * i + 2] << 8) | bytes[o + 4 * i + 3];
            for (let i = 16; i < 64; i++) { const s0 = rr(W[i - 15], 7) ^ rr(W[i - 15], 18) ^ (W[i - 15] >>> 3), s1 = rr(W[i - 2], 17) ^ rr(W[i - 2], 19) ^ (W[i - 2] >>> 10); W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0; }
            let [a, b, c, d, e, f, g, h] = H;
            for (let i = 0; i < 64; i++) { const S1 = rr(e, 6) ^ rr(e, 11) ^ rr(e, 25), ch = (e & f) ^ (~e & g), t1 = (h + S1 + ch + K[i] + W[i]) | 0, S0 = rr(a, 2) ^ rr(a, 13) ^ rr(a, 22), mj = (a & b) ^ (a & c) ^ (b & c), t2 = (S0 + mj) | 0; h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0; }
            H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0; H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
        }
        return H.map(x => (x >>> 0).toString(16).padStart(8, '0')).join('');
    }
    function deviceId() { try { return sha256hex(deviceToken()).slice(0, 6).toUpperCase(); } catch (e) { return ''; } }
    async function checkDevice() {
        try { const r = await rpc('bm_device_verify', { token: deviceToken(), site: siteName() }); return { verified: !!r.verified, status: r.status, lock: !!r.lock, name: r.name || null }; }
        catch (e) { return { verified: false, status: 'ERROR', lock: false }; }
    }
    let _pendingMfa = null;
    // after the password (and, if the person has one, the 6-digit code): keep the session, find out who this is
    async function finishLogin(d) {
        saveSession({
            access_token: d.access_token, refresh_token: d.refresh_token,
            expires_at: Date.now() + (Number(d.expires_in) || 3600) * 1000, user: null
        });
        let who;
        try { who = await rpc('bm_whoami', {}); }
        catch (e) { clearSession(); return { success: false, message: e.message || 'This account is not provisioned.' }; }
        // The Super Admin has every Admin right: the app treats it as 'admin' and shows the extra Super Admin tab (is_super).
        const sessionUser = { username: who.username, role: who.role === 'superadmin' ? 'admin' : who.role, name: who.name, is_super: who.role === 'superadmin' };
        sessionUser.device = await checkDevice();     // every login: is this one of its approved computers? (an unknown computer is written down as waiting for approval)
        const s = loadSession(); s.user = sessionUser; saveSession(s);
        _failCount = 0;
        return { success: true, user: sessionUser };
    }

    let _refreshing = null;
    async function refreshSession() {
        const s = loadSession();
        if (!s || !s.refresh_token) throw new Error('No session');
        const d = await authRequest('token?grant_type=refresh_token', { refresh_token: s.refresh_token });
        s.access_token = d.access_token;
        s.refresh_token = d.refresh_token || s.refresh_token;
        s.expires_at = Date.now() + (Number(d.expires_in) || 3600) * 1000;
        saveSession(s);
        return s;
    }
    async function getToken() {
        let s = loadSession();
        if (!s || !s.access_token) { announceExpiry(); throw new Error('Not signed in. Please log in again.'); }
        if (Date.now() > (s.expires_at || 0) - 60000) {
            _refreshing = _refreshing || refreshSession().finally(() => { _refreshing = null; });
            try { s = await _refreshing; }
            catch (e) { announceExpiry(); throw new Error('Session expired. Please sign in again.'); }
        }
        return s.access_token;
    }

    /** Call a role-checked database function. All functions take one JSON argument "p". */
    async function rpc(name, p) {
        const token = await getToken();
        const res = await fetch(`${REST}/rpc/${name}`, {
            method: 'POST',
            headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ p: p || {} })
        });
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!res.ok) {
            const msg = (data && (data.message || data.error_description)) || res.statusText || 'Request failed';
            if (res.status === 401 && /jwt|token/i.test(msg)) { announceExpiry(); throw new Error('Session expired. Please sign in again.'); }
            const err = new Error(msg);
            err.code = data && data.code;
            err.status = res.status;
            if (/This device is not (trusted|registered)/.test(msg)) { try { window.dispatchEvent(new Event('biomass-device-blocked')); } catch (e2) { /* ignore */ } }
            throw err;
        }
        return data;
    }

    /** Upload one photo (a data: URL) to Storage and return its 'ev/<name>' path; on any failure return the data URL unchanged. */
    async function uploadEvidence(dataUrl, folder) {
        if (!STORE_PHOTOS_IN_STORAGE || typeof dataUrl !== 'string' || !/^data:image\//.test(dataUrl)) return dataUrl;
        try {
            const blob = await (await _nativeFetch(dataUrl)).blob();
            const token = await getToken();
            const d = new Date();
            const rnd = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');
            const ext = /png/.test(blob.type) ? 'png' : (/webp/.test(blob.type) ? 'webp' : 'jpg');
            const name = `${folder ? folder + '/' : ''}${d.getUTCFullYear()}/${pad2(d.getUTCMonth() + 1)}/${rnd}.${ext}`;
            const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${EVIDENCE_BUCKET}/${name}`, {
                method: 'POST',
                headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${token}`, 'Content-Type': blob.type || 'image/jpeg', 'x-upsert': 'false', 'cache-control': 'max-age=31536000' },
                body: blob
            });
            if (!res.ok) throw new Error('Storage upload refused (HTTP ' + res.status + ')');
            return 'ev/' + name;
        } catch (e) {
            console.warn('Photo could not be uploaded to Storage; it is saved with the record instead:', e);
            return dataUrl;
        }
    }

    // Client-side brake on password guessing (the real limit is Supabase Auth's server-side rate limit).
    let _failCount = 0, _lockedUntil = 0;

    function trucksPayload(f) {
        if (!f || f === 'all') return {};
        if (f === 'today') return { today: true };
        if (f === 'recent') return { days: 1, include_pending: true };   // today + yesterday, plus any truck still awaiting its final weight
        if (typeof f === 'object') {
            if (f.fromDate && f.toDate) return { from: f.fromDate, to: f.toDate };
            if (f.today) return { today: true };
            if (f.all) return {};
            if (f.days) return { days: Number(f.days), include_pending: !!f.include_pending };
        }
        return {};
    }
    const num = v => (v === null || v === undefined || v === '') ? null : Number(v);

    // =====================================================================
    //  Public API
    // =====================================================================
    window.BiomassAPI = {

        // --- date / time helpers (IST, device-independent) ---------------
        todayIST,
        addDaysYMD,
        formatLocalYYYYMMDD(dateVal) { return toYMD(dateVal); },
        formatLocalTime(timeVal) {
            if (!timeVal) return '';
            if (typeof timeVal === 'string' && /^\d{1,2}:\d{2}(:\d{2})?$/.test(timeVal)) return timeVal;
            const d = new Date(timeVal);
            if (isNaN(d.getTime())) return String(timeVal);
            const x = new Date(d.getTime() + IST_OFFSET_MS);
            return `${pad2(x.getUTCHours())}:${pad2(x.getUTCMinutes())}:${pad2(x.getUTCSeconds())}`;
        },

        // --- config -------------------------------------------------------
        isRemoteMode() { return true; },
        getSupabaseUrl() { return SUPABASE_URL; },
        getAppsScriptUrl() { return SUPABASE_URL; },       // legacy name
        setAppsScriptUrl() { /* no-op */ },

        // --- AUTH ----------------------------------------------------------
        getCurrentUser() {
            const s = loadSession();
            return s && s.user ? s.user : null;
        },

        async login(username, password) {
            const uname = String(username || '').trim().toLowerCase();
            if (Date.now() < _lockedUntil) {
                const secs = Math.ceil((_lockedUntil - Date.now()) / 1000);
                return { success: false, message: `Too many failed attempts. Try again in ${secs} seconds.` };
            }
            if (!/^[a-z0-9._-]{2,40}$/.test(uname) || !password) {
                return { success: false, message: 'Invalid username or password' };
            }
            try {
                const d = await authRequest('token?grant_type=password', { email: `${uname}@${LOGIN_EMAIL_DOMAIN}`, password: String(password) });
                const factor = ((d.user && d.user.factors) || []).find(f => f.factor_type === 'totp' && f.status === 'verified');
                if (factor) {          // the password was right; the 6-digit code of the authenticator app is the second step
                    _pendingMfa = { d, factorId: factor.id };
                    return { success: false, mfa_required: true, message: 'Type the 6-digit code from your authenticator app.' };
                }
                return await finishLogin(d);
            } catch (e) {
                if (e.status === 400 || e.status === 401 || e.status === 422) {
                    _failCount++;
                    if (_failCount >= 5) _lockedUntil = Date.now() + Math.min(300, 15 * (_failCount - 4)) * 1000;
                    return { success: false, message: 'Invalid username or password' };
                }
                if (e.status === 429) return { success: false, message: 'Too many attempts. Please wait a few minutes and try again.' };
                console.warn('Login failed:', e);
                return { success: false, message: 'Connection error: ' + e.message };
            }
        },

        /** The second step: the 6-digit code of the authenticator app (Google Authenticator, Microsoft Authenticator ...). */
        async loginMfa(code) {
            if (!_pendingMfa) return { success: false, message: 'Please sign in again with your password.' };
            const { d, factorId } = _pendingMfa;
            try {
                const ch = await authRequest(`factors/${factorId}/challenge`, {}, d.access_token);
                const v = await authRequest(`factors/${factorId}/verify`, { challenge_id: ch.id, code: String(code || '').replace(/\s/g, '') }, d.access_token);
                _pendingMfa = null;
                return await finishLogin(v);
            } catch (e) {
                if (e.status === 400 || e.status === 422) return { success: false, message: 'That code is not correct or has expired. Wait for the next code and try again.' };
                if (e.status === 429) return { success: false, message: 'Too many attempts. Please wait a few minutes and try again.' };
                return { success: false, message: 'Connection error: ' + e.message };
            }
        },
        cancelMfa() { _pendingMfa = null; },

        logout() {
            const s = loadSession();
            clearSession();
            if (s && s.access_token) {     // best effort: revoke the refresh token on the server
                _nativeFetch(`${SUPABASE_URL}/auth/v1/logout`, {
                    method: 'POST', headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${s.access_token}` }
                }).catch(() => { });
            }
        },

        // --- SUPPLIERS -------------------------------------------------------
        async getCompanies() {
            const rows = await rpc('bm_list_companies', {});
            return (rows || []).map(r => r.name);
        },
        async getCompaniesDetailed() { return (await rpc('bm_list_companies', {})) || []; },
        // Admin: vendor management (all vendors incl. retired, with truck counts) and the one function that applies any number of changes
        async adminVendors() { return (await rpc('bm_admin_vendors', {})) || []; },
        async vendorApply(rows, dryRun) { return rpc('bm_admin_vendor_apply', { rows, dry_run: dryRun ? 'true' : 'false' }); },

        // --- GATE ENTRY --------------------------------------------------------
        async registerTruck(truckData) {
            const d = Object.assign({}, truckData || {});
            if (d.photo_url) d.photo_url = await uploadEvidence(d.photo_url);
            return rpc('bm_register_truck', d);
        },
        async checkDuplicateVehicle(reg) { return rpc('bm_check_duplicate_vehicle', { truck_reg_number: reg }); },

        // the five public landing-page numbers (works without a login; the database returns aggregates only)
        async publicStats() {
            const res = await fetch(`${REST}/rpc/bm_public_stats`, { method: 'POST', headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${SUPABASE_ANON_KEY}`, 'Content-Type': 'application/json' }, body: '{}' });
            if (!res.ok) throw new Error('stats unavailable');
            return res.json();
        },

        async getTrucks(dateFilter) { return (await rpc('bm_get_trucks', trucksPayload(dateFilter))) || []; },
        async getTruckById(truckId) { return rpc('bm_get_truck_by_id', { truck_id: truckId }); },

        async updateWeighment(truckId, grossWeight, tareWeight, overrideReason, opts) {
            const p = { truck_id: truckId, gross: grossWeight, tare: tareWeight, reason: overrideReason || '' };
            if (opts && opts.manual) { p.entry_mode = 'manual'; p.manual_pw = opts.manualPw || ''; }       // typed by hand: the database checks the manual-entry password again
            return rpc('bm_update_weighment', p);
        },
        async weighManualCheck(password) { return rpc('bm_weigh_manual_check', { password: password }); },
        async entryReprintQr(truckId, password) { return rpc('bm_entry_reprint_qr', { truck_id: truckId, password: password }); },
        async superSetAuxPassword(v) { return rpc('bm_super_set_aux_password', v); },

        // --- LAB 1 (blind) ------------------------------------------------------
        async getSample1Details(barcodeId) { return rpc('bm_get_sample1_details', { barcode: barcodeId }); },

        async submitSample1Result(barcodeId, moisture, fineness, extra) {
            extra = extra || {};
            const p = { barcode: barcodeId };
            if (moisture !== '' && moisture != null) { p.moisture = String(moisture); if (extra.moisture_photo) p.moisture_photo = extra.moisture_photo; }
            if (extra.fineness_initial_weight !== undefined && extra.fineness_initial_weight !== '') {
                p.fineness_initial_weight = String(extra.fineness_initial_weight);
                p.fineness_final_weight = String(extra.fineness_final_weight);
                p.fineness_initial_photo = extra.fineness_initial_photo || '';
                p.fineness_final_photo = extra.fineness_final_photo || '';
            }
            if (extra.override_reason) p.override_reason = extra.override_reason;    // admin only (server checks)
            if (extra.edit_password) p.edit_password = extra.edit_password;           // the Admin edit password (kept by the Super Admin): the server checks it for every Admin correction
            if (Array.isArray(extra.low_conf) && extra.low_conf.length) p.low_conf = extra.low_conf;    // photos the reader was <50% sure about and the operator confirmed (kept for reader training)
            // reader training: a low-confidence photo gets its OWN copy (folder tr/), so the training photos can be deleted later without touching the lab record's photo
            if (p.low_conf) {
                const src = { moisture: p.moisture_photo, fineness_initial: p.fineness_initial_photo, fineness_final: p.fineness_final_photo };
                for (const it of p.low_conf) {
                    const from = it.photo_src || src[it.kind];          // photo_src = the training copy made from the ORIGINAL (larger) photo
                    delete it.photo_src;
                    if (from) it.photo = await uploadEvidence(from, 'tr');
                }
            }
            for (const k of ['moisture_photo', 'fineness_initial_photo', 'fineness_final_photo']) {
                if (p[k]) p[k] = await uploadEvidence(p[k]);
            }
            const res = await rpc('bm_submit_lab1_result', p);       // fineness % is computed by the server from the two weights
            if (extra.override_reason && res && res.success === false) throw new Error(res.message || 'The correction was not saved.');
            return res;
        },

        evaluateAcceptance(moisturePct) {
            if (moisturePct === null || moisturePct === undefined || moisturePct === '') return 'PENDING';
            return Number(moisturePct) >= MOISTURE_REJECT_LIMIT ? 'REJECTED' : 'ACCEPTED';
        },
        getMoistureRejectLimit() { return MOISTURE_REJECT_LIMIT; },

        async getLab1History() { return (await rpc('bm_get_lab1_history', {})) || []; },

        // --- UNLOADING ------------------------------------------------------------
        async getUnloadingStatus(code) { return rpc('bm_get_unloading_status', { code: String(code || '').trim() }); },

        // --- LAB 2 (blind composite) ---------------------------------------------
        async scanSampleForLab2(barcodeId) { return rpc('bm_lab2_scan_sample', { barcode: String(barcodeId || '').trim() }); }, // Admin only now
        /** Mixing groups for a date range (default today) + optional search by mixing code / composite reference. */
        async getLab2MixingGroupsStatus(from, to, q) { return rpc('bm_lab2_mixing_groups', { from: from || null, to: to || from || null, q: q || '' }); },
        /** Atomic and server-verified: every accepted container of the group must already be scanned in the Fineness login. */
        async createCompositeBatchForGroup(date, groupCode) {
            return rpc('bm_lab2_create_composite', { date: date || null, group_code: groupCode });
        },
        // --- Fineness login: mixing scan + cross-check summary; Admin: reset one group's scans ---
        async mixingScan(barcodeId) { return rpc('bm_mixing_scan', { barcode: String(barcodeId || '').trim() }); },
        async getMixingScanSummary(date) { return rpc('bm_mixing_scan_summary', { date: date || null }); },
        async resetMixingScans(date, groupCode) { return rpc('bm_admin_reset_group_scans', { date, group_code: groupCode }); },
        /** Unloading / Admin day report: every truck of `date` (default today) with vendor, weights and results. Today's opens from 9 PM. */
        async getDayReport(date, password, dateTo) { return rpc('bm_unloading_day_report', { date: date || null, date_to: dateTo || null, password: password || '' }); },
        // --- Bottom sampling (Unloading requests with a password; Entry generates the new QR) and the Admin mixing-code search ---
        async requestBottomSample(truckId, password, reason) { return rpc('bm_unloading_request_bottom', { truck_id: truckId, password: password, reason: reason || '' }); },
        async getBottomRequests() { return (await rpc('bm_entry_bottom_list', {})) || []; },
        async generateBottomSample(truckId) { return rpc('bm_entry_bottom_generate', { truck_id: truckId }); },
        async reprintBottomSample(truckId) { return rpc('bm_entry_bottom_reprint', { truck_id: truckId }); },
        async superSetActionPassword(v) { return rpc('bm_super_set_action_password', v); },
        async superActionPasswordStatus() { return rpc('bm_super_action_password_status', {}); },
        // --- barcoded seals (off until the Super Admin switches the system on) ---
        async sealEnabled() { return rpc('bm_seal_enabled', {}); },
        async sealClear(o) { return (o && o.kind === 'COMP') ? rpc('bm_seal_comp_scan', { code: o.code, qr: o.qr || '' }) : rpc('bm_seal_clear', o); },
        async sealMixState(o) { return rpc('bm_seal_mix_state', o || {}); },
        async sealGate(o) { return rpc('bm_seal_gate', o); },
        async sealVoidReplaced(o) { return rpc('bm_seal_void_replaced', o); },     // container replaced by a bottom sample: the scanned seal is discarded
        async superSealStatus() { return rpc('bm_super_seal_status', {}); },
        async superSealSwitch(mode, reason) { return rpc('bm_super_seal_switch', { mode: mode, reason: reason || '' }); },
        async adminSealStock() { return rpc('bm_admin_seal_stock', {}); },
        async adminSealGenerate(o) { return rpc('bm_admin_seal_generate', o); },
        async getLots() { return (await rpc('bm_lots_list', {})) || []; },
        async superLotCreate(o) { return rpc('bm_super_lot_create', o); },
        async superLotVendors(o) { return rpc('bm_super_lot_vendors', o); },
        async superSealTrucks(o) { return rpc('bm_super_seal_trucks', o || {}); },
        async superSealWaive(o) { return rpc('bm_super_seal_waive', o); },
        async sealMatch(o) { return rpc('bm_seal_match', o); },
        async superSealRelease(o) { return rpc('bm_super_seal_release', o); },
        async superSealDownload(o) { return rpc('bm_super_seal_download', o); },
        async adminSealLot(o) { return rpc('bm_admin_seal_lot', o); },
        async adminSealFind(o) { return rpc('bm_admin_seal_find', o); },
        async adminSealDiscard(o) { return rpc('bm_admin_seal_discard', o); },
        async adminSealRegister(o) { return rpc('bm_admin_seal_register', o || {}); },
        async adminSealMarkScanned(o) { return rpc('bm_admin_seal_mark_scanned', o); },
        async adminSealUnpair(o) { return rpc('bm_admin_seal_unpair', o); },
        async adminSealLink(o) { return rpc('bm_admin_seal_link', o); },
        async superVendorExport(days) { return rpc('bm_super_vendor_export', { days: days || 120 }); },
        async superPasswordStatus() { return rpc('bm_super_password_status', {}); },
        async superSetEditPassword(v) { return rpc('bm_super_set_edit_password', v); },
        /** Show a stored action password: needs the Super Admin's login password AND a fresh authenticator code. The code is checked by the Auth service (the session gets a fresh second-step
         *  stamp), the login password and the stamp are checked again inside the database. which = 'unloading' | 'admin_edit' */
        async superRevealPassword(which, loginPassword, code) {
            const factors = (await this.mfaFactors()).filter(f => f.status === 'verified');
            if (!factors.length) throw new Error('No authenticator app is set up for this login (Security tab).');
            await this.mfaConfirm(factors[0].id, code);
            return rpc('bm_super_reveal_password', { which: which, login_password: String(loginPassword || '') });
        },
        async getBottomStatus() { return rpc('bm_admin_bottom_status', {}); },
        async mixingRange(opts) { opts = opts || {}; return rpc('bm_admin_mixing_range', { from: opts.from || '', to: opts.to || '', q: String(opts.q || '').trim(), lot: opts.lot || '' }); },
        async searchMixingCode(code) { return rpc('bm_admin_mixing_search', { code: String(code || '').trim() }); },
        // --- Unloading: cancel the QR of a truck (password + reason) / Lab 2: open a composite by mixing code + date ---
        async cancelQr(truckId, reasonCode, note, password) { return rpc('bm_unloading_cancel_qr', { truck_id: truckId, reason_code: reasonCode, note: note || '', password: password }); },
        async getCompositeByCode(code, date) { return rpc('bm_lab2_composite_by_code', { code: String(code || '').trim(), date: date || null }); },
        async getSuperAlerts() { return rpc('bm_admin_super_alerts', {}); },
        async ackSuperAlerts() { return rpc('bm_admin_super_ack', {}); },
        // --- SUPER ADMIN (the server refuses everybody else) ---
        async superDetail(v) { return rpc('bm_super_truck_detail', v); },
        async superEditTruck(v) { return rpc('bm_super_edit_truck', v); },
        async superForceComposite(v) { return rpc('bm_super_force_composite', v); },
        async superReplaceQr(v) { return rpc('bm_super_replace_qr', v); },
        async superVoidComposite(v) { return rpc('bm_super_void_composite', v); },
        async superVoidTruck(v) { return rpc('bm_super_void_truck', v); },
        async superRestoreTruck(v) { return rpc('bm_super_restore_truck', v); },
        async superCancelQr(v) { return rpc('bm_super_cancel_qr', v); },
        async superBottom(v) { return rpc('bm_super_bottom', v); },
        async superOverride(v) { return rpc('bm_super_set_override', v); },
        async superLogins() { return rpc('bm_super_logins', {}); },
        async superLogs() { return rpc('bm_super_logs', {}); },
        async superIps() { return rpc('bm_super_ips', {}); },
        async superIpLabel(ip, label) { return rpc('bm_super_ip_label', { ip, label }); },
        async superIpLogs(ip, q, limit) { return rpc('bm_super_ip_logs', { ip: ip || null, q: q || null, limit: limit || 500 }); },
        async superConvertLot(v) { return rpc('bm_super_convert_lot', v); },
        async superMergeGroup(v) { return rpc('bm_super_merge_group', v); },
        /** every vendor entry incl. retired ones (Admin / Super Admin) */
        async getCompaniesAll() { return (await rpc('bm_list_companies', { include_retired: 'true' })) || []; },
        async superSetLogin(v) { return rpc('bm_super_set_login', v); },
        // --- SECOND STEP (authenticator app) --------------------------------------------------------------------------
        async mySecurity() { return rpc('bm_my_security', {}); },
        async mfaFactors() { const u = await authCall('GET', 'user', await getToken()); return (u.factors || []).filter(f => f.factor_type === 'totp'); },
        async mfaEnroll(name) { return authCall('POST', 'factors', await getToken(), { factor_type: 'totp', friendly_name: name || ('Authenticator ' + new Date().toISOString().slice(0, 10)), issuer: 'Biomass' }); },
        /** Confirm the app with the first code. The session becomes aal2 (tokens are replaced). */
        async mfaConfirm(factorId, code) {
            const token = await getToken();
            const ch = await authCall('POST', `factors/${factorId}/challenge`, token, {});
            const v = await authCall('POST', `factors/${factorId}/verify`, token, { challenge_id: ch.id, code: String(code || '').replace(/\s/g, '') });
            const s = loadSession();
            if (s) { s.access_token = v.access_token; s.refresh_token = v.refresh_token || s.refresh_token; s.expires_at = Date.now() + (Number(v.expires_in) || 3600) * 1000; saveSession(s); }
            return true;
        },
        async mfaRemove(factorId) { return authCall('DELETE', `factors/${factorId}`, await getToken()); },
        async superMfaOverview() { return rpc('bm_super_mfa_overview', {}); },
        async superMfaSet(on, reason) { return rpc('bm_super_mfa_set', { on: !!on, reason: reason }); },
        async superMfaExempt(username, exempt, reason) { return rpc('bm_super_mfa_exempt', { username: username, exempt: !!exempt, reason: reason }); },
        // --- TRUSTED DEVICES (Super Admin) -----------------------------------------------------------------------------
        async deviceCheck() { const r = await checkDevice(); const s = loadSession(); if (s && s.user) { s.user.device = r; saveSession(s); } return r; },
        async deviceRequest(name) { return rpc('bm_device_request', { token: deviceToken(), name: name, site: siteName() }); },
        deviceId: deviceId, siteName: siteName,
        async recoveryStatus() { return rpc('bm_super_recovery_status', {}); },
        async recoverySet(reason) { return rpc('bm_super_recovery_set', { reason: reason }); },
        async deviceRecover(code, name) { const r = await rpc('bm_device_recover', { code: code, name: name, token: deviceToken(), site: siteName() }); if (r && r.success) await this.deviceCheck(); return r; },
        async deviceList() { return rpc('bm_super_device_list', { token: deviceToken() }); },
        async deviceTrust(name, reason) { const r = await rpc('bm_super_device_trust', { token: deviceToken(), name: name, reason: reason, site: siteName() }); await this.deviceCheck(); return r; },
        async deviceDecide(id, action, reason, name) { return rpc('bm_super_device_decide', { id: id, action: action, reason: reason, name: name || undefined, token: deviceToken() }); },
        async loginLock(username, on, reason) { return rpc('bm_super_login_lock', { username: username, on: !!on, reason: reason }); },
        async loginLockAll(on, reason) { return rpc('bm_super_login_lock', { all: true, on: !!on, reason: reason }); },
        async deviceActivity(id) { return rpc('bm_super_device_activity', { id: id }); },
        async lockSet(on, reason) { return rpc('bm_super_lock_set', { on: !!on, reason: reason }); },
        async superIpRangeLabel(range, label) { return rpc('bm_super_ip_range_label', { range: range, label: label }); },
        async superHealth() { return rpc('bm_super_health', {}); },
        async superHealthFix(v) { return rpc('bm_super_health_fix', v); },
        async mixingSearch(code) { return rpc('bm_admin_mixing_search', { code: String(code || '').trim() }); },
        /** Re-check the signed-in person's password (Super Admin edit session) without changing the current session. */
        async verifyPassword(password) {
            const u = this.getCurrentUser();
            if (!u) return false;
            try {
                const r = await _nativeFetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
                    method: 'POST', headers: { 'apikey': SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email: `${u.username}@${LOGIN_EMAIL_DOMAIN}`, password: String(password) })
                });
                return r.ok;
            } catch (e) { return false; }
        },
        // --- SUPER ADMIN (older) ---
        async superFind(q, from, to) { return rpc('bm_super_find', { q: String(q || '').trim(), from: from || null, to: to || null }); },
        async superFeedLab1(v) { return rpc('bm_super_feed_lab1', v); },
        async superFeedComposite(v) { return rpc('bm_super_feed_composite', v); },
        async superLogAction(action, details) { try { return await rpc('bm_super_log_action', { action, details: String(details || '').slice(0, 700) }); } catch (e) { console.warn('log failed', e); } },
        async getCompositeBatchByGroupCode(groupCode, date) { return rpc('bm_lab2_get_batch', { group_code: groupCode, date: date || null }); },
        async getCompositeDetails(code) { return rpc('bm_get_composite_details', { code }); },
        /** Lab 2 enters the AIR-DRIED values; the database calculates TM, X and the ARB values. v = {ad_moisture, ad_gcv, ad_ash, ad_sulphur?, ad_vm?} */
        async submitCompositeResult(code, v, overrideReason, editPassword) {
            const p = { code, override_reason: overrideReason || '' };
            if (editPassword) p.edit_password = editPassword;        // Admin corrections need the Admin edit password (checked by the server)
            ['ad_moisture', 'ad_gcv', 'ad_ash', 'ad_sulphur', 'ad_vm'].forEach(k => { if (v && v[k] !== undefined && v[k] !== null && v[k] !== '') p[k] = String(v[k]); });
            const res = await rpc('bm_submit_composite_result', p);
            if (overrideReason && res && res.success === false) throw new Error(res.message || 'The correction was not saved.');
            return res;
        },
        async getLab2History() { return (await rpc('bm_get_lab2_history', {})) || []; },

        // --- ADMIN --------------------------------------------------------------------
        async getCompositeBatches() { return (await rpc('bm_admin_composites', {})) || []; },

        async updateRefereeChallenge(compositeRefId, payload) {
            const p = { composite_ref_id: compositeRefId };
            if (payload.vendorGcv !== undefined)    p.vendorGcv = payload.vendorGcv === '' ? '' : String(payload.vendorGcv);
            if (payload.refereeGcv !== undefined)   p.refereeGcv = payload.refereeGcv === '' ? '' : String(payload.refereeGcv);
            if (payload.refereeStatus !== undefined) p.refereeStatus = payload.refereeStatus;
            if (payload.overrideReason) p.override_reason = payload.overrideReason;
            return rpc('bm_admin_update_referee', p);
        },

        async getAllDashboardData() {
            const d = await rpc('bm_admin_dashboard', {});
            return { trucks: d.trucks || [], lab1: d.lab1 || [], composites: d.composites || [], bottom_trucks: d.bottom_trucks || [] };
        },

        async getAdminReport(companyName, date, dateTo) {
            const d = await rpc('bm_admin_dashboard', { company: companyName, from: date, to: dateTo || date });
            const lab1Map = {};
            (d.lab1 || []).forEach(r => { lab1Map[r.sample1_barcode_id] = r; });
            const compByBarcode = {};
            (d.composites || []).forEach(c => { compByBarcode[c.composite_barcode_id] = c; });
            const self = this;
            // a truck whose bottom sample was taken is reported under the mixing group of its BOTTOM sample (newest bottom sample first), never its original group
            const bottomOf = {};
            (d.bottom_trucks || []).forEach(b => { if (b.bottom_of && !bottomOf[b.bottom_of]) bottomOf[b.bottom_of] = b; });

            const reportRows = (d.trucks || []).map(truck => {
                const l1 = lab1Map[truck.sample1_barcode_id] || {};
                // exact link stamped when Lab-2 created the composite (no fuzzy group-code matching)
                const composite = truck.composite_barcode_id ? compByBarcode[truck.composite_barcode_id] : null;
                const moistureVal = num(l1.moisture_pct);
                // the server decides (LOT4 trucks are never rejected for moisture)
                const acceptance = truck.acceptance_status || self.evaluateAcceptance(moistureVal);
                const hasGcv = composite && composite.gcv_value !== null && composite.gcv_value !== undefined;
                const hasAsh = composite && composite.ash_pct !== null && composite.ash_pct !== undefined;
                const rejectionReason = acceptance === 'CANCELLED' ? ('QR cancelled: ' + (truck.cancel_reason || ''))
                    : acceptance === 'REJECTED'
                    ? (moistureVal !== null ? `Moisture ${moistureVal}% ≥ ${MOISTURE_REJECT_LIMIT.toFixed(1)}% limit` : 'REJECTED')
                    : acceptance === 'ACCEPTED' ? (isLot4(truck.lot) ? 'Accepted (Lot-4: no moisture rejection)' : `Passed (Moisture < ${MOISTURE_REJECT_LIMIT.toFixed(1)}%)`) : 'Pending Moisture Test';
                const chVal = truck.invoice_no || truck.challan_no || '';
                return {
                    truck_id: truck.truck_id, truck_reg_number: truck.truck_reg_number,
                    invoice_no: chVal, challan_no: chVal,
                    po_number: truck.po_number || '', entry_date: truck.entry_date || null,
                    acceptance_status: acceptance, rejection_reason: rejectionReason, cancel_reason: truck.cancel_reason || null,
                    mixing_group_code: bottomOf[truck.truck_id] ? (bottomOf[truck.truck_id].daily_group_code || '') : (truck.daily_group_code || ''),
                    driver_name: truck.driver_name, entry_time: truck.entry_time,
                    has_photo: !!truck.has_photo,
                    lot: truck.lot || 'LOT2/3', excluded_from_mix: !!truck.excluded_from_mix,
                    gross_weight: num(truck.gross_weight), tare_weight: num(truck.tare_weight),
                    net_weight: num(truck.net_weight) || 0,                      // the weight as actually weighed, rejected or not
                    sample1_barcode: truck.sample1_barcode_id,
                    composite_barcode: composite ? (composite.composite_barcode_id || composite.composite_ref_id) : null,
                    gcv_value: hasGcv ? Number(composite.gcv_value) : null,
                    ash_pct: hasAsh ? Number(composite.ash_pct) : null,
                    tm: composite && composite.tm_value != null ? Number(composite.tm_value) : null,
                    ad_moisture: composite && composite.ad_moisture != null ? Number(composite.ad_moisture) : null,
                    arb_sulphur: composite && composite.arb_sulphur != null ? Number(composite.arb_sulphur) : null,
                    arb_vm: composite && composite.arb_vm != null ? Number(composite.arb_vm) : null,
                    vendor_gcv: composite && composite.vendor_gcv != null ? Number(composite.vendor_gcv) : null,
                    referee_gcv: composite && composite.referee_gcv != null ? Number(composite.referee_gcv) : null,
                    referee_status: composite ? (composite.referee_status || null) : null,
                    lab2_tested_at: composite ? composite.tested_at : null,
                    moisture_pct: moistureVal, fineness_value: num(l1.fineness_value), lab1_tested_at: l1.tested_at ?? null
                };
            });

            let totalNetWeight = 0, sumMoisture = 0, sumFineness = 0, moistureCount = 0, finenessCount = 0, acceptedCount = 0, rejectedCount = 0, cancelledCount = 0;
            reportRows.forEach(r => {
                if (r.acceptance_status === 'CANCELLED') cancelledCount++;
                if (r.acceptance_status === 'ACCEPTED') acceptedCount++;
                if (r.acceptance_status === 'REJECTED') rejectedCount++;
                totalNetWeight += r.net_weight;
                if (r.moisture_pct !== null) { sumMoisture += r.moisture_pct; moistureCount++; }
                if (r.fineness_value !== null) { sumFineness += r.fineness_value; finenessCount++; }
            });
            const seen = new Set(); let sumGcv = 0, sumAsh = 0, compositeCount = 0, sumS = 0, sumVm = 0, lot4Count = 0;
            const tmList = [], adList = [];
            reportRows.forEach(r => {
                if (!r.composite_barcode || seen.has(r.composite_barcode)) return;
                seen.add(r.composite_barcode);
                const comp = compByBarcode[r.composite_barcode];
                if (comp && comp.gcv_value !== null && comp.gcv_value !== undefined) {
                    sumGcv += Number(comp.gcv_value); sumAsh += Number(comp.ash_pct); compositeCount++;
                    if (comp.arb_sulphur != null) { sumS += Number(comp.arb_sulphur); sumVm += Number(comp.arb_vm); lot4Count++; }
                }
                // the vendor's TM: the composites of the trucks that are in the normal mixture (a bottom-sampled truck has its own composite)
                if (!r.excluded_from_mix && comp && comp.tm_value != null) tmList.push(Number(comp.tm_value));
                if (!r.excluded_from_mix && comp && comp.ad_moisture != null) adList.push(Number(comp.ad_moisture));
            });
            const hasLot4 = reportRows.some(r => isLot4(r.lot));
            return {
                company_name: companyName, date, date_to: dateTo || date, rows: reportRows,
                summary: {
                    truck_count: reportRows.length, accepted_count: acceptedCount, rejected_count: rejectedCount, cancelled_count: cancelledCount,
                    total_net_weight: totalNetWeight,
                    avg_moisture: moistureCount > 0 ? Number((sumMoisture / moistureCount).toFixed(2)) : null,
                    tm: tmList.length ? Number((tmList.reduce((a, b) => a + b, 0) / tmList.length).toFixed(2)) : null,
                    ad_moisture: adList.length ? Number((adList.reduce((a, b) => a + b, 0) / adList.length).toFixed(2)) : null,
                    has_lot4: hasLot4,
                    avg_sulphur: lot4Count > 0 ? Number((sumS / lot4Count).toFixed(2)) : null,
                    avg_vm: lot4Count > 0 ? Number((sumVm / lot4Count).toFixed(2)) : null,
                    avg_fineness: finenessCount > 0 ? Number((sumFineness / finenessCount).toFixed(2)) : null,
                    avg_gcv: compositeCount > 0 ? Number((sumGcv / compositeCount).toFixed(0)) : null,
                    avg_ash: compositeCount > 0 ? Number((sumAsh / compositeCount).toFixed(2)) : null
                }
            };
        },

        // --- COMMERCIAL LOGISTICS REPORT (no lab metrics beyond accept/reject) --------
        async getLogisticsWeightReport({ period, date, companyName }) {
            const refYmd = toYMD(date) || todayIST();
            let startDateStr, endDateStr;
            if (period === 'week') { startDateStr = addDaysYMD(refYmd, -6); endDateStr = refYmd; }
            else if (period === 'month') {
                const [y, m] = refYmd.split('-').map(Number);
                startDateStr = `${y}-${pad2(m)}-01`;
                endDateStr = ymdFromUTCFields(new Date(Date.UTC(y, m, 0)));
            } else { startDateStr = refYmd; endDateStr = refYmd; }

            let trucks = (await rpc('bm_get_trucks', { from: startDateStr, to: endDateStr })) || [];
            if (companyName && companyName !== 'ALL') trucks = trucks.filter(t => t.company_name === companyName);

            let unloadedCount = 0, totalGrossWeight = 0, totalNetWeight = 0, approvedCount = 0, rejectedCount = 0, pendingCount = 0;
            const companyBreakdown = {};
            const rows = trucks.map(t => {
                const status = t.acceptance_status || this.evaluateAcceptance(num(t.moisture_pct));
                const g = Number(t.gross_weight) || 0, tr = Number(t.tare_weight) || 0;
                const isUnloaded = tr > 0;
                const net = (g > 0 && tr > 0 && g > tr) ? (g - tr) : (Number(t.net_weight) || 0);
                totalGrossWeight += g;
                if (isUnloaded) { unloadedCount++; totalNetWeight += net; }
                if (status === 'ACCEPTED') approvedCount++; else if (status === 'REJECTED' || status === 'CANCELLED') rejectedCount++; else pendingCount++;
                const cName = t.company_name || 'Unknown';
                const cb = companyBreakdown[cName] || (companyBreakdown[cName] = {
                    company_name: cName, total_trucks: 0, unloaded_trucks: 0, gross_weight: 0, net_weight: 0,
                    approved_count: 0, rejected_count: 0, pending_count: 0 });
                cb.total_trucks++; cb.gross_weight += g;
                if (isUnloaded) { cb.unloaded_trucks++; cb.net_weight += net; }
                if (status === 'ACCEPTED') cb.approved_count++; else if (status === 'REJECTED' || status === 'CANCELLED') cb.rejected_count++; else cb.pending_count++;
                return {
                    truck_id: t.truck_id, entry_date: t.entry_date, entry_time: t.entry_time, company_name: t.company_name,
                    truck_reg_number: t.truck_reg_number, invoice_no: t.invoice_no || t.challan_no || '', driver_name: t.driver_name,
                    gross_weight: g, tare_weight: tr, net_weight: net, is_unloaded: isUnloaded, acceptance_status: status, cancel_reason: t.cancel_reason || null
                };
            });
            return {
                period, date, start_date: startDateStr, end_date: endDateStr, company_filter: companyName || 'ALL',
                summary: {
                    total_trucks: trucks.length, unloaded_trucks: unloadedCount,
                    total_gross_weight_kg: totalGrossWeight, total_gross_weight_mt: Number((totalGrossWeight / 1000).toFixed(2)),
                    total_net_weight_kg: totalNetWeight, total_net_weight_mt: Number((totalNetWeight / 1000).toFixed(2)),
                    approved_trucks: approvedCount, rejected_trucks: rejectedCount, pending_trucks: pendingCount
                },
                company_breakdown: Object.values(companyBreakdown), rows
            };
        },

        async inspectBarcode(code) { return rpc('bm_admin_inspect', { code: String(code || '').trim() }); },

        // --- READER TRAINING (Admin) / learned examples (every Lab-1 device) -------------------------------
        async trainingList(status) { return rpc('bm_admin_training_list', { status: status || 'PENDING' }); },
        async trainingMark(ids, status) { return rpc('bm_admin_training_mark', { ids: ids, status: status }); },
        async trainingCollect(on) { return rpc('bm_admin_training_collect', { collect: !!on }); },
        async publishTemplates(examples, sampleIds, note) { return rpc('bm_admin_templates_publish', { examples: examples, sample_ids: sampleIds || [], note: note || '' }); },
        async activateTemplates(version) { return rpc('bm_admin_templates_activate', { version: version || 0 }); },
        async getReaderTemplates(haveVersion) { return rpc('bm_get_reader_templates', { have_version: haveVersion == null ? -1 : haveVersion }); },
        async trainingSpace() { return rpc('bm_admin_training_space', {}); },
        async trainingExamples(ids) { return (await rpc('bm_admin_training_examples', { ids: ids })) || []; },
        /** Delete the training photos at once. scope: 'done' (learned + rejected samples) or 'all'. Files first, then the samples are marked (the database refuses to mark a file that still exists). */
        async deleteTrainingPhotos(scope, onProgress, onlyIds) {
            const plan = await rpc('bm_admin_training_delete_plan', { scope: scope });
            // onlyIds (a Set of sample ids): delete ONLY these - used after a training-set download, so nothing that was not in the zip is ever removed
            const keep = (x) => !onlyIds || onlyIds.has(Number(x && x.id !== undefined ? x.id : x));
            const files = (plan.files || []).filter(keep), ids = (plan.detach || []).concat(plan.missing || []).filter(keep);
            let done = 0, failed = 0, freed = 0; const gone = [];
            for (let i = 0; i < files.length; i++) {
                const it = files[i];
                try {
                    const token = await getToken();
                    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${EVIDENCE_BUCKET}/${String(it.path).slice(3)}`, { method: 'DELETE', headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${token}` } });
                    if (!res.ok && res.status !== 404) throw new Error('Storage refused the delete (HTTP ' + res.status + ')');
                    gone.push(it.id); done++; freed += Number(it.bytes) || 0;
                } catch (e) { failed++; console.warn('Could not remove training photo', it.path, e); }
                if (onProgress) onProgress(i + 1, files.length);
            }
            const mark = gone.concat(ids);
            for (let i = 0; i < mark.length; i += 500) await rpc('bm_admin_training_mark_deleted', { ids: mark.slice(i, i + 500) });
            return { done, failed, freed, detached: ids.length };
        },

        /** A stored photo as something an <img> can show: 'ev/..' paths come from the private Storage bucket (Admin only), old ones are data: URLs. */
        async loadStoredPhoto(v) {
            if (!v || String(v).startsWith('purged:')) throw new Error('The photo is no longer stored');
            if (!String(v).startsWith('ev/')) return v;
            const token = await getToken();
            const res = await fetch(`${SUPABASE_URL}/storage/v1/object/authenticated/${EVIDENCE_BUCKET}/${String(v).slice(3)}`, { headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${token}` } });
            if (!res.ok) throw new Error('The photo file could not be loaded from Storage (HTTP ' + res.status + ').');
            return URL.createObjectURL(await res.blob());
        },

        /** Evidence photos are NOT bulk-loaded. kind: truck | moisture | fineness_initial | fineness_final. Admin only. */
        async getEvidencePhoto(kind, id) {
            const r = await rpc('bm_admin_photo', { kind, id });
            const v = r ? r.photo : null;
            if (v && String(v).startsWith('purged:')) throw new Error('This photo was deleted on ' + String(v).slice(7) + ' to free storage space (the record itself is unchanged).');
            if (!v || !String(v).startsWith('ev/')) return v;            // empty, or an older photo stored inside the record
            const token = await getToken();
            const res = await fetch(`${SUPABASE_URL}/storage/v1/object/authenticated/${EVIDENCE_BUCKET}/${String(v).slice(3)}`,
                                    { headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${token}` } });
            if (!res.ok) throw new Error('The photo file could not be loaded from Storage (HTTP ' + res.status + ').');
            return URL.createObjectURL(await res.blob());
        },

        // --- STORAGE SPACE (Admin): keep the photo bucket under its limit ---------------------------------
        async getStorageStatus() { const s = await rpc('bm_admin_storage_status', {}); return Object.assign({ limit: STORAGE_LIMIT_BYTES }, s); },

        /** Which of the OLDEST photos would have to go to bring usage down to targetPercent of the limit?
         *  Never touches photos newer than keepDays or those of a lot with an open referee challenge (the database decides that). */
        async planPhotoCleanup(opts) {
            const o = Object.assign({ targetPercent: 75, keepDays: 60 }, opts || {});
            const st = await this.getStorageStatus();
            const need = st.bytes - st.limit * o.targetPercent / 100;
            if (need <= 0) return { status: st, items: [], freeBytes: 0, need: 0, enough: true, keepDays: o.keepDays, targetPercent: o.targetPercent };
            const cand = (await rpc('bm_admin_photo_purge_candidates', { keep_days: o.keepDays, limit: 50000 })) || [];
            const items = []; let free = 0;
            for (const c of cand) { if (free >= need) break; items.push(c); free += Number(c.bytes) || 0; }
            return { status: st, items, freeBytes: free, need, enough: free >= need, keepDays: o.keepDays, targetPercent: o.targetPercent };
        },

        /** Delete the planned photos: file first, then the record is marked 'purged:<date>' (the database refuses to mark a file that still exists). */
        async runPhotoCleanup(items, onProgress) {
            let done = 0, failed = 0, freed = 0;
            for (let i = 0; i < items.length; i++) {
                const it = items[i];
                try {
                    const token = await getToken();
                    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${EVIDENCE_BUCKET}/${String(it.path).slice(3)}`,
                                            { method: 'DELETE', headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${token}` } });
                    if (!res.ok && res.status !== 404) throw new Error('Storage refused the delete (HTTP ' + res.status + ')');
                    await rpc('bm_admin_mark_photo_purged', { kind: it.kind, id: it.id, path: it.path });
                    done++; freed += Number(it.bytes) || 0;
                } catch (e) { failed++; console.warn('Could not remove photo', it.path, e); }
                if (onProgress) onProgress(i + 1, items.length);
            }
            if (done) {
                try {
                    await rpc('bm_log_activity', { action: 'PHOTOS_PURGED', details: `${done} old photo(s) deleted to free about ${(freed / 1048576).toFixed(1)} MB of storage (oldest ${String(items[0].created).slice(0, 10)}). Not removed: ${failed}.` });
                } catch (e) { /* the log line is a courtesy; the cleanup itself already happened */ }
            }
            return { done, failed, freed };
        },

        // --- AUDIT LOG ----------------------------------------------------------------
        async logActivity(actionName, detailsText) {
            const user = this.getCurrentUser();
            if (!user) throw new Error('Not logged in');
            return rpc('bm_log_activity', { action: actionName, details: detailsText });
        },
        async exceptionsRange(o) { o = o || {}; return rpc('bm_admin_exceptions', { from: o.from || '', to: o.to || '', status: o.status || 'open', q: String(o.q || '').trim() }); },
        async ackLogs(ids) { return rpc('bm_admin_ack_logs', { ids: ids || [] }); },
        async getActivityLogs() { return (await rpc('bm_admin_logs', {})) || []; },

        // --- HEALTH -------------------------------------------------------------------------
        async getSupabaseHealth() {
            const t0 = performance.now();
            try {
                const h = await rpc('bm_admin_health', {});
                return Object.assign({}, h, { latency_ms: Math.round(performance.now() - t0) });
            } catch (e) { return { success: false, error: e.message }; }
        },

        resetLocalDB() {
            alert('Database reset is not available. Use the Supabase dashboard (SQL editor) if data must be cleared.');
        }
    };

})();
