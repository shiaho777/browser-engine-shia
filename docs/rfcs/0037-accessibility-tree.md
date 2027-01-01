# RFC 0037 — Accessibility tree: AX extraction from DOM+style+layout

Status: implemented. Every `finishPage` builds a real accessibility tree for
the rendered document — roles per ARIA-in-HTML with `role=` override, names
per the accName ordering, states, and fragment-derived geometry in absolute
page coordinates — exposed on `PageState.axTree`. A serializable snapshot
(`axSnapshot`), a Chrome-style text dump (`axDump`), and a bridge seam
(`AXBridge` + `jsonAxBridge` reference consumer) ship with it.

## Decision

**One invariant: the AX tree is built from the SAME `dom` + `styleOf` +
`fragmentTree` + `focus` inputs the paint pass consumed — assistive tech sees
exactly what was rendered, never a stale or parallel model.**

`buildAxTree(dom, styleOf, fragmentTree, {focus})` lives in
`packages/app/src/a11y.ts` — the layer where document, style and geometry
already join. `renderDom` returns its `styleOf` resolver so the tree reads
the real cascade (`display:none`, `visibility:hidden|collapse`) rather than
re-deriving visibility.

### Roles

- Implicit mapping per ARIA-in-HTML: `a[href]`→`link`, `h1–h6`→`heading`
  (+`level:N` state), `nav`→`navigation`, `main`/`header`/`footer`→
  landmarks (`banner`/`contentinfo` only when the element is not scoped
  inside `article/aside/main/nav/section`), `input[type]`→the full
  checkbox/radio/slider/spinbutton/searchbox/textbox table,
  `select`→`combobox`|`listbox` (by `size`/`multiple`), the table family
  (`table/rowgroup/row/cell/columnheader`), `details`→`group`,
  `summary`→`button`, `progress`/`meter`, `figure`/`figcaption`, list
  machinery (`ul/ol`→`list`, `li`→`listitem`, `dl`/`dt`/`dd`), `p`→
  `paragraph`, `hr`→`separator`, `dialog`, `form`, `img` (empty `alt=""`→
  `none` per spec).
- `role=` wins when the first token is a known ARIA role; unknown tokens
  fall through to the implicit role (spec behavior).
- `role="none"|"presentation"` and unroled containers become `generic`
  (Chrome's genericContainer) — children keep their place in reading order.
- The document root becomes `document` named by `<title>`. Text children
  appear as `StaticText` nodes (reading order preserved).

### Names (accName-lite)

Order: `aria-labelledby` (IDREF list → referenced text) → `aria-label` →
element semantics (`img.alt`, button-`input.value` with Submit/Reset
defaults, `<label for>`/wrapping-label text for form controls, `fieldset`'s
first `<legend>`, `iframe.title`) → subtree text **only for
name-from-content roles** (`button`, `link`, `heading`, `listitem`, `cell`,
`option`, `paragraph`, `term`, `definition`, `caption`, `checkbox`, `radio`,
`switch`, `tab`, `tooltip`, `menuitem*`, `treeitem`, `columnheader`,
`rowheader`, `gridcell`). Landmarks/forms/regions stay nameless unless
explicitly labelled — matching the spec prohibition on name-from-content
for those roles. Hidden subtrees never contribute text.

### States, values, geometry

- States: `focused` (from the page `EditFocus`), `checked`/`unchecked`
  (attr or `aria-checked`), `selected`/`not selected`, `expanded`/
  `collapsed` (`aria-expanded`, `<details open>`), `pressed`,
  `disabled`, `required`, `readonly`, `invalid`, `busy`, `modal`,
  `multiline`, `multiselectable`, `live:<politeness>`, `haspopup`,
  `level:N`, `current`, `linked`, `focusable`.
- `value`: `aria-valuenow`/`aria-valuetext`, text-like `input.value`,
  `progress`/`meter`/`slider`/`spinbutton` values.
- Geometry: union of the node's fragment border-boxes in absolute page
  coordinates (same walk paint uses for images); `null` for purely
  structural nodes (e.g. `StaticText`, `document`).

### Lifecycle

The tree is rebuilt inside every `finishPage` — so DOM mutation, style
changes, relayout, scroll and focus edits all flow to AT consumers through
`page.axTree` on the next repaint, identically to how a real engine
re-serializes its AX tree per frame.

### Relations, table headers, live regions, actions

- **Relations**: `aria-owns`, `aria-activedescendant`, `aria-flowto`,
  `aria-controls`, `aria-labelledby`, `aria-describedby` resolve IDREFs to
  **AX ids in the same snapshot** (`AXNode.relations`). `aria-owns` also
  reparents: an owned rendered element moves under its owner (first owner
  wins, cycle- and alias-guarded). Natural children keep their order; owned
  nodes append in attribute order.
- **Table headers**: `td`/`th` cells with `cell`/`gridcell` roles get
  `headers` (AX ids). `headers=` wins; otherwise the enclosing table is laid
  into a row/col grid from `rowspan`/`colspan` occupancy, and `th` scope
  (`col`/`row`/`both`, implicit first-row / first-column) associates the
  headers above and to the left.
- **Live regions**: `aria-live` and the role defaults
  (`alert`→assertive; `status`/`log`→polite; `marquee`/`timer`→off) set
  `AXNode.live`; `aria-atomic` and `aria-relevant` are carried. Each render
  diffs the previous AX tree: `diffAxAnnouncements(prev, next)` emits
  `{nodeId, politeness, text, atomic, relevant}` ordered by tree walk.
  Atomic regions announce their whole text; non-atomic regions announce only
  added/changed StaticText runs (falling back to the whole text when
  structure changed without a comparable text node). The queue rides
  `PageState.axAnnouncements`.
- **AXAction**: nodes advertise `actions` (`click` for activatable roles,
  `focus` for focusable controls, `setValue` for value roles).
  `axPerform(node, action, context, value?)` dispatches to host callbacks and
  returns false for unadvertised actions or unwired callbacks — the
  in-process seam below the (unbuilt) OS IPC layer.

## Honest boundaries

1. **No OS assistive-tech IPC.** AT-SPI (D-Bus), NSAccessibility and UIA all
   require native bindings — the bridge seam is `AXBridge`; `jsonAxBridge`
   is the in-process reference consumer (serializable snapshot for
   automation/tests) and `axDump` gives a `chrome --dump-accessibility-
   tree`-style text form.
2. **accName is a subset**: IDREF text (labelledby/describedby) covers
   referenced elements' rendered text, including `::before`/`::after`
   content for name-from-content roles; full spec recursion for embedded
   controls/text alternatives remains simplified.
3. **StaticText nodes carry their own geometry** (union of matching text
   fragments), and `textarea`/`select` report the live control value.
4. **Live-region announcements and relation APIs are in-process only**
   (`diffAxAnnouncements`, `AXNode.relations`, `axPerform`). The OS
   assistive-tech IPC of boundary 1 is still absent, so nothing consumes the
   queue automatically.
5. **`axNodeAt(x,y)`** returns the deepest AX node whose geometry contains
   the point (document roots without bounds are descended transparently).
6. Slot projection follows the flattened tree: a shadow host exposes its
   shadow children, and a `<slot>` exposes its assigned light children (or
   fallback content) in AX reading order.
