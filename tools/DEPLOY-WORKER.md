# 部署自己的发布页（只做一次，约 10 分钟）

目标：手机上打开一个属于你自己的网址，输密码、写标题正文、点发布，它就替你把文章提交到 GitHub。不依赖任何第三方 CMS。

## 第 1 步：生成 GitHub 令牌

1. 电脑上打开 <https://github.com/settings/personal-access-tokens/new>
2. **Token name** 填 `casblog-publisher`
3. **Expiration** 选 1 年（到期前记得换）
4. **Repository access** → 选 **Only select repositories** → 勾 `casblog`
5. **Permissions** → **Repository permissions** → 找到 **Contents**，改成 **Read and write**
6. 点最下面 **Generate token**，把 `github_pat_...` 那一串**复制下来**（只显示一次，关掉就没了）

> 这个令牌只能改 `casblog` 一个仓库的内容，权限最小。不要发到聊天里、不要写进任何文件。

## 第 2 步：创建 Worker

1. 登录 <https://dash.cloudflare.com> → 左侧 **Workers & Pages** → **Create** → **Workers** → **Create Worker**
2. 名字填 `casblog-publisher` → **Deploy**（先用默认代码部署一次）
3. 点 **Edit code**（编辑代码）
4. 把编辑器里的默认代码**全选删掉**，粘贴 `tools/publish-worker.js` 的**全部内容**
5. 右上角 **Deploy**

## 第 3 步：设置四个变量

1. 回到这个 Worker 的页面 → **Settings** → **Variables and Secrets**
2. 依次添加（点 **Add**）：

| 名称 | 值 | 类型 |
|---|---|---|
| `GITHUB_TOKEN` | 刚才复制的 `github_pat_...` | **Secret** |
| `ADMIN_PASSWORD` | 你自己想的密码，长一点 | **Secret** |
| `GITHUB_REPO` | `Cassian1220/casblog` | Text |
| `BRANCH` | `main` | Text |

3. 保存后**再 Deploy 一次**（改了变量必须重新部署才生效）

## 第 4 步：拿到网址

Worker 页面顶部会显示地址，形如：

```
https://casblog-publisher.你的子域.workers.dev
```

用手机浏览器打开它，输入你设的密码，写完点发布。成功后会显示文章链接，1–2 分钟后上线。

**建议先在电脑上试一篇**：勾「存为草稿」发一篇，去 GitHub 看文件长得对不对，再到 Cloudflare 构建日志确认没问题，然后把那篇删掉。

## 手机上装成图标

安卓 Chrome 打开这个网址 → 右上角 ⋮ → **添加到主屏幕 / 安装应用**。以后一点就进。

## 常见问题

**打不开 / 一直转圈**
`workers.dev` 在大陆时好时坏。换 WiFi、换流量、或者挂一下代理试试。长期不稳定的话，可以在 Cloudflare 里给这个 Worker 绑一个自己的域名（需要你有域名）。

**发布报「密码不对」**
Worker 里 `ADMIN_PASSWORD` 改了但没重新 Deploy，或者你输错了。

**发布报「提交失败：Bad credentials」**
`GITHUB_TOKEN` 过期或被删了，重新生成一个，更新变量后重新 Deploy。

**发布报「提交失败：Resource not accessible by personal access token」**
令牌权限不对：Repository access 没选 `casblog`，或者 Contents 不是 Read and write。

**图片传不上**
单张图上限约 8MB（worker 里做了限制）。手机原图太大就压一下。

**想改密码**
改 `ADMIN_PASSWORD` → 重新 Deploy → 手机上重新输入。

## 安全边界

- 密码只存在你手机浏览器的 localStorage 和 Worker 的加密变量里；
- GitHub 令牌只在 Worker 服务端使用，前端代码里没有任何令牌；
- Worker 只能往 `content/posts/` 和 `static/images/` 写文件，没有删除和改配置的能力（代码就这么写的）；
- 万一密码泄露，改 `ADMIN_PASSWORD` 重新部署即可，令牌不用动。