/* ديوان القضايا — نسخ ملفات المكتب إلى ون درايف المكتب (07/12/2026، قرار عبدالله: «ون درايف المكتب»)
   للمالك وحده. يقرأ قائمة الملفات (جدول files) ويرفع إلى مجلد «نسخة الديوان» في ون درايف ما أُضيف أو تغيّر منذ آخر نسخة فقط.
   - لا يقرأ جدول docs أبداً (فسجلات القضايا الكبيرة vip/… لا تدخل)، إلا وثيقة واحدة: vip/backupExclude (قائمة المجلدات المستثناة،
     يقرؤها المالك وحده بحكم 0012)؛ إن تعذّرت قراءتها توقفت النسخة كلها.
   - قبل الرفع يتأكد أن لا ملف مرشحاً تحت مجلد مستثنى (أعداد فقط، بلا أسماء)، وإلا توقف.
   - الدخول إلى Microsoft بنافذة منبثقة (رمز تفويض + PKCE، تطبيق «صفحة واحدة» يسجّله عبدالله في Microsoft 365)؛ رمز الوصول في الذاكرة فقط.
   - ما نُسخ يُحفظ في ون درايف نفسه: «نسخة الديوان/قائمة النسخة.json» (المسار ← البصمة)، فيُستأنف ما انقطع ولا يُعاد ما نُسخ.
   - في الديوان يُسجَّل office/filesCopy.od = {at, files, bytes, skipped, failed} بلا أسماء، لتنبيه التأخر. */
(function (root) {
  "use strict";
  const GRAPH = "https://graph.microsoft.com/v1.0";
  const SMALL = 4 * 1024 * 1024;              // ما دونه يُرفع بطلب واحد
  const CHUNK = 320 * 1024 * 32;              // 10 MiB: مضاعف 320 KiB كما يشترط Graph
  const BAD = /["*:<>?\\|#%\u0000-\u001f]/g;   // محارف لا يقبلها ون درايف في الأسماء
  const MANIFEST = "قائمة النسخة.json";

  const keyOf = (r) => r.sha256 || `${r.size || 0}@${r.modified_at || ""}`;
  const normFolder = (p) => String(p || "").trim().replace(/^\/+|\/+$/g, "");
  const under = (path, folder) => { const f = normFolder(folder); return !!f && (path === f || path.startsWith(f + "/")); };
  const odPath = (folder, path) => [folder, ...String(path).split("/")].map(s => s.replace(BAD, "-").replace(/[. ]+$/, "") || "-").map(encodeURIComponent).join("/");

  // ---------------------------------------------------------------- الخطة: ماذا يُنسخ (منطق صرف يُختبر بلا شبكة)
  function plan(rows, done, exclude){
    const ex = (exclude || []).map(normFolder).filter(Boolean);
    const todo = [], same = []; let skipped = 0;
    for (const r of rows) {
      if (ex.some(f => under(r.path, f))) { skipped++; continue; }
      (done[r.path] === keyOf(r) ? same : todo).push(r);
    }
    // الحارس: لا شيء من المرشحين تحت مجلد مستثنى (لو اختلّ الترشيح لأي سبب)
    const leaked = todo.filter(r => ex.some(f => under(r.path, f))).length;
    return {todo, same: same.length, skipped, leaked, bytes: todo.reduce((a, r) => a + (r.size || 0), 0)};
  }

  // ---------------------------------------------------------------- Graph
  function graphClient(getToken, fetchImpl){
    const f = fetchImpl || root.fetch.bind(root);
    async function call(url, opt = {}, tries = 0){
      const auth = opt.noAuth ? {} : {Authorization: "Bearer " + await getToken()};
      const res = await f(url.startsWith("http") ? url : GRAPH + url, {...opt, headers: {...auth, ...(opt.headers || {})}});
      if ((res.status === 429 || res.status >= 500) && tries < 5) {
        const wait = Math.min(60, +(res.headers?.get?.("Retry-After")) || 2 ** tries) * 1000;
        await new Promise(r => setTimeout(r, opt.fastRetry ? 1 : wait)); return call(url, opt, tries + 1);
      }
      return res;
    }
    return {
      async getJson(folder, name){ const r = await call(`/me/drive/root:/${odPath(folder, name)}:/content`); if (r.status === 404) return null; if (!r.ok) throw new Error("graph " + r.status); return r.json(); },
      async put(folder, path, blob){
        const p = odPath(folder, path);
        if (blob.size <= SMALL) { const r = await call(`/me/drive/root:/${p}:/content`, {method: "PUT", body: blob, headers: {"Content-Type": "application/octet-stream"}}); if (!r.ok) throw new Error("graph " + r.status); return; }
        const s = await call(`/me/drive/root:/${p}:/createUploadSession`, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({item: {"@microsoft.graph.conflictBehavior": "replace"}})});
        if (!s.ok) throw new Error("graph session " + s.status); const {uploadUrl} = await s.json();
        for (let at = 0; at < blob.size; at += CHUNK) {
          const end = Math.min(blob.size, at + CHUNK);
          // رابط الجلسة لا يُرسل معه رمز الوصول (توثيق Graph)
          const r = await call(uploadUrl, {method: "PUT", noAuth: true, body: blob.slice(at, end), headers: {"Content-Range": `bytes ${at}-${end - 1}/${blob.size}`}});
          if (!(r.status === 202 || r.status === 200 || r.status === 201)) throw new Error("graph chunk " + r.status);
        }
      },
      async putJson(folder, name, obj){ const r = await call(`/me/drive/root:/${odPath(folder, name)}:/content`, {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify(obj)}); if (!r.ok) throw new Error("graph " + r.status); }
    };
  }

  // ---------------------------------------------------------------- التشغيل
  // deps: {isOwner(), readExclude() → [مجلدات] أو يرمي، listFiles() → [{path,size,sha256,modified_at}], download(path) → Blob,
  //        graph (graphClient), folder, record({at,files,bytes,skipped,failed}), say(text), stop() → true لإيقاف}
  async function run(d){
    const say = d.say || (() => {});
    if (!(await d.isOwner())) throw new Error("للمالك وحده.");
    let exclude; try { exclude = await d.readExclude(); } catch { throw new Error("تعذّرت قراءة قائمة المجلدات المستثناة؛ لم يُنسخ شيء."); }
    if (!Array.isArray(exclude)) throw new Error("قائمة المجلدات المستثناة غير صالحة؛ لم يُنسخ شيء.");
    say("يقرأ قائمة الملفات…"); const rows = await d.listFiles();
    const prev = (await d.graph.getJson(d.folder, MANIFEST)) || {files: {}};
    const done = {...(prev.files || {})};
    const P = plan(rows, done, exclude);
    if (P.leaked) throw new Error(`توقفت النسخة: ${P.leaked} ملف مرشح تحت مجلد مستثنى.`);
    say(`للنسخ ${P.todo.length} ملف، ومنسوخ سابقاً ${P.same}، ومستثنى ${P.skipped}.`);
    let n = 0, bytes = 0, failed = 0;
    const save = () => d.graph.putJson(d.folder, MANIFEST, {v: 1, at: new Date().toISOString(), files: done});
    for (const r of P.todo) {
      if (d.stop?.()) break;
      n++; say(`ينسخ ${n} من ${P.todo.length}…`);
      try { const blob = await d.download(r.path); await d.graph.put(d.folder, r.path, blob); done[r.path] = keyOf(r); bytes += r.size || 0; }
      catch { failed++; }
      if (n % 50 === 0) await save();
    }
    await save();
    const out = {at: new Date().toISOString(), files: n - failed, bytes, skipped: P.skipped, failed, left: P.todo.length - n};
    try { await d.record?.(out); } catch {}
    return out;
  }

  // ---------------------------------------------------------------- الدخول إلى Microsoft (رمز تفويض + PKCE بنافذة منبثقة)
  const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  // (07/12) رمز التفويض وحده (للمزامنة التلقائية: الخادم يستبدله بسرّ التطبيق، فلا يمر الإذن الدائم بالمتصفح)
  async function authorizeCode({clientId, tenant, redirectUri, scope}){
    const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const code = await popupCode({clientId, tenant, redirectUri, scope, verifier}); return {code, verifier};
  }
  async function signIn({clientId, tenant, redirectUri}){
    const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const base = `https://login.microsoftonline.com/${encodeURIComponent(tenant || "organizations")}/oauth2/v2.0`;
    const scope = "Files.ReadWrite offline_access";
    const code = await popupCode({clientId, tenant, redirectUri, scope, verifier});
    const res = await fetch(`${base}/token`, {method: "POST", headers: {"Content-Type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({client_id: clientId, grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier, scope})});
    const j = await res.json(); if (!j.access_token) throw new Error("تعذّر الحصول على إذن ون درايف.");
    return tokenSet(j, base, clientId, scope);
  }
  async function popupCode({clientId, tenant, redirectUri, scope, verifier}){
    const state = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const base = `https://login.microsoftonline.com/${encodeURIComponent(tenant || "organizations")}/oauth2/v2.0`;
    const url = `${base}/authorize?` + new URLSearchParams({client_id: clientId, response_type: "code", redirect_uri: redirectUri, scope, state, code_challenge: challenge, code_challenge_method: "S256", prompt: "select_account"});
    const w = root.open(url, "diwan-ms-login", "width=520,height=680"); if (!w) throw new Error("المتصفح منع النافذة المنبثقة.");
    const code = await new Promise((ok, no) => {
      const t = setInterval(() => { if (w.closed) { clearInterval(t); root.removeEventListener("message", on); no(new Error("أُغلقت نافذة الدخول.")); } }, 500);
      function on(e){ if (e.origin !== location.origin || e.data?.type !== "diwan-ms-code") return; clearInterval(t); root.removeEventListener("message", on); try { w.close(); } catch {}
        if (e.data.state !== state) return no(new Error("رد دخول غير مطابق.")); if (e.data.error) return no(new Error("رفض الدخول: " + e.data.error)); ok(e.data.code); }
      root.addEventListener("message", on);
    });
    return code;
  }
  // رمز الوصول يعيش نحو ساعة، والنسخة الأولى (6 غ.ب) أطول: يُجدَّد برمز التجديد، وكلاهما في الذاكرة فقط ولا يُحفظان في أي مكان
  function tokenSet(j, base, clientId, scope){
    let tok = j.access_token, until = Date.now() + (j.expires_in || 3600) * 1000, refresh = j.refresh_token || null;
    return {async get(){
      if (Date.now() < until - 5 * 60 * 1000) return tok;
      if (!refresh) throw new Error("انتهى إذن ون درايف؛ ادخل مرة أخرى.");
      const r = await fetch(`${base}/token`, {method: "POST", headers: {"Content-Type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({client_id: clientId, grant_type: "refresh_token", refresh_token: refresh, scope})});
      const k = await r.json(); if (!k.access_token) throw new Error("انتهى إذن ون درايف؛ ادخل مرة أخرى.");
      tok = k.access_token; until = Date.now() + (k.expires_in || 3600) * 1000; refresh = k.refresh_token || refresh; return tok; }};
  }

  const api = {plan, run, graphClient, signIn, authorizeCode, odPath, keyOf, MANIFEST};
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.diwanOneDrive = api;
})(typeof window !== "undefined" ? window : globalThis);
