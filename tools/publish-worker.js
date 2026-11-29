/**
 * casblog 手机发布 Worker
 * ---------------------------------------------------------------
 * 部署：Cloudflare Dashboard → Workers & Pages → 创建 Worker → 粘贴本文件 → Deploy
 * 环境变量（Settings → Variables and Secrets）：
 *   GITHUB_TOKEN      fine-grained PAT，只给 casblog 仓库的 Contents: Read and write
 *   GITHUB_REPO       Cassian1220/casblog
 *   ADMIN_PASSWORD    你自己定的密码，随便一段长字符串
 *   BRANCH            main（可选，默认 main）
 *
 * 手机打开 worker 地址 → 输入密码 → 写标题正文 → 发布
 * 它会调 GitHub API 生成 content/posts/YYYY-MM-DD-slug.md，图片存 static/images/
 */

// ───────────────────────────── 工具函数 ─────────────────────────────

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

/** 北京时间的 YYYY-MM-DD / HHMM */
function nowCN() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return {
    date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    time: `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`,
  };
}

/** UTF-8 字符串 → base64，分块避免超长参数栈溢出 */
function b64utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function ghHeaders(env) {
  return {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "casblog-publisher",
    "X-GitHub-Api-Version": "2022-11-28",
    "content-type": "application/json",
  };
}

async function checkAuth(request, env) {
  if (!env.ADMIN_PASSWORD) {
    return { ok: false, res: json({ error: "服务端没有设置 ADMIN_PASSWORD" }, 500) };
  }
  const pwd = request.headers.get("x-admin-password") || "";
  if (pwd !== env.ADMIN_PASSWORD) {
    await new Promise((r) => setTimeout(r, 800)); // 拖慢暴力尝试
    return { ok: false, res: json({ error: "密码不对" }, 401) };
  }
  return { ok: true };
}

async function putFile(env, path, base64Content, message) {
  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${path}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: ghHeaders(env),
    body: JSON.stringify({
      message,
      content: base64Content,
      branch: env.BRANCH || "main",
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data && data.message ? data.message : `HTTP ${res.status}`;
    throw new Error(detail);
  }
  return data;
}

/** 清洗 slug：只留小写字母数字和连字符 */
function makeSlug(input, date) {
  const raw = (input || "").trim().toLowerCase();
  const s = raw
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  if (s) return s;
  return nowCN().time; // 没填就用时分，保证 URL 唯一且干净
}

// ───────────────────────────── 接口 ─────────────────────────────

async function handlePublish(request, env) {
  const auth = await checkAuth(request, env);
  if (!auth.ok) return auth.res;

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: "请求格式不对" }, 400);
  }

  const title = String(body.title || "").trim();
  if (!title) return json({ error: "标题不能为空" }, 400);

  const bodyText = String(body.body || "").trim();
  if (!bodyText) return json({ error: "正文不能为空" }, 400);

  const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || "") ? body.date : nowCN().date;
  const slug = makeSlug(body.slug, date);
  const fileName = `${date}-${slug}.md`;

  const tags = Array.isArray(body.tags)
    ? body.tags.map((t) => String(t).trim()).filter(Boolean)
    : String(body.tags || "")
        .split(/[,，\s]+/)
        .map((t) => t.trim())
        .filter(Boolean);

  const cover = String(body.cover || "").trim();
  const draft = body.draft === true;

  const fm = ["---"];
  fm.push(`title: ${JSON.stringify(title)}`);
  fm.push(`date: ${date}`);
  fm.push(`draft: ${draft ? "true" : "false"}`);
  if (tags.length) {
    fm.push("tags:");
    tags.forEach((t) => fm.push(`  - ${JSON.stringify(t)}`));
  }
  if (cover) {
    fm.push("cover:");
    fm.push(`  image: ${JSON.stringify(cover)}`);
    fm.push(`  alt: ${JSON.stringify(title)}`);
  }
  fm.push("---");
  fm.push("");

  const fileContent = fm.join("\n") + "\n" + bodyText + "\n";

  try {
    await putFile(env, `content/posts/${fileName}`, b64utf8(fileContent), `发布文章：${title}`);
  } catch (err) {
    return json({ error: `提交失败：${err.message}` }, 502);
  }

  return json({
    ok: true,
    path: `content/posts/${fileName}`,
    url: `https://casblog.pages.dev/posts/${date}-${slug}/`,
    draft,
  });
}

async function handleUpload(request, env) {
  const auth = await checkAuth(request, env);
  if (!auth.ok) return auth.res;

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: "请求格式不对" }, 400);
  }

  const dataUrl = String(body.dataUrl || "");
  const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  if (!m) return json({ error: "只支持图片" }, 400);

  const mime = m[1];
  const base64 = m[2];
  let ext = (mime.split("/")[1] || "jpg").toLowerCase();
  if (ext === "jpeg") ext = "jpg";
  if (ext === "svg+xml") return json({ error: "不支持 svg" }, 400);

  // 约 8MB 上限，防止手机原图把请求撑爆
  if (base64.length > 11 * 1024 * 1024) {
    return json({ error: "图片太大了，先在相册里压一下再传" }, 413);
  }

  const rand = Math.random().toString(36).slice(2, 10);
  const name = `${Date.now().toString(36)}-${rand}.${ext}`;

  try {
    await putFile(env, `static/images/${name}`, base64, `上传图片：${name}`);
  } catch (err) {
    return json({ error: `上传失败：${err.message}` }, 502);
  }

  return json({ ok: true, url: `/images/${name}` });
}

// ───────────────────────────── 前端页面 ─────────────────────────────

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>写一篇 · casblog</title>
<style>
  :root{
    --bg:#ffffff; --fg:#1e1e1e; --sub:#6c6c6c; --line:#e6e6e6;
    --field:#f7f7f7; --accent:#1e1e1e; --accent-fg:#ffffff; --danger:#c0392b;
  }
  @media (prefers-color-scheme: dark){
    :root{ --bg:#1d1e20; --fg:#dadadb; --sub:#9b9c9d; --line:#3a3a3d;
           --field:#26272a; --accent:#dadadb; --accent-fg:#1d1e20; --danger:#e57373; }
  }
  *{box-sizing:border-box}
  body{
    margin:0; background:var(--bg); color:var(--fg);
    font:16px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans SC","PingFang SC","Microsoft YaHei",sans-serif;
    padding:16px 14px calc(28px + env(safe-area-inset-bottom));
    -webkit-text-size-adjust:100%;
  }
  .wrap{max-width:640px;margin:0 auto}
  h1{font-size:1.25rem;margin:4px 0 18px;letter-spacing:.02em}
  label{display:block;font-size:.85rem;color:var(--sub);margin:14px 0 6px}
  input,textarea{
    width:100%;background:var(--field);color:var(--fg);border:1px solid var(--line);
    border-radius:10px;padding:12px;font:inherit;outline:none;
  }
  input:focus,textarea:focus{border-color:var(--sub)}
  textarea{min-height:46vh;resize:vertical;line-height:1.85}
  .row{display:flex;gap:10px}
  .row>*{flex:1;min-width:0}
  button{
    font:inherit;border-radius:10px;border:1px solid var(--line);
    background:var(--field);color:var(--fg);padding:11px 14px;cursor:pointer;
  }
  button.primary{width:100%;margin-top:22px;padding:15px;background:var(--accent);color:var(--accent-fg);border-color:var(--accent);font-weight:600}
  button:disabled{opacity:.55;cursor:default}
  .tools{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}
  .tools button{flex:0 0 auto;font-size:.85rem;padding:8px 12px}
  .thumb{margin-top:10px;display:none}
  .thumb img{width:100%;max-height:180px;object-fit:cover;border-radius:10px;border:1px solid var(--line)}
  .thumb .clear{margin-top:6px;font-size:.8rem;color:var(--sub);background:none;border:none;padding:0;text-decoration:underline}
  .msg{margin-top:14px;font-size:.9rem;min-height:1.4em;word-break:break-all}
  .msg.err{color:var(--danger)}
  .msg.ok{color:#27ae60}
  .hint{color:var(--sub);font-size:.8rem;margin-top:4px}
  a{color:inherit}
  #gate{display:none}
  #gate.show{display:block}
  #editor{display:none}
  #editor.show{display:block}
</style>
</head>
<body>
<div class="wrap">
  <h1>写一篇</h1>

  <div id="gate" class="show">
    <label>密码</label>
    <input id="pwd" type="password" inputmode="text" autocomplete="current-password" placeholder="部署时设置的 ADMIN_PASSWORD">
    <button class="primary" id="gateBtn">进入</button>
    <div class="msg" id="gateMsg"></div>
  </div>

  <div id="editor">
    <label>标题</label>
    <input id="title" placeholder="比如：阿伽门农">

    <div class="row">
      <div>
        <label>日期</label>
        <input id="date" type="date">
      </div>
      <div>
        <label>URL 名称（英文，可留空）</label>
        <input id="slug" placeholder="留空自动用时间" autocapitalize="off" autocorrect="off" spellcheck="false">
      </div>
    </div>

    <label>标签（逗号分隔，可留空）</label>
    <input id="tags" placeholder="随笔, 读书">

    <label>封面图（可留空）</label>
    <div class="tools">
      <button id="coverBtn" type="button">选择封面</button>
      <span class="hint" id="coverName" style="align-self:center"></span>
    </div>
    <div class="thumb" id="coverThumb">
      <img id="coverImg" alt="封面预览">
      <button class="clear" id="coverClear" type="button">移除封面</button>
    </div>

    <label>正文（Markdown）</label>
    <textarea id="body" placeholder="直接从第一句写起，不用再写标题。"></textarea>
    <div class="tools">
      <button id="imgBtn" type="button">插入图片</button>
      <button id="draftBtn" type="button">存为草稿</button>
    </div>

    <button class="primary" id="send">发布</button>
    <div class="msg" id="msg"></div>
  </div>
</div>

<input type="file" id="filePick" accept="image/*" style="display:none">
<input type="file" id="coverPick" accept="image/*" style="display:none">

<script>
(function(){
  var KEY = "casblog_pwd";
  var pwd = localStorage.getItem(KEY) || "";
  var coverPath = "";
  var isDraft = false;

  var $ = function(id){ return document.getElementById(id); };
  var gate = $("gate"), editor = $("editor"), msg = $("msg");

  function setMsg(el, text, kind){
    el.textContent = text || "";
    el.className = "msg" + (kind ? " " + kind : "");
  }

  function showEditor(){
    gate.className = "";
    editor.className = "show";
    var d = new Date(Date.now() + 8*3600*1000);
    var pad = function(n){ return String(n).padStart(2,"0"); };
    $("date").value = d.getUTCFullYear() + "-" + pad(d.getUTCMonth()+1) + "-" + pad(d.getUTCDate());
  }

  // 进入
  $("gateBtn").onclick = function(){
    var v = $("pwd").value.trim();
    if(!v){ setMsg($("gateMsg"), "请输入密码", "err"); return; }
    pwd = v;
    localStorage.setItem(KEY, v);
    showEditor();
  };
  if(pwd){ showEditor(); }

  // 上传图片
  function upload(dataUrl, done, fail){
    fetch("/api/upload", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-password": pwd },
      body: JSON.stringify({ dataUrl: dataUrl })
    }).then(function(r){ return r.json(); }).then(function(j){
      if(j && j.ok){ done(j.url); } else { fail(j && j.error || "上传失败"); }
    }).catch(function(){ fail("网络错误"); });
  }

  function readFile(file, cb){
    var reader = new FileReader();
    reader.onload = function(){ cb(reader.result); };
    reader.readAsDataURL(file);
  }

  $("coverBtn").onclick = function(){ $("coverPick").click(); };
  $("coverPick").onchange = function(){
    var f = this.files && this.files[0];
    if(!f) return;
    $("coverName").textContent = "上传中…";
    readFile(f, function(dataUrl){
      upload(dataUrl, function(url){
        coverPath = url;
        $("coverImg").src = url;
        $("coverThumb").style.display = "block";
        $("coverName").textContent = "";
      }, function(err){
        $("coverName").textContent = "";
        setMsg(msg, err, "err");
      });
    });
    this.value = "";
  };
  $("coverClear").onclick = function(){
    coverPath = "";
    $("coverThumb").style.display = "none";
  };

  // 正文插图
  $("imgBtn").onclick = function(){ $("filePick").click(); };
  $("filePick").onchange = function(){
    var f = this.files && this.files[0];
    if(!f) return;
    setMsg(msg, "上传中…", "");
    readFile(f, function(dataUrl){
      upload(dataUrl, function(url){
        insertAtCursor("![](" + url + ")\\n");
        setMsg(msg, "图片已插入", "ok");
      }, function(err){
        setMsg(msg, err, "err");
      });
    });
    this.value = "";
  };

  function insertAtCursor(text){
    var ta = $("body");
    var s = ta.selectionStart, e = ta.selectionEnd;
    ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
    ta.selectionStart = ta.selectionEnd = s + text.length;
    ta.focus();
  }

  // 草稿
  $("draftBtn").onclick = function(){
    isDraft = !isDraft;
    this.textContent = isDraft ? "草稿模式：开" : "存为草稿";
    this.style.fontWeight = isDraft ? "600" : "400";
  };

  // 发布
  $("send").onclick = function(){
    var btn = this;
    var title = $("title").value.trim();
    var body = $("body").value.trim();
    if(!title){ setMsg(msg, "标题还没写", "err"); $("title").focus(); return; }
    if(!body){ setMsg(msg, "正文还没写", "err"); $("body").focus(); return; }

    btn.disabled = true;
    setMsg(msg, "正在提交…", "");

    fetch("/api/publish", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-password": pwd },
      body: JSON.stringify({
        title: title,
        date: $("date").value,
        slug: $("slug").value,
        tags: $("tags").value,
        cover: coverPath,
        body: body,
        draft: isDraft
      })
    }).then(function(r){ return r.json(); }).then(function(j){
      btn.disabled = false;
      if(j && j.ok){
        setMsg(msg, "已提交，1-2 分钟后上线：" + j.url, "ok");
        var a = document.createElement("a");
        a.href = j.url; a.textContent = " 打开看看";
        msg.appendChild(a);
        $("title").value = ""; $("body").value = ""; $("tags").value = ""; $("slug").value = "";
        coverPath = ""; $("coverThumb").style.display = "none";
      } else {
        setMsg(msg, (j && j.error) || "提交失败", "err");
      }
    }).catch(function(){
      btn.disabled = false;
      setMsg(msg, "网络错误，检查一下连接", "err");
    });
  };
})();
</script>
</body>
</html>`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      return new Response(PAGE, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (request.method === "POST" && url.pathname === "/api/publish") {
      return handlePublish(request, env);
    }
    if (request.method === "POST" && url.pathname === "/api/upload") {
      return handleUpload(request, env);
    }
    return new Response("Not Found", { status: 404 });
  },
};