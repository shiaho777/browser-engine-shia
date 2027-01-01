import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { TabSession } from "../packages/app/dist/tab-session.js";

const suite = JSON.parse(await readFile(new URL("../docs/sites/journeys.json", import.meta.url), "utf8"));
const viewport = suite.viewports.desktop;
const output = process.argv[2] ?? "bilibili-results.json";
const report = { started: new Date().toISOString(), viewport, profile: "anonymous", tasks: {} };
const save = () => import.meta.main ? writeFile(output, JSON.stringify(report, null, 2) + "\n") : undefined;
const limit = 4 * 1024 * 1024;

function video(url) {
  try {
    const u = new URL(url, "https://www.bilibili.com");
    return u.origin === "https://www.bilibili.com" ? /^\/video\/(BV[a-zA-Z0-9]+)(?:\/|$)/.exec(u.pathname)?.[1] : undefined;
  } catch { return undefined; }
}

const replyEntities = new WeakMap();
const cursors = new WeakMap();
const clean = value => String(value ?? "").normalize("NFC").replace(/[\s\u200b]+/gu, "");
function faceKey(value) {
  try {
    const url = new URL(value, "https://i0.hdslb.com");
    return url.pathname.split("@")[0];
  } catch { return ""; }
}

function recordResponse(entry, bytes) {
  if (bytes.length > limit) return;
  try {
    const result = JSON.parse(Buffer.from(bytes).toString("utf8"));
    entry.code = result.code;
    if (entry.path.includes("/reply/")) {
      const replies = result.data?.replies ?? [];
      const rows = [];
      const collect = (row, parent) => {
        if (!row || typeof row !== "object") return;
        const id = String(row.rpid_str ?? row.rpid ?? "");
        const rootId = String(row.root_str || row.root || "0");
        const threadId = parent && rootId === "0" && id !== parent ? parent : rootId;
        if (id) rows.push({ id, parent: threadId, body: clean(row.content?.message), replies: Number(row.rcount) || 0, face: row.member?.avatar ? faceKey(row.member.avatar) : "" });
      };
      const thread = row => {
        collect(row, entry.root);
        if (Array.isArray(row?.replies)) row.replies.forEach(child => collect(child, entry.root ?? String(row.rpid_str ?? row.rpid)));
      };
      if (Array.isArray(replies)) replies.forEach(thread);
      if (entry.path.endsWith("/main")) {
        if (Array.isArray(result.data?.top_replies)) result.data.top_replies.forEach(thread);
        if (Array.isArray(result.data?.hots)) result.data.hots.forEach(thread);
        thread(result.data?.top?.upper);
      }
      replyEntities.set(entry, rows);
      entry.ids = [...new Set(rows.map(row => row.id))];
      entry.threads = rows.filter(row => row.parent === "0").map(row => ({ id: row.id, replies: row.replies }));
      const page = result.data?.page;
      entry.count = result.data?.cursor?.all_count ?? page?.count;
      if (page?.num > 0 && page?.size > 0 && Number.isSafeInteger(page.count)) {
        entry.page = page.num;
        entry.pages = Math.ceil(page.count / page.size);
      }
      const cursor = result.data?.cursor;
      const next = cursor?.pagination_reply?.next_offset ?? cursor?.next;
      if (next !== undefined && String(next).length <= 4096) cursors.get(entry).next = String(next);
      entry.more = result.data?.cursor?.is_end === false;
      entry.end = result.data?.cursor?.is_end === true;
      entry.authRequired = result.code === -101 || /登录/.test(result.message ?? "");
      return;
    }
    const rows = result.data?.item ?? result.data?.result ?? [];
    if (!Array.isArray(rows)) return;
    const ids = new Set();
    for (const row of rows.flatMap(item => Array.isArray(item.data) ? item.data : [item])) {
      if (/^BV[a-zA-Z0-9]+$/.test(row?.bvid)) ids.add(row.bvid);
    }
    entry.ids = [...ids];
  } catch { entry.invalid = true; }
}

export function observe(network, requests, apiHost = "api.bilibili.com") {
  for (const method of ["request", "requestStream"]) {
    const send = network[method].bind(network);
    network[method] = async req => {
      const url = URL.parse(req.url);
      if (url && /(?:^|\.)bilivideo\.(?:com|cn)$/.test(url.hostname) && requests.length < 512 &&
          (/\.m4s$/i.test(url.pathname) || req.headers?.range || req.headers?.Range)) {
        const now = () => Math.round(performance.timeOrigin + performance.now());
        const range = /^bytes=(\d+)-(\d*)$/i.exec(req.headers?.range ?? req.headers?.Range ?? "");
        const entry = { path: "/media/segment", start: now(), range: range ? range.slice(1) : undefined };
        requests.push(entry);
        try {
          const response = await send(req);
          entry.status = response.status;
          entry.headersAt = now();
          entry.mime = response.headers?.["content-type"]?.split(";")[0];
          if (method === "request") {
            entry.bytes = response.body?.length;
            entry.end = now();
          } else {
            return { ...response,
              async collect(onChunk) {
                try {
                  const bytes = await response.collect(onChunk);
                  entry.bytes = bytes.length;
                  return bytes;
                } finally { entry.end = now(); }
              },
              bodyStream: { async *[Symbol.asyncIterator]() {
                let bytes = 0;
                try {
                  for await (const chunk of response.bodyStream) {
                    bytes += chunk.byteLength;
                    yield chunk;
                  }
                } finally {
                  entry.bytes = bytes;
                  entry.end = now();
                }
              } },
            };
          }
          return response;
        } catch (error) {
          entry.failed = true;
          entry.end = now();
          throw error;
        }
      }
      if (url?.hostname !== apiHost || !/\/(?:feed\/rcmd|index\/top\/feed|player\/(?:wbi\/)?playurl|search\/|reply\/(?:wbi\/)?(?:main|reply))/.test(url.pathname)) return send(req);
      const entry = { path: url.pathname };
      if (entry.path.includes("/reply/")) {
        const cursor = {};
        cursors.set(entry, cursor);
        const pagination = url.searchParams.get("pagination_str");
        if (pagination && pagination.length <= 8192) {
          try { cursor.sent = JSON.parse(pagination)?.offset; } catch {}
        }
        cursor.sent ??= url.searchParams.get("next") ?? undefined;
        for (const key of ["root", "oid", "pn", "next", "mode"]) {
          const value = url.searchParams.get(key);
          if (value && /^\d{1,22}$/.test(value)) entry[key] = value;
        }
      }
      requests.push(entry);
      let response;
      try { response = await send(req); }
      catch (error) { entry.failed = true; throw error; }
      entry.status = response.status;
      if (method === "request") {
        recordResponse(entry, response.body);
        return response;
      }
      return { ...response,
        async collect(onChunk) {
          const body = await response.collect(onChunk);
          recordResponse(entry, body);
          return body;
        },
        bodyStream: { async *[Symbol.asyncIterator]() {
          const chunks = [];
          let size = 0;
          for await (const chunk of response.bodyStream) {
            size += chunk.length;
            if (size <= limit) chunks.push(Buffer.from(chunk));
            yield chunk;
          }
          if (size <= limit) recordResponse(entry, Buffer.concat(chunks));
        } },
      };
    };
  }
}

function center(target) {
  if (!target) return null;
  const visibility = target.ownerDocument?.defaultView?.getComputedStyle(target)?.visibility;
  if (visibility === "hidden" || visibility === "collapse") return null;
  const { left, top, right, bottom } = target.getBoundingClientRect();
  const x0 = Math.max(0, left), y0 = Math.max(0, top);
  const x1 = Math.min(viewport.width, right), y1 = Math.min(viewport.height, bottom);
  return x1 > x0 && y1 > y0 ? { x: (x0 + x1) / 2, y: (y0 + y1) / 2 } : null;
}

function cards(document) {
  const results = [];
  for (const card of Array.from(document.querySelectorAll(".bili-video-card")).slice(0, 80)) {
    const link = card.querySelector('.bili-video-card__info--tit a[href*="/video/"]') ?? card.querySelector('a[href*="/video/"]');
    const id = video(link?.getAttribute("href"));
    if (!id) continue;
    const title = card.querySelector(".bili-video-card__info--tit");
    const image = card.querySelector("img");
    let point = null;
    for (const candidate of [link, title, image]) {
      const middle = center(candidate);
      if (!middle) continue;
      const { left, right } = candidate.getBoundingClientRect();
      point = [middle, ...[.2, .8].map(x => ({ x: left + (right - left) * x, y: middle.y }))]
        .find(({ x, y }) => {
          const target = document.elementFromPoint(x, y);
          const anchor = target?.closest("a[href]");
          return anchor && video(anchor.getAttribute("href")) === id;
        }) ?? null;
      if (point) break;
    }
    const stats = card.querySelectorAll(".bili-video-card__stats--item");
    const count = (stats[0] ?? card.querySelector(".bili-video-card__stats--left"))?.textContent?.trim().match(/^([\d.,]+)\s*([万亿]?)/);
    const activity = stats[1]?.textContent?.trim().match(/^([\d.,]+)\s*([万亿]?)/);
    const danmaku = activity ? Number(activity[1].replaceAll(",", "")) * (activity[2] === "万" ? 1e4 : activity[2] === "亿" ? 1e8 : 1) : 0;
    const views = count ? Number(count[1].replaceAll(",", "")) * (count[2] === "亿" ? 1e8 : count[2] === "万" ? 1e4 : 1) : 0;
    results.push({ id, views, danmaku, title: !!title?.textContent?.trim(), cover: !!image?.naturalWidth && image.complete, point });
  }
  return results;
}

async function settle(tab, done, timeout = 12000) {
  const deadline = Date.now() + timeout;
  let turns = 0;
  do {
    turns++;
    await tab.pump(1, { settleMs: 120 });
    if (done()) break;
    await delay(90);
  } while (turns < 4 || Date.now() < deadline);
}

function challenged(tab) {
  return /验证码|安全验证|访问异常|风控|验证中心|captcha/i.test(tab.title) || /\/captcha\b/.test(tab.url);
}

async function playback(tab, task) {
  const doc = () => tab.context.globals?.document;
  const startedAt = performance.now();
  let selected;
  const element = (checkVisibility = true) => {
    if (selected?.isConnected && selected.ownerDocument === doc() && (!checkVisibility || center(selected))) return selected;
    selected = Array.from(doc()?.querySelectorAll("video") ?? []).find(node => center(node));
    return selected;
  };
  const read = (visible = true) => {
    const v = element(visible);
    if (!v) return null;
    const q = v.getVideoPlaybackQuality();
    const ranges = v.buffered;
    const played = v.played;
    let playedSeconds = 0;
    for (let i = 0; i < played.length; i++) playedSeconds += Math.max(0, played.end(i) - played.start(i));
    return { paused: v.paused, position: v.currentTime, ready: v.readyState, width: v.videoWidth, height: v.videoHeight,
      error: v.error?.code, frames: q.totalVideoFrames - q.droppedVideoFrames, played: played.length, playedSeconds, seeking: v.seeking,
      buffered: Array.from({ length: Math.min(ranges.length, 16) }, (_, i) => [ranges.start(i), ranges.end(i)]) };
  };
  await settle(tab, () => {
    if (challenged(tab)) return true;
    const v = element();
    return !!v && (!v.paused || v.readyState >= 1 || !!center(doc()?.querySelector(".bpx-player-ctrl-play")));
  });
  if (challenged(tab)) return "challenge";
  const initial = task.initial = read();
  const player = selected;
  task.controlReadyMs = Math.round(performance.now() - startedAt);
  if (!initial) return "no-visible-video";
  if (initial.paused) {
    const point = center(doc()?.querySelector(".bpx-player-ctrl-play")) ?? center(element());
    if (!point) return "no-play-control";
    const { hit } = await tab.clickAt(point.x, point.y);
    task.play = { ...point, tag: hit.tag };
  }
  const advanced = state => state && !state.paused && state.ready >= 2 && state.width > 0 && state.height > 0 &&
    !state.seeking && state.playedSeconds >= initial.playedSeconds + 1 &&
    state.position >= initial.position + 1 && state.frames >= initial.frames + 2;
  task.samples = [];
  const started = performance.now();
  task.sampleOrigin = Math.round(performance.timeOrigin + started);
  let previous = initial;
  let steps = 0;
  let consecutive = 0;
  let progress = performance.now();
  let longest = 0;
  let maxGap = 0;
  let lastAdvance;
  let lastFrameAt = started, lastFrames = initial.frames;
  let maxPumpMs = 0, maxReadMs = 0, maxFrameGapMs = 0, maxPlayingGapMs = 0;
  const stalls = [];
  const edges = new Map();
  const crossings = [];
  let paintedPosition;
  do {
    const before = performance.now();
    await tab.pump(1, { settleMs: 32 });
    const pumped = performance.now();
    const state = read(false);
    const now = performance.now();
    if (state && selected !== player) return "player-replaced";
    if (state?.ready >= 1) task.metadataMs ??= Math.round(now - startedAt);
    if (state?.frames > initial.frames) task.firstNewFrameMs ??= Math.round(now - startedAt);
    if (state && task.samples.length < 120) task.samples.push({ ms: Math.round(now - started), ...state });
    if (!state || challenged(tab) || state.error) break;
    maxPumpMs = Math.max(maxPumpMs, pumped - before);
    maxReadMs = Math.max(maxReadMs, now - pumped);
    if (state.paused || state.seeking || paintedPosition !== undefined && state.position < paintedPosition) {
      edges.clear();
      paintedPosition = undefined;
    } else {
      for (const [start, end] of state.buffered) {
        if (start > state.position || !Number.isFinite(end) || end <= (paintedPosition ?? initial.position)) continue;
        if (!edges.has(end) && edges.size < 64) edges.set(end, { observedAtMs: Math.round(now - started) });
        for (const [edge, data] of edges) {
          if (edge > start && edge < end && data.extendedAtMs === undefined) data.extendedAtMs = Math.round(now - started);
        }
      }
      if (state.frames > lastFrames) {
        for (const [edge, data] of edges) {
          if (state.position <= edge) continue;
          if (paintedPosition !== undefined && paintedPosition <= edge && crossings.length < 32) {
            crossings.push({ edge, ...data, from: paintedPosition, to: state.position,
              ms: Math.round(now - started), gapMs: Math.round(now - lastFrameAt),
              pumpMs: Math.round(pumped - before), ready: state.ready });
          }
          edges.delete(edge);
        }
        paintedPosition = state.position;
      }
      maxFrameGapMs = Math.max(maxFrameGapMs, now - lastFrameAt);
      if (lastFrames > initial.frames) maxPlayingGapMs = Math.max(maxPlayingGapMs, now - lastFrameAt);
      const ahead = state.buffered.find(([start, end]) => start <= state.position && end >= state.position)?.[1] ?? state.position;
      if (stalls.length < 32 && (state.ready < 3 || now - lastFrameAt > 1250)) {
        stalls.push({ ms: Math.round(now - started), position: state.position, ready: state.ready,
          firstFramePending: lastFrames === initial.frames,
          bufferedMs: Math.round((ahead - state.position) * 1000), frameGapMs: Math.round(now - lastFrameAt),
          pumpMs: Math.round(pumped - before), readMs: Math.round(now - pumped) });
      }
    }
    if (state.paused || state.seeking || state.frames !== lastFrames) lastFrameAt = now;
    lastFrames = state.frames;
    if (!state.paused && !state.seeking && state.position > previous.position) {
      if (lastAdvance !== undefined) maxGap = Math.max(maxGap, now - lastAdvance);
      lastAdvance = now;
    }
    if (now - progress <= 1250 && state.ready >= 3 && !state.paused && !state.seeking && state.frames > previous.frames && state.playedSeconds > previous.playedSeconds &&
        state.position > previous.position && state.position - previous.position <= (now - progress) / 1000 * 1.5 + .5) {
      steps++;
      consecutive += state.playedSeconds - previous.playedSeconds;
      longest = Math.max(longest, consecutive);
      progress = now;
    } else if (state.ready < 3 || state.seeking || state.paused || state.position < previous.position || now - progress > 1250) {
      steps = 0;
      consecutive = 0;
      progress = now;
    }
    if (state.frames !== previous.frames || !steps || state.seeking || state.paused) previous = state;
    if (advanced(state) && consecutive >= 6 && steps >= 4) break;
    await delay(40);
  } while (performance.now() - started < 24000);
  task.timing = { maxPumpMs: Math.round(maxPumpMs), maxReadMs: Math.round(maxReadMs),
    maxObservedFrameGapMs: Math.round(maxFrameGapMs), maxPlayingGapMs: Math.round(maxPlayingGapMs), stalls, bufferedEdgeCrossings: crossings };
  task.continuous = { steps, seconds: consecutive, longest, maxGapMs: Math.round(maxGap) };
  const final = task.final = read();
  if (challenged(tab)) return "challenge";
  if (selected && selected !== player) return "player-replaced";
  if (final?.error) return "media-error";
  return !advanced(final) ? "playback-stalled" : consecutive >= 6 && steps >= 4 ? "video-continuous" : "video-advanced";
}

async function watchDetail(tab, id, task, playbackOnly = false) {
  task.phase = "playback";
  task.playback = {};
  await save();
  task.playback.result = await playback(tab, task.playback);
  if (challenged(tab) || video(tab.url) !== id) return "detail-interrupted";
  if (playbackOnly) return task.playback.result;
  task.phase = "comments";
  task.comments = {};
  await save();
  task.comments.result = await comments(task.comments, tab, task.requests);
  if (video(tab.url) !== id) return "detail-interrupted";
  return task.comments.result !== "comments-expanded-and-paged" ? task.comments.result :
    task.playback.result === "video-continuous" ? "watch-complete" : task.playback.result;
}

async function replayDetail(id, task, playbackOnly) {
  const tab = new TabSession();
  observe(tab.network, task.requests);
  try {
    task.phase = "detail";
    await save();
    await tab.navigate("https://www.bilibili.com/video/" + id + "/", { viewport, keepAlive: true });
    if (challenged(tab)) return "challenge";
    const doc = tab.context.globals?.document;
    task.detail = { id: video(tab.url), player: !!center(doc?.querySelector("#bilibili-player")),
      title: !!doc?.querySelector("h1")?.textContent?.trim() };
    if (task.detail.id !== id || !task.detail.player || !task.detail.title) return "detail-mismatch";
    return await watchDetail(tab, id, task, playbackOnly);
  } finally { tab.dispose(); }
}

async function journey(mode, task) {
  const full = mode === "watch";
  if (full) mode = "search-input";
  const typed = mode === "search-input";
  if (typed) mode = "search";
  const start = suite.cases.find(entry => entry.id === "bilibili-" + mode).url;
  const open = (jar, native = true) => new TabSession(1, undefined, undefined, undefined, undefined, jar, native);
  let tab = open();
  const document = () => tab.context.globals?.document;
  observe(tab.network, task.requests);
  try {
    if (typed) {
      const home = suite.cases.find(entry => entry.id === "bilibili-home").url;
      task.phase = "home";
      await save();
      await tab.navigate(home, { viewport, keepAlive: true });
      const input = () => center(document()?.querySelector(".nav-search-input"));
      await settle(tab, () => challenged(tab) || !!input());
      if (challenged(tab)) return "challenge";
      const point = input();
      if (!point) return "missing-search-input";
      const { editable } = await tab.clickAt(point.x, point.y);
      if (!editable) return "search-focus-failed";
      const query = new URL(start).searchParams.get("keyword");
      tab.takeNewTabRequests();
      task.phase = "submit";
      await save();
      await tab.commitText(editable.nodeId, query);
      await tab.pressKey("Enter", "Enter");
      const matches = url => {
        const target = URL.parse(url);
        return target?.origin === new URL(start).origin && target.searchParams.get("keyword") === query;
      };
      let destination;
      const submitted = () => {
        destination ??= tab.takeNewTabRequests().find(request => matches(request.url) && (!request.method || request.method === "GET"));
        return !!destination || matches(tab.url) || challenged(tab);
      };
      if (!submitted()) await settle(tab, submitted);
      if (challenged(tab)) return "challenge";
      task.input = { ...point, submitted: !!destination || matches(tab.url), newTab: !!destination };
      task.phase = "results";
      await save();
      if (!task.input.submitted) return "search-not-submitted";
      if (destination) {
        const jar = tab.network.jar;
        tab.dispose();
        tab = open(jar);
        observe(tab.network, task.requests);
        await tab.navigate(destination.url, { viewport, keepAlive: true, initiator: home, navigationFromDocument: true });
      }
    } else await tab.navigate(start, { viewport, keepAlive: true });
    await settle(tab, () => challenged(tab) || !!document()?.querySelector('.bili-video-card a[href*="/video/"]'));
    task.status = tab.network.events.findLast(event => event.url === tab.url)?.status;
    if (challenged(tab)) return "challenge";
    if (!document()) return "no-document";
    task.initial = cards(document());
    await save();
    if (!task.initial.length) return "no-cards";
    let index = 0;
    const old = new Set();
    if (mode === "home") {
      for (const card of task.initial) old.add(card.id);
      const button = center(document().querySelector(".feed-roll-btn button"));
      if (!button) return "no-refresh-control";
      index = task.requests.length;
      const { hit } = await tab.clickAt(button.x, button.y);
      task.refresh = { ...button, tag: hit.tag };
    }
    const searchResults = item => /\/search\/(?:all|type)(?:\/|$)/.test(item.path);
    const eligible = () => new Set(task.requests.slice(index)
      .filter(item => item.code === 0 && (mode === "home" ? /feed/.test(item.path) : searchResults(item)))
      .flatMap(item => item.ids ?? []).filter(id => !old.has(id)));
    const select = list => {
      const ids = eligible();
      return (full ? [...list].sort((a, b) => b.danmaku - a.danmaku || b.views - a.views) : list).find(card => card.title && card.point && card.cover && (ids.has(card.id) ||
        (mode === "search" && task.status === 200 && task.initial.some(row => row.id === card.id) && !task.requests.some(searchResults))));
    };
    if (mode === "home" || !select(task.initial)) {
      await settle(tab, () => challenged(tab) || !!select(cards(document())));
    }
    if (challenged(tab)) return "challenge";
    task.rendered = mode === "search" && select(task.initial) ? task.initial : cards(document());
    const selected = select(task.rendered);
    const ids = eligible();
    const rendered = new Set(task.rendered.map(card => card.id));
    task.response = { eligible: ids.size, matched: [...ids].filter(id => rendered.has(id)).length,
      visible: task.rendered.filter(card => card.title && card.cover && card.point).length };
    if (!selected) {
      if (mode === "home" && !eligible().size) return task.requests.length === index ? "no-refresh-request" : "no-new-response-ids";
      return "no-matching-visible-card";
    }
    tab.takeNewTabRequests();
    const { id } = selected;
    const point = cards(document()).find(card => card.id === id && card.point)?.point;
    if (!point) return "card-no-longer-hittable";
    const { hit } = await tab.clickAt(point.x, point.y);
    task.click = { ...point, id, tag: hit.tag, link: video(hit.href) };
    const popups = tab.takeNewTabRequests();
    task.phase = "detail";
    await save();
    const destination = popups.find(request => video(request.url) === id);
    if (destination && (!destination.method || destination.method === "GET")) {
      const jar = tab.network.jar;
      const initiator = tab.url;
      tab.dispose();
      tab = open(jar, !full);
      observe(tab.network, task.requests);
      await tab.navigate(destination.url, { keepAlive: true, viewport, initiator, navigationFromDocument: true });
    }
    const arrived = () => challenged(tab) || (video(tab.url) === id && !!document()?.querySelector("#bilibili-player"));
    if (!arrived()) await settle(tab, arrived);
    task.detail = { id: video(tab.url), player: !!center(document()?.querySelector("#bilibili-player")),
      title: !!document()?.querySelector("h1")?.textContent?.trim() };
    if (challenged(tab)) return "challenge";
    if (task.detail.id !== id || !task.detail.player || !task.detail.title) return "detail-mismatch";
    if (task.click.link && task.click.link !== id) return "hit-mismatch";
    if (!full) return "opened-matching-detail";
    return await watchDetail(tab, id, task);
  } finally { tab.dispose(); }
}

function richBody(node) {
  if (node.nodeType === 3) return node.textContent;
  if (["style", "script", "template"].includes(node.localName)) return "";
  if (node.localName === "img") return node.getAttribute("alt") || node.getAttribute("title") || "";
  if (node.localName === "slot") {
    const assigned = node.assignedNodes?.({ flatten: true });
    if (assigned?.length) return Array.from(assigned, richBody).join("");
  }
  return Array.from((node.shadowRoot ?? node).childNodes ?? [], richBody).join("");
}

function commentState(tab, requests) {
  const globals = tab.context.globals;
  const doc = globals?.document;
  const root = doc?.querySelector("bili-comments")?.shadowRoot ?? doc?.querySelector("#commentapp");
  const state = { threads: 0, replies: 0, bodies: 0, avatars: 0, visibleBodies: 0, visibleAvatars: 0,
    login: Array.from(doc?.querySelectorAll(".bili-mini-mask, .bili-mini-login, .login-panel-popover") ?? []).some(center) };
  const controls = {};
  const owners = new Map();
  const detached = new Map();
  const pageNumbers = new Map();
  const seen = new Set();
  const records = [];
  const images = [];
  const topic = requests.findLast(entry => entry.code === 0 && entry.path.endsWith("/main"))?.oid;
  const entities = requests.filter(entry => entry.code === 0 && (!topic || topic === entry.oid))
    .flatMap(entry => replyEntities.get(entry) ?? []);
  const byBody = new Map();
  for (const entity of entities) {
    if (!entity.body) continue;
    if (!byBody.has(entity.body)) byBody.set(entity.body, []);
    byBody.get(entity.body).push(entity);
  }
  const response = new Map(entities.map(row => [row.id, row]));
  const faces = new Set(entities.map(row => row.face).filter(Boolean));
  function visit(node, avatar = false, rich = false, owner = null) {
    if (!node || seen.has(node) || seen.size >= 30000) return;
    seen.add(node);
    const tag = node.localName;
    if (tag === "style" || tag === "script" || tag === "template") return;
    if (tag === "bili-comment-thread-renderer" || tag === "bili-comment-reply-renderer") {
      const reply = tag === "bili-comment-reply-renderer";
      owner = { node, reply, thread: reply ? owner?.thread ?? owner : undefined, hints: new Set(), bodies: new Set(), allBodies: new Set(), faces: new Set() };
      records.push(owner);
    }
    if (owner && tag && !rich) {
      const id = node.getAttribute("data-rpid") || node.getAttribute("data-reply-id") ||
        (tag === "a" && /#reply(\d+)$/.exec(node.getAttribute("href") ?? "")?.[1]);
      if (id && response.has(id)) owner.hints.add(id);
    }
    if (tag === "bili-comment-thread-renderer") state.threads++;
    if (tag === "bili-comment-reply-renderer") state.replies++;
    if (tag === "bili-rich-text" && !rich) {
      const content = node.shadowRoot ?? node;
      const parts = Array.from(content.querySelectorAll("#contents, #content, .contents, .text, p"));
      const bodies = new Set();
      for (const part of [content, ...parts]) {
        const text = clean(richBody(part));
        if (text) bodies.add(text);
      }
      if (bodies.size) {
        const visible = !!center(node) || parts.some(center);
        state.bodies++;
        if (visible) state.visibleBodies++;
        for (const text of bodies) {
          owner?.allBodies.add(text);
          if (visible) owner?.bodies.add(text);
        }
      }
    }
    if (tag === "img" && (avatar || owner)) {
      const source = node.currentSrc || node.getAttribute("src");
      const url = source ? URL.parse(source, tab.url) : null;
      const entry = url && tab.network.events.findLast(e => e.url === url.href);
      const key = source && faceKey(source);
      const isFace = avatar || !!key && faces.has(key);
      const inView = !!center(node);
      images.push({ avatar: isFace, host: url?.hostname, source: !!source, lazy: node.loading === "lazy",
        complete: node.complete, pixels: node.naturalWidth, status: entry?.status, inView });
      if (isFace && node.complete && node.naturalWidth > 0) {
        state.avatars++;
        if (inView && key) {
          state.visibleAvatars++;
          owner?.faces.add(key);
        }
      }
    }
    if (tag === "button" || tag === "bili-text-button" || tag === "bili-button" || tag === "a" || node.getAttribute?.("role") === "button" ||
        node.hasAttribute?.("data-page") || node.hasAttribute?.("data-pn") || node.getAttribute?.("role") === "link" ||
        tag === "span" && !node.childElementCount || tag === "div" && !node.childElementCount) {
      const label = clean(node.getAttribute?.("aria-label") || node.getAttribute?.("title") ||
        (node.shadowRoot || tag === "slot" ? richBody(node) : node.textContent)).replace(/[>›»〉》→]+$/, "");
      if (!rich && /^(?:请)?登录(?:后)?(?:点击)?(?:查看|展开|加载)(?:更多|全部)?(?:回复|评论)$/.test(label) && center(node)) state.loginGate = true;
      const number = /^(?:(?:跳转到|转到|前往|goto)?(?:第|page)?)?(\d+)(?:页)?$/i.exec(label);
      const pageHint = /^(\d{1,6})$/.exec(node.getAttribute("data-page") ?? node.getAttribute("data-pn") ?? node.getAttribute("aria-posinset") ?? "");
      const nextLabel = /^(?:next|nextpage|下一页|下页|加载更多|查看更多回复)$/i.test(label) || node.getAttribute("rel") === "next";
      const nextIcon = /(?:^|[-_ ])next(?:$|[-_ ])/i.test(node.className ?? "");
      const expand = /^(?:共[\d.,万]+条回复[,，]?)?(?:(?:点击)?(?:查看全部|展开全部|展开更多|展开|查看)(?:剩余)?(?:[\d.,万]+条)?(?:回复)?|更多[\d.,万]+条回复)$/.test(label);
      if (!rich && (number || pageHint || nextLabel || nextIcon || expand) && !node.disabled) {
        let disabled = false, pager = false, rootHint, related;
        const path = new Set();
        for (let item = node; item && !path.has(item); item = item.assignedSlot ?? item.parentNode ?? item.host) {
          path.add(item);
          if (item.matches?.('[disabled], [inert], [aria-disabled="true"], [aria-current="page"], [aria-current="true"], .disabled, .is-disabled')) {
            disabled = true;
            break;
          }
          if (!owner) {
            rootHint ??= item.getAttribute?.("data-root") || item.getAttribute?.("data-root-id") || undefined;
            const control = item.getAttribute?.("aria-controls");
            if (control && !related) related = item.getRootNode?.().getElementById?.(control);
          }
          if (/pagin|pager|paging|页码|分页/i.test([item.className, item.id, item.localName, item.getAttribute?.("aria-label")].join(" "))) pager = true;
        }
        const kind = expand ? "expand" : nextLabel || pager && (number || pageHint || nextIcon) ? "next" : null;
        if (kind && !disabled) {
          if (number || pager && pageHint) pageNumbers.set(node, Number((number ?? pageHint)[1]));
          (controls[kind] ??= []).push(node);
          if (owner) owners.set(node, owner.thread ?? owner);
          else if (kind === "next" && (rootHint || related)) detached.set(node, { rootHint, related });
        }
      }
    }
    const assigned = tag === "slot" ? node.assignedElements?.({ flatten: true }) : undefined;
    const children = assigned?.length ? assigned : node.shadowRoot ? [node.shadowRoot] : node.children;
    for (const child of children ?? []) visit(child, avatar || tag === "bili-avatar", rich || tag === "bili-rich-text", owner);
  }
  visit(root);
  state.visibleIds = [];
  state.mainIds = [];
  state.replyIds = [];
  state.textIds = [];
  for (const record of records) {
    const candidates = [...record.allBodies].flatMap(body => byBody.get(body) ?? []).filter(row =>
      record.reply ? row.parent !== "0" && (!record.thread?.id || record.thread.id === row.parent) : row.parent === "0");
    const hinted = candidates.filter(row => record.hints.has(row.id));
    const rows = hinted.length ? hinted : candidates;
    const all = new Set(rows.map(row => row.id));
    if (all.size === 1) record.id = [...all][0];
    const byText = rows.filter(row => record.bodies.has(row.body));
    const textIds = new Set(byText.map(row => row.id));
    if (textIds.size === 1) state.textIds.push(...textIds);
    const matches = byText.filter(row => record.reply && !record.faces.size || row.face && record.faces.has(row.face));
    const ids = new Set(matches.map(row => row.id));
    if (ids.size === 1) {
      record.id = [...ids][0];
      state.visibleIds.push(...ids);
      (record.reply ? state.replyIds : state.mainIds).push(...ids);
    }
  }
  state.renderedIds = records.map(row => row.id).filter(Boolean);
  for (const record of records) record.replies = response.get(record.id)?.replies ?? 0;
  for (const [control, { rootHint, related }] of detached) {
    const matches = records.filter(row => !row.reply && row.id && (!rootHint || rootHint === row.id) &&
      (!related || related === row.node || row.node.contains?.(related) || row.node.shadowRoot?.contains?.(related)));
    if (matches.length === 1) owners.set(control, matches[0]);
    else controls.next = controls.next.filter(node => node !== control);
  }
  state.expandControls = controls.expand?.length ?? 0;
  state.pagingControls = controls.next?.length ?? 0;
  return { state, controls, images, owners, pageNumbers, records };
}

export async function comments(task, existing, requests = task.requests, id) {
  const tab = existing ?? new TabSession(1, undefined, undefined, undefined, undefined, undefined, true);
  if (!existing) observe(tab.network, requests);
  const reply = entry => entry.path.includes("/reply/") && entry.status === 200 && entry.code === 0;
  const blocked = () => challenged(tab) || requests.some(entry => entry.authRequired);
  const stopped = snap => challenged(tab) ? "challenge" : blocked() || snap.state.login ? "login-required" : null;
  const targets = (kind, snapshot) => (snapshot.controls[kind] ?? []).filter(node => {
    const owner = snapshot.owners.get(node);
    if (kind === "expand") return owner && !owner.reply && (owner.replies > 0 || clean(node.textContent) !== "查看");
    if (!owner && task.threadHasMore) return false;
    const page = snapshot.pageNumbers.get(node);
    if (page !== undefined && page !== (owner ? task.nextThreadPage : task.nextMainPage)) return false;
    return task.root ? owner?.id === task.root || !owner : !owner;
  }).sort((a, b) => {
    const left = snapshot.owners.get(a), right = snapshot.owners.get(b);
    return Number(!!right?.id) - Number(!!left?.id) || (right?.replies ?? 0) - (left?.replies ?? 0);
  });
  const action = async (kind, snapshot) => {
    let controls = targets(kind, snapshot);
    for (let pass = 0; pass < 3 && controls.length; pass++) {
      let covered = 0;
      for (const node of controls.slice(0, 20)) {
        if (!node.isConnected) continue;
        const root = node.getRootNode();
        const candidates = [center(node)];
        for (const child of Array.from(node.shadowRoot?.querySelectorAll("button, a, span, slot, [role=button]") ?? []).slice(0, 6)) {
          candidates.push(center(child));
        }
        const range = node.ownerDocument.createRange();
        range.selectNodeContents(node);
        const parts = [...Array.from(node.getClientRects()), ...Array.from(range.getClientRects())];
        for (const part of parts.slice(0, 10)) {
          const x = part.left + part.width / 2, y = part.top + part.height / 2;
          if (part.width > 0 && part.height > 0 && x >= 0 && x < viewport.width && y >= 0 && y < viewport.height) candidates.push({ x, y });
        }
        const middle = candidates.find(Boolean);
        if (!middle) continue;
        const box = node.getBoundingClientRect();
        for (const fy of [.5, .25, .75]) for (const fx of [.25, .75]) {
          const x = box.left + box.width * fx, y = box.top + box.height * fy;
          if (x >= 0 && x < viewport.width && y >= 0 && y < viewport.height) candidates.push({ x, y });
        }
        const sampled = new Set();
        const point = candidates.filter(Boolean).find(({ x, y }) => {
          const key = x + "," + y;
          if (sampled.has(key)) return false;
          sampled.add(key);
          const target = root.elementFromPoint(x, y);
          const seen = new Set();
          for (let current = target; current && !seen.has(current); current = current.assignedSlot ?? current.parentNode ?? current.host) {
            seen.add(current);
            if (current === node) return true;
          }
          return false;
        });
        if (!point) {
          const stack = root.elementsFromPoint(middle.x, middle.y).slice(0, 6);
          const mask = stack[0]?.closest?.("#limit-mask, #limit-mask-wall");
          if (mask) {
            covered++;
            task.accessMask = true;
            if (/登录/.test(clean(richBody(mask.closest("#limit-mask") ?? mask)))) task.loginMask = true;
          }
          const path = [];
          const hit = tab.hitTestAt(middle.x, middle.y);
          let current = tab.page?.dom.nodes.get(Number(hit.nodeId));
          while (current && path.length < 12) {
            path.push(current.tag ?? current.kind);
            current = tab.page?.dom.nodes.get(current.parent);
          }
          (task.actions ??= []).push({ ...middle, blocked: true, target: node.localName, width: box.width, height: box.height,
            covering: stack[0]?.localName, path, stack: stack.map(el => {
              const rect = el.getBoundingClientRect();
              const style = el.ownerDocument.defaultView.getComputedStyle(el);
              return { tag: el.localName, target: el === node, parent: el === node.parentNode, top: rect.top, height: rect.height,
                position: style.position, zIndex: style.zIndex, pointerEvents: style.pointerEvents, opacity: style.opacity,
                visibility: style.visibility, id: el.id, class: el.getAttribute("class")?.slice(0, 100) };
            }) });
          continue;
        }
        delete task.accessMask;
        delete task.loginMask;
        const owner = snapshot.owners.get(node);
        if (kind === "expand") {
          task.root = owner?.id;
          task.renderedBeforeExpand = snapshot.state.renderedIds;
          task.expandIndex = requests.length;
        } else task.nextScope = owner ? "thread" : "main";
        const { hit } = await tab.clickAt(point.x, point.y);
        (task.actions ??= []).push({ ...point, kind, root: owner?.id, target: node.localName, tag: hit.tag });
        return true;
      }
      if (covered && covered === controls.length) {
        task.controlsMasked = true;
        return false;
      }
      if (pass === 2) break;
      const anchor = controls.find(node => center(node)) ?? controls[0];
      if (pass === 1 && anchor.scrollIntoView) {
        anchor.scrollIntoView({ behavior: "instant", block: "center", inline: "nearest" });
        await tab.pump(1, { settleMs: 60, presentDomChanges: true });
        snapshot = commentState(tab, requests);
        if (stopped(snapshot)) return false;
        controls = targets(kind, snapshot);
        continue;
      }
      const rect = anchor.getBoundingClientRect();
      const reference = rect.top + rect.height / 2 < viewport.height / 2 ? .75 : .4;
      const delta = Math.round(rect.top + rect.height / 2 - viewport.height * reference);
      if (Math.abs(delta) > 1) await tab.scrollBy(0, delta, { settle: true });
      await tab.pump(1, { settleMs: 90 });
      const current = commentState(tab, requests);
      if (stopped(current)) return false;
      snapshot = current;
      controls = targets(kind, current);
    }
    return false;
  };
  try {
    const url = id ? "https://www.bilibili.com/video/" + id + "/" : suite.cases.find(entry => entry.id === "bilibili-watch").url;
    if (!existing) await tab.navigate(url, { viewport, keepAlive: true });
    task.status = tab.network.events.findLast(event => event.url === tab.url)?.status;
    if (challenged(tab)) return "challenge";
    const container = tab.context.globals?.document?.querySelector("#commentapp");
    if (!container) return "missing-comment-host";
    const reveal = async () => {
      const current = tab.context.globals?.document?.querySelector("#commentapp");
      if (!current) return;
      const box = current.getBoundingClientRect();
      const delta = Math.round(box.top - 220);
      if (Math.abs(delta) > 40) {
        const start = tab.page?.scrollY;
        await tab.wheelAt(490, viewport.height - 55, 0, delta);
        if (tab.page?.scrollY === start) await tab.scrollBy(0, delta, { settle: true });
      }
      (task.reveals ??= []).push({ top: box.top, scrollY: tab.page?.scrollY, height: tab.page?.contentHeight });
    };
    const top = container.getBoundingClientRect().top;
    if (top > viewport.height) {
      await tab.wheelAt(490, viewport.height - 55, 0, Math.min(viewport.height * .6, top - viewport.height * .72));
      await tab.pump(1, { settleMs: 120 });
    }
    await reveal();
    await tab.pump(1, { settleMs: 180 });
    await reveal();
    if (!requests.some(reply) && !blocked()) {
      await tab.scrollBy(0, viewport.height * .45, { settle: true });
      await tab.pump(1, { settleMs: 180 });
      await reveal();
    }
    await settle(tab, () => {
      const { state } = commentState(tab, requests);
      return blocked() || state.login || (state.visibleBodies && state.visibleAvatars && state.mainIds.length);
    }, 30000);
    let first = commentState(tab, requests);
    if (!stopped(first) && first.state.visibleBodies && !first.state.mainIds.length) {
      await tab.scrollBy(0, Math.round(viewport.height * .25), { settle: true });
      await tab.pump(1, { settleMs: 240 });
      const visible = commentState(tab, requests);
      if (visible.state.mainIds.length || stopped(visible)) first = visible;
      else {
        await reveal();
        first = commentState(tab, requests);
      }
    }
    task.initial = first.state;
    task.images = first.images;
    await save();
    if (stopped(first)) return stopped(first);
    if (!first.state.visibleBodies) {
      const calls = requests.filter(entry => entry.path.includes("/reply/"));
      if (!calls.length) {
        const doc = tab.context.globals.document;
        task.host = { top: container.getBoundingClientRect().top, attached: container.isConnected,
          children: Array.from(container.children).slice(0, 8).map(child => child.localName),
          defined: !!doc.defaultView?.customElements?.get("bili-comments"), mounted: !!doc.querySelector("bili-comments")?.shadowRoot,
          resources: tab.network.events.filter(entry => /comment|reply/.test(URL.parse(entry.url)?.pathname ?? ""))
            .slice(-10).map(entry => [URL.parse(entry.url).pathname, entry.status]) };
        return "no-comment-request";
      }
      if (!calls.some(reply)) return "comment-request-failed";
      return calls.some(entry => reply(entry) && entry.ids?.length) ? "missing-comment-text" : "empty-comments";
    }
    if (!first.state.visibleAvatars && !first.controls.expand) return "missing-avatar";
    let attempted = false;
    let clicked = false;
    const tried = new Set();
    for (let step = 0; step <= 6; step++) {
      if (stopped(first)) return stopped(first);
      if (first.state.loginGate) return "login-required";
      const available = targets("expand", first);
      const fresh = available.filter(node => !tried.has(first.owners.get(node)?.id ?? node));
      if (fresh.length) {
        attempted = true;
        task.beforeExpand = first.state;
        clicked = await action("expand", { ...first, controls: { ...first.controls, expand: fresh } });
        if (clicked || task.controlsMasked) break;
        for (const node of fresh) tried.add(first.owners.get(node)?.id ?? node);
        first = commentState(tab, requests);
        if (stopped(first)) return stopped(first);
        if (first.state.loginGate) return "login-required";
      }
      if (step === 6) break;
      const before = tab.page?.scrollY;
      await tab.scrollBy(0, viewport.height * .52, { settle: true });
      await tab.pump(1, { settleMs: 120 });
      const previous = first.state.threads;
      first = commentState(tab, requests);
      if (before === tab.page?.scrollY && first.state.threads === previous && !targets("expand", first).length) break;
    }
    if (!clicked) {
      task.beforeExpand ??= first.state;
      return stopped(first) ?? (first.state.loginGate || task.loginMask ? "login-required"
        : task.accessMask ? "comment-access-limited" : attempted ? "expand-not-hittable" : "missing-expand");
    }
    const earlier = requests.slice(0, task.expandIndex);
    const mains = earlier.filter(entry => reply(entry) && entry.path.endsWith("/main"));
    const main = mains.findLast(entry => entry.threads?.some(row => row.id === task.root)) ?? mains.at(-1);
    const topic = main?.oid;
    const known = new Set([...task.renderedBeforeExpand, ...earlier.filter(entry =>
      reply(entry) && entry.oid === topic && entry.path.endsWith("/main")).flatMap(entry => entry.ids ?? [])]);
    const firstPage = entry => reply(entry) && entry.root && topic && entry.oid === topic &&
      entry.path.endsWith("/reply") && Number(entry.page ?? entry.pn ?? 1) === 1;
    const different = (next, old) => {
      const calls = requests.filter(firstPage);
      const roots = new Set(requests.slice(task.expandIndex).filter(firstPage).map(entry => entry.root));
      if (!task.root && roots.size === 1) task.root = [...roots][0];
      if (!task.root) return false;
      const children = new Set(calls.filter(entry => entry.root === task.root)
        .flatMap(entry => replyEntities.get(entry) ?? []).filter(row => row.parent === task.root).map(row => row.id));
      const added = next.state.replyIds.filter(id => children.has(id) && !known.has(id) && !old.state.replyIds.includes(id));
      if (added.length) task.expandedIds = added;
      return added.length > 0;
    };
    await settle(tab, () => {
      const snap = commentState(tab, requests);
      return stopped(snap) || different(snap, first);
    });
    let expanded = commentState(tab, requests);
    for (let step = 0; step < 3 && !stopped(expanded) && !different(expanded, first); step++) {
      await tab.scrollBy(0, viewport.height * .42, { settle: true });
      expanded = commentState(tab, requests);
    }
    task.expanded = expanded.state;
    await save();
    if (stopped(expanded)) return stopped(expanded);
    if (!different(expanded, first)) return expanded.state.loginGate ? "login-required" : "no-new-replies";
    const visibleMain = new Set(expanded.records.filter(row => !row.reply && row.id).map(row => row.id));
    const mainPages = requests.filter(entry => reply(entry) && entry.oid === topic && entry.mode === main?.mode && entry.path.endsWith("/main"));
    const lastMain = mainPages.findLast(entry => entry.threads?.some(row => visibleMain.has(row.id))) ?? main;
    const mainCursor = cursors.get(lastMain);
    const cachedNext = new Set(mainPages.filter(entry => mainCursor?.next && entry !== lastMain &&
      cursors.get(entry)?.sent !== undefined && String(cursors.get(entry).sent) === mainCursor.next &&
      mainCursor.next !== String(mainCursor.sent)));
    const visibleReplies = new Set(task.expandedIds);
    const thread = requests.findLast(entry => firstPage(entry) && entry.root === task.root &&
      entry.ids?.some(id => visibleReplies.has(id)));
    if (!thread) return "no-new-replies";
    task.nextThreadPage = Number(thread?.page ?? thread?.pn ?? 1) + 1;
    task.nextMainPage = Number(lastMain?.page ?? lastMain?.pn ??
      (mainPages.slice(0, mainPages.indexOf(lastMain) + 1).filter(entry => !cachedNext.has(entry)).length || 1)) + 1;
    const total = main?.threads?.find(row => row.id === task.root)?.replies ?? 0;
    task.threadHasMore = thread.pages != null ? thread.pages >= task.nextThreadPage : !thread.end &&
      (thread.more || total > (thread.ids?.length ?? 0) * (task.nextThreadPage - 1));
    const nextPage = entry => {
      if (!reply(entry) || entry.oid !== (thread?.oid ?? lastMain?.oid)) return false;
      if (task.nextScope !== "thread") {
        if (!lastMain || !entry.path.endsWith("/main") || entry.mode !== lastMain.mode || lastMain.end) return false;
        const cursor = cursors.get(lastMain), sent = cursors.get(entry)?.sent;
        if (cursor?.next) return sent !== undefined && String(sent) === cursor.next && String(sent) !== String(cursor.sent);
        if (entry.page || entry.pn) return Number(entry.page ?? entry.pn) === task.nextMainPage;
        return sent !== undefined && String(sent) !== String(cursor?.sent);
      }
      return entry.path.endsWith("/reply") && entry.root === task.root && Number(entry.page ?? entry.pn) === task.nextThreadPage;
    };
    if (!targets("next", expanded).length && task.threadHasMore) {
      await settle(tab, () => {
        expanded = commentState(tab, requests);
        return stopped(expanded) || expanded.state.loginGate || targets("next", expanded).length;
      }, 1600);
      if (stopped(expanded)) return stopped(expanded);
      if (expanded.state.loginGate) return "login-required";
    }
    if (!targets("next", expanded).length && lastMain?.end && !task.threadHasMore) return "end-of-comments";
    const prior = new Set([...task.renderedBeforeExpand, ...expanded.state.renderedIds, ...requests.filter(entry => !cachedNext.has(entry) && reply(entry) && entry.oid === topic &&
      !(entry.root === task.root && Number(entry.page ?? entry.pn) === task.nextThreadPage))
      .flatMap(entry => entry.ids ?? [])]);
    const index = requests.length;
    if (!await action("next", expanded)) {
      const stop = stopped(commentState(tab, requests));
      if (stop) return stop;
      if (task.loginMask) return "login-required";
      if (targets("next", expanded).length) return task.accessMask ? "comment-access-limited" : "next-not-hittable";
      task.nextScope = task.threadHasMore ? "thread" : "main";
      const last = task.threadHasMore ? expanded.records.find(row => !row.reply && row.id === task.root)?.node
        : tab.context.globals?.document?.querySelector("#commentapp");
      for (let step = 0; step < 10; step++) {
        const before = tab.page?.scrollY;
        const bottom = last?.getBoundingClientRect().bottom ?? viewport.height * 2;
        await tab.scrollBy(0, Math.min(viewport.height * .72, Math.max(120, bottom - viewport.height * .68)), { settle: true });
        await tab.pump(1, { settleMs: 90 });
        if (blocked() || requests.slice(index).some(nextPage)) break;
        const visible = commentState(tab, requests);
        if (stopped(visible)) return stopped(visible);
        if (visible.state.loginGate) return "login-required";
        if (targets("next", visible).length && await action("next", visible)) break;
        if (tab.page?.scrollY === before || task.threadHasMore && last?.isConnected && last.getBoundingClientRect().bottom < 0) break;
      }
      if (task.threadHasMore && !requests.slice(index).some(nextPage) && !task.actions?.some(action => action.kind === "next")) {
        const snapshot = commentState(tab, requests);
        if (stopped(snapshot)) return stopped(snapshot);
        if (task.loginMask || snapshot.state.loginGate) return "login-required";
        if (!requests.slice(index).some(entry => entry.root === task.root && Number(entry.pn) === task.nextThreadPage))
          return "missing-thread-page-control";
      }
    }
    const newIds = () => new Set(requests.filter((entry, i) =>
      (task.nextScope === "thread" || i >= index || cachedNext.has(entry)) && nextPage(entry))
      .flatMap(entry => replyEntities.get(entry) ?? [])
      .filter(row => row.parent === (task.nextScope === "thread" ? task.root : "0") && !prior.has(row.id)).map(row => row.id));
    await settle(tab, () => {
      const snap = commentState(tab, requests);
      return stopped(snap) || snap.state.visibleIds.some(id => newIds().has(id));
    });
    let paged = commentState(tab, requests);
    let ids = newIds();
    for (let step = 0; ids.size && !stopped(paged) && !paged.state.visibleIds.some(id => ids.has(id)) && step < 4; step++) {
      const before = tab.page?.scrollY;
      await tab.scrollBy(0, viewport.height * .6, { settle: true });
      if (before === tab.page?.scrollY) break;
      paged = commentState(tab, requests);
      ids = newIds();
    }
    task.paged = { ...paged.state, additionalIds: ids.size, matched: paged.state.visibleIds.filter(id => ids.has(id)) };
    if (stopped(paged)) return stopped(paged);
    if (!task.paged.additionalIds) return "no-next-response";
    return task.initial.visibleAvatars && task.initial.mainIds.length && task.paged.matched.some(id => !expanded.state.visibleIds.includes(id)) ? "comments-expanded-and-paged" : "next-page-not-rendered";
  } finally { if (!existing) tab.dispose(); }
}

const modes = import.meta.main ? process.argv.length > 3 ? process.argv.slice(3) : ["home", "search"] : [];
for (const mode of modes) {
  const playbackOnly = mode.startsWith("playback:");
  const id = /^(?:detail|playback):(BV[a-zA-Z0-9]+)$/.exec(mode)?.[1];
  const commentId = /^comments:(BV[a-zA-Z0-9]+)$/.exec(mode)?.[1];
  if (!id && !commentId && !["home", "search", "search-input", "comments", "watch"].includes(mode)) throw new Error("Expected home, search, search-input, comments[:BV…], watch, playback:BV… or detail:BV…");
  const task = report.tasks[mode] = { requests: [] };
  const deadline = setTimeout(async () => {
    task.result = "timeout";
    await save();
    process.exit(1);
  }, 360000);
  try { task.result = id ? await replayDetail(id, task, playbackOnly) : mode === "comments" || commentId ? await comments(task, undefined, task.requests, commentId) : await journey(mode, task); }
  catch (error) { task.result = "error"; task.error = String(error).replace(/https?:\/\/\S+/g, "<url>").slice(0, 180); }
  finally { clearTimeout(deadline); }
  const passed = playbackOnly ? task.result === "video-continuous" :
    ["opened-matching-detail", "comments-expanded-and-paged", "watch-complete"].includes(task.result);
  if (!passed) process.exitCode = 1;
  await save();
  console.log(mode, task.result);
}
