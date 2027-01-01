import { setTimeout as delay } from "node:timers/promises";

function installTestDriver() {
  const driver = window.test_driver_internal;
  const waiting = [];
  const pending = new Map();
  const documentId = Math.random().toString(36).slice(2);
  let nextId = 0;

  function submit(operation, parameters, elements = []) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { elements, resolve, reject });
      waiting.push({ documentId, id, operation, parameters });
    });
  }

  function elementOf(id, index) {
    const element = pending.get(id)?.elements[index];
    if (!element || element.ownerDocument !== document || !element.isConnected) {
      throw new Error("Testdriver requires an attached element in the active test document");
    }
    return element;
  }

  function inViewCenter(element) {
    const rect = element.getClientRects()[0];
    if (!rect) throw new Error("Testdriver origin has no client rect");
    const left = Math.max(0, Math.min(rect.x, rect.x + rect.width));
    const right = Math.min(innerWidth, Math.max(rect.x, rect.x + rect.width));
    const top = Math.max(0, Math.min(rect.y, rect.y + rect.height));
    const bottom = Math.min(innerHeight, Math.max(rect.y, rect.y + rect.height));
    if (right <= left || bottom <= top) throw new Error("Testdriver origin is outside the viewport");
    return { x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) };
  }

  window.__shiaWptDriver = Object.freeze({
    take: () => waiting.length === 0 ? null : JSON.stringify(waiting.shift()),
    center(epoch, id, index) {
      if (epoch !== documentId) throw new Error("Testdriver document changed");
      return inViewCenter(elementOf(id, index));
    },
    prepare(epoch, id, kind, x, y) {
      if (epoch !== documentId) throw new Error("Testdriver document changed");
      const element = elementOf(id, 0);
      const root = element.getRootNode();
      if (kind === "click") {
        const hit = root.elementFromPoint(x, y);
        if (!hit || !element.contains(hit)) throw new Error("Testdriver element click intercepted");
      } else {
        element.focus();
        if (element !== document.body && root.activeElement !== element) {
          throw new Error("Testdriver element is not keyboard-interactable");
        }
      }
    },
    complete(epoch, id, error) {
      if (epoch !== documentId) return;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (error === null) entry.resolve();
      else entry.reject(new Error(error));
    },
  });

  driver.in_automation = true;
  for (const [method, value] of Object.entries(driver)) {
    if (typeof value === "function") driver[method] = () => submit("unsupported", { method });
  }
  driver.click = (element, point) => submit("click", point, [element]);
  driver.send_keys = (element, keys) => submit("send_keys", { keys }, [element]);
  driver.action_sequence = (sources, context) => {
    if (context != null && context !== window) return submit("unsupported", { method: "cross-context action_sequence" });
    const elements = [];
    const commands = sources.map((source) => ({
      ...source,
      actions: source.actions.map((action) => {
        if (action.origin == null || typeof action.origin === "string") return action;
        const element = elements.push(action.origin) - 1;
        return { ...action, origin: { element } };
      }),
    }));
    return submit("action_sequence", { sources: commands }, elements);
  };
}

export const testDriverVendor = `(${installTestDriver.toString()})();\n`;

class UnsupportedAction extends Error {}

const specialKeys = new Map([
  ["\uE003", "Backspace"], ["\uE004", "Tab"], ["\uE006", "Enter"], ["\uE007", "NumpadEnter"],
  ["\uE008", "Shift"], ["\uE009", "Control"], ["\uE00A", "Alt"], ["\uE00C", "Escape"],
  ["\uE00D", "Space"], ["\uE00E", "PageUp"], ["\uE00F", "PageDown"], ["\uE010", "End"],
  ["\uE011", "Home"], ["\uE012", "ArrowLeft"], ["\uE013", "ArrowUp"], ["\uE014", "ArrowRight"],
  ["\uE015", "ArrowDown"], ["\uE016", "Insert"], ["\uE017", "Delete"], ["\uE03D", "Meta"],
]);
const modifierKeys = new Map([["Shift", "shiftKey"], ["Control", "ctrlKey"], ["Alt", "altKey"], ["Meta", "metaKey"]]);
const punctuation = [
  ["Backquote", "`~"], ["Minus", "-_"], ["Equal", "=+"], ["BracketLeft", "[{"], ["BracketRight", "]}"],
  ["Backslash", "\\|"], ["Semicolon", ";:"], ["Quote", "'\""], ["Comma", ",<"], ["Period", ".>"], ["Slash", "/?"],
];
const shiftedDigits = ")!@#$%^&*(";
const penFields = new Map([
  ["pressure", [0, 1]], ["tangentialPressure", [-1, 1]],
  ["tiltX", [-90, 90]], ["tiltY", [-90, 90]], ["twist", [0, 359]],
]);
const touchFields = new Map([["pressure", [0, 1]], ["width", [0, Infinity]], ["height", [0, Infinity]]]);
const pointerKinds = new Map([
  ["mouse", { id: 1, buttons: [0, 1, 2], fields: new Map() }],
  ["pen", { id: 2, buttons: [0, 2], fields: penFields }],
  ["touch", { id: 3, buttons: [0], fields: touchFields }],
]);

function describeKey(value) {
  if (typeof value !== "string" || value.length !== 1) throw new UnsupportedAction("Invalid testdriver key");
  const name = specialKeys.get(value);
  if (name === "Space" || value === " ") return { key: " ", code: "Space", name: "Space" };
  if (name === "NumpadEnter") return { key: "Enter", code: name, name };
  if (name) return { key: name, code: modifierKeys.has(name) ? name + "Left" : name, name };
  if (/^[A-Za-z]$/.test(value)) return { key: value, code: "Key" + value.toUpperCase(), name: value };
  const digit = /^[0-9]$/.test(value) ? Number(value) : shiftedDigits.indexOf(value);
  if (digit >= 0) return { key: value, code: "Digit" + digit, name: value };
  const pair = punctuation.find(([, characters]) => characters.includes(value));
  if (value?.length === 1 && pair) return { key: value, code: pair[0], name: value };
  throw new UnsupportedAction("Unsupported testdriver key: " + JSON.stringify(value));
}

function shiftedKey({ key, code }) {
  if (/^[a-z]$/.test(key)) return key.toUpperCase();
  if (/^[0-9]$/.test(key)) return shiftedDigits[Number(key)];
  return punctuation.find(([physical]) => physical === code)?.[1][1] ?? key;
}

export function createTestDriver(adapter, viewport, deadline) {
  const operations = [];
  const pressed = new Set();
  const pointerState = (type, id) => ({ type, id, position: { x: 0, y: 0 }, button: null, sample: {} });
  const pointers = new Map([["mouse", pointerState("mouse", 1)], ["pen", pointerState("pen", 2)]]);
  let nextTouchId = pointerKinds.get("touch").id;

  function point(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) {
      throw new Error("Testdriver coordinates are outside the viewport");
    }
    return { x, y };
  }

  function heldModifiers() {
    return Object.fromEntries([...pressed].flatMap((value) => {
      const flag = modifierKeys.get(describeKey(value).key);
      return flag ? [[flag, true]] : [];
    }));
  }

  async function key(value, phase) {
    const detail = describeKey(value);
    const modifier = modifierKeys.get(detail.key);
    const repeat = phase === "down" && pressed.has(value);
    if (phase === "down") pressed.add(value);
    else if (!pressed.delete(value)) return modifier !== undefined;
    const modifiers = heldModifiers();
    await adapter.key({ ...detail, key: modifiers.shiftKey ? shiftedKey(detail) : detail.key, repeat }, phase, modifiers);
    return modifier !== undefined;
  }

  async function button(pointer, down, sample = {}, index = 0) {
    if (down ? pointer.button === index : pointer.button !== index) return;
    if (down && pointer.button !== null) throw new UnsupportedAction("A pointer already has a pressed button");
    await adapter.button(pointer.position.x, pointer.position.y, down, heldModifiers(), { ...sample, button: index });
    pointer.button = down ? index : null;
    pointer.sample = sample;
  }

  async function sendKeys(value) {
    const characters = Array.from(value);
    for (const character of characters) if (character !== "\uE000") describeKey(character);
    const held = new Set();
    const release = async () => {
      for (const character of [...held].reverse()) await key(character, "up");
      held.clear();
    };
    try {
      for (const character of characters) {
        if (character === "\uE000") await release();
        else if (held.delete(character)) await key(character, "up");
        else if (await key(character, "down")) held.add(character);
        else await key(character, "up");
      }
    } finally {
      await release();
    }
  }

  async function actions(request) {
    const { sources } = request.parameters;
    const pointerSources = sources.filter(({ type }) => type === "pointer");
    const pointerType = source => source.parameters?.pointerType ?? "mouse";
    const types = pointerSources.map(pointerType);
    if (new Set(sources.map((source) => source.id)).size !== sources.length ||
        sources.some(({ type }) => !["none", "pointer", "key", "wheel"].includes(type)) ||
        sources.filter(({ type }) => type === "key").length > 1 ||
        types.some((type, index) => !pointerKinds.has(type) || (type !== "touch" && types.indexOf(type) !== index))) {
      throw new UnsupportedAction("Testdriver supports one mouse, one pen and multiple touch contacts per sequence, plus a keyboard and wheels");
    }
    const pointerFor = source => {
      const type = source.type === "pointer" ? pointerType(source) : "mouse";
      if (type !== "touch") return pointers.get(type);
      const key = "touch:" + source.id;
      let contact = pointers.get(key);
      if (contact === undefined) {
        contact = pointerState("touch", nextTouchId++);
        pointers.set(key, contact);
      }
      return contact;
    };
    for (const source of sources) {
      const pointer = pointerFor(source);
      const { type } = pointer;
      const kind = pointerKinds.get(type);
      let held = pointer.button;
      for (const action of source.actions) {
        if (action.duration !== undefined && (!Number.isSafeInteger(action.duration) || action.duration < 0)) {
          throw new UnsupportedAction("Invalid testdriver action duration");
        }
        if (action.type === "pause") continue;
        if (source.type === "pointer") {
          for (const [name, [min, max]] of kind.fields) {
            const value = action[name];
            if (value !== undefined && (!Number.isFinite(value) || value < min || value > max)) {
              throw new UnsupportedAction("Invalid testdriver " + type + " " + name);
            }
          }
        }
        if (source.type === "pointer" && (action.type === "pointerDown" || action.type === "pointerUp") &&
            kind.buttons.includes(action.button)) {
          if (action.type === "pointerDown" && held !== null && held !== action.button) {
            throw new UnsupportedAction("Testdriver supports one pressed pointer button at a time");
          }
          if (action.type === "pointerDown") held = action.button;
          else if (held === action.button) held = null;
          continue;
        }
        if (source.type === "wheel" && action.type === "scroll" &&
            [action.x, action.y, action.deltaX, action.deltaY].every(Number.isSafeInteger) &&
            (action.origin === undefined || action.origin === "viewport" || Number.isInteger(action.origin?.element))) continue;
        if (source.type === "key" && ["keyDown", "keyUp"].includes(action.type)) describeKey(action.value);
        else if (source.type !== "pointer" || action.type !== "pointerMove" ||
            Object.keys(action).some((property) => !["type", "x", "y", "origin", "duration"].includes(property) &&
              !kind.fields.has(property))) {
          throw new UnsupportedAction("Unsupported testdriver action: " + action.type);
        }
      }
    }
    const count = Math.max(0, ...sources.map((source) => source.actions.length));
    for (let tick = 0; tick < count; tick += 1) {
      const actions = sources.filter(source => source.actions[tick] !== undefined)
        .map(source => ({ action: source.actions[tick], pointer: pointerFor(source) }));
      const started = performance.now();
      const duration = Math.max(0, ...actions.map(({ action }) => action.duration ?? 0));
      if (started + duration > deadline) throw new Error("Testdriver action exceeds the test deadline");
      let moving = [];
      for (const { action, pointer } of actions) {
        const { type } = pointer;
        const kind = pointerKinds.get(type);
        const sample = type === "mouse" ? {} : { pointerType: pointer.type, pointerId: pointer.id };
        for (const name of kind.fields.keys()) {
          if (action[name] === undefined) continue;
          if (type === "touch" && name === "width") sample.radiusX = action.width / 2;
          else if (type === "touch" && name === "height") sample.radiusY = action.height / 2;
          else sample[name] = action[name];
        }
        if (action.type === "pointerDown" || action.type === "pointerUp") {
          await button(pointer, action.type === "pointerDown", sample, action.button);
        } else if (action.type === "keyDown" || action.type === "keyUp") {
          await key(action.value, action.type === "keyDown" ? "down" : "up");
        } else if (action.type === "pointerMove" || action.type === "scroll") {
          const origin = action.origin ?? "viewport";
          const base = origin === "viewport" ? { x: 0, y: 0 } : origin === "pointer" ? pointer.position
            : await adapter.center(request, origin.element);
          const { x, y } = point(base.x + action.x, base.y + action.y);
          const span = action.duration ?? duration;
          const from = pointer.position;
          let deliveredX = 0;
          let deliveredY = 0;
          const advance = async (elapsed) => {
            const ratio = span === 0 ? 1 : Math.min(1, elapsed / span);
            if (action.type === "pointerMove") {
              const current = { x: Math.round(from.x + (x - from.x) * ratio), y: Math.round(from.y + (y - from.y) * ratio) };
              const { position } = pointer;
              const sampleChanged = Object.keys({ ...sample, ...pointer.sample }).some(name => sample[name] !== pointer.sample[name]);
              if (current.x !== position.x || current.y !== position.y || sampleChanged) {
                await adapter.move(current.x, current.y, heldModifiers(), { ...sample, button: pointer.button ?? undefined });
                pointer.sample = sample;
              }
              pointer.position = current;
            } else {
              const nextX = Math.trunc(action.deltaX * ratio);
              const nextY = Math.trunc(action.deltaY * ratio);
              if (nextX !== deliveredX || nextY !== deliveredY) {
                const held = heldModifiers();
                const modifiers = (held.ctrlKey ? 1 : 0) | (held.metaKey ? 2 : 0) | (held.shiftKey ? 4 : 0) | (held.altKey ? 8 : 0);
                await adapter.wheel(x, y, nextX - deliveredX, nextY - deliveredY, modifiers);
                deliveredX = nextX;
                deliveredY = nextY;
              }
            }
            return ratio < 1;
          };
          if (await advance(0)) moving.push(advance);
        }
      }
      let elapsed = 0;
      while (moving.length > 0) {
        if (performance.now() >= deadline) throw new Error("Testdriver action exceeds the test deadline");
        elapsed = Math.min(duration, elapsed + 16);
        const remaining = started + elapsed - performance.now();
        if (remaining > 0) await delay(remaining);
        const next = [];
        for (const advance of moving) if (await advance(elapsed)) next.push(advance);
        moving = next;
      }
      const remaining = duration - (performance.now() - started);
      if (remaining > 0) await delay(remaining);
    }
  }

  return {
    operations,
    async step() {
      const request = await adapter.take();
      if (!request) return;
      let error = null;
      try {
        if (request.operation === "click") {
          const mouse = pointers.get("mouse");
          const { x, y } = point(request.parameters.x, request.parameters.y);
          await adapter.prepare(request, x, y);
          await adapter.move(x, y, heldModifiers());
          mouse.position = { x, y };
          await button(mouse, true);
          await button(mouse, false);
        } else if (request.operation === "send_keys") {
          await adapter.prepare(request);
          await sendKeys(request.parameters.keys);
        } else if (request.operation === "action_sequence") {
          await actions(request);
        } else {
          throw new UnsupportedAction("Unsupported testdriver command: " + request.parameters.method);
        }
        operations.push({ operation: request.operation, status: "executed" });
      } catch (failure) {
        error = String(failure.message ?? failure);
        operations.push({ operation: request.operation,
          status: failure instanceof UnsupportedAction ? "unsupported" : "error", error });
      }
      await adapter.complete(request, error);
    },
  };
}
