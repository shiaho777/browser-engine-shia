import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const licenses = join(root, "licenses");

function buildInfo(): { version: string; channel: string; snapshotSha256: string } {
  try {
    return JSON.parse(readFileSync(join(root, "build.json"), "utf8")) as ReturnType<typeof buildInfo>;
  } catch {
    return { version: "0.0.0", channel: "source", snapshotSha256: "" };
  }
}

export function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const build = buildInfo();
export const version = build.channel === "release" ? "v" + build.version :
  build.snapshotSha256 ? "本地构建 v" + build.version : "源码构建";

export function aboutPage(address: string): string | null {
  const match = /^engine:\/\/(about|licenses)(?:\/(\d*))?$/.exec(address);
  if (!match) return null;
  const page = (title: string, content: string): string => `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
    <title>${title} · Shia</title><style>body{margin:0;background:#f3f6f9;color:#17334b;font:16px sans-serif}
    main{max-width:760px;margin:32px auto;padding:24px;background:white;border-radius:16px}
    a{color:#0d7067}p,li,pre{line-height:1.65;overflow-wrap:anywhere}pre{white-space:pre-wrap}
    h2{font-size:19px;margin-top:28px}</style><main><a href="engine://home">返回首页</a>
    <h1>${title}</h1>${content}</main></html>`;
  if (match[1] === "about") {
    return page("关于", `<p>${escapeHtml(version)} · ${process.platform} ${process.arch}</p>
      <p>源码摘要 ${escapeHtml(build.snapshotSha256 || "未打包")}</p>
      <h2>本机数据与隐私</h2>
      <p>默认档案保存在用户目录的 .browser-engine-shia/profile。书签、标签历史、持久 Cookie 和网站存储保存在本机，未加密。临时浏览使用 --temp-profile，下载的文件会保留。</p><p>退出所有窗口后，可用 --clear-site-data 清除持久 Cookie、本地存储和 Service Worker 缓存，用 --clear-history 清除标签历史和恢复备份。书签、下载和 HTTPS 安全策略都会保留。</p><p>搜索词会发给 DuckDuckGo。</p>
      <p>桌面窗口中，同一档案下协议、域名和端口都相同的普通标签可共用一个渲染进程，每个进程最多容纳四个页面。各标签的脚本独立运行。若进程退出，同组标签可能一起中断。</p>
      <p>站点隔离尚未完成验收，请勿在此输入敏感信息。</p>
      <h2>更新与恢复</h2><p>本次加入了标签会话备份、持久 Cookie 和书签迁移。使用 --export-bookmarks 文件名.html 导出书签，使用 --import-bookmarks 文件名.html 合并书签。</p>
      <p>退出后用 shia-update 更新托管安装。用 rollback 恢复上一版，个人档案会保留。</p>
      <p><a href="engine://licenses">第三方许可</a>　<a href="https://github.com/shiaho777/browser-engine-shia/releases">发行记录</a>　<a href="https://github.com/shiaho777/browser-engine-shia/issues/new">反馈问题</a></p>`);
  }
  let files: string[] = [];
  try {
    files = readdirSync(licenses, { withFileTypes: true }).filter(f => f.isFile() && f.name.endsWith(".txt")).map(f => f.name).sort();
  } catch {
    return page("第三方许可", "<p>源码运行时请查看各依赖的许可文件。</p>");
  }
  const file = files[Number(match[2] || -1)];
  if (file) return page(escapeHtml(file), '<a href="engine://licenses">全部许可</a><pre>' +
    escapeHtml(readFileSync(join(licenses, file), "utf8")) + "</pre>");
  return page("第三方许可", '<a href="engine://about">关于 Shia</a><ul>' +
    files.map((file, i) => `<li><a href="engine://licenses/${i}">${escapeHtml(file.slice(0, -4))}</a></li>`).join("") + "</ul>");
}
