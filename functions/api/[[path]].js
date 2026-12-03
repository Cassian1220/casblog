/**
 * casblog 发布接口（Cloudflare Pages Functions）
 * 路由：
 *   POST /api/auth     校验密码
 *   GET  /api/list     列出最近内容
 *   GET  /api/file     读取单篇
 *   POST /api/publish  新建或更新（带 sha 即更新）
 *   POST /api/delete   删除
 *   POST /api/upload   上传图片（按内容哈希去重）
 * 环境变量在 Cloudflare Pages 项目里配：
 *   GITHUB_TOKEN / GITHUB_REPO / ADMIN_PASSWORD / BRANCH
 * 页面本体在 static/writing/index.html
 */

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

function nowCN() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return {
    date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    time: `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`,
  };
}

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
    await new Promise((r) => setTimeout(r, 800));
    return { ok: false, res: json({ error: "密码不对" }, 401) };
  }
  return { ok: true };
}

async function putFile(env, path, base64Content, message, sha) {
  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${path}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: ghHeaders(env),
    body: JSON.stringify({
      message,
      content: base64Content,
      branch: env.BRANCH || "main",
      ...(sha ? { sha } : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data && data.message ? data.message : `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** 一次提交多个文件：用 Git Data API 拼一个 commit，只触发一次构建 */
async function commitFiles(env, files, message) {
  const branch = env.BRANCH || "main";
  const api = `https://api.github.com/repos/${env.GITHUB_REPO}`;

  const refRes = await fetch(`${api}/git/ref/heads/${branch}`, { headers: ghHeaders(env) });
  if (!refRes.ok) throw new Error("读取分支失败");
  const headSha = (await refRes.json()).object.sha;

  const cRes = await fetch(`${api}/git/commits/${headSha}`, { headers: ghHeaders(env) });
  if (!cRes.ok) throw new Error("读取提交失败");
  const baseTree = (await cRes.json()).tree.sha;

  const tree = [];
  for (const f of files) {
    const bRes = await fetch(`${api}/git/blobs`, {
      method: "POST",
      headers: ghHeaders(env),
      body: JSON.stringify({ content: f.base64, encoding: "base64" }),
    });
    if (!bRes.ok) throw new Error("写入文件失败");
    const blob = await bRes.json();
    tree.push({ path: f.path, mode: "100644", type: "blob", sha: blob.sha });
  }

  const tRes = await fetch(`${api}/git/trees`, {
    method: "POST",
    headers: ghHeaders(env),
    body: JSON.stringify({ base_tree: baseTree, tree }),
  });
  if (!tRes.ok) throw new Error("构建目录失败");
  const newTree = (await tRes.json()).sha;

  const ncRes = await fetch(`${api}/git/commits`, {
    method: "POST",
    headers: ghHeaders(env),
    body: JSON.stringify({ message, tree: newTree, parents: [headSha] }),
  });
  if (!ncRes.ok) throw new Error("创建提交失败");
  const newCommit = (await ncRes.json()).sha;

  const uRes = await fetch(`${api}/git/refs/heads/${branch}`, {
    method: "PATCH",
    headers: ghHeaders(env),
    body: JSON.stringify({ sha: newCommit, force: false }),
  });
  if (!uRes.ok) {
    const d = await uRes.json().catch(() => ({}));
    throw new Error(d.message || "更新分支失败");
  }
  return newCommit;
}

function makeSlug(input) {
  const raw = (input || "").trim().toLowerCase();
  const s = raw
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return s || nowCN().time;
}

/** 统一处理发布失败：区分「编辑冲突」「新建重名」「其他错误」 */
async function publishError(env, err, isEdit, editPath) {
  const conflict = isEdit && (err.status === 409 || err.status === 422);

  if (conflict) {
    // 把服务器上的最新 sha 带回去，前端更新后可以直接重试，不用重载丢内容
    let latestSha = null;
    try {
      const r = await fetch(
        `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${editPath}`,
        { headers: ghHeaders(env) }
      );
      if (r.ok) latestSha = (await r.json()).sha;
    } catch (e) {
      // 取不到就只给提示
    }
    return json(
      {
        error: "这篇在别处改过。已同步最新版本号，你的内容还在，再点一次保存即可",
        conflict: true,
        sha: latestSha,
      },
      409
    );
  }

  if (!isEdit && err.status === 422) {
    return json({ error: "文件名已存在，换一个 URL 名称试试", dup: true }, 422);
  }

  return json({ error: `提交失败：${err.message}` }, 502);
}

async function handlePublish(request, env) {
  const auth = await checkAuth(request, env);
  if (!auth.ok) return auth.res;

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: "请求格式不对" }, 400);
  }

  const editPath = String(body.path || "").trim();
  const editSha = String(body.sha || "").trim();
  const isEdit = Boolean(editPath && editSha);
  if (isEdit && !SAFE_PATH.test(editPath)) {
    return json({ error: "路径不合法" }, 400);
  }

  const kind = isEdit
    ? editPath.startsWith("content/notes/")
      ? "note"
      : "post"
    : body.kind === "note"
    ? "note"
    : "post";

  const bodyText = String(body.body || "").trim();
  if (!bodyText) {
    return json({ error: kind === "note" ? "内容不能为空" : "正文不能为空" }, 400);
  }

  const title = String(body.title || "").trim();

  // 编辑时保留原时间；新建时用当前时间
  let dateValue;
  const rawDate = String(body.date || "");
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\+\d{2}:\d{2})?$/.test(rawDate)) {
    dateValue = rawDate;
  } else {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : nowCN().date;
    const t = nowCN().time;
    const nowUtc = new Date(Date.now() + 8 * 3600 * 1000);
    const sec = String(nowUtc.getUTCSeconds()).padStart(2, "0");
    dateValue = `${day}T${t.slice(0, 2)}:${t.slice(2, 4)}:${sec}+08:00`;
  }

  const tags = Array.isArray(body.tags)
    ? body.tags.map((x) => String(x).trim()).filter(Boolean)
    : String(body.tags || "")
        .split(/[,，\s]+/)
        .map((x) => x.trim())
        .filter(Boolean);

  if (kind === "note") {
    const fm = ["---", "type: note", `date: ${dateValue}`];
    if (title) fm.push(`title: ${JSON.stringify(title)}`);
    if (tags.length) {
      fm.push("tags:");
      tags.forEach((x) => fm.push(`  - ${JSON.stringify(x)}`));
    }
    fm.push("---", "");
    const content = fm.join("\n") + "\n" + bodyText + "\n";

    let target = editPath;
    if (!isEdit) {
      const t = nowCN().time;
      const nowUtc = new Date(Date.now() + 8 * 3600 * 1000);
      const sec = String(nowUtc.getUTCSeconds()).padStart(2, "0");
      target = `content/notes/${nowCN().date}-${t}${sec}.md`;
    }

    try {
      await putFile(
        env,
        target,
        b64utf8(content),
        `${isEdit ? "更新" : "发布"}说说：${dateValue.slice(0, 16).replace("T", " ")}`,
        isEdit ? editSha : undefined
      );
    } catch (err) {
      return publishError(env, err, isEdit, editPath);
    }

    const slug = target.split("/").pop().replace(/\.md$/, "");
    return json({ ok: true, kind: "note", edited: isEdit, path: target, url: `https://casblog.cn/notes/${slug}/` });
  }

  if (!title) return json({ error: "标题不能为空" }, 400);

  const cover = String(body.cover || "").trim();
  const draft = body.draft === true;

  const fm = ["---"];
  fm.push(`title: ${JSON.stringify(title)}`);
  fm.push(`date: ${dateValue}`);
  fm.push(`draft: ${draft ? "true" : "false"}`);
  if (tags.length) {
    fm.push("tags:");
    tags.forEach((x) => fm.push(`  - ${JSON.stringify(x)}`));
  }
  if (cover) {
    fm.push("cover:");
    fm.push(`  image: ${JSON.stringify(cover)}`);
    fm.push(`  alt: ${JSON.stringify(title)}`);
  }
  fm.push("---");
  fm.push("");

  const content = fm.join("\n") + "\n" + bodyText + "\n";

  let target = editPath;
  if (!isEdit) {
    const day = dateValue.slice(0, 10);
    const slug = makeSlug(body.slug);
    target = `content/posts/${day}-${slug}.md`;
  }

  try {
    await putFile(
      env,
      target,
      b64utf8(content),
      `${isEdit ? "更新" : "发布"}文章：${title}`,
      isEdit ? editSha : undefined
    );
  } catch (err) {
    return publishError(env, err, isEdit, editPath);
  }

  const slugOut = target.split("/").pop().replace(/\.md$/, "");
  return json({
    ok: true,
    kind: "post",
    edited: isEdit,
    path: target,
    url: `https://casblog.cn/posts/${slugOut}/`,
    draft,
  });
}

/** 取下一个可用编号：img-001.jpg、img-002.jpg…… */
async function nextImageName(env, ext) {
  const res = await fetch(
    `https://api.github.com/repos/${env.GITHUB_REPO}/contents/static/images`,
    { headers: ghHeaders(env) }
  );
  if (!res.ok) throw new Error("无法读取图片目录");
  const list = await res.json();
  let max = 0;
  for (const item of list) {
    const m = /^img-(\d+)\./i.exec(item.name || "");
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > max) max = n;
    }
  }
  return `img-${String(max + 1).padStart(3, "0")}.${ext}`;
}

function b64decodeUtf8(b64) {
  const bin = atob(String(b64).replace(/\n/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

const SAFE_PATH = /^content\/(posts|notes)\/[A-Za-z0-9._-]+\.md$/;

/** 删除一篇内容 */
async function handleDelete(request, env) {
  const auth = await checkAuth(request, env);
  if (!auth.ok) return auth.res;

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: "请求格式不对" }, 400);
  }

  const path = String(body.path || "");
  const sha = String(body.sha || "");
  if (!SAFE_PATH.test(path) || !sha) return json({ error: "参数不合法" }, 400);

  const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/contents/${path}`, {
    method: "DELETE",
    headers: ghHeaders(env),
    body: JSON.stringify({ message: `删除：${path}`, sha, branch: env.BRANCH || "main" }),
  });

  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    return json({ error: `删除失败：${d.message || res.status}` }, 502);
  }
  return json({ ok: true });
}

/** 只校验密码是否有效，供页面判断登录态 */
async function handleAuth(request, env) {
  const auth = await checkAuth(request, env);
  if (!auth.ok) return auth.res;
  return json({ ok: true });
}

/** 列出最近发布的内容 */
async function handleList(request, env) {
  const auth = await checkAuth(request, env);
  if (!auth.ok) return auth.res;

  const kind = new URL(request.url).searchParams.get("kind") === "note" ? "note" : "post";
  const dir = kind === "note" ? "content/notes" : "content/posts";

  const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/contents/${dir}`, {
    headers: ghHeaders(env),
  });
  if (!res.ok) return json({ error: "读取目录失败" }, 502);

  const list = await res.json();
  const files = (Array.isArray(list) ? list : [])
    .filter((f) => f.name.endsWith(".md") && f.name !== "_index.md")
    .sort((a, b) => (a.name < b.name ? 1 : -1))
    .slice(0, 50)
    .map((f) => ({ name: f.name, path: f.path, sha: f.sha }));

  return json({ ok: true, kind, files });
}

/** 读取单个文件 */
async function handleRead(request, env) {
  const auth = await checkAuth(request, env);
  if (!auth.ok) return auth.res;

  const path = new URL(request.url).searchParams.get("path") || "";
  if (!SAFE_PATH.test(path)) return json({ error: "路径不合法" }, 400);

  const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/contents/${path}`, {
    headers: ghHeaders(env),
  });
  if (!res.ok) return json({ error: "读取失败" }, 502);

  const data = await res.json();
  return json({ ok: true, path, sha: data.sha, text: b64decodeUtf8(data.content) });
}

/** 把新图记入 data/images.json，供图库页按月展示 */
async function loadIndex(env) {
  const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/contents/data/images.json`, {
    headers: ghHeaders(env),
  });
  // 只有「文件真不存在」才按空处理；其他失败必须中止，
  // 否则会用空索引覆盖历史记录。
  if (res.status === 404) return { list: [], sha: null };
  if (!res.ok) throw new Error(`读取图库索引失败（${res.status}）`);

  const d = await res.json();
  let list = [];
  try {
    list = JSON.parse(b64decodeUtf8(d.content));
  } catch (e) {
    list = [];
  }
  return { list: Array.isArray(list) ? list : [], sha: d.sha };
}

async function sha256Hex(b64) {
  const bin = atob(String(b64).replace(/\n/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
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

  let ext = (m[1].split("/")[1] || "jpg").toLowerCase();
  if (ext === "jpeg") ext = "jpg";
  if (ext === "svg+xml") return json({ error: "不支持 svg" }, 400);

  const base64 = m[2];
  if (base64.length > 11 * 1024 * 1024) {
    return json({ error: "图片太大了，先在相册里压一下再传" }, 413);
  }

  // 同一张图传过就复用，不再占一份空间
  const hash = await sha256Hex(base64);
  let idx;
  try {
    idx = await loadIndex(env);
  } catch (e) {
    return json({ error: e.message }, 502);
  }
  const hit = idx.list.find((x) => x && x.hash === hash);
  if (hit) {
    return json({ ok: true, url: `/images/${hit.name}`, reused: true });
  }

  let name;
  try {
    name = await nextImageName(env, ext);
  } catch (e) {
    name = `img-${Date.now().toString(36)}.${ext}`;
  }

  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    // 每次尝试都重读索引，避免用陈旧数据覆盖别人刚写入的条目
    let cur = idx;
    try {
      cur = await loadIndex(env);
    } catch (e) {
      cur = idx;
    }

    const day = nowCN().date;
    const rest = cur.list.filter((x) => x && x.name !== name);
    const nextList = [{ name, date: day, month: day.slice(0, 7), hash }, ...rest];

    try {
      // 图片本体和索引一起提交，只触发一次 Pages 构建
      await commitFiles(
        env,
        [
          { path: `static/images/${name}`, base64 },
          { path: "data/images.json", base64: b64utf8(JSON.stringify(nextList, null, 2) + "\n") },
        ],
        `上传图片：${name}`
      );
      return json({ ok: true, url: `/images/${name}` });
    } catch (err) {
      lastErr = err;
      try {
        name = await nextImageName(env, ext);
      } catch (e) {
        break;
      }
    }
  }

  return json({ error: `上传失败：${lastErr ? lastErr.message : "未知错误"}` }, 502);
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  if (request.method === "POST" && url.pathname === "/api/publish") {
    return handlePublish(request, env);
  }
  if (request.method === "GET" && url.pathname === "/api/list") {
    return handleList(request, env);
  }
  if (request.method === "GET" && url.pathname === "/api/auth") {
    return handleAuth(request, env);
  }
  if (request.method === "GET" && url.pathname === "/api/file") {
    return handleRead(request, env);
  }
  if (request.method === "POST" && url.pathname === "/api/delete") {
    return handleDelete(request, env);
  }
  if (request.method === "POST" && url.pathname === "/api/upload") {
    return handleUpload(request, env);
  }
  return json({ error: "Not Found" }, 404);
}