import { escapeHtml, version } from "./about.js";

export const HOME_URL = "engine://home";

export const HOME_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>新标签页 · Shia</title>
<style>
  body { margin: 0; background: #f3f6f9; color: #17334b; font: 15px sans-serif; }
  main { max-width: 680px; margin: 0 auto; padding: 76px 24px 36px; }
  .brand { display: flex; align-items: center; gap: 14px; }
  h1 { margin: 0; color: #122c43; font-size: 40px; line-height: 52px; }
  .tag { color: #246960; background: #d8f1ea; padding: 5px 10px; border-radius: 16px; font-size: 12px; }
  form { margin: 32px 0; padding: 7px; background: white; border: 1px solid #d1dfe7; border-radius: 16px; display: flex; }
  input { flex: 1; width: 1px; min-width: 0; border: 0; background: white; font-size: 17px; color: #16344f; padding: 10px 12px; }
  button { color: white; background: #0d7067; border: 0; border-radius: 10px; padding: 12px 22px; font-size: 16px; }
  h2 { margin: 0 0 14px; font-size: 16px; }
  .links { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  a { color: #17334b; text-decoration: none; }
  a.card { display: block; background: white; border: 1px solid #dfe7ed; padding: 16px 18px; border-radius: 12px; }
  a.card:hover { border-color: #0d8579; background: #effbf7; }
  strong { font-size: 17px; }
  small { display: block; color: #587189; margin-top: 5px; font-size: 13px; }
  footer { border-top: 1px solid #d1dfe7; padding-top: 18px; margin-top: 32px; color: #50677a; font-size: 13px; line-height: 24px; }
  footer a { color: #0d7067; }
  @media (max-width: 520px) { main { padding: 28px 16px; } .links { grid-template-columns: 1fr; } footer { font-size: 12px; } }
</style>
</head>
<body>
  <main>
    <div class="brand">
      <svg width="48" height="48" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg">
        <rect width="48" height="48" rx="15" fill="#0d7067"/>
        <path fill="#a4f1d2" d="M11 23Q12 10 26 10H38L31 18H23Q17 18 11 23Z"/>
        <path fill="white" d="M37 25Q36 38 22 38H10L17 30H25Q31 30 37 25Z"/>
      </svg>
      <h1>Shia</h1><span class="tag">${escapeHtml(version)}</span>
    </div>
    <form action="https://html.duckduckgo.com/html/" method="get">
      <input type="search" name="q" placeholder="搜索网页" aria-label="搜索网页" required>
      <button type="submit">搜索</button>
    </form>
    <h2>离线体验</h2>
    <div class="links">
      <a class="card" href="engine://form"><strong>表单与输入</strong><small>试试中文输入、选择与编辑</small></a>
      <a class="card" href="engine://fonts"><strong>字体与排版</strong><small>查看中英文混排和字体回退</small></a>
      <a class="card" href="engine://live"><strong>动态页面</strong><small>通过交互更新页面内容</small></a>
      <a class="card" href="engine://demo"><strong>布局与绘制</strong><small>浏览引擎渲染示例</small></a>
    </div>
    <footer>
      <div id="keys"></div>
      搜索由 DuckDuckGo 提供。站点隔离仍在完善，请勿输入敏感信息。
      <a href="engine://about">关于与隐私</a>　<a href="engine://licenses">第三方许可</a>
    </footer>
  </main>
  <script>
    var mod = /Mac/i.test(navigator.platform) ? "⌘" : "Ctrl+";
    document.getElementById("keys").textContent = mod+"L 地址栏\u3000"+mod+"D 收藏\u3000"+mod+"Shift+B 书签\u3000"+mod+"Shift+T 恢复标签页";
  </script>
</body>
</html>
`;

export const DEMO_URL = "engine://demo";

export const DEMO_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Engine Demo</title>
<style>
  body {
    margin: 24px;
    background-color: #f8fafc;
    color: #0f172a;
    font-family: sans-serif;
  }
  h1 {
    color: #1d4ed8;
    font-size: 28px;
    margin: 0 0 12px;
  }
  p {
    font-size: 16px;
    margin: 0 0 12px;
  }
  a {
    display: inline-block;
    margin-top: 12px;
    padding: 12px 16px;
    background-color: #2563eb;
    color: #ffffff;
    text-decoration: none;
  }
  .box {
    width: 160px;
    height: 70px;
    margin-top: 18px;
    background-color: #f59e0b;
  }
</style>
</head>
<body>
  <h1 id="title">Demo page</h1>
  <p id="msg">This page was laid out and painted by browser-engine-shia.</p>
  <p id="zh">中文：布局与绘制由本内核完成。</p>
  <a href="engine://home">Back to home</a>
  <div class="box" id="box"></div>
  <script>
    var title = document.getElementById("title");
    if (title) title.textContent = "Demo page (JS ok)";
    var msg = document.getElementById("msg");
    if (msg) msg.textContent = "FineSession ran page scripts, then re-painted.";
    var zh = document.getElementById("zh");
    if (zh) zh.textContent = "中文：脚本已运行，页面已重绘。";
    var box = document.getElementById("box");
    if (box) box.setAttribute("style", "background-color:#10b981");
  </script>
</body>
</html>
`;

export const LIVE_URL = "engine://live";

export const LIVE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Live JS Engine</title>
<style>
  body {
    margin: 0;
    background-color: #0b1220;
    color: #e2e8f0;
    font-family: sans-serif;
  }
  main {
    width: 720px;
    margin: 0 auto;
    padding: 40px 24px;
  }
  h1 {
    margin: 0 0 12px;
    font-size: 30px;
    color: #f8fafc;
  }
  p {
    color: #cbd5e1;
  }
  .panel {
    margin-top: 20px;
    padding: 18px;
    background-color: #111827;
    border: 1px solid #334155;
  }
  #counter {
    font-size: 42px;
    font-weight: 800;
    color: #38bdf8;
  }
  #status {
    margin-top: 10px;
    color: #86efac;
    font-weight: 600;
  }
  a {
    display: inline-block;
    margin-top: 18px;
    margin-right: 10px;
    padding: 12px 16px;
    background-color: #2563eb;
    color: #ffffff;
    text-decoration: none;
    font-weight: 700;
  }
  a.purple { background-color: #7c3aed; }
  .chip {
    display: inline-block;
    margin-right: 8px;
    margin-top: 8px;
    padding: 6px 10px;
    background-color: #1e293b;
    color: #93c5fd;
    font-size: 13px;
  }
</style>
</head>
<body>
  <main>
    <h1>Live JS on FineSession</h1>
    <p>This page runs classic scripts with timers before the engine paints the frame.</p>
    <div class="panel">
      <div id="counter">0</div>
      <div id="status">waiting...</div>
      <div>
        <span class="chip" id="chip-a">timer pending</span>
        <span class="chip" id="chip-b">mutation pending</span>
      </div>
    </div>
    <a href="engine://home">Back home</a>
    <a class="purple" href="engine://demo">Demo page</a>
  </main>
  <script>
    var counter = document.getElementById("counter");
    var status = document.getElementById("status");
    var chipA = document.getElementById("chip-a");
    var chipB = document.getElementById("chip-b");
    var n = 0;
    function tick() {
      n = n + 1;
      if (counter) counter.textContent = String(n);
      if (n < 3) {
        setTimeout(tick, 0);
      } else {
        if (status) status.textContent = "event loop drained · counter=" + n;
        if (chipA) chipA.textContent = "timers fired";
        if (chipB) {
          chipB.textContent = "dom mutated";
          chipB.setAttribute("style", "background-color:#14532d;color:#bbf7d0");
        }
      }
    }
    setTimeout(tick, 0);
  </script>
</body>
</html>
`;

export const FONTS_URL = "engine://fonts";

export const FONTS_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Font Lab</title>
<style>
  body {
    margin: 0;
    background-color: #0f172a;
    color: #e2e8f0;
    font-family: sans-serif;
  }
  main {
    width: 720px;
    margin: 0 auto;
    padding: 36px 24px;
  }
  h1 {
    margin: 0 0 8px;
    font-size: 34px;
    color: #f8fafc;
  }
  h2 {
    margin: 22px 0 8px;
    font-size: 22px;
    color: #93c5fd;
  }
  p {
    margin: 8px 0;
    font-size: 16px;
    color: #cbd5e1;
  }
  .big {
    font-size: 28px;
    color: #fbbf24;
  }
  .mixed {
    font-size: 20px;
    color: #86efac;
  }
  .box {
    margin-top: 16px;
    padding: 14px 16px;
    background-color: #1e293b;
    border: 1px solid #475569;
  }
  a {
    display: inline-block;
    margin-top: 20px;
    margin-right: 10px;
    padding: 12px 16px;
    background-color: #2563eb;
    color: #ffffff;
    text-decoration: none;
    font-weight: 700;
  }
  a.alt { background-color: #7c3aed; }
</style>
</head>
<body>
  <main>
    <h1>Font Lab / 字体实验室</h1>
    <p>Font stack: <strong id="stack">{{FONT_STACK}}</strong></p>
    <p>Primary system TrueType (CJK when available) plus builtin glyph fallback.</p>
    <div class="box">
      <h2>Latin</h2>
      <p class="big">ABCDEFG abcdefg 0123456789</p>
      <p>The quick brown fox jumps over the lazy dog.</p>
    </div>
    <div class="box">
      <h2>中文</h2>
      <p class="big">你好，浏览器内核。</p>
      <p class="mixed">Mixed 混合: Hello 世界 — 布局 Layout + 绘制 Paint</p>
      <p>常用字：天地玄黄 宇宙洪荒 日月盈昃 辰宿列张</p>
      <p id="dyn">脚本待运行</p>
    </div>
    <a href="engine://home">Back home</a>
    <a class="alt" href="engine://demo">Demo</a>
  </main>
  <script>
    var dyn = document.getElementById("dyn");
    if (dyn) dyn.textContent = "脚本已运行：中文 + Latin 重绘完成。";
  </script>
</body>
</html>
`;

export const ERROR_URL = "engine://error";

export function errorPageHtml(target: string, message: string, certificate?: { readonly hsts: boolean }): string {
  const safeTarget = escapeHtml(target);
  const safeMessage = escapeHtml(message);
  const title = certificate === undefined ? "Load error" : "Certificate error";
  const heading = certificate === undefined ? "Load failed" : "Shia couldn’t verify this site";
  const explanation = certificate === undefined
    ? "Complex SPA sites (scripts, XHR, modules) are out of scope for this kernel demo. Prefer engine:// pages or simple static HTML."
    : certificate.hsts ? "This site requires a verified HTTPS connection (HSTS)." : "Shia stopped the connection before loading the page.";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
<style>
  body {
    margin: 0;
    background-color: #0f172a;
    color: #e2e8f0;
    font-family: sans-serif;
  }
  main {
    width: 640px;
    margin: 48px auto;
    padding: 28px 32px;
    background-color: #1e293b;
    border: 1px solid #7f1d1d;
  }
  h1 {
    margin: 0 0 12px;
    font-size: 28px;
    color: #fecaca;
  }
  p {
    margin: 10px 0;
    font-size: 15px;
    color: #cbd5e1;
  }
  code {
    color: #fde68a;
  }
  a {
    display: inline-block;
    margin-top: 16px;
    margin-right: 10px;
    padding: 12px 16px;
    background-color: #2563eb;
    color: #ffffff;
    text-decoration: none;
    font-weight: 700;
  }
  a.alt { background-color: #7c3aed; }
</style>
</head>
<body>
  <main>
    <h1>${heading}</h1>
    <p><code>${safeTarget}</code></p>
    <p>${safeMessage}</p>
    <p>${explanation}</p>
    <a href="engine://home">Home</a>
    ${certificate === undefined ? '<a class="alt" href="engine://fonts">Font lab</a>' : ''}
  </main>
</body>
</html>
`;
}

export const FORM_URL = "engine://form";

export const FORM_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Form Lab</title>
<style>
  body {
    margin: 0;
    background-color: #0b1220;
    color: #e2e8f0;
    font-family: sans-serif;
  }
  main {
    width: 720px;
    margin: 0 auto;
    padding: 36px 24px;
  }
  h1 {
    margin: 0 0 10px;
    font-size: 30px;
    color: #f8fafc;
  }
  p {
    margin: 8px 0 14px;
    color: #94a3b8;
    font-size: 15px;
  }
  label {
    display: block;
    margin: 14px 0 6px;
    color: #93c5fd;
    font-size: 14px;
  }
  input, textarea, .box {
    display: block;
    width: 420px;
    padding: 10px 12px;
    background-color: #1e293b;
    color: #f8fafc;
    border: 2px solid #38bdf8;
    font-size: 16px;
  }
  textarea, .box {
    height: 90px;
  }
  .box {
    margin-top: 0;
  }
  #mirror {
    margin-top: 18px;
    padding: 12px 14px;
    background-color: #14532d;
    color: #bbf7d0;
    font-size: 15px;
  }
  a {
    display: inline-block;
    margin-top: 22px;
    margin-right: 10px;
    padding: 12px 16px;
    background-color: #2563eb;
    color: #ffffff;
    text-decoration: none;
    font-weight: 700;
  }
</style>
</head>
<body>
  <main>
    <h1>Form Lab / 输入测试</h1>
    <p>Click a field, type in the shell overlay, press Enter or blur to commit into the engine DOM and repaint.</p>
    <label>Name input</label>
    <input id="name" value="browser-engine-shia">
    <label>Notes textarea</label>
    <textarea id="notes">中文也可以输入。Click and type.</textarea>
    <label>Editable box</label>
    <div id="box" class="box" data-editable="multiline">edit me</div>
    <div id="mirror">mirror idle</div>
    <a href="engine://home">Back home</a>
    <a href="engine://fonts">Fonts</a>
  </main>
  <script>
    var mirror = document.getElementById("mirror");
    if (mirror) mirror.textContent = "form scripts booted";
  </script>
</body>
</html>
`;
