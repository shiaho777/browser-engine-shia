import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { encodeSurfaceToPng } from "@browser-engine/backend";
import { TabSession } from "../packages/app/dist/tab-session.js";
import { comments, observe } from "./site-bilibili.mjs";

const html = `<!doctype html><meta charset="UTF-8">
<style>body{margin:0}#commentapp{margin-top:1040px;height:1200px}bili-comments{display:block}</style>
<div id="commentapp"><bili-comments></bili-comments></div>
<script>
const root = document.querySelector('bili-comments').attachShadow({mode:'open'});
root.innerHTML = '<bili-comment-thread-renderer style="display:block"></bili-comment-thread-renderer>';
const body = root.firstElementChild.attachShadow({mode:'open'});
const cached = new Map();
const mainNext = location.search === '?cursor';
async function loadPage(page) {
  const url = mainNext && page >= 2 ? '/x/v2/reply/main?oid=77&mode=3&next=' + (page + 8)
    : page ? '/x/v2/reply/reply?oid=77&root=100&pn=' + page : '/x/v2/reply/main?oid=77&mode=3';
  if (!cached.has(page)) cached.set(page, fetch(url).then(response => response.json()));
  return cached.get(page);
}
async function show(page) {
  const {data} = await loadPage(page);
  if (!page && mainNext) await Promise.all([loadPage(2), loadPage(3)]);
  if (!page && location.search === '?cache') await Promise.all([loadPage(2), loadPage(1)]);
  const box = document.createElement(mainNext && page === 2 ? 'bili-comment-thread-renderer' : page ? 'bili-comment-reply-renderer' : 'section');
  box.style.display = 'block';
  box.innerHTML = '<img src="/face.png" width="24" height="24"><bili-rich-text style="display:block"><p>' +
    data.replies[0].content.message + '</p></bili-rich-text>';
  if (mainNext && page === 2) root.appendChild(box);
  else body.appendChild(box);
  if (page >= 2) return;
  const control = document.createElement('bili-text-button');
  control.style.display = 'inline-block';
  control.textContent = page ? '继续' : '点击查看';
  if (page) {
    control.className = 'pagination-item';
    control.setAttribute('data-page', '2');
    if (mainNext) {
      control.addEventListener('click', () => { control.remove(); show(2); });
      root.appendChild(control);
      return;
    }
    control.setAttribute('data-root', '100');
    await fetch('/x/v2/reply/reply?oid=77&root=100&pn=3').then(response => response.json());
    const wrong = document.createElement('button');
    wrong.className = 'pagination-item';
    wrong.textContent = '3';
    wrong.onclick = () => show(3);
    body.appendChild(wrong);
    const disabled = document.createElement('span');
    disabled.setAttribute('aria-disabled', 'true');
    const shadow = disabled.attachShadow({mode:'open'});
    shadow.innerHTML = '<button>下一页</button>';
    shadow.querySelector('button').onclick = () => show(3);
    body.appendChild(disabled);
  }
  control.attachShadow({mode:'open'}).innerHTML = '<button style="width:110px;height:40px"><slot></slot></button>';
  control.addEventListener('click', () => { control.remove(); show(page + 1); });
  if (page) setTimeout(() => root.appendChild(control), 360);
  else body.appendChild(control);
}
requestIdleCallback(() => show(0), {timeout:100});
</script>`;

for (const cache of [false, true, "cursor"]) test("comment pagination skips disabled shadow controls and unrelated page numbers, cache=" + cache, { timeout: 20000 }, async t => {
  const face = encodeSurfaceToPng({ width: 24, height: 24, pixels: new Uint8ClampedArray(24 * 24 * 4).fill(255) });
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/face.png") return res.writeHead(200, { "Content-Type": "image/png" }).end(face);
    if (!url.pathname.includes("/reply/")) return res.writeHead(200, { "Content-Type": "text/html;charset=utf-8" }).end(html);
    const next = Number(url.searchParams.get("next"));
    const num = next ? next - 8 : Number(url.searchParams.get("pn") ?? 0);
    const reply = { rpid_str: String(100 + num), root_str: next ? "0" : num ? "100" : "0", member: { avatar: "/face.png" },
      content: { message: ["主楼正文", "展开内容", "下一页内容", "错误页"][num] } };
    const data = { replies: [reply], ...(num ? { page: { count: 3, num, size: 1 } } : { cursor: { all_count: 1, is_end: true } }) };
    if (cache === "cursor") {
      if (num === 1) data.page.count = 1;
      else data.cursor = { all_count: 3, next: next + 10, is_end: next > 0 };
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ code: 0, data }));
  });
  const tab = new TabSession();
  t.after(() => { tab.dispose(); server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const task = { requests: [] };
  observe(tab.network, task.requests, "127.0.0.1");
  await tab.navigate("http://127.0.0.1:" + server.address().port + (cache === "cursor" ? "/?cursor" : cache ? "/?cache" : "/"), {
    viewport: { width: 1280, height: 900, devicePixelRatio: 1 }, keepAlive: true,
  });
  assert.equal(await comments(task, tab), "comments-expanded-and-paged");
  assert.deepEqual(task.expandedIds, ["101"]);
  assert.deepEqual(task.paged.matched, ["102"]);
  if (cache === "cursor") {
    assert.equal(task.nextScope, "main");
    assert.equal(task.requests.slice(task.expandIndex).some(row => row.next), false);
    return;
  }
  const pages = task.requests.map(row => row.pn).filter(Boolean);
  assert.deepEqual(cache ? pages.sort() : pages, cache ? ["1", "2", "3"] : ["1", "3", "2"]);
  if (cache) assert.equal(task.requests.slice(task.expandIndex).some(row => row.pn === "1" || row.pn === "2"), false);
});
