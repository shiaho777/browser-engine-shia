import test from "node:test";
import assert from "node:assert/strict";
import { fragmentBorderBox } from "@browser-engine/layout";

import { TabSession } from "./tab-session.js";

void test("focus paints a different frame than unfocused form", async () => {
  const tab = new TabSession();
  await tab.navigate("engine://form", { viewport: { width: 900, height: 700 } });
  const before = tab.frame!.bytes;
  const page = tab.page!;
  const input = [...page.dom.nodes.values()].find((node) => node.tag === "textarea");
  assert.ok(input);
  const box = fragmentBorderBox(page.fragmentTree, input.id);
  assert.ok(box);
  const click = await tab.clickAt(box.x + 8, box.y + 8);
  assert.ok(click.editable);
  assert.ok(tab.focus !== null);
  assert.notEqual(tab.frame!.bytes, before);
  assert.ok(tab.frame!.frameRev > page.frameRev);

  const typed = await tab.commitText(click.editable.nodeId, "caret-demo 中文", {
    caret: 5,
    selStart: 0,
    selEnd: 5,
  });
  assert.ok(typed);
  assert.ok(tab.focus !== null);
  assert.equal(tab.focus.caret, 5);
  assert.equal(tab.focus.selStart, 0);
  assert.equal(tab.focus.selEnd, 5);
});

void test("dragging over a text run publishes the selection without replacing its layout", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>
      body{margin:0;padding:20px;font:20px/30px monospace}
      p{margin:0}
    </style><p>Alpha Beta Gamma</p><script>
      document.addEventListener('pointerup', () => {
        const selection = document.getSelection();
        window.selectedText = selection.toString();
      });
    </script>`, "selection");

    await tab.pointerButtonAt(45, 35, "down");
    const before = tab.page!.fragmentTree;
    await tab.movePointer(145, 35);
    assert.equal(tab.page!.fragmentTree, before);
    await tab.pointerButtonAt(145, 35, "up");

    assert.equal(tab.context.globals?.["selectedText"], "pha Beta");
    const selected = [...(tab.page!.dom.textSelection?.values() ?? [])];
    assert.deepEqual(selected, [{ start: 2, end: 10 }]);
    assert.ok(tab.page!.displayList.commands.some((command) => command.op === "rect" &&
      command.fill.r === 179 && command.fill.g === 215 && command.fill.b === 254));
  } finally {
    tab.dispose();
  }
});

void test("copy and paste apply trusted clipboard events ahead of editing", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>body{margin:0}input{width:220px;height:50px}</style>
      <input id="field" value="Alpha">
      <script>
        const field = document.getElementById('field');
        window.actions = [];
        field.addEventListener('click', () => field.setSelectionRange(1, 4));
        field.addEventListener('keydown', e => actions.push(e.type + ':' + e.code));
        field.addEventListener('keyup', e => actions.push(e.type + ':' + e.code));
        field.addEventListener('copy', e => actions.push(e.type + ':' + e.isTrusted + ':' + e.clipboardData.types.length));
        field.addEventListener('paste', e => {
          const text = e.clipboardData.getData('text');
          window.lastTransfer = e.clipboardData;
          actions.push(e.type + ':' + e.isTrusted + ':' + text);
          if (text === 'omit') e.preventDefault();
        });
        for (const type of ['beforeinput', 'input']) {
          field.addEventListener(type, e => actions.push(e.type + ':' + e.inputType + ':' + e.data));
        }
      </script>`, "clipboard");
    await tab.clickAt(20, 20);
    const modifiers = process.platform === "darwin" ? 2 : 1;
    assert.equal((await tab.clipboard("copy", "", modifiers)).text, "lph");
    assert.equal((await tab.clipboard("paste", "X中\nY", modifiers)).editor?.value, "AX中Ya");
    assert.equal((await tab.clipboard("paste", "omit")).editor?.value, "AX中Ya");
    assert.deepEqual(Array.from(tab.context.globals?.["actions"] as string[]), [
      "keydown:KeyC", "copy:true:0", "keyup:KeyC", "keydown:KeyV", "paste:true:X中\nY",
      "beforeinput:insertFromPaste:X中Y", "input:insertFromPaste:X中Y", "keyup:KeyV", "paste:true:omit",
    ]);
    const transfer = tab.context.globals?.["lastTransfer"] as { getData(format: string): string };
    assert.equal(transfer.getData("text/plain"), "");
  } finally {
    tab.dispose();
  }
});

void test("cut edits only the selection acknowledged by the clipboard writer", async () => {
  const tab = new TabSession();
  const markup = `<!doctype html><style>body{margin:0}textarea{width:220px;height:50px}</style>
    <textarea id="field">Alpha</textarea>
    <script>
      const field = document.getElementById('field');
      field.addEventListener('click', () => field.setSelectionRange(1, 4));
      window.edits = [];
      field.addEventListener('input', e => edits.push(e.inputType + ':' + field.value));
    </script>`;
  try {
    await tab.loadHtml(markup, "cut");
    await tab.clickAt(20, 20);
    const failed = await tab.clipboard("cut");
    assert.equal(failed.text, "lph");
    assert.equal(failed.editor?.value, "Alpha");
    assert.ok(failed.cutId);
    assert.equal((await tab.finishCut(failed.cutId, false))?.value, "Alpha");

    const changed = await tab.clipboard("cut");
    assert.ok(changed.cutId);
    await tab.pressKey("ArrowRight", "ArrowRight");
    assert.equal((await tab.finishCut(changed.cutId, true))?.value, "Alpha");

    await tab.clickAt(20, 20);
    const succeeded = await tab.clipboard("cut");
    assert.ok(succeeded.cutId);
    assert.equal((await tab.finishCut(succeeded.cutId, true))?.value, "Aa");
    await tab.finishCut(succeeded.cutId, true);
    assert.deepEqual(Array.from(tab.context.globals?.["edits"] as string[]), ["deleteByCut:Aa"]);

    await tab.clickAt(20, 20);
    const previousPage = await tab.clipboard("cut");
    assert.ok(previousPage.cutId);
    await tab.loadHtml(markup, "cut");
    await tab.clickAt(20, 20);
    assert.equal((await tab.finishCut(previousPage.cutId, true))?.value, "Alpha");
    assert.deepEqual(Array.from(tab.context.globals?.["edits"] as string[]), []);
  } finally {
    tab.dispose();
  }
});

void test("undo and redo follow the document edit history and restore the selection", async () => {
  const tab = new TabSession();
  const shortcut = process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true };
  try {
    await tab.loadHtml(`<!doctype html><style>
      body{margin:0}textarea,button{display:block;width:220px;height:44px}
    </style><textarea id="field">Alpha</textarea><button id="next">Next</button>
    <script>
      const field = document.getElementById('field');
      const next = document.getElementById('next');
      let cancelUndo = true;
      let visited = false;
      field.onclick = () => field.setSelectionRange(1, 4, 'backward');
      window.edits = [];
      for (const type of ['beforeinput', 'input']) {
        field.addEventListener(type, event => {
          if (!event.inputType.startsWith('history')) return;
          edits.push([type, event.inputType, document.activeElement.id, field.value, field.selectionDirection].join(':'));
          if (type === 'beforeinput' && cancelUndo) {
            cancelUndo = false;
            event.preventDefault();
          }
        });
      }
      next.onclick = () => {
        if (visited) field.value = 'new';
        visited = true;
      };
    </script>`, "text-history");
    const field = (await tab.clickAt(20, 20)).editable;
    assert.ok(field);
    await tab.pressKey("x", "KeyX");
    assert.equal((await tab.pressKey("y", "KeyY"))?.value, "Axya");
    await tab.clickAt(20, 70);
    assert.equal(await tab.pressKey("z", "KeyZ", shortcut), null);
    const undo = await tab.pressKey("z", "KeyZ", shortcut);
    assert.equal(undo?.value, "Alpha");
    assert.deepEqual([tab.focus?.selStart, tab.focus?.selEnd], [1, 4]);
    const redo = await tab.pressKey("Z", "KeyZ", { ...shortcut, shiftKey: true });
    assert.equal(redo?.value, "Axya");
    assert.deepEqual([tab.focus?.selStart, tab.focus?.selEnd], [3, 3]);

    await tab.pressKey("ArrowLeft", "ArrowLeft");
    assert.equal((await tab.pressKey("j", "KeyJ"))?.value, "Axjya");
    assert.equal((await tab.pressKey("z", "KeyZ", shortcut))?.value, "Axya");
    assert.equal((await tab.pressKey("z", "KeyZ", shortcut))?.value, "Alpha");
    assert.equal((await tab.pressKey("y", "KeyY", { ctrlKey: true }))?.value, "Axya");
    assert.deepEqual(Array.from(tab.context.globals?.["edits"] as string[]).slice(0, 5), [
      "beforeinput:historyUndo:next:Axya:forward",
      "beforeinput:historyUndo:next:Axya:forward",
      "input:historyUndo:field:Alpha:backward",
      "beforeinput:historyRedo:field:Alpha:backward",
      "input:historyRedo:field:Axya:forward",
    ]);

    await tab.clickAt(20, 70);
    assert.equal(await tab.pressKey("z", "KeyZ", shortcut), null);
    assert.equal((await tab.pressKey("Tab", "Tab"))?.value, "new");

    await tab.editComposition({ phase: "start", nodeId: field.nodeId, text: "ni", start: -1, length: 0 });
    await tab.editComposition({ phase: "update", nodeId: field.nodeId, text: "nǐ", start: -1, length: 0 });
    const composed = await tab.editComposition({ phase: "commit", nodeId: field.nodeId, text: "你", start: -1, length: 0 });
    assert.equal(composed?.value, "new你");
    assert.equal((await tab.pressKey("z", "KeyZ", shortcut))?.value, "new");
    assert.equal((await tab.pressKey("Z", "KeyZ", { ...shortcut, shiftKey: true }))?.value, "new你");

    await tab.clickAt(20, 20);
    await tab.editComposition({ phase: "start", nodeId: field.nodeId, text: "ni", start: -1, length: 0 });
    const canceled = await tab.editComposition({ phase: "cancel", nodeId: field.nodeId, text: "", start: -1, length: 0 });
    assert.equal(canceled?.value, "n");
    assert.equal((await tab.pressKey("z", "KeyZ", shortcut))?.value, "new你");
    assert.deepEqual([tab.focus?.selStart, tab.focus?.selEnd], [1, 3]);
  } finally {
    tab.dispose();
  }
});

void test("the select-all shortcut selects editable and readonly control text", async () => {
  const tab = new TabSession();
  const shortcut = process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true };
  try {
    await tab.loadHtml(`<!doctype html><style>
      body{margin:0}textarea,input{display:block;width:220px;height:44px}
    </style><textarea id="field">Alpha 中 Beta</textarea><input id="read" value="readonly" readonly>
    <script>
      window.actions = [];
      let block = true;
      field.addEventListener('keydown', event => {
        if (event.code === 'KeyA' && block) {
          block = false;
          event.preventDefault();
        }
      });
      document.addEventListener('select', event => actions.push([
        event.target.id, event.isTrusted, event.target.selectionDirection, getSelection().toString(),
      ].join(':')));
    </script>`, "select-all");
    await tab.clickAt(20, 20);
    await tab.pressKey("a", "KeyA", shortcut);
    assert.equal(tab.focus?.selStart, tab.focus?.selEnd);
    await tab.pressKey("a", "KeyA", shortcut);
    assert.deepEqual([tab.focus?.selStart, tab.focus?.selEnd], [0, 12]);
    assert.equal((await tab.clipboard("copy")).text, "Alpha 中 Beta");
    await tab.clickAt(20, 70);
    await tab.pressKey("a", "KeyA", shortcut);
    assert.deepEqual([tab.focus?.selStart, tab.focus?.selEnd], [0, 8]);
    assert.equal((await tab.clipboard("copy")).text, "readonly");
    assert.deepEqual(Array.from(tab.context.globals?.["actions"] as string[]), [
      "field:true:none:Alpha 中 Beta", "read:true:none:readonly",
    ]);
  } finally {
    tab.dispose();
  }
});
