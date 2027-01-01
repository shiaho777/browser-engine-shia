// Browser UI for the shell server. Speaks only the contract in
// src/shell-protocol.ts: state arrives over /api/events (SSE), pixels come from
// /api/tabs/:id/frame.png, and every user action is a POST to /api/tabs/:id/*.

import { createAudioOutput } from "./audio.js";

const $ = (id) => document.getElementById(id);

const el = {
  tabs: $("tabs"),
  newTab: $("new-tab"),
  back: $("back"),
  forward: $("forward"),
  reload: $("reload"),
  omnibox: $("omnibox"),
  badge: $("badge"),
  star: $("star"),
  bookmarks: $("bookmarks"),
  filter: $("bookmark-filter"),
  marks: $("bookmark-list"),
  address: $("address"),
  downloadsBtn: $("downloads-btn"),
  downloadsCount: $("downloads-count"),
  menuBtn: $("menu-btn"),
  progress: $("progress"),
  stage: $("stage"),
  canvas: $("frame"),
  scrollbar: $("scrollbar"),
  thumb: $("thumb"),
  empty: $("empty"),
  crash: $("crash"),
  crashReload: $("crash-reload"),
  status: $("status"),
  drop: $("drop"),
  menu: $("menu"),
  downloads: $("downloads"),
  downloadsList: $("downloads-list"),
  info: $("info"),
  infoBody: $("info-body"),
  banner: $("banner"),
  toasts: $("toasts"),
  file: $("file"),
};

const ctx = el.canvas.getContext("2d");
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const HOME_URL = "engine://home";
const audio = createAudioOutput();
window.addEventListener("pointerdown", audio.unlock, { capture: true, passive: true });
window.addEventListener("keydown", audio.unlock, { capture: true });
window.addEventListener("pagehide", audio.reset);
window.addEventListener("pagehide", stopVideoPlane);

const state = {
  tabs: [],
  activeId: null,
  frames: new Map(),
  downloads: new Map(),
  drawn: { id: null, seq: -1 },
};

// ---------------------------------------------------------------- api

async function api(path, { method = "POST", body } = {}) {
  const init = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
  if (Array.isArray(data.tabs)) applyTabs(data.tabs);
  if (data.frame) applyFrame(data.frame);
  return data;
}

function tabApi(action, body = {}, id = state.activeId) {
  return api(`/api/tabs/${id ?? "active"}/${action}`, { body });
}

function run(promise) {
  promise.catch((error) => toast(error instanceof Error ? error.message : String(error), "error"));
}

// ---------------------------------------------------------------- state

function activeTab() {
  return state.tabs.find((t) => t.id === state.activeId) ?? null;
}

function applyTabs(tabs) {
  const prevActive = state.activeId;
  const prevUrl = activeTab()?.url;
  state.tabs = tabs;
  state.activeId = tabs.find((t) => t.active)?.id ?? tabs[0]?.id ?? null;
  if (prevActive !== state.activeId || prevUrl !== activeTab()?.url || activeTab()?.crashed) {
    stopVideoPlane();
    audio.reset();
  }
  const alive = new Set(tabs.map((t) => t.id));
  for (const id of state.frames.keys()) if (!alive.has(id)) state.frames.delete(id);
  if (prevActive !== state.activeId) {
    closeEditor(true);
    hideStatus();
  }
  renderTabs();
  renderChrome();
  void drawActive();
}

function applyFrame(frame) {
  const prev = state.frames.get(frame.tabId);
  if (prev && prev.seq > frame.seq) return;
  state.frames.set(frame.tabId, frame);
  if (frame.tabId === state.activeId) {
    renderChrome();
    void drawActive();
  }
}

function applyDownload(d) {
  const prev = state.downloads.get(d.id);
  state.downloads.set(d.id, d);
  if (prev?.state !== d.state) {
    if (d.state === "completed") toast(`下载完成：${d.filename}`);
    else if (d.state === "failed") toast(`下载失败：${d.filename}${d.error ? `（${d.error}）` : ""}`, "error");
  }
  renderDownloads();
}

// ---------------------------------------------------------------- render: tabs + toolbar

function renderTabs() {
  const frag = document.createDocumentFragment();
  for (const tab of state.tabs) {
    const item = document.createElement("div");
    item.className = "tab";
    item.role = "tab";
    item.title = `${tab.title || "新标签页"}\n${tab.url}`;
    item.setAttribute("aria-selected", String(tab.active));
    if (tab.active) item.classList.add("active");
    if (tab.crashed) item.classList.add("crashed");

    const icon = document.createElement("span");
    icon.className = tab.loading ? "tab-icon loading" : "tab-icon";
    if (!tab.loading) icon.textContent = tab.crashed ? "!" : initialOf(tab);

    const label = document.createElement("span");
    label.className = "tab-title";
    label.textContent = tab.title || displayUrl(tab.url) || "新标签页";

    const close = document.createElement("button");
    close.className = "tab-close";
    close.title = "关闭标签页";
    close.setAttribute("aria-label", "关闭标签页");
    close.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>';
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      closeTab(tab.id);
    });

    item.addEventListener("mousedown", (e) => {
      if (e.button === 1) {
        e.preventDefault();
        closeTab(tab.id);
      }
    });
    item.addEventListener("click", () => activate(tab.id));
    item.append(icon, label, close);
    frag.append(item);
  }
  el.tabs.replaceChildren(frag);
  el.tabs.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function initialOf(tab) {
  if (tab.url.startsWith("engine://")) return "E";
  try {
    const host = new URL(tab.url).hostname.replace(/^www\./, "");
    return (host[0] || "·").toUpperCase();
  } catch {
    return "·";
  }
}

function displayUrl(url) {
  return url === HOME_URL ? "" : url;
}

function badgeOf(url) {
  if (url.startsWith("engine://")) return { text: "引擎", kind: "engine" };
  if (url.startsWith("https:")) return { text: "安全", kind: "secure" };
  if (url.startsWith("http:")) return { text: "不安全", kind: "insecure" };
  if (url.startsWith("upload:") || url.startsWith("file:")) return { text: "本地", kind: "local" };
  return null;
}

function renderChrome() {
  const tab = activeTab();
  const frame = tab ? state.frames.get(tab.id) : undefined;
  el.star.disabled = !tab?.bookmarkable;
  el.star.setAttribute("aria-pressed", String(!!tab?.bookmarked));
  el.star.title = tab?.bookmarked ? "移除书签" : "添加书签";
  el.star.setAttribute("aria-label", el.star.title);
  el.back.disabled = !tab?.canGoBack;
  el.forward.disabled = !tab?.canGoForward;
  el.progress.hidden = !tab?.loading;
  el.crash.hidden = !tab?.crashed;
  el.empty.hidden = !tab || tab.crashed || frame !== undefined;

  const url = tab?.url ?? "";
  if (document.activeElement !== el.address) el.address.value = displayUrl(url);
  const badge = badgeOf(url);
  el.badge.hidden = badge === null;
  el.badge.textContent = badge?.text ?? "";
  el.badge.dataset.kind = badge?.kind ?? "";

  document.title = tab?.title ? `${tab.title} — browser-engine-shia` : "browser-engine-shia";
  renderScrollbar(frame);
  if (!el.info.hidden) renderInfo();
}

// ---------------------------------------------------------------- render: frame

let drawing = false;
let drawAgain = false;
let videoPlane = null;

function stopVideoPlane() {
  if (videoPlane === null) return;
  videoPlane.abort.abort();
  cancelAnimationFrame(videoPlane.raf);
  videoPlane.scene.close();
  videoPlane = null;
}

function paintVideoPlane(plane) {
  if (plane !== videoPlane || !plane.ready) return;
  ctx.clearRect(0, 0, el.canvas.width, el.canvas.height);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(plane.texture, ...plane.rect);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(plane.scene, 0, 0);
  el.canvas.hidden = false;
}

function scheduleVideoFrame(plane) {
  plane.raf = requestAnimationFrame(async (now) => {
    if (plane !== videoPlane || plane.tab !== state.activeId) return;
    if (now - plane.lastRequest >= 14) {
      plane.lastRequest = now;
      try {
        const query = new URLSearchParams({ track: plane.track, after: String(plane.time), revision: String(plane.revision) });
        const audible = audio.position(plane.track);
        if (audible !== undefined) query.set("at", String(audible + 0.018));
        const response = await fetch(`/api/tabs/${plane.tab}/video.rgba?${query}`, { signal: plane.abort.signal });
        if (response.status === 200) {
          const width = Number(response.headers.get("x-video-width"));
          const height = Number(response.headers.get("x-video-height"));
          const clock = Number(response.headers.get("x-video-clock") ?? NaN);
          const tracks = JSON.parse(response.headers.get("x-media-playback") ?? "[]");
          const pixels = new Uint8ClampedArray(await response.arrayBuffer());
          if (plane !== videoPlane) return;
          if (width > 0 && height > 0 && pixels.length === width * height * 4 && tracks[0]?.key === plane.track) {
            if (plane.texture.width !== width) plane.texture.width = width;
            if (plane.texture.height !== height) plane.texture.height = height;
            plane.context.putImageData(new ImageData(pixels, width, height), 0, 0);
            plane.time = tracks[0].time;
            plane.revision = tracks[0].revision;
            plane.ready = true;
            paintVideoPlane(plane);
            audio.show(plane.tab, [...plane.otherTracks, tracks[0]], clock);
          }
        }
      } catch (error) {
        if (!plane.abort.signal.aborted) console.warn("video frame draw failed", error);
      }
    }
    if (plane === videoPlane) scheduleVideoFrame(plane);
  });
}

async function acceptVideoScene(tab, id, tracks) {
  if (videoPlane?.tab === tab && videoPlane.id === id) {
    videoPlane.otherTracks = tracks.filter(({ key }) => key !== videoPlane.track);
    return videoPlane.ready;
  }
  const query = new URLSearchParams({ scene: id });
  const response = await fetch(`/api/tabs/${tab}/video.scene.png?${query}`);
  if (response.status !== 200) return videoPlane?.tab === tab && videoPlane.ready;
  const track = response.headers.get("x-video-track");
  const rect = JSON.parse(response.headers.get("x-video-rect") ?? "null");
  const scene = await createImageBitmap(await response.blob());
  if (tab !== state.activeId || track === null || !Array.isArray(rect) || rect.length !== 4) {
    scene.close();
    return false;
  }
  const otherTracks = tracks.filter(({ key }) => key !== track);
  if (videoPlane?.tab === tab && videoPlane.track === track) {
    videoPlane.scene.close();
    Object.assign(videoPlane, { id, rect, scene, otherTracks });
  } else {
    stopVideoPlane();
    const texture = document.createElement("canvas");
    videoPlane = { tab, id, track, scene, rect, texture, otherTracks, context: texture.getContext("2d"),
      abort: new AbortController(), time: undefined, revision: undefined, lastRequest: -Infinity, ready: false, raf: 0 };
    scheduleVideoFrame(videoPlane);
  }
  if (el.canvas.width !== scene.width) el.canvas.width = scene.width;
  if (el.canvas.height !== scene.height) el.canvas.height = scene.height;
  paintVideoPlane(videoPlane);
  return videoPlane.ready;
}

async function drawActive() {
  if (drawing) {
    drawAgain = true;
    return;
  }
  drawing = true;
  try {
    do {
      drawAgain = false;
      const id = state.activeId;
      const frame = id === null ? undefined : state.frames.get(id);
      if (frame === undefined) continue;
      if (state.drawn.id === id && state.drawn.seq >= frame.seq) continue;
      const res = await fetch(`/api/tabs/${id}/frame.png`, { cache: "no-store" });
      if (!res.ok) continue;
      const seq = Number(res.headers.get("x-frame-seq")) || frame.seq;
      const playback = JSON.parse(res.headers.get("x-media-playback") ?? "[]");
      const scene = res.headers.get("x-video-scene");
      if (scene === null) stopVideoPlane();
      const presented = scene !== null && await acceptVideoScene(id, scene, playback);
      const bitmap = presented ? null : await createImageBitmap(await res.blob());
      if (presented) void res.body?.cancel();
      if (id !== state.activeId) {
        bitmap?.close();
        drawAgain = true;
        continue;
      }
      const latest = state.frames.get(id) ?? frame;
      if (bitmap !== null && el.canvas.width !== bitmap.width) el.canvas.width = bitmap.width;
      if (bitmap !== null && el.canvas.height !== bitmap.height) el.canvas.height = bitmap.height;
      el.canvas.style.width = `${latest.width}px`;
      el.canvas.style.height = `${latest.height}px`;
      if (bitmap !== null) {
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
      }
      el.canvas.hidden = false;
      state.drawn = { id, seq };
      if (!presented && !activeTab()?.crashed) {
        audio.show(id, playback);
      }
      if ((state.frames.get(id)?.seq ?? seq) > seq) drawAgain = true;
    } while (drawAgain);
  } catch (error) {
    console.warn("frame draw failed", error);
  } finally {
    drawing = false;
  }
}

function renderScrollbar(frame) {
  if (!frame || frame.contentHeight <= frame.height + 1) {
    el.scrollbar.hidden = true;
    return;
  }
  const track = el.stage.clientHeight;
  const thumbH = Math.max(28, (track * frame.height) / frame.contentHeight);
  const maxScroll = frame.contentHeight - frame.height;
  const top = maxScroll > 0 ? (frame.scrollY / maxScroll) * (track - thumbH) : 0;
  el.scrollbar.hidden = false;
  el.thumb.style.height = `${thumbH}px`;
  el.thumb.style.transform = `translateY(${top}px)`;
}

// ---------------------------------------------------------------- viewport

const darkQuery = matchMedia("(prefers-color-scheme: dark)");
const motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
let viewportTimer = 0;

function currentViewport() {
  return {
    width: Math.max(200, Math.round(el.stage.clientWidth)),
    height: Math.max(150, Math.round(el.stage.clientHeight)),
    devicePixelRatio: Math.min(3, Math.max(1, window.devicePixelRatio || 1)),
    prefersColorScheme: darkQuery.matches ? "dark" : "light",
    prefersReducedMotion: motionQuery.matches,
  };
}

function sendViewport(delay = 120) {
  clearTimeout(viewportTimer);
  viewportTimer = setTimeout(() => {
    run(api("/api/viewport", { body: { viewport: currentViewport() } }));
  }, delay);
}

new ResizeObserver(() => {
  closeEditor(true);
  sendViewport();
  renderScrollbar(state.frames.get(state.activeId));
}).observe(el.stage);
darkQuery.addEventListener("change", () => sendViewport(0));
motionQuery.addEventListener("change", () => sendViewport(0));

// ---------------------------------------------------------------- tab actions

function activate(id) {
  if (id === state.activeId) return;
  state.tabs = state.tabs.map((t) => ({ ...t, active: t.id === id }));
  applyTabs(state.tabs);
  run(tabApi("activate", {}, id));
}

function newTab(url) {
  run(api("/api/tabs", { body: url ? { url } : {} }).then(() => el.address.focus()));
}

function closeTab(id = state.activeId) {
  if (id === null) return;
  run(api(`/api/tabs/${id}`, { method: "DELETE" }));
}

function navigate(input) {
  const text = input.trim();
  if (text === "") return;
  closeEditor(false);
  run(tabApi("navigate", { url: text }));
}

function goBack() {
  if (activeTab()?.canGoBack) run(tabApi("back"));
}

function goForward() {
  if (activeTab()?.canGoForward) run(tabApi("forward"));
}

function reload() {
  closeEditor(false);
  run(tabApi("reload"));
}

async function openHtmlFile(file) {
  if (!file) return;
  const html = await file.text();
  await tabApi("html", { html, title: file.name });
}

// ---------------------------------------------------------------- toolbar wiring

el.newTab.addEventListener("click", () => newTab());
el.tabs.addEventListener("dblclick", (e) => {
  if (e.target === el.tabs) newTab();
});
el.back.addEventListener("click", goBack);
el.forward.addEventListener("click", goForward);
el.reload.addEventListener("click", reload);
el.crashReload.addEventListener("click", reload);

el.omnibox.addEventListener("submit", (e) => {
  e.preventDefault();
  navigate(el.address.value);
  el.address.blur();
  el.stage.focus({ preventScroll: true });
});
el.address.addEventListener("focus", () => el.address.select());
el.address.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    el.address.value = displayUrl(activeTab()?.url ?? "");
    el.address.blur();
  }
});
el.address.addEventListener("blur", () => {
  el.address.value = displayUrl(activeTab()?.url ?? "");
});

// ---------------------------------------------------------------- page input: scroll

let pendingDy = 0;
let scrolling = false;
let settleTimer = 0;

function queueScroll(dy) {
  if (!state.frames.has(state.activeId)) return;
  closeEditor(true);
  pendingDy += dy;
  void flushScroll();
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    tabApi("scroll", { dx: 0, dy: 0, settle: true }).catch(() => {});
  }, 180);
}

async function flushScroll() {
  if (scrolling || Math.abs(pendingDy) < 0.5) return;
  scrolling = true;
  const dy = pendingDy;
  pendingDy = 0;
  try {
    await tabApi("scroll", { dx: 0, dy });
  } catch {
    // A failed scroll step is dropped; the next wheel event retries.
  } finally {
    scrolling = false;
    void flushScroll();
  }
}

el.stage.addEventListener(
  "wheel",
  (e) => {
    if (e.ctrlKey) return;
    const point = pagePoint(e);
    const id = state.activeId;
    if (point === null || !state.frames.has(id)) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? el.stage.clientHeight : 1;
    const modifiers = (e.metaKey ? 2 : 0) | (e.shiftKey ? 4 : 0) | (e.altKey ? 8 : 0);
    void tabApi("wheel", { ...point, dx: e.deltaX * unit, dy: e.deltaY * unit, modifiers }, id).catch(() => {});
  },
  { passive: false },
);

const stageScrollKeys = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageDown", "PageUp", " ", "Home", "End"]);
for (const phase of ["down", "up"]) {
  el.stage.addEventListener(`key${phase}`, (e) => {
    if (e.target !== el.stage || !stageScrollKeys.has(e.key) || e.metaKey || e.ctrlKey || e.altKey) return;
    const id = state.activeId;
    if (!state.frames.has(id)) return;
    e.preventDefault();
    void tabApi("key", { key: e.key, code: e.code, phase, repeat: e.repeat, shiftKey: e.shiftKey }, id).catch(() => {});
  });
}

// Thumb drag maps pointer travel to document travel.
el.thumb.addEventListener("pointerdown", (e) => {
  const frame = state.frames.get(state.activeId);
  if (!frame) return;
  e.preventDefault();
  el.thumb.setPointerCapture(e.pointerId);
  el.scrollbar.classList.add("dragging");
  let lastY = e.clientY;
  const track = el.stage.clientHeight - el.thumb.offsetHeight;
  const ratio = track > 0 ? (frame.contentHeight - frame.height) / track : 0;
  const move = (ev) => {
    const dy = (ev.clientY - lastY) * ratio;
    lastY = ev.clientY;
    if (dy !== 0) queueScroll(dy);
  };
  const up = () => {
    el.scrollbar.classList.remove("dragging");
    el.thumb.removeEventListener("pointermove", move);
    el.thumb.removeEventListener("pointerup", up);
    el.thumb.removeEventListener("pointercancel", up);
  };
  el.thumb.addEventListener("pointermove", move);
  el.thumb.addEventListener("pointerup", up);
  el.thumb.addEventListener("pointercancel", up);
});

// ---------------------------------------------------------------- page input: pointer

function pagePoint(e) {
  const rect = el.canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  if (el.canvas.hidden || x < 0 || y < 0 || x > rect.width || y > rect.height) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

let hoverBusy = false;
let hoverNext = null;
let hoverTab = null;

async function runHover() {
  if (hoverBusy || hoverNext === null) return;
  hoverBusy = true;
  const request = hoverNext;
  hoverNext = null;
  try {
    const { hit } = await tabApi("hover", request.input, request.tab);
    if (hoverTab !== request.tab || state.activeId !== request.tab || hoverNext !== null) return;
    el.stage.dataset.cursor = hit.cursor;
    if (hit.href) showStatus(hit.href);
    else hideStatus();
  } catch {
    if (state.activeId === request.tab) el.stage.dataset.cursor = "default";
  } finally {
    hoverBusy = false;
    if (hoverNext !== null) setTimeout(() => void runHover(), 30);
  }
}

el.stage.addEventListener("mousemove", (e) => {
  const point = e.target === el.canvas ? pagePoint(e) : null;
  if (point === null) {
    leavePage();
    return;
  }
  hoverTab = state.activeId;
  hoverNext = { tab: hoverTab, input: point };
  void runHover();
});
function leavePage() {
  if (hoverTab !== null) {
    hoverNext = { tab: hoverTab, input: { leave: true } };
    hoverTab = null;
    void runHover();
  }
  el.stage.dataset.cursor = "default";
  hideStatus();
}
el.stage.addEventListener("mouseleave", leavePage);

el.canvas.addEventListener("click", (e) => {
  const point = pagePoint(e);
  if (point === null) return;
  closeEditor(true);
  el.stage.focus({ preventScroll: true });
  const tabId = state.activeId;
  run(
    tabApi("click", point, tabId).then((result) => {
      if (!result.navigated && result.hit.editable && tabId === state.activeId) openEditor(result.hit.editable, tabId);
    }),
  );
});

// ---------------------------------------------------------------- page input: text fields

let editor = null;

function openEditor(info, tabId) {
  closeEditor(true);
  if (info.choices != null) {
    openSelectEditor(info, tabId);
    return;
  }
  const input = document.createElement(info.multiline ? "textarea" : "input");
  if (info.password) input.type = "password";
  input.className = "editor";
  input.value = info.value;
  input.spellcheck = false;
  // `dir=auto` on a textarea resolves each paragraph's direction from its
  // value (HTML's plaintext semantics), which is also what the native
  // `dir=auto` + `unicode-bidi: plaintext` pair gives an editable control.
  input.dir = info.dir;
  if (info.dir === "auto" && info.multiline) input.style.unicodeBidi = "plaintext";
  input.setAttribute("aria-label", "页面输入框");
  const canvasRect = el.canvas.getBoundingClientRect();
  const stageRect = el.stage.getBoundingClientRect();
  input.style.left = `${canvasRect.left - stageRect.left + info.x}px`;
  input.style.top = `${canvasRect.top - stageRect.top + info.y}px`;
  input.style.width = `${Math.max(40, info.width)}px`;
  input.style.height = `${Math.max(20, info.height)}px`;
  el.stage.append(input);

  const current = { input, tabId, nodeId: info.nodeId, busy: false, dirty: false, closed: false };
  editor = current;

  input.addEventListener("input", () => {
    current.dirty = true;
    void sendText(current, true);
  });
  input.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" && !info.multiline) || e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      closeEditor(true);
      el.stage.focus({ preventScroll: true });
    }
  });
  input.addEventListener("blur", () => closeEditor(true));
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

function openSelectEditor(info, tabId) {
  const input = document.createElement("select");
  input.className = "editor";
  input.dir = info.dir;
  input.setAttribute("aria-label", "页面选项");
  const canvas = el.canvas.getBoundingClientRect();
  const stage = el.stage.getBoundingClientRect();
  Object.assign(input.style, {
    left: `${canvas.left - stage.left + info.x}px`,
    top: `${canvas.top - stage.top + info.y}px`,
    width: `${info.width}px`,
    height: `${info.height}px`,
  });
  for (const choice of info.choices) {
    const option = new Option(choice.label, choice.id, false, choice.selected);
    option.disabled = choice.disabled;
    input.add(option);
  }
  input.value = info.value;
  el.stage.append(input);
  editor = { input, kind: "select" };
  input.addEventListener("change", () => {
    const optionId = input.value;
    closeEditor(false);
    run(tabApi("select", { nodeId: info.nodeId, optionId }, tabId));
    el.stage.focus({ preventScroll: true });
  });
  input.addEventListener("blur", () => closeEditor(false));
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeEditor(false);
  });
  input.focus({ preventScroll: true });
  try {
    input.showPicker();
  } catch {
    input.size = Math.min(Math.max(2, input.options.length), 8);
    input.style.height = "auto";
  }
}

async function sendText(current, preview) {
  if (current.busy) return;
  current.busy = true;
  try {
    while (current.dirty || !preview) {
      current.dirty = false;
      const { input } = current;
      await tabApi(
        "text",
        {
          nodeId: current.nodeId,
          text: input.value,
          caret: input.selectionEnd ?? input.value.length,
          selStart: input.selectionStart ?? input.value.length,
          selEnd: input.selectionEnd ?? input.value.length,
          preview,
        },
        current.tabId,
      );
      if (!preview) break;
    }
  } catch (error) {
    toast(`输入未能提交：${error instanceof Error ? error.message : String(error)}`, "error");
  } finally {
    current.busy = false;
    if (current.closed && current.pendingCommit) {
      current.pendingCommit = false;
      void sendText(current, false);
    }
  }
}

function closeEditor(commit) {
  const current = editor;
  if (current === null) return;
  editor = null;
  current.closed = true;
  if (commit && current.kind !== "select") {
    if (current.busy) current.pendingCommit = true;
    else void sendText(current, false);
  }
  current.input.remove();
}

// ---------------------------------------------------------------- status, toasts, panels

function showStatus(text) {
  el.status.textContent = text;
  el.status.hidden = false;
}

function hideStatus() {
  el.status.hidden = true;
}

function toast(message, kind = "info") {
  const item = document.createElement("div");
  item.className = `toast ${kind}`;
  item.textContent = message;
  el.toasts.append(item);
  setTimeout(() => {
    item.classList.add("leaving");
    setTimeout(() => item.remove(), 250);
  }, kind === "error" ? 6000 : 3500);
}

const panels = [el.menu, el.downloads, el.info, el.bookmarks];
let bookmarks = [];

function renderBookmarks() {
  const query = el.filter.value.trim().toLowerCase();
  el.marks.replaceChildren();
  for (const { title, url } of bookmarks) {
    if (!(title + " " + url).toLowerCase().includes(query)) continue;
    const row = document.createElement("div");
    const open = document.createElement("button");
    const name = document.createElement("strong");
    const address = document.createElement("span");
    name.textContent = title || url;
    address.textContent = url;
    open.title = url;
    open.append(name, address);
    open.onclick = () => { closePanels(); navigate(url); el.stage.focus(); };
    const remove = document.createElement("button");
    remove.textContent = "×";
    remove.setAttribute("aria-label", "移除书签 " + (title || url));
    remove.onclick = () => run(tabApi("bookmark", { url, saved: false }).then(loadBookmarks));
    row.append(open, remove);
    el.marks.append(row);
  }
  if (!el.marks.childElementCount) el.marks.textContent = query ? "没有匹配的书签" : "点击地址栏旁的星标添加书签";
}

async function loadBookmarks() {
  bookmarks = (await api("/api/bookmarks", { method: "GET" })).bookmarks;
  renderBookmarks();
}

function showBookmarks() {
  togglePanel(el.bookmarks, el.menuBtn);
  if (el.bookmarks.hidden) return;
  el.filter.value = "";
  el.marks.replaceChildren();
  el.filter.focus();
  run(loadBookmarks());
}

function toggleBookmark() {
  const tab = activeTab();
  if (!tab?.bookmarkable) return;
  run(tabApi("bookmark", { url: tab.url, saved: !tab.bookmarked }, tab.id).then(() => {
    toast(tab.bookmarked ? "已移除书签" : "已添加书签");
    if (!el.bookmarks.hidden) return loadBookmarks();
  }));
}

el.star.onclick = toggleBookmark;
el.filter.oninput = renderBookmarks;
el.filter.onkeydown = event => {
  if (event.key === "Enter" && !event.isComposing) el.marks.querySelector("button")?.click();
};

function togglePanel(panel, anchor) {
  const open = panel.hidden;
  closePanels();
  if (!open) return;
  panel.hidden = false;
  if (anchor) {
    const rect = anchor.getBoundingClientRect();
    panel.style.top = `${rect.bottom + 6}px`;
    panel.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
  }
  if (panel === el.downloads) renderDownloads();
  if (panel === el.info) renderInfo();
}

function closePanels() {
  for (const panel of panels) panel.hidden = true;
}

el.menuBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  togglePanel(el.menu, el.menuBtn);
});
el.downloadsBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  togglePanel(el.downloads, el.downloadsBtn);
});
document.addEventListener("mousedown", (e) => {
  if (panels.some((p) => !p.hidden && p.contains(e.target))) return;
  if (el.menuBtn.contains(e.target) || el.downloadsBtn.contains(e.target)) return;
  closePanels();
});

const modLabel = isMac ? "⌘" : "Ctrl+";
for (const kbd of el.menu.querySelectorAll("kbd[data-key]")) kbd.textContent = modLabel + kbd.dataset.key;

el.menu.addEventListener("click", (e) => {
  const item = e.target.closest("[data-action]");
  if (!item) return;
  const action = item.dataset.action;
  closePanels();
  if (action === "new-tab") newTab();
  else if (action === "reopen") run(tabApi("reopen"));
  else if (action === "bookmarks") showBookmarks();
  else if (action === "duplicate") run(tabApi("duplicate"));
  else if (action === "home") navigate(HOME_URL);
  else if (action === "open-file") el.file.click();
  else if (action === "downloads") togglePanel(el.downloads, el.downloadsBtn);
  else if (action === "info") togglePanel(el.info, el.menuBtn);
});

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function renderDownloads() {
  const items = [...state.downloads.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  const active = items.filter((d) => d.state === "started" || d.state === "progress").length;
  el.downloadsCount.hidden = active === 0;
  el.downloadsCount.textContent = String(active);
  el.downloadsBtn.classList.toggle("busy", active > 0);
  if (el.downloads.hidden) return;

  if (items.length === 0) {
    const empty = document.createElement("li");
    empty.className = "muted";
    empty.textContent = "还没有下载内容";
    el.downloadsList.replaceChildren(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const d of items) {
    const li = document.createElement("li");
    li.dataset.state = d.state;
    const name = document.createElement(d.state === "completed" ? "a" : "span");
    name.className = "dl-name";
    name.textContent = d.filename;
    if (d.state === "completed") {
      name.href = `/api/downloads/${d.id}/file`;
      name.download = d.filename;
    }
    const meta = document.createElement("span");
    meta.className = "dl-meta";
    if (d.state === "completed") meta.textContent = `${formatBytes(d.bytes)} · 已完成`;
    else if (d.state === "failed") meta.textContent = `失败${d.error ? `：${d.error}` : ""}`;
    else meta.textContent = d.totalBytes ? `${formatBytes(d.bytes)} / ${formatBytes(d.totalBytes)}` : `${formatBytes(d.bytes)} · 下载中`;
    li.append(name, meta);
    if ((d.state === "started" || d.state === "progress") && d.totalBytes) {
      const bar = document.createElement("progress");
      bar.max = d.totalBytes;
      bar.value = d.bytes;
      li.append(bar);
    }
    frag.append(li);
  }
  el.downloadsList.replaceChildren(frag);
}

function renderInfo() {
  const tab = activeTab();
  const f = tab ? state.frames.get(tab.id) : undefined;
  const rows = [
    ["地址", tab?.url ?? "—"],
    ["标题", tab?.title || "—"],
  ];
  if (f) {
    rows.push(
      ["视口", `${f.width} × ${f.height}`],
      ["文档高度", `${Math.round(f.contentHeight)} px（已滚动 ${Math.round(f.scrollY)}）`],
      ["本帧耗时", `${f.durationMs.toFixed(1)} ms`],
      ["帧大小", formatBytes(f.bytes)],
      ["脚本", `执行 ${f.scriptsRun} · 加载 ${f.scriptsLoaded} · 失败 ${f.scriptsFailed}`],
      ["ES 模块", f.esmSupported ? `链接 ${f.modulesLinked} / ${f.moduleUrls}` : "未启用"],
      ["DOM 变更", String(f.mutations)],
    );
    if (f.scriptError) rows.push(["脚本错误", f.scriptError]);
  }
  rows.push(["跨源隔离", tab?.crossOriginIsolated ? "是" : "否"]);
  const frag = document.createDocumentFragment();
  for (const [k, v] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v;
    if (k === "脚本错误") dd.className = "error";
    frag.append(dt, dd);
  }
  el.infoBody.replaceChildren(frag);
}

// ---------------------------------------------------------------- files

el.file.addEventListener("change", () => {
  const file = el.file.files?.[0];
  el.file.value = "";
  if (file) run(openHtmlFile(file));
});

let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  if (!e.dataTransfer?.types.includes("Files")) return;
  dragDepth += 1;
  el.drop.hidden = false;
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) el.drop.hidden = true;
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  el.drop.hidden = true;
  const file = e.dataTransfer?.files[0];
  if (file) run(openHtmlFile(file));
});

// ---------------------------------------------------------------- keyboard shortcuts

window.addEventListener("keydown", (e) => {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  const key = e.key.toLowerCase();
  if (e.key === "Escape") closePanels();
  if (e.key === "F5" || (mod && key === "r")) {
    e.preventDefault();
    reload();
  } else if (mod && key === "d") {
    e.preventDefault();
    toggleBookmark();
  } else if (mod && e.shiftKey && key === "b") {
    e.preventDefault();
    showBookmarks();
  } else if (mod && e.shiftKey && key === "t") {
    e.preventDefault();
    run(tabApi("reopen"));
  } else if (mod && key === "t") {
    e.preventDefault();
    newTab();
  } else if (mod && key === "w") {
    e.preventDefault();
    closeTab();
  } else if ((mod && key === "l") || e.key === "F6") {
    e.preventDefault();
    el.address.focus();
  } else if (mod && key === "o") {
    e.preventDefault();
    el.file.click();
  } else if ((mod && e.key === "[") || (e.altKey && e.key === "ArrowLeft")) {
    e.preventDefault();
    goBack();
  } else if ((mod && e.key === "]") || (e.altKey && e.key === "ArrowRight")) {
    e.preventDefault();
    goForward();
  } else if (mod && /^[1-9]$/.test(e.key)) {
    e.preventDefault();
    const index = e.key === "9" ? state.tabs.length - 1 : Number(e.key) - 1;
    const tab = state.tabs[index];
    if (tab) activate(tab.id);
  } else if (e.ctrlKey && e.key === "Tab") {
    e.preventDefault();
    const i = state.tabs.findIndex((t) => t.id === state.activeId);
    const n = state.tabs.length;
    const next = state.tabs[(i + (e.shiftKey ? n - 1 : 1)) % n];
    if (next) activate(next.id);
  }
});

// ---------------------------------------------------------------- live connection

let bannerTimer = 0;

function connect() {
  const events = new EventSource("/api/events");
  events.addEventListener("open", () => {
    clearTimeout(bannerTimer);
    el.banner.hidden = true;
    sendViewport(0);
  });
  events.addEventListener("error", () => {
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => {
      el.banner.hidden = false;
    }, 800);
  });
  events.addEventListener("message", (message) => {
    let event;
    try {
      event = JSON.parse(message.data);
    } catch {
      return;
    }
    if (event.type === "snapshot") {
      state.frames.clear();
      for (const frame of event.frames) state.frames.set(frame.tabId, frame);
      state.downloads.clear();
      for (const d of event.downloads) state.downloads.set(d.id, d);
      state.drawn = { id: null, seq: -1 };
      applyTabs(event.tabs);
      renderDownloads();
    } else if (event.type === "tabs") {
      applyTabs(event.tabs);
    } else if (event.type === "frame") {
      applyFrame(event.frame);
    } else if (event.type === "download") {
      applyDownload(event.download);
    }
  });
}

el.canvas.hidden = true;
renderChrome();
connect();
