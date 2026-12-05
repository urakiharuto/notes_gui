// 入口の裏方。画面のファイル（app/web・app/core・app/vendor・labkb/ui）を、非公開のリポジトリから
// GitHub の API で取って端末に残し、`./src/…` として配る。公開する場所に置くのは、この入口（index.html と sw.js）だけ。
//
// - トークンはここに残さない。取りに行くときだけ、画面（入口か、開いた画面）から受け取る
// - 取ったものは版ごとに比べ、変わったファイルだけ取り直す。新しい画面は、次に開いたときから使われる
// - 電波が無ければ、残してあるもので開く

const CACHE = 'lab-loader-v4';
const LIST = '__files.json';                    // 残してあるファイルの一覧（パス → GitHub の blob の sha）
const VERSION = '__version.json';               // 端末にある画面の版（枝・木の sha・取った時刻）
const WANT = ['app/web/', 'app/core/', 'app/vendor/', 'labkb/ui/'];
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
};
const SRC = new URL('./src/', self.registration.scope).pathname;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  // 更新を頼む処理が無い旧画面も取り直せるようにする。設定（localStorage）は残す。
  for (const name of await caches.keys()) {
    if (name.startsWith('lab-loader-') && name !== CACHE) await caches.delete(name);
  }
  await self.clients.claim();
})()));

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin || !url.pathname.startsWith(SRC)) return;
  e.respondWith((async () => {
    let rel = decodeURIComponent(url.pathname.slice(SRC.length));
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    const hit = await (await caches.open(CACHE)).match(SRC + rel);
    if (hit) return hit;
    if (e.request.mode === 'navigate') return Response.redirect(self.registration.scope, 302);
    return new Response('この端末にまだありません: ' + rel, { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  })());
});

self.addEventListener('message', e => {
  const m = e.data || {};
  if (m.t !== 'update') return;
  const port = e.ports[0];
  const say = (/** @type {any} */ x) => { if (port) port.postMessage(x); };
  e.waitUntil(update(m, msg => say({ t: 'progress', msg }))
    .then(result => say({ t: 'done', ...result }))
    .catch(err => say({ t: 'error', status: err.status || 0, message: String(err.message || err) })));
});

let running = null;

/** @param {{token: string, repo: string, ref?: string, api?: string}} m @param {(msg: string) => void} progress */
function update(m, progress) {
  if (running) {
    const active = running;
    if (active.source.repo === m.repo && active.source.ref === m.ref &&
        active.source.api === m.api && active.source.token === m.token) {
      active.listeners.add(progress);
      if (active.last) progress(active.last);
      return active.result;
    }
    return active.result.catch(() => {}).then(() => update(m, progress));
  }
  const listeners = new Set([progress]);
  const active = { source: m, listeners, last: '', result: run(m, msg => {
    active.last = msg;
    for (const listener of listeners) listener(msg);
  }).finally(() => { running = null; }) };
  running = active;
  return active.result;
}

/** @param {{token: string, repo: string, ref?: string, api?: string}} m @param {(msg: string) => void} progress */
async function run(m, progress) {
  const api = (m.api || 'https://api.github.com').replace(/\/$/, '');
  const get = async (/** @type {string} */ p) => {
    const res = await fetch(api + p, { cache: 'no-store', signal: AbortSignal.timeout(8000), headers: {
      Accept: 'application/vnd.github+json', Authorization: `Bearer ${m.token}`, 'X-GitHub-Api-Version': '2022-11-28' } });
    if (!res.ok) {
      let message = String(res.status);
      try { message = (await res.json()).message || message; } catch { /* 本文が JSON でない */ }
      throw Object.assign(new Error(message), { status: res.status });
    }
    return res.json();
  };
  const defaultRef = async () => (await get(`/repos/${m.repo}`)).default_branch;
  const getTree = (/** @type {string} */ ref) => get(`/repos/${m.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
  let ref = m.ref || await defaultRef();
  let resetRef = false;
  let tree;
  try {
    tree = await getTree(ref);
  } catch (err) {
    if (!m.ref || err.status !== 404) throw err;
    ref = await defaultRef();
    if (ref === m.ref) throw err;
    tree = await getTree(ref);
    resetRef = true;
  }
  if (tree.truncated) throw new Error('リポジトリが大きすぎて、ファイルの一覧を1回で取れません');
  const cache = await caches.open(CACHE);
  const oldRes = await cache.match(SRC + LIST);
  /** @type {Record<string, string>} */
  const old = oldRes ? await oldRes.json() : {};
  /** @type {Record<string, string>} */
  const now = {};
  for (const e of tree.tree) {
    if (e.type === 'blob' && WANT.some(w => e.path.startsWith(w))) now[e.path] = e.sha;
  }
  if (!now['app/web/index.html']) throw new Error(`${m.repo} に画面のファイル（app/web/）がありません`);
  const todo = Object.keys(now).filter(p => old[p] !== now[p]);
  const responses = new Map();
  let next = 0;
  let failed = false;
  if (todo.length) progress(`0/${todo.length}`);
  const workers = Array.from({ length: Math.min(8, todo.length) }, async () => {
    try {
      while (!failed && next < todo.length) {
        const p = todo[next++];
        const bytes = await getBlob(get, `/repos/${m.repo}/git/blobs/${now[p]}`);
        const ext = (p.match(/\.[^./]+$/) || [''])[0];
        responses.set(p, new Response(bytes, { headers: { 'Content-Type': TYPES[ext] || 'application/octet-stream' } }));
        progress(`${responses.size}/${todo.length}`);
      }
    } catch (err) {
      failed = true;
      throw err;
    }
  });
  const results = await Promise.allSettled(workers);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  // 初回は、必要なファイルを揃えてから画面を開けるようにする。
  const entry = 'app/web/index.html';
  for (const [p, response] of responses) if (p !== entry) await cache.put(SRC + p, response);
  if (responses.has(entry)) await cache.put(SRC + entry, responses.get(entry));
  for (const p of Object.keys(old)) if (!(p in now)) await cache.delete(SRC + p);
  await cache.put(SRC + LIST, new Response(JSON.stringify(now), { headers: { 'Content-Type': 'application/json' } }));
  // いま端末にある画面の版（設定に出す。更新が届いたかを確かめるため）
  const changed = todo.length;
  const version = await cache.match(SRC + VERSION);
  if (changed || !version || (resetRef && (await version.json()).ref !== ref)) {
    const v = { ref, tree: String(tree.sha || '').slice(0, 7), at: new Date().toISOString() };
    await cache.put(SRC + VERSION, new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } }));
  }
  return { changed, resetRef };
}

/** @param {(path: string) => Promise<any>} get @param {string} path */
async function getBlob(get, path) {
  for (let attempt = 0; ; attempt++) {
    try {
      const b = await get(path);
      return Uint8Array.from(atob(String(b.content).replace(/\s/g, '')), c => c.charCodeAt(0));
    } catch (err) {
      const transient = err.status === 408 || err.status >= 500 ||
        err instanceof TypeError || err instanceof SyntaxError || err.name === 'TimeoutError';
      if (!transient || attempt === 2) throw err;
      await new Promise(resolve => setTimeout(resolve, 300 * 2 ** attempt));
    }
  }
}
