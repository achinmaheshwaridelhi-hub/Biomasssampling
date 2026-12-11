/*
 * Service worker: lets the app be installed on a phone / PC and open again when the connection drops.
 *
 * The page itself ALWAYS comes from the network first, so a new version published on GitHub reaches every worker the next
 * time they open the app. Program files and pictures open from the saved copy at once and are refreshed in the background
 * (a new ?v= number is a new file and is fetched straight away).
 * It never touches the database: only files from this site are handled, and only GET requests.
 */
const CACHE = 'biomass-shell-v1';

self.addEventListener('install', function (event) {
    event.waitUntil(
        caches.open(CACHE)
            .then(function (c) { return c.addAll(['./', 'manifest.webmanifest', 'icons/icon-192.png']); })
            .catch(function () { /* first load while offline: nothing to save yet */ })
            .then(function () { return self.skipWaiting(); })
    );
});

self.addEventListener('activate', function (event) {
    event.waitUntil(
        caches.keys()
            .then(function (keys) {
                return Promise.all(keys.filter(function (k) { return k.indexOf('biomass-shell-') === 0 && k !== CACHE; })
                    .map(function (k) { return caches.delete(k); }));
            })
            .then(function () { return self.clients.claim(); })
    );
});

self.addEventListener('fetch', function (event) {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;                                   // Supabase, CDNs: not ours
    // The ~8 MB offline reader engine keeps its own copy (see moisture-ocr.js): do not store it twice.
    if (/\/lib\/ocr\/(tess-core|tess-worker|eng-b64)\.js$/.test(url.pathname)) return;

    // program files and pictures: the saved copy at once, refreshed behind the scenes
    const quick = req.mode !== 'navigate' && !url.searchParams.has('nc') && (url.searchParams.has('v') || /\/(lib|assets|icons)\//.test(url.pathname));

    const fromNetwork = async function () {
            const res = await fetch(req, { cache: 'no-cache' });
            if (res && res.ok) {
                const copy = res.clone();
                caches.open(CACHE).then(function (c) {
                    // keep only the newest ?v= version of each file
                    c.keys().then(function (keys) {
                        keys.forEach(function (k) {
                            const ku = new URL(k.url);
                            if (ku.pathname === url.pathname && k.url !== req.url) c.delete(k);
                        });
                    });
                    return c.put(req, copy);
                }).catch(function () { /* storage full: still fine, we just have no fallback copy */ });
            }
            return res;
    };

    if (quick) {
        const fresh = fromNetwork();
        event.waitUntil(fresh.catch(function () { /* offline: the saved copy is used */ }));
        event.respondWith(caches.match(req).then(function (hit) { return hit || fresh; }));
        return;
    }

    event.respondWith((async function () {
        try {
            return await fromNetwork();
        } catch (err) {
            const hit = await caches.match(req) || (req.mode === 'navigate' ? await caches.match('./') : undefined);
            if (hit) return hit;
            throw err;
        }
    })());
});
