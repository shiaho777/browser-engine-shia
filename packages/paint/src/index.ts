/**
 * @browser-engine/paint
 *
 * Paint engine (design.md §4.1, §8.6; Requirement 3.5). The query `qPaint`
 * consumes the frozen {@link FragmentTree} (geometry) + per-node
 * {@link ComputedStyle} (paint) and emits the {@link DisplayList} IR — a
 * backend-agnostic sequence of abstract paint commands (rect / text / border /
 * …). The Paint_Backend later consumes ONLY this DisplayList; paint never hands
 * an upstream IR handle to it, so reverse reads are structurally impossible
 * (Requirement 3.5). To make that boundary physically true, every command
 * carries FRESH plain geometry/colour values copied out of the FragmentTree,
 * never a reference into the fragment graph.
 *
 * ## Phase 1 minimal scope (task 3.10; Requirement 3.5)
 *
 * This pass completes the end-to-end vertical slice (`<div>hello</div>` → … →
 * DisplayList) and is extended in task 5.8 (Requirement 15.4) to emit display
 * commands for text, borders, AND backgrounds. It walks the FragmentTree in
 * tree order (document order) and, for each fragment, emits commands in **paint
 * order** — background, then border, then text/content; ancestors before
 * descendants; earlier siblings before later ones:
 *
 *   - **background** — a `rect` command for any fragment whose computed
 *     `background-color` is not transparent (alpha > 0), filling the fragment's
 *     `borderBox`. Text nodes inherit no `background-color` (it is a
 *     non-inherited property whose initial value is transparent), so they emit
 *     no background.
 *   - **border** — a `border` command carrying the fragment's `borderBox` and
 *     the four computed {@link BorderSide} edges, emitted for any fragment whose
 *     style carries a well-formed border descriptor (see "Border emission"
 *     below). A fragment with no (or a malformed) border descriptor emits no
 *     `border` command — we never fabricate a border for an element that has
 *     none.
 *   - **text** — a `text` command for every *leaf* fragment (one with no
 *     children). In the Phase 1 FragmentTree a leaf is, in practice, a text
 *     node's minimal line box (an empty element leaf emits a harmless
 *     empty-glyph command). The command carries the leaf's box origin as `at`
 *     and the node's computed `color` as `fill`.
 *
 * ## Border emission — reading the descriptor (Requirement 15.4)
 *
 * The cascade `generator` does NOT yet emit `border-*` properties into the
 * ComputedStyle property table (it emits only color / display / width / height /
 * margin / background-color / font-size), so real cascade output carries no
 * border fields. Rather than block the `border` command on that pending
 * generator work, the emission path reads a border descriptor **defensively**
 * off ComputedStyle's open `[k: string]: unknown` index signature (the `border`
 * key): it narrows `unknown` → `Edges<BorderSide>` only when the value is
 * present and well-formed (every edge a `{ width, style, color }` triple with a
 * recognised border `style` keyword), and otherwise emits nothing. The
 * resulting command uses the fragment's `borderBox`.
 *
 * Because the generator does not produce a `border` field today, this path
 * emits nothing for documents driven by the real cascade (so `<div>hello</div>`
 * still paints exactly one `text` command and no border); it is exercised by a
 * synthetic ComputedStyle that carries a `border`. Wiring real `border-*`
 * properties is a PENDING generator property-table extension — once the
 * generator emits typed border fields, this same emission path consumes them
 * with no IR-boundary change.
 *
 * ## Documented Phase 2-4 simplifications
 *
 *   - **No real shaping.** The current FragmentTree carries no text runs and
 *     real glyph shaping (HarfBuzz) flows into the DisplayList in a later phase,
 *     so a `text` command's `glyphs` array is EMPTY. We deliberately do not
 *     fabricate fake glyph geometry presented as truth; the honest `at` (the box
 *     origin) and `fill` (the computed colour) are real, and the glyph runs are
 *     filled in once shaping output reaches the DisplayList. When the
 *     FragmentTree gains explicit text runs, the "leaf ⇒ text" heuristic is
 *     replaced by reading the run off the fragment.
 *
 * ## Purity & immutability (Requirements 2.7, 3.2)
 *
 * `paint(fragments, styleOf)` is a PURE, deterministic function of its inputs
 * (no shared mutable state; the command list is built locally), so it is safe as
 * the memoized `qPaint` query — memoization/invalidation are the kernel's job.
 * The result is `deepFreeze`-d (Requirement 3.2).
 *
 * This module imports ONLY the frozen IR (`@browser-engine/ir`) — the single
 * sanctioned inter-stage channel — so it never reaches across a stage boundary
 * (`local/no-cross-stage-import`). It receives `ComputedStyle` through the
 * injected `styleOf` callback rather than importing the cascade, and the
 * FragmentTree as a parameter rather than importing layout.
 */
import { px, deepFreeze, containsPaint, effectiveZoom, firstCssUrl, IDENTITY_MATRIX, invertMatrix, lineHeightInPixels, mulMatrix, originRelativeMatrix, projectRect, NATIVE_BUTTON_APPEARANCE, presentedImage, rasterImageViewport, readCssString, readCssUrl, resolveLengthPercentage, styleWithZoom, textControlKind, textControlValueOf, textDecorationInsets, unionRect } from "@browser-engine/ir";
import type {
  BorderSide,
  Color,
  ComputedStyle,
  DecodedImage,
  DisplayList,
  ImageSampling,
  ImageTileCommand,
  ImageMaskCommand,
  DomTree,
  Edges,
  Fragment,
  FragmentId,
  FragmentTree,
  Glyph,
  ListMarker,
  Matrix,
  NativeButtonAppearance,
  NodeId,
  PaintCmd,
  Point,
  Px,
  Rect,
} from "@browser-engine/ir";

export const PACKAGE_NAME = "@browser-engine/paint" as const;

const opacityLayerSlots = new WeakMap<DisplayList, ReadonlyMap<NodeId, readonly number[]>>();

export interface EditFocus {
  readonly nodeId: NodeId;
  readonly caret: number;
  readonly selStart: number;
  readonly selEnd: number;
}

/**
 * Emit the {@link DisplayList} for a laid-out document (design.md §8.6) from the
 * frozen FragmentTree (geometry) and per-node ComputedStyle (paint). The
 * returned commands are backend-agnostic and reference no part of the
 * FragmentTree graph (Requirement 3.5); the result is deep-frozen.
 *
 * @param fragments the frozen FragmentTree IR (the sole source of geometry).
 * @param styleOf accessor for a node's frozen, geometry-free ComputedStyle.
 * @returns the deep-frozen DisplayList of abstract paint commands.
 */
export function paint(
  fragments: FragmentTree,
  computedStyleOf: (node: NodeId) => ComputedStyle,
  imageOf?: (node: NodeId) => DecodedImage | undefined,
  options?: {
    readonly clipMaxY?: number;
    readonly viewportIndex?: object;
    readonly scrollX?: number;
    readonly scrollY?: number;
    readonly dom?: DomTree;
    /**
     * Screen-space viewport rect — the positioning area for
     * `background-attachment: fixed` layers. Absent ⇒ `fixed` acts as `scroll`.
     */
    readonly viewport?: Rect;
    /** Resolve a `background-image: url(...)` source to a decoded bitmap. */
    readonly imageBySrc?: (src: string) => DecodedImage | undefined;
    readonly devicePixelRatio?: number;
    readonly editFocus?: EditFocus;
    /**
     * Document time in milliseconds for animated images. `0` (the default)
     * paints frame 0, so a cached paint stays on the first frame.
     */
    readonly mediaTimeMs?: number;
    readonly imageAnimationEpochs?: WeakMap<object, number>;
    readonly mediaOverlay?: (node: NodeId, rect: Rect) => readonly PaintCmd[];
    /**
     * Element facts for `appearance: auto`. Absent ⇒ `auto` paints no widget
     * chrome (`menulist` still does). `listbox` selects are open lists, not
     * closed dropdowns.
     */
    readonly controlOf?: (node: NodeId) => {
      readonly tag: string;
      readonly listbox?: boolean;
      readonly inputType?: string;
      readonly checked?: boolean;
    } | undefined;
    /**
     * CSS Backgrounds §2.11.2: the root element — or, when its background is
     * transparent, the HTML `<body>` — supplies the canvas background, which
     * fills the whole viewport; that element then paints no background
     * of its own. Absent ⇒ resolve the source from the document tree.
     */
    readonly canvas?: { readonly root: NodeId; readonly body?: NodeId };
  },
): DisplayList {
  const styleOf = (node: NodeId): ComputedStyle => styleWithZoom(computedStyleOf(node));
  const commands: PaintCmd[] = [];
  const layerSlots = new Map<NodeId, number[]>();
  const canvasCommands: PaintCmd[] = [];
  const clipRadiusStack: number[] = [0];
  const clipMaxY = options?.clipMaxY;
  const scrollX = options?.scrollX ?? 0;
  const scrollY = options?.scrollY ?? 0;
  const mediaTimeMs = options?.mediaTimeMs ?? 0;
  const edit = editingOf(options?.dom, options?.editFocus);
  let textInputArea: Rect | undefined;
  let nextImageFrameMs = Infinity;
  const recordNextImageFrame = (deadline: number): void => {
    nextImageFrameMs = Math.min(nextImageFrameMs, deadline);
  };
  const sampleImage = (image: DecodedImage | undefined): DecodedImage | undefined => {
    if (image === undefined) return undefined;
    const identity = image.animation ?? image.frames;
    const epochs = options?.imageAnimationEpochs;
    if (identity === undefined || epochs === undefined) return presentedImage(image, mediaTimeMs, recordNextImageFrame);
    let epoch = epochs.get(identity);
    if (epoch === undefined) {
      epoch = mediaTimeMs;
      epochs.set(identity, epoch);
    }
    return presentedImage(image, mediaTimeMs - epoch, deadline => recordNextImageFrame(epoch + deadline));
  };
  const resolveBySrc = options?.imageBySrc;
  const imageBySrc =
    resolveBySrc === undefined
      ? undefined
      : (src: string): DecodedImage | undefined => sampleImage(resolveBySrc(src));
  const canvasSource = canvasBackground(styleOf, options?.dom, options?.canvas);
  const viewport = options?.viewport ?? fragments.viewport;
  const documentBox = fragments.fragments.get(fragments.root)?.box.marginBox;
  const canvasArea = options?.viewport ?? (viewport === undefined ? documentBox : {
    ...viewport,
    width: px(Math.max(viewport.width, documentBox?.width ?? 0)),
    height: px(Math.max(viewport.height, documentBox?.height ?? 0)),
  });

  function shiftRect(rect: Rect, ox: number, oy: number): Rect {
    if (ox === 0 && oy === 0) return rect;
    return {
      x: px(Number(rect.x) + ox),
      y: px(Number(rect.y) + oy),
      width: rect.width,
      height: rect.height,
    };
  }

  function shiftFragment(fragment: Fragment, ox: number, oy: number): Fragment {
    if (ox === 0 && oy === 0) return fragment;
    const b = fragment.box;
    const borderBox = shiftRect(b.borderBox, ox, oy);
    const paddingBox = b.paddingBox === b.borderBox ? borderBox : shiftRect(b.paddingBox, ox, oy);
    return {
      ...fragment,
      box: {
        x: px(Number(b.x) + ox),
        y: px(Number(b.y) + oy),
        width: b.width,
        height: b.height,
        contentBox: b.contentBox === b.paddingBox ? paddingBox : shiftRect(b.contentBox, ox, oy),
        paddingBox, borderBox,
        marginBox: b.marginBox === b.borderBox ? borderBox : shiftRect(b.marginBox, ox, oy),
      },
    };
  }

  function paintBoxDecoration(piece: Fragment, style: ComputedStyle, backgrounds: boolean, border: boolean, sliced = false): void {
    const shadows = shadowLayers(style);
    for (const layer of shadows) if (!layer.inset) emitShadow(piece.box.borderBox, layer, commands);
    if (backgrounds) emitBackground(piece, style, commands, imageBySrc, viewport, options?.devicePixelRatio);
    for (const layer of shadows) if (layer.inset) emitShadow(piece.box.paddingBox, layer, commands);
    if (border && !emitBorderImage(piece, style, commands, imageBySrc)) emitBorder(piece, style, commands, sliced);
  }

  function visibleChildren(ids: readonly FragmentId[], state: { y: number; transformed: boolean }): readonly FragmentId[] {
    const key = options?.viewportIndex;
    if (!key || clipMaxY === undefined || state.transformed) return ids;
    let index = viewportBands.get(key);
    if (!index) viewportBands.set(key, index = new WeakMap());
    let bands = index.get(ids);
    if (!bands) {
      const leaves = 2 ** Math.ceil(Math.log2(Math.ceil(ids.length / 8)));
      const entries = new Float64Array(leaves * 4);
      let low: number, high: number, budget: number;
      const measure = (id: FragmentId, origin: number, depth: number): boolean => {
        if (--budget < 0) return false;
        const f = fragments.fragments.get(id);
        if (!f || f.coordinateTransform || f.node === canvasSource?.root) return false;
        const style = f.paintStyle ?? styleOf(f.node);
        const position = style["position"];
        if (position === "sticky" || position === "fixed" || !plainGeometry(style)) return false;
        const y = origin + (f.paintOffset?.y ?? 0);
        const box = f.box.borderBox;
        low = Math.min(low, y + box.y);
        high = Math.max(high, y + box.y + box.height);
        if ((style["boxShadow"] ?? "none") !== "none") {
          if (f.inlineBoxes) return false;
          for (const shadow of shadowLayers(style)) {
            if (shadow.inset) continue;
            const reach = shadow.spread + shadowPadding(shadow.blur);
            low = Math.min(low, y + box.y + shadow.offsetY - reach);
            high = Math.max(high, y + box.y + box.height + shadow.offsetY + reach);
          }
        }
        if (f.inlineBoxes) for (const item of f.inlineBoxes) {
          const piece = item.box.borderBox;
          low = Math.min(low, y + piece.y);
          high = Math.max(high, y + piece.y + piece.height);
        }
        const children = f.paintChildren ?? f.children;
        if (!children.length) return true;
        const clip = childClipBox(f, style, fragments);
        if (clip) {
          low = Math.min(low, y + clip.y);
          high = Math.max(high, y + clip.y + clip.height);
          return true;
        }
        if (!depth || children.length > budget || fragments.scrollOffsets?.has(f.node)) return false;
        for (const child of children) if (!measure(child, y + f.box.marginBox.y, depth - 1)) return false;
        return true;
      };
      for (let i = 0; i < leaves; i++) {
        low = Infinity;
        high = -Infinity;
        budget = 384;
        for (let j = 8 * i; j < Math.min(8 * i + 8, ids.length); j++) {
          if (measure(ids[j]!, 0, 10)) continue;
          low = -Infinity;
          high = Infinity;
          break;
        }
        entries[2 * (leaves + i)] = low;
        entries[2 * (leaves + i) + 1] = high;
      }
      for (let i = leaves - 1; i; i--) {
        entries[2 * i] = Math.min(entries[4 * i]!, entries[4 * i + 2]!);
        entries[2 * i + 1] = Math.max(entries[4 * i + 1]!, entries[4 * i + 3]!);
      }
      index.set(ids, bands = entries);
    }
    return bandChildren(ids, bands, -8 - state.y, clipMaxY + 8 - state.y);
  }

  function outsideChildren(raw: Fragment, originY: number, bottom: number, depth: number): boolean {
    const ids = raw.paintChildren ?? raw.children;
    if (!ids.length) return true;
    if (!depth || ids.length > 8) return false;
    const scroll = raw.paintStyle === undefined ? fragments.scrollOffsets?.get(raw.node) : undefined;
    const top = originY + raw.box.marginBox.y - (scroll?.y ?? 0);
    for (const id of ids) {
      const child = fragments.fragments.get(id);
      if (!child || child.coordinateTransform || child.node === canvasSource?.root) return false;
      const offset = top + (child.paintOffset?.y ?? 0);
      const box = child.box.borderBox;
      const y = box.y + offset;
      if (!(y >= bottom || y + box.height <= -8) || !simplePaint(child.paintStyle ?? styleOf(child.node)) ||
          !outsideChildren(child, offset, bottom, depth - 1)) return false;
    }
    return true;
  }

  function paintFragment(
    id: FragmentId,
    raw: Fragment,
    style: ComputedStyle,
    state: { x: number; y: number; transformed: boolean; matrix: Matrix },
    children: (state: { x: number; y: number; transformed: boolean; matrix: Matrix }, boundary: boolean) => void,
  ): void {
    const scroll = raw.paintStyle === undefined ? fragments.scrollOffsets?.get(raw.node) : undefined;
    const originX = state.x + (raw.paintOffset?.x ?? 0);
    const originY = state.y + (raw.paintOffset?.y ?? 0);
    if (clipMaxY !== undefined && !state.transformed && !raw.coordinateTransform &&
        raw.node !== canvasSource?.root) {
      const bounds = raw.box.borderBox;
      const y = bounds.y + originY;
      if ((y >= clipMaxY + 8 || y + bounds.height <= -8) && simplePaint(style)) {
        if (!(raw.paintChildren ?? raw.children).length || raw.clipToContentBox === true ||
            raw.inlineBoxes === undefined && raw.node !== fragments.viewportOverflowSource && readClips(style) ||
            outsideChildren(raw, originY, clipMaxY + 8, 4)) return;
        children({
          x: originX + raw.box.marginBox.x - (scroll?.x ?? 0),
          y: originY + raw.box.marginBox.y - (scroll?.y ?? 0),
          transformed: false, matrix: state.matrix,
        }, readBorderRadius(style, bounds.width, bounds.height) > 0);
        return;
      }
    }
    const fragment = shiftFragment(raw, originX, originY);
    if (canvasSource !== null && canvasArea !== undefined &&
        raw.paintStyle === undefined && fragment.node === canvasSource.root) {
      const fill = readColor(canvasSource.style["backgroundColor"]);
      if (fill !== null && fill.a > 0) {
        canvasCommands.push({ op: "rect", rect: copyRect(canvasArea), fill: copyColor(fill) });
      }
      emitBackgroundLayers(fragment, canvasSource.style, 0, canvasCommands, imageBySrc,
        viewport, options?.devicePixelRatio, canvasArea);
    }
    const maskSource = maskImageSource(style, options?.devicePixelRatio);
    const maskImage = maskSource === null ? undefined : imageBySrc?.(maskSource.url);
    if (maskSource !== null && maskImage === undefined) return;
    const maskClip = stringField(style["maskClip"], "border-box");
    const tile = maskImage === undefined ? undefined : placeImageTile(
      maskImage, maskSource?.density ?? 1,
      boxRect(fragment, boxName(stringField(style["maskOrigin"], "border-box"), "border")),
      boxRect(fragment, maskClip === "fill-box" ? "content" : boxName(maskClip, "border")),
      stringField(style["maskSize"], "auto"),
      stringField(style["maskPosition"], "0% 0%"),
      stringField(style["maskRepeat"], "repeat"),
      imageSampling(style),
    );
    const mask: ImageMaskCommand | undefined = tile !== undefined && maskClip === "no-clip"
      ? { ...tile, unclipped: true } : tile;
    const layer = readLayer(style, fragmentTransform(raw, style, originX, originY), mask !== undefined);
    const transformedTree = state.transformed || (layer !== null && layer.transform !== IDENTITY_MATRIX);
    const matrix = edit === undefined || layer === null || layer.transform === IDENTITY_MATRIX
      ? state.matrix : mulMatrix(state.matrix, layer.transform);
    const clips = raw.clipToContentBox === true || raw.inlineBoxes === undefined && raw.node !== fragments.viewportOverflowSource && readClips(style);
    const ownRadius = readBorderRadius(style, fragment.box.borderBox.width, fragment.box.borderBox.height);
    const selfVisible = readVisibility(style) === "visible";
    const outlineStyle = stringField(style["outlineStyle"], "none");
    const outlineBox = outlineStyle === "auto" && selfVisible && !clips && raw.children.length > 0
      ? shiftRect(unionRect(raw.box.borderBox, scrollableOverflowBounds(fragments, raw, styleOf))!, originX, originY)
      : fragment.box.borderBox;
    const outline = selfVisible ? outlineCommand(outlineBox, style, outlineStyle, ownRadius) : null;
    const childState = {
      x: originX + raw.box.marginBox.x - (scroll?.x ?? 0),
      y: originY + raw.box.marginBox.y - (scroll?.y ?? 0),
      transformed: transformedTree,
      matrix,
    };
    const boundary = clips || ownRadius > 0 || layer !== null;
    if (clipMaxY !== undefined && !transformedTree && mask?.unclipped !== true) {
      const y = Number(fragment.box.borderBox.y);
      const h = Number(fragment.box.borderBox.height);
      const outlineVisible = outline !== null && outline.rect.y < clipMaxY && outline.rect.y + outline.rect.height > 0;
      if (!outlineVisible && (y >= clipMaxY + 8 || y + h <= -8)) {
        if (mask !== undefined || clips) return;
        children(childState, boundary);
        return;
      }
    }
    if (layer !== null) {
      if (raw.paintStyle === undefined && options?.dom?.nodes.get(raw.node)?.kind === "element") {
        const slots = layerSlots.get(raw.node) ?? [];
        slots.push(commands.length);
        layerSlots.set(raw.node, slots);
      }
      commands.push({
        op: "push-layer", opacity: layer.opacity, transform: layer.transform,
        ...(layer.filter === undefined ? {} : { filter: layer.filter }),
        ...(mask === undefined ? {} : { mask }),
      });
    }

    if (selfVisible) {
      const nativeButton = style[NATIVE_BUTTON_APPEARANCE];
      if (nativeButton !== undefined) {
        const shadows = shadowLayers(style);
        for (const layer of shadows) if (!layer.inset) emitShadow(fragment.box.borderBox, layer, commands);
        emitNativeButton(fragment, nativeButton, commands);
        for (const layer of shadows) if (layer.inset) emitShadow(fragment.box.paddingBox, layer, commands);
      } else {
        const backgrounds = canvasArea === undefined || canvasSource?.node !== fragment.node || raw.paintStyle !== undefined;
        const border = raw.collapsedTableBorder === undefined;
        if (raw.inlineBoxes === undefined || raw.text !== undefined) paintBoxDecoration(fragment, style, backgrounds, border);
        else for (const { box, block } of raw.inlineBoxes) {
          if (block !== true) paintBoxDecoration(shiftFragment({ node: raw.node, children: [], box }, originX, originY), style, backgrounds, border, true);
        }
      }
      emitMenulistChrome(fragment, style, options?.controlOf?.(fragment.node), commands);
      emitToggleChrome(fragment, style, options?.controlOf?.(fragment.node), commands);
      emitListMarker(fragment, style, fragments.listMarkers?.get(id), commands);
    }

    if (clips) {
      const clipRadius = ownRadius;
      const clipCmd: PaintCmd = { op: "push-clip",
        rect: raw.clipToContentBox === true ? copyRect(fragment.box.contentBox) : overflowClipRect(fragment, style) };
      if (clipRadius > 0) (clipCmd as { radius?: Px }).radius = clipRadius as Px;
      commands.push(clipCmd);
      clipRadiusStack.push(Math.max(clipRadiusStack[clipRadiusStack.length - 1] ?? 0, clipRadius));
    } else if (ownRadius > 0) {
      clipRadiusStack.push(Math.max(clipRadiusStack[clipRadiusStack.length - 1] ?? 0, ownRadius));
    }

    if (selfVisible) {
      const image = sampleImage(imageOf?.(fragment.node));
      const caret = edit?.nodeId === fragment.node && raw.paintStyle === undefined && !edit.readOnly
        ? controlCaretRect(fragment, style, edit.caret) : null;
      if (caret !== null) textInputArea = projectRect(caret, 0, 0, matrix);
      const caretColor = caret === null || edit?.selStart !== edit?.selEnd
        ? null : parseGradientColor(stringField(style["caretColor"], "auto")) ?? style.color;
      if (image !== undefined) {
        emitImage(fragment, style, image, commands, clipRadiusStack[clipRadiusStack.length - 1] ?? 0);
      } else if (fragment.imageFallbackIcon !== undefined) {
        emitImageFallbackIcon(shiftRect(fragment.imageFallbackIcon, fragment.box.contentBox.x, fragment.box.contentBox.y), commands);
      }
      if (image === undefined && fragment.controlText !== undefined) {
        const control = fragment.controlText;
        const clip = fragment.box.contentBox;
        const inner = {
          ...fragment,
          box: { ...fragment.box, contentBox: shiftRect(control.rect, clip.x, clip.y) },
          text: control.run,
        };
        const placeholder = control.placeholder ? style["placeholderStyle"] as ComputedStyle | undefined : undefined;
        const textStyle = placeholder !== undefined ? styleWithZoom(placeholder) : control.placeholder
          ? { ...style, color: { ...style.color, a: style.color.a * 0.54 } } : style;
        commands.push({ op: "push-clip", rect: copyRect(clip) });
        if (edit?.nodeId === fragment.node && edit.selStart !== edit.selEnd && !control.placeholder) {
          emitTextSelection(inner, edit.selStart, edit.selEnd);
        }
        emitText(inner, textStyle, commands, imageBySrc, styleOf, options?.devicePixelRatio);
        emitTextDecoration(inner, textStyle, commands);
        if (caret !== null && caretColor !== null && caretColor.a > 0) commands.push({ op: "rect", rect: caret, fill: caretColor });
        commands.push({ op: "pop-clip" });
      } else if (image === undefined && fragment.children.length === 0) {
        const selection = raw.paintStyle === undefined ? options?.dom?.textSelection?.get(fragment.node) : undefined;
        if (selection !== undefined) {
          const lineHeight = lineHeightInPixels(style["lineHeight"], fragment.text?.fontSize ?? style.fontSize);
          emitTextSelection(fragment, selection.start, selection.end, lineHeight);
        }
        emitText(fragment, style, commands, imageBySrc, styleOf, options?.devicePixelRatio);
        emitTextDecoration(fragment, style, commands);
        if (caret !== null && caretColor !== null && caretColor.a > 0) commands.push({ op: "rect", rect: caret, fill: caretColor });
      }
      if (options?.mediaOverlay !== undefined && options.dom?.nodes.get(fragment.node)?.tag === "video") {
        commands.push(...options.mediaOverlay(fragment.node, fragment.box.contentBox));
      }
    }

    children(childState, boundary);
    if (selfVisible && raw.collapsedTableBorder !== undefined) {
      const x = originX + Number(raw.box.marginBox.x);
      const y = originY + Number(raw.box.marginBox.y);
      for (const stroke of raw.collapsedTableBorder) {
        const source = stroke.source;
        let side = stroke.side;
        if (source !== undefined) {
          const winner = styleOf(source.node);
          const edge = source.edge[0]!.toUpperCase() + source.edge.slice(1);
          const color = readColor(winner[`border${edge}Color`]) ?? readEdges(winner["border"])?.[source.edge].color;
          if (color !== undefined) side = { ...side, color };
        }
        commands.push({
          op: "border",
          rect: shiftRect(stroke.rect, x, y),
          edges: stroke.vertical
            ? { top: NO_BORDER_SIDE, right: NO_BORDER_SIDE, bottom: NO_BORDER_SIDE, left: side }
            : { top: side, right: NO_BORDER_SIDE, bottom: NO_BORDER_SIDE, left: NO_BORDER_SIDE },
        });
      }
    }

    if (clips) {
      commands.push({ op: "pop-clip" });
      clipRadiusStack.pop();
    } else if (ownRadius > 0) {
      clipRadiusStack.pop();
    }

    if (outline !== null) commands.push(outline);
    if (layer !== null) {
      commands.push({ op: "pop-layer" });
    }
  }

  function emitTextSelection(fragment: Fragment, start: number, end: number, lineHeight = 0): void {
    const run = fragment.text;
    if (run?.ranges === undefined) return;
    const origin = fragment.box.contentBox;
    const vertical = run.advanceAxis === "y";
    for (const rect of run.ranges.rectangles(start, end, vertical)) {
      const depth = vertical ? rect.width : rect.height;
      const padding = Math.max(0, lineHeight - depth) / 2;
      const area = padding === 0 ? rect : vertical
        ? { ...rect, x: px(rect.x - padding), width: px(lineHeight) }
        : { ...rect, y: px(rect.y - padding), height: px(lineHeight) };
      commands.push({ op: "rect", rect: shiftRect(area, origin.x, origin.y), fill: { r: 179, g: 215, b: 254, a: 1 } });
    }
  }

  walkPaintTree(fragments, styleOf, options?.dom, { x: -scrollX, y: -scrollY, transformed: false, matrix: IDENTITY_MATRIX }, paintFragment, options?.viewportIndex ? visibleChildren : undefined, options?.viewportIndex);

  const list = {
    commands: canvasCommands.length === 0 ? commands : canvasCommands.concat(commands),
    ...(textInputArea === undefined ? {} : { textInputArea }),
    ...(Number.isFinite(nextImageFrameMs) ? { nextImageFrameMs } : {}),
  } as unknown as DisplayList;
  if (layerSlots.size > 0) {
    opacityLayerSlots.set(list, new Map([...layerSlots].map(([node, slots]) => [node,
      slots.map(index => index + canvasCommands.length)])));
  }
  return deepFreeze(list);
}

export function resampleOpacityLayers(list: DisplayList, nodes: ReadonlySet<NodeId>, previousStyle: (id: NodeId) => ComputedStyle,
  nextStyle: (id: NodeId) => ComputedStyle): DisplayList | undefined {
  const slots = opacityLayerSlots.get(list);
  let updated: PaintCmd[] | undefined;
  for (const node of nodes) {
    const previous = readOpacity(previousStyle(node)["opacity"]);
    const next = readOpacity(nextStyle(node)["opacity"]);
    if (previous === next) continue;
    if (previous === 1 || next === 1) return undefined;
    const layer = slots?.get(node);
    if (layer === undefined) return undefined;
    for (const index of layer) {
      const command = list.commands[index];
      if (command?.op !== "push-layer" || command.opacity !== previous) return undefined;
      (updated ??= [...list.commands])[index] = Object.freeze({ ...command, opacity: next });
    }
  }
  if (updated === undefined) return list;
  const sampled = Object.freeze({ ...list, commands: Object.freeze(updated) }) as DisplayList;
  if (slots !== undefined) opacityLayerSlots.set(sampled, slots);
  return sampled;
}

function editingOf(dom: DomTree | undefined, focus: EditFocus | undefined): (EditFocus & { readOnly: boolean }) | undefined {
  const live = dom?.uiState?.focus;
  const id = live ?? focus?.nodeId;
  if (dom === undefined || id === undefined) return undefined;
  const node = dom.nodes.get(id);
  if (node === undefined || node.attrs?.has("disabled") === true) return undefined;
  const kind = textControlKind(node);
  if (kind === undefined) return undefined;
  const password = kind === "password" ? textControlValueOf(dom, node) : undefined;
  const offset = (index: number): number => password === undefined ? index : Array.from(password.slice(0, index)).length;
  const state = live === undefined ? undefined : dom.control?.get(id);
  const fallback = focus?.nodeId === id ? focus : undefined;
  const end = state?.selectionEnd ?? fallback?.selEnd ?? 0;
  return {
    nodeId: id,
    caret: offset(state?.selectionEnd ?? fallback?.caret ?? end),
    selStart: offset(state?.selectionStart ?? fallback?.selStart ?? end),
    selEnd: offset(end),
    readOnly: node.attrs?.has("readonly") === true,
  };
}

function controlCaretRect(fragment: Fragment, style: ComputedStyle, offset: number): Rect | null {
  const clip = fragment.box.contentBox;
  if (clip.width <= 0 || clip.height <= 0) return null;
  const field = fragment.controlText;
  const vertical = field?.run.advanceAxis === "y" || field === undefined && String(style["writingMode"]).startsWith("vertical-");
  const size = Math.min(vertical ? clip.width : clip.height, field?.run.fontSize ?? style.fontSize);
  const start = style["direction"] === "rtl" ? (vertical ? clip.height : clip.width) : 0;
  const caret = field?.run.ranges?.rectangles(offset, offset, vertical)[0];
  const x = clip.x + (caret === undefined ? vertical ? 0 : start : (field?.rect.x ?? 0) + caret.x);
  const y = clip.y + (caret === undefined ? vertical ? start : (field?.rect.y ?? 0) : (field?.rect.y ?? 0) + caret.y);
  const width = vertical ? Math.min(clip.width, caret?.width ?? size) : Math.min(1, clip.width);
  const height = vertical ? Math.min(1, clip.height) : Math.min(clip.height, caret?.height ?? size);
  if (width <= 0 || height <= 0) return null;
  return {
    x: px(vertical ? x : Math.max(clip.x, Math.min(x, clip.x + clip.width - width))),
    y: px(vertical ? Math.max(clip.y, Math.min(y, clip.y + clip.height - height)) : y),
    width: px(width),
    height: px(height),
  };
}

// ---------------------------------------------------------------------------
// Command emission. Each command is built from FRESH plain values (no handle
// into the FragmentTree / ComputedStyle is stored in the command — Req 3.5).
// ---------------------------------------------------------------------------

/**
 * Emit a background `rect` for a fragment whose computed `background-color` is
 * not transparent (alpha > 0), filling its `borderBox`. A transparent (or
 * unreadable) background emits nothing.
 */

function maskBlocksBackground(style: ComputedStyle): boolean {
  const mask = stringField(style["mask"], "none");
  const maskImage = stringField(style["maskImage"], "none");
  const webkit = stringField(style["webkitMaskImage"], stringField(style["WebkitMaskImage"], "none"));
  const raw = `${mask} ${maskImage} ${webkit}`.toLowerCase();
  if (raw.includes("linear-gradient") && raw.includes("transparent")) return true;
  if (raw.includes("mask-image") && raw.includes("transparent")) return true;
  return false;
}

/**
 * The element whose background becomes the canvas background (CSS
 * Backgrounds §2.11). The root always supplies its positioning area.
 */
export function canvasBackground(
  styleOf: (node: NodeId) => ComputedStyle,
  dom?: DomTree,
  canvas?: { readonly root: NodeId; readonly body?: NodeId },
): { readonly root: NodeId; readonly node: NodeId; readonly style: ComputedStyle } | null {
  const root = canvas?.root ?? dom?.nodes.get(dom.root)?.children.find((id) => dom.nodes.get(id)?.kind === "element");
  if (root === undefined) return null;
  const rootStyle = styleOf(root);
  if (rootStyle.display === "none") return null;
  if (hasBackground(rootStyle)) return { root, node: root, style: rootStyle };
  const element = dom?.nodes.get(root);
  const body = canvas?.body ?? (element?.tag === "html"
    ? element.children.find((id) => dom?.nodes.get(id)?.tag === "body")
    : undefined);
  if (body === undefined || blocksBackgroundPropagation(rootStyle)) return null;
  const bodyStyle = styleOf(body);
  if (bodyStyle.display !== "none" && !blocksBackgroundPropagation(bodyStyle) && hasBackground(bodyStyle)) {
    return { root, node: body, style: bodyStyle };
  }
  return null;
}

function hasBackground(style: ComputedStyle): boolean {
  return (readColor(style["backgroundColor"])?.a ?? 0) > 0 ||
    stringField(style["backgroundImage"], "none") !== "none";
}

function blocksBackgroundPropagation(style: ComputedStyle): boolean {
  const containment = stringField(style["contain"], "none").trim().toLowerCase();
  return containment !== "" && containment !== "none";
}

function emitBackground(
  fragment: Fragment,
  style: ComputedStyle,
  out: PaintCmd[],
  imageBySrc?: (src: string) => DecodedImage | undefined,
  viewport?: Rect,
  devicePixelRatio = 1,
): void {
  const radius = readBorderRadius(
    style,
    Number(fragment.box.borderBox.width),
    Number(fragment.box.borderBox.height),
  );
  const fill = readColor(style["backgroundColor"]);
  if (fill !== null && fill.a > 0) {
    const rect = copyRect(fragment.box.borderBox);
    const mask = parseLinearGradient(stringField(style["maskImage"], "none")) ??
      parseLinearGradient(stringField(style["mask"], "none"));
    if (mask !== null) {
      out.push({
        op: "linear-gradient",
        rect,
        angle: linearGradientAngle(mask.direction, Number(rect.width), Number(rect.height)),
        stops: mask.stops.map(({ offset, color }) => ({ offset, color: { ...fill, a: fill.a * color.a } })),
      });
    } else if (!maskBlocksBackground(style)) {
      const cmd: PaintCmd = { op: "rect", rect: radius > 0 ? rect : pixelSnappedRect(rect), fill };
      if (radius > 0) (cmd as { radius?: Px }).radius = radius as Px;
      out.push(cmd);
    }
  }
  // 2. background-image layers. `url()` needs a resolver. `linear-gradient`
  // and `radial-gradient` paint without one. Other non-url layers are not painted.
  emitBackgroundLayers(fragment, style, radius, out, imageBySrc, viewport, devicePixelRatio);
}

function emitListMarker(
  fragment: Fragment,
  style: ComputedStyle,
  marker: ListMarker | undefined,
  out: PaintCmd[],
): void {
  if (stringField(style["display"], "") !== "list-item" || style["listStylePosition"] === "inside") return;
  const type = stringField(style["listStyleType"], "disc").trim().toLowerCase();
  const markerStyle = (style["markerStyle"] as ComputedStyle | undefined) ?? style;
  const fill = markerStyle.color;
  if (fill.a <= 0) return;
  if (marker !== undefined) {
    const origin = fragment.box.contentBox;
    const contentBox = { ...origin, x: px(origin.x + marker.offset.x), y: px(origin.y + marker.offset.y) };
    emitText({ ...fragment, text: marker.run, box: { ...fragment.box, contentBox } }, markerStyle, out);
    return;
  }
  if (type === "none") return;
  const size = Number(markerStyle.fontSize);
  if (!(size > 0)) return;
  const content = fragment.box.contentBox;
  const cx = Number(content.x);
  const cy = Number(content.y);
  const lh = lineHeightInPixels(style["lineHeight"], style.fontSize) ?? style.fontSize * 1.2;
  const midY = cy + lh / 2;
  const d = Math.max(2, size * 0.35);
  const x = style["direction"] === "rtl" ? cx + content.width + 8 : cx - 8 - d;
  const y = midY - d / 2;
  if (type === "square") {
    out.push({ op: "rect", rect: { x: px(x), y: px(y), width: px(d), height: px(d) }, fill });
    return;
  }
  if (type === "circle") {
    const edge: BorderSide = { width: px(Math.max(1, d * 0.22)), style: "solid", color: fill };
    out.push({
      op: "border",
      rect: { x: px(x), y: px(y), width: px(d), height: px(d) },
      edges: { top: edge, right: edge, bottom: edge, left: edge },
      radius: px(d / 2),
    });
    return;
  }
  out.push({ op: "rect", rect: { x: px(x), y: px(y), width: px(d), height: px(d) }, fill, radius: px(d / 2) });
}

// ---------------------------------------------------------------------------
// Background layer engine (RFC 0008). Each comma-separated `background-image`
// layer resolves size/position/repeat/origin/clip/attachment independently and
// emits `image` (single placement) or `tile` (repeating) commands. Layers paint
// back-to-front — the FIRST listed layer is topmost, so it is emitted LAST.
// ---------------------------------------------------------------------------

/** `<position>` per-axis term: `frac` of (area − tile) plus an absolute `px` offset. */
interface PosTerm { readonly frac: number; readonly px: number }

/** One parsed `<repeat-style>` axis. */
type RepeatMode = "repeat" | "space" | "round" | "none";

/** Split a comma-separated value honoring parens (url()/rgb()/functions). */
function splitLayers(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '"' || ch === "'") {
      const string = readCssString(value, i);
      if (string !== null) i = string.end - 1;
    } else if (ch === "\\") i += 1;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      out.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(value.slice(start).trim());
  return out.filter((s) => s.length > 0);
}

/** CSS list-matching: a list shorter than `background-image` repeats from the top. */
function listAt<T>(list: readonly T[], i: number): T {
  return list[i % list.length]!;
}

type BoxName = "border" | "padding" | "content";

function boxRect(fragment: Fragment, name: BoxName): Rect {
  if (name === "border") return copyRect(fragment.box.borderBox);
  if (name === "content") return copyRect(fragment.box.contentBox);
  return copyRect(fragment.box.paddingBox);
}

function boxName(value: string | undefined, fallback: BoxName): BoxName {
  const v = (value ?? "").trim();
  if (v === "border-box") return "border";
  if (v === "content-box") return "content";
  if (v === "padding-box") return "padding";
  return fallback;
}

/**
 * Parse `background-position` — 1–4 value syntax. Resolves to per-axis
 * `{frac, px}`: `pos = frac·(area − tile) + px`. Edge keywords contribute the
 * edge fraction (left/top = 0, right/bottom = 1, center = 0.5); `<percentage>`
 * is a fraction of (area − tile); `<length>` an absolute px offset. In
 * edge+offset form (`right 10px bottom`) the offset pulls BACK from the edge.
 */
function parseBgPosition(value: string): { x: PosTerm; y: PosTerm } | null {
  const tokens = value.trim().toLowerCase().split(/\s+/).filter((t) => t !== "");
  if (tokens.length === 0 || tokens.length > 4) return null;
  const isH = (t: string): boolean => t === "left" || t === "right";
  const isV = (t: string): boolean => t === "top" || t === "bottom";
  const isKw = (t: string): boolean => isH(t) || isV(t) || t === "center";
  /** `<length>`/`<percentage>`/`center` → term. */
  const lenPct = (t: string): PosTerm | null => {
    if (t === "center") return { frac: 0.5, px: 0 };
    if (t.endsWith("%")) {
      const n = Number.parseFloat(t.slice(0, -1));
      return Number.isFinite(n) ? { frac: n / 100, px: 0 } : null;
    }
    const m = /^(-?[\d.]+)(px)?$/.exec(t); // bare numbers allowed (0)
    return m !== null ? { frac: 0, px: Number.parseFloat(m[1]!) } : null;
  };
  /** Edge keyword + optional offset → term (offset pulls back on right/bottom). */
  const edgeTerm = (edge: string, off: string | undefined): PosTerm | null => {
    const base = edge === "right" || edge === "bottom" ? 1 : edge === "center" ? 0.5 : 0;
    if (off === undefined) return { frac: base, px: 0 };
    const t = lenPct(off);
    if (t === null) return null;
    const sign = base === 1 ? -1 : 1;
    return { frac: base + sign * t.frac, px: sign * t.px };
  };
  /** One axis' term from a bare token (keyword or lenpct). */
  const axisTerm = (t: string): PosTerm | null =>
    isKw(t) ? edgeTerm(t, undefined) : lenPct(t);

  if (tokens.length === 1) {
    const t = tokens[0]!;
    // A vertical keyword alone centres the x axis; everything else fills x.
    if (isV(t)) return { x: { frac: 0.5, px: 0 }, y: edgeTerm(t, undefined)! };
    const x = axisTerm(t);
    return x === null ? null : { x, y: { frac: 0.5, px: 0 } };
  }
  if (tokens.length === 2) {
    // Swapped keyword order ("top left") is legal: vertical token first.
    const [xt, yt] = isV(tokens[0]!) && (isH(tokens[1]!) || tokens[1] === "center") || tokens[0] === "center" && isH(tokens[1]!)
      ? [tokens[1]!, tokens[0]!]
      : [tokens[0]!, tokens[1]!];
    const x = axisTerm(xt);
    const y = axisTerm(yt);
    return x === null || y === null ? null : { x, y };
  }
  // 3–4 tokens: `edge [offset]` pairs, either axis first.
  const pair = (i: number): { axis: "x" | "y"; term: PosTerm; next: number } | null => {
    const edge = tokens[i];
    if (edge === undefined || !isKw(edge)) return null;
    const axis: "x" | "y" = isV(edge) ? "y" : "x";
    const off = tokens[i + 1] !== undefined && !isKw(tokens[i + 1]!) ? tokens[i + 1] : undefined;
    const term = edgeTerm(edge, off);
    return term === null ? null : { axis, term, next: i + (off === undefined ? 1 : 2) };
  };
  const first = pair(0);
  if (first === null) return null;
  const second = pair(first.next);
  if (second === null || second.axis === first.axis || second.next !== tokens.length) return null;
  return first.axis === "x"
    ? { x: first.term, y: second.term }
    : { x: second.term, y: first.term };
}

/** `background-repeat` per layer → [xMode, yMode]. */
function parseBgRepeat(value: string): [RepeatMode, RepeatMode] {
  const tokens = value.trim().toLowerCase().split(/\s+/).filter((t) => t !== "");
  const one = (t: string): RepeatMode =>
    t === "space" ? "space" : t === "round" ? "round" : t === "no-repeat" ? "none" : "repeat";
  if (tokens.length === 0) return ["repeat", "repeat"];
  if (tokens[0] === "repeat-x") return ["repeat", "none"];
  if (tokens[0] === "repeat-y") return ["none", "repeat"];
  if (tokens.length === 1) return [one(tokens[0]!), one(tokens[0]!)];
  return [one(tokens[0]!), one(tokens[1]!)];
}

/**
 * `background-size` per layer → concrete tile dims. `cover`/`contain` SCALE
 * (never crop); `auto` on an axis preserves the intrinsic ratio against the
 * resolved axis (both auto ⇒ intrinsic dims). Percentages resolve against the
 * positioning area.
 */
function bgTileSize(
  size: string,
  areaW: number,
  areaH: number,
  iw?: number,
  ih?: number,
  intrinsicRatio?: number,
): { w: number; h: number } {
  const ratio = intrinsicRatio ?? (iw !== undefined && ih !== undefined && iw > 0 && ih > 0 ? iw / ih : undefined);
  const tokens = size.trim().toLowerCase().split(/\s+/);
  const head = tokens[0] ?? "auto";
  if (head === "cover" || head === "contain") {
    if (ratio === undefined) return { w: areaW, h: areaH };
    const w = head === "cover" ? Math.max(areaW, areaH * ratio) : Math.min(areaW, areaH * ratio);
    return { w, h: w / ratio };
  }
  const axis = (t: string | undefined, area: number): number | null => {
    if (t === undefined || t === "auto") return null;
    if (t === "0") return 0;
    if (t.endsWith("%")) {
      const n = Number.parseFloat(t);
      return Number.isFinite(n) ? (n / 100) * area : null;
    }
    const m = /^([\d.]+)px$/.exec(t);
    return m !== null ? Number.parseFloat(m[1]!) : null;
  };
  const x = axis(tokens[0], areaW);
  const y = axis(tokens[1], areaH);
  if (x === null && y === null && ratio !== undefined && iw === undefined && ih === undefined) {
    const w = Math.min(areaW, areaH * ratio);
    return { w, h: w / ratio };
  }
  const width = x ?? (y !== null && ratio !== undefined ? y * ratio : iw ?? areaW);
  const height = y ?? (x !== null && ratio !== undefined ? x / ratio : ih ?? areaH);
  return { w: Math.max(0, width), h: Math.max(0, height) };
}

/**
 * Emit every `background-image` layer. Layer i reads `list[i % len]` for the
 * parallel background-* lists (the CSS repetition rule).
 */
function emitBackgroundLayers(
  fragment: Fragment,
  style: ComputedStyle,
  radius: number,
  out: PaintCmd[],
  imageBySrc?: (src: string) => DecodedImage | undefined,
  viewport?: Rect,
  devicePixelRatio = 1,
  canvasArea?: Rect,
): void {
  const imageLayers = splitLayers(stringField(style["backgroundImage"], "none"));
  const sizes = splitLayers(stringField(style["backgroundSize"], "auto"));
  const positions = splitLayers(stringField(style["backgroundPosition"], "0% 0%"));
  const repeats = splitLayers(stringField(style["backgroundRepeat"], "repeat"));
  const origins = splitLayers(stringField(style["backgroundOrigin"], "padding-box"));
  const clips = splitLayers(stringField(style["backgroundClip"], "border-box"));
  const attachments = splitLayers(stringField(style["backgroundAttachment"], "scroll"));
  const blends = splitLayers(stringField(style["backgroundBlendMode"], "normal"));

  // Emit REVERSED so the first-listed (topmost) layer lands last.
  for (let i = imageLayers.length - 1; i >= 0; i -= 1) {
    const blend = listAt(blends, i).trim().toLowerCase();
    const isolate = blend !== "" && blend !== "normal";
    if (isolate) {
      commandsPushBlend(out, blend);
    }
    const attachment = listAt(attachments, i).trim().toLowerCase();
    const originBox = attachment === "fixed" && viewport !== undefined
      ? viewport
      : boxRect(fragment, boxName(listAt(origins, i), "padding"));
    const clipBox = canvasArea ?? boxRect(fragment, boxName(listAt(clips, i), "border"));
    const size = listAt(sizes, i);
    const position = listAt(positions, i);
    const repeat = listAt(repeats, i);
    const value = imageLayers[i]!.trim();
    if (/^(?:linear|radial|conic)-gradient\(/i.test(value)) {
      const dimensions = bgTileSize(size, originBox.width, originBox.height);
      const placement = placeBackgroundTile(originBox, clipBox, dimensions, position, repeat, radius);
      const rect = { ...placement.origin, ...placement.tile };
      const gradient = backgroundGradient(value, rect);
      if (gradient !== null && rect.width > 0 && rect.height > 0) {
        const { area, step, repeatX, repeatY, radius: clippingRadius } = placement;
        const sameArea = clippingRadius === undefined && rect.x === area.x && rect.y === area.y &&
          rect.width === area.width && rect.height === area.height;
        out.push(sameArea ? gradient : {
          ...gradient,
          pattern: { area, step, repeatX, repeatY, ...(clippingRadius === undefined ? {} : { radius: clippingRadius }) },
        });
      }
      if (isolate) out.push({ op: "pop-layer" });
      continue;
    }
    const source = urlImageSource(imageLayers[i]!, devicePixelRatio);
    const src = source?.url ?? null;
    if (src === null || imageBySrc === undefined) {
      if (isolate) out.push({ op: "pop-layer" });
      continue;
    }
    const decoded = imageBySrc(src);
    if (decoded === undefined) {
      if (isolate) out.push({ op: "pop-layer" });
      continue;
    }

    const tile = placeImageTile(decoded, source?.density ?? 1, originBox, clipBox,
      size, position, repeat, imageSampling(style), radius);
    if (tile.src.width === 1 && tile.src.height === 1 && tile.repeatX && tile.repeatY &&
        tile.step.x === tile.tile.width && tile.step.y === tile.tile.height &&
        tile.step.x >= 1 && tile.step.y >= 1) {
      const [r = 0, g = 0, b = 0, a = 0] = tile.src.pixels;
      if (a > 0) out.push({
        op: "rect", rect: clipBox, fill: { r, g, b, a: a / 255 },
        ...(tile.radius === undefined ? {} : { radius: tile.radius }),
      });
    } else if (!tile.repeatX && !tile.repeatY) {
      out.push({
        op: "image",
        rect: { ...tile.origin, ...tile.tile },
        src: tile.src,
        sampling: imageSampling(style),
        ...(tile.radius === undefined ? {} : { radius: tile.radius }),
      });
    } else {
      out.push(tile);
    }
    if (isolate) out.push({ op: "pop-layer" });
  }
}

function backgroundGradient(value: string, rect: Rect): import("@browser-engine/ir").GradientCommand | null {
  const linear = parseLinearGradient(value);
  if (linear !== null) {
    return { op: "linear-gradient", rect, angle: linearGradientAngle(linear.direction, rect.width, rect.height), stops: linear.stops };
  }
  const radial = parseRadialGradient(value);
  if (radial !== null) {
    const ending = radial.ending === undefined
      ? {}
      : resolveRadialEnding(radial.ending, rect.x, rect.y, rect.width, rect.height);
    return { op: "radial-gradient", rect, stops: radial.stops, ...ending };
  }
  const conic = parseConicGradient(value);
  if (conic === null) return null;
  return {
    op: "conic-gradient", rect, from: conic.from, stops: conic.stops,
    cx: rect.x + resolveRadialLen(conic.at.x, rect.width),
    cy: rect.y + resolveRadialLen(conic.at.y, rect.height),
  };
}

function placeImageTile(
  decoded: DecodedImage, density: number, originBox: Rect, clipBox: Rect,
  size: string, position: string, repeat: string, sampling: ImageSampling, radius = 0,
): ImageTileCommand {
  const intrinsic = decoded.intrinsicSize ?? decoded;
  const dimensions = bgTileSize(size, originBox.width, originBox.height,
    decoded.intrinsicSize?.relativeWidth === true ? undefined : intrinsic.width / density,
    decoded.intrinsicSize?.relativeHeight === true ? undefined : intrinsic.height / density,
    decoded.intrinsicSize?.aspectRatio);
  return { op: "tile", src: rasterImageViewport(decoded, dimensions.w, dimensions.h), sampling,
    ...placeBackgroundTile(originBox, clipBox, dimensions, position, repeat, radius) };
}

function placeBackgroundTile(
  originBox: Rect, clipBox: Rect, dimensions: { w: number; h: number },
  position: string, repeat: string, radius: number,
): Omit<ImageTileCommand, "op" | "src" | "sampling"> {
  const areaW = Number(originBox.width);
  const areaH = Number(originBox.height);
  const { w: tileW0, h: tileH0 } = dimensions;
  const pos = parseBgPosition(position) ?? { x: { frac: 0, px: 0 }, y: { frac: 0, px: 0 } };
  const [rx, ry] = parseBgRepeat(repeat);

  let tileW = tileW0;
  let tileH = tileH0;
  let stepX = tileW0;
  let stepY = tileH0;
  let ox = Number(originBox.x) + pos.x.frac * (areaW - tileW0) + pos.x.px;
  let oy = Number(originBox.y) + pos.y.frac * (areaH - tileH0) + pos.y.px;
  let repeatX = rx !== "none";
  let repeatY = ry !== "none";
  if (rx === "space" && tileW > 0) {
    const n = Math.floor(areaW / tileW);
    if (n >= 2) {
      stepX = tileW + (areaW - n * tileW) / (n - 1);
      ox = Number(originBox.x);
    } else {
      repeatX = false;
    }
  } else if (rx === "round" && tileW > 0) {
    const n = Math.max(1, Math.round(areaW / tileW));
    tileW = areaW / n;
    stepX = tileW;
  }
  if (ry === "space" && tileH > 0) {
    const n = Math.floor(areaH / tileH);
    if (n >= 2) {
      stepY = tileH + (areaH - n * tileH) / (n - 1);
      oy = Number(originBox.y);
    } else {
      repeatY = false;
    }
  } else if (ry === "round" && tileH > 0) {
    const n = Math.max(1, Math.round(areaH / tileH));
    tileH = areaH / n;
    stepY = tileH;
  }

  return {
    area: clipBox,
    tile: { width: tileW as Px, height: tileH as Px },
    origin: { x: ox as Px, y: oy as Px },
    step: { x: stepX as Px, y: stepY as Px },
    repeatX,
    repeatY,
    ...(radius <= 0 ? {} : { radius: px(radius) }),
  };
}

function commandsPushBlend(out: PaintCmd[], blend: string): void {
  out.push({ op: "push-layer", opacity: 1, transform: IDENTITY_MATRIX, blend });
}

/**
 * Paint `border-image` as nine slices of the source. Returns true when the
 * image replaced the ordinary border stroke. Slice numbers are source pixels
 * (or percentages of the image). The destination thickness is the border width.
 */
function emitBorderImage(
  fragment: Fragment,
  style: ComputedStyle,
  out: PaintCmd[],
  imageBySrc?: (src: string) => DecodedImage | undefined,
): boolean {
  const raw = stringField(style["borderImage"], "none");
  if (imageBySrc === undefined) return false;
  const url = borderImageSource(style);
  if (url === null) return false;
  const image = imageBySrc(url);
  if (image === undefined) return false;
  const baseWidths = {
    top: borderSideWidth(style, "borderTopWidth"),
    right: borderSideWidth(style, "borderRightWidth"),
    bottom: borderSideWidth(style, "borderBottomWidth"),
    left: borderSideWidth(style, "borderLeftWidth"),
  };
  const [sliceText = "", widthText = "", outsetText = ""] =
    raw.replace(/url\((?:[^)'"]|"[^"]*"|'[^']*')*\)/gi, " ").split("/");
  const sliceValues = borderImageValues(sliceText, "100%");
  const intrinsic = image.intrinsicSize ?? image;
  const intrinsicSlice = {
    top: borderSliceLength(sliceValues.top, intrinsic.height),
    right: borderSliceLength(sliceValues.right, intrinsic.width),
    bottom: borderSliceLength(sliceValues.bottom, intrinsic.height),
    left: borderSliceLength(sliceValues.left, intrinsic.width),
  };
  const slice = {
    top: intrinsicSlice.top * image.height / intrinsic.height,
    right: intrinsicSlice.right * image.width / intrinsic.width,
    bottom: intrinsicSlice.bottom * image.height / intrinsic.height,
    left: intrinsicSlice.left * image.width / intrinsic.width,
  };
  const box = fragment.box.borderBox;
  const fontSize = Number(style.fontSize);
  const outsetValues = borderImageValues(outsetText, "0");
  const topOutset = borderImageLength(outsetValues.top, baseWidths.top, 0, 0, fontSize);
  const rightOutset = borderImageLength(outsetValues.right, baseWidths.right, 0, 0, fontSize);
  const bottomOutset = borderImageLength(outsetValues.bottom, baseWidths.bottom, 0, 0, fontSize);
  const leftOutset = borderImageLength(outsetValues.left, baseWidths.left, 0, 0, fontSize);
  const x = Number(box.x) - leftOutset;
  const y = Number(box.y) - topOutset;
  const w = Number(box.width) + leftOutset + rightOutset;
  const h = Number(box.height) + topOutset + bottomOutset;
  const widthValues = borderImageValues(widthText, "1");
  const top = borderImageLength(widthValues.top, baseWidths.top, h, intrinsicSlice.top, fontSize);
  const right = borderImageLength(widthValues.right, baseWidths.right, w, intrinsicSlice.right, fontSize);
  const bottom = borderImageLength(widthValues.bottom, baseWidths.bottom, h, intrinsicSlice.bottom, fontSize);
  const left = borderImageLength(widthValues.left, baseWidths.left, w, intrinsicSlice.left, fontSize);
  const factor = Math.min(1, left + right > 0 ? w / (left + right) : 1, top + bottom > 0 ? h / (top + bottom) : 1);
  const widths = { top: top * factor, right: right * factor, bottom: bottom * factor, left: left * factor };
  const fill = /\bfill\b/i.test(sliceText);
  const pieces: { dx: number; dy: number; dw: number; dh: number; sx: number; sy: number; sw: number; sh: number }[] = [
    { dx: x, dy: y, dw: widths.left, dh: widths.top, sx: 0, sy: 0, sw: slice.left, sh: slice.top },
    { dx: x + w - widths.right, dy: y, dw: widths.right, dh: widths.top, sx: image.width - slice.right, sy: 0, sw: slice.right, sh: slice.top },
    { dx: x, dy: y + h - widths.bottom, dw: widths.left, dh: widths.bottom, sx: 0, sy: image.height - slice.bottom, sw: slice.left, sh: slice.bottom },
    { dx: x + w - widths.right, dy: y + h - widths.bottom, dw: widths.right, dh: widths.bottom, sx: image.width - slice.right, sy: image.height - slice.bottom, sw: slice.right, sh: slice.bottom },
    { dx: x + widths.left, dy: y, dw: w - widths.left - widths.right, dh: widths.top, sx: slice.left, sy: 0, sw: image.width - slice.left - slice.right, sh: slice.top },
    { dx: x + widths.left, dy: y + h - widths.bottom, dw: w - widths.left - widths.right, dh: widths.bottom, sx: slice.left, sy: image.height - slice.bottom, sw: image.width - slice.left - slice.right, sh: slice.bottom },
    { dx: x, dy: y + widths.top, dw: widths.left, dh: h - widths.top - widths.bottom, sx: 0, sy: slice.top, sw: slice.left, sh: image.height - slice.top - slice.bottom },
    { dx: x + w - widths.right, dy: y + widths.top, dw: widths.right, dh: h - widths.top - widths.bottom, sx: image.width - slice.right, sy: slice.top, sw: slice.right, sh: image.height - slice.top - slice.bottom },
  ];
  if (fill) {
    pieces.push({
      dx: x + widths.left,
      dy: y + widths.top,
      dw: w - widths.left - widths.right,
      dh: h - widths.top - widths.bottom,
      sx: slice.left,
      sy: slice.top,
      sw: image.width - slice.left - slice.right,
      sh: image.height - slice.top - slice.bottom,
    });
  }
  for (const piece of pieces) {
    if (piece.dw <= 0 || piece.dh <= 0 || piece.sw <= 0 || piece.sh <= 0) continue;
    out.push({
      op: "image",
      rect: pixelSnappedRect({ x: px(piece.dx), y: px(piece.dy), width: px(piece.dw), height: px(piece.dh) }),
      src: image,
      sampling: imageSampling(style),
      srcRect: { x: piece.sx as Px, y: piece.sy as Px, width: piece.sw as Px, height: piece.sh as Px },
    });
  }
  return true;
}

function borderSideWidth(style: ComputedStyle, field: string): number {
  const value = style[field];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function borderImageValues(value: string, fallback: string): Edges<string> {
  const terms = value.toLowerCase().split(/\s+/).filter((term) => /^(?:auto|(?:\d+\.?\d*|\.\d+)(?:px|em|%)?)$/.test(term));
  const [top = fallback, right = top, bottom = top, left = right] = terms;
  return { top, right, bottom, left };
}

function borderSliceLength(value: string, axis: number): number {
  const length = value.endsWith("%") ? Number(value.slice(0, -1)) * axis / 100 : Number(value);
  return Number.isFinite(length) ? Math.min(axis, length) : axis;
}

function borderImageLength(value: string, border: number, axis: number, auto: number, fontSize: number): number {
  if (value === "auto") return auto;
  const amount = Number.parseFloat(value);
  if (!Number.isFinite(amount)) return 0;
  if (value.endsWith("px")) return amount;
  if (value.endsWith("em")) return amount * fontSize;
  if (value.endsWith("%")) return amount * axis / 100;
  return amount * border;
}

/**
 * Extract the first `url("…" | '…' | …)` source from a `background-image`
 * value. Returns the unquoted URL text, or `null` when there is no url() (e.g.
 * `none`, a gradient, or empty).
 */
const GRADIENT_COLORS: Readonly<Record<string, Color>> = {
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  red: { r: 255, g: 0, b: 0, a: 1 },
  green: { r: 0, g: 128, b: 0, a: 1 },
  blue: { r: 0, g: 0, b: 255, a: 1 },
  transparent: { r: 0, g: 0, b: 0, a: 0 },
};

type LinearDirection =
  | { kind: "angle"; deg: number }
  | { kind: "corner"; vertical: "top" | "bottom"; horizontal: "left" | "right" };

/** `linear-gradient` with an optional `to <side>` / `<deg>` and two or more stops. */
function parseLinearGradient(
  value: string,
): { direction: LinearDirection; stops: { color: Color; offset: number }[] } | null {
  const wrapped = /^linear-gradient\((.*)\)$/i.exec(value.trim());
  if (wrapped === null) return null;
  const args = splitLayers(wrapped[1] ?? "");
  if (args.length < 2) return null;
  let start = 0;
  let direction: LinearDirection = { kind: "angle", deg: 180 };
  const head = args[0]!.trim().toLowerCase();
  if (head.endsWith("deg") || head.startsWith("to ")) {
    const parsed = gradientDirection(head);
    if (parsed === null) return null;
    direction = parsed;
    start = 1;
  }
  const stops = parseGradientStops(args, start);
  if (stops === null) return null;
  return { direction, stops };
}

type RadialLen = { pct: number } | { px: number };
type RadialSizeKeyword = "closest-side" | "farthest-side" | "closest-corner" | "farthest-corner";
interface RadialEnding {
  readonly shape: "circle" | "ellipse";
  readonly size: RadialSizeKeyword | { rx: RadialLen; ry: RadialLen };
  readonly at: { x: RadialLen; y: RadialLen };
}

/** `radial-gradient`. No shape prefix keeps the centered farthest-corner ellipse. */
function parseRadialGradient(
  value: string,
): { stops: { color: Color; offset: number }[]; ending?: RadialEnding } | null {
  const wrapped = /^radial-gradient\((.*)\)$/i.exec(value.trim());
  if (wrapped === null) return null;
  const args = splitLayers(wrapped[1] ?? "");
  if (args.length < 2) return null;
  let start = 0;
  let ending: RadialEnding | undefined;
  const head = args[0]!.trim().toLowerCase();
  if (looksLikeRadialShape(head)) {
    const parsed = parseRadialEnding(head);
    if (parsed === null) return null;
    ending = parsed;
    start = 1;
  }
  const stops = parseGradientStops(args, start);
  if (stops === null) return null;
  return ending === undefined ? { stops } : { stops, ending };
}

/** `conic-gradient([from <angle>] [at <position>,] <stops>)`. `0deg` is up. */
function parseConicGradient(
  value: string,
): { from: number; at: { x: RadialLen; y: RadialLen }; stops: { color: Color; offset: number }[] } | null {
  const wrapped = /^conic-gradient\((.*)\)$/i.exec(value.trim());
  if (wrapped === null) return null;
  const args = splitLayers(wrapped[1] ?? "");
  if (args.length < 2) return null;
  let start = 0;
  let from = 0;
  let at: { x: RadialLen; y: RadialLen } = { x: { pct: 50 }, y: { pct: 50 } };
  const head = args[0]!.trim().toLowerCase();
  if (head.startsWith("from ") || head.startsWith("at ") || head.includes(" at ")) {
    const prelude = parseConicPrelude(head);
    if (prelude === null) return null;
    from = prelude.from;
    at = prelude.at;
    start = 1;
  }
  const stops = parseGradientStops(args, start, conicOffset);
  if (stops === null) return null;
  return { from, at, stops };
}

function parseConicPrelude(head: string): { from: number; at: { x: RadialLen; y: RadialLen } } | null {
  let rest = head;
  let from = 0;
  const fromMatch = /^from\s+(\S+)/.exec(rest);
  if (fromMatch !== null) {
    const angle = cssAngleDegrees(fromMatch[1]!);
    if (angle === null) return null;
    from = angle;
    rest = rest.slice(fromMatch[0].length).trim();
  }
  if (rest.length === 0) return { from, at: { x: { pct: 50 }, y: { pct: 50 } } };
  if (!rest.startsWith("at ")) return null;
  const at = parseRadialPosition(rest.slice(3).trim());
  if (at === null) return null;
  return { from, at };
}

function cssAngleDegrees(token: string): number | null {
  const match = /^([-+]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?)(deg|turn|rad|grad)?$/i.exec(token);
  if (match === null) return null;
  const n = Number(match[1]);
  if (!Number.isFinite(n) || (match[2] === undefined && n !== 0)) return null;
  if (match[2]?.toLowerCase() === "grad") return n * 0.9;
  if (match[2]?.toLowerCase() === "turn") return n * 360;
  if (match[2]?.toLowerCase() === "rad") return n * (180 / Math.PI);
  return n;
}

function conicOffset(token: string): number | null {
  if (token.endsWith("%")) return percentageOffset(token);
  const angle = cssAngleDegrees(token);
  return angle === null || !Number.isFinite(angle) ? null : angle / 360;
}

function looksLikeRadialShape(head: string): boolean {
  if (/^(circle|ellipse)\b/.test(head)) return true;
  if (/\bat\b/.test(head)) return true;
  if (/^(closest|farthest)-(side|corner)$/.test(head)) return true;
  return /^[\d.]+(?:%|px)(?:\s+[\d.]+(?:%|px))?$/.test(head);
}

function parseRadialLen(token: string): RadialLen | null {
  if (token.endsWith("%")) {
    const n = Number(token.slice(0, -1));
    return Number.isFinite(n) ? { pct: n } : null;
  }
  if (token.endsWith("px")) {
    const n = Number(token.slice(0, -2));
    return Number.isFinite(n) ? { px: n } : null;
  }
  return null;
}

function parseRadialPosition(text: string): { x: RadialLen; y: RadialLen } | null {
  const tokens = text.split(/\s+/).filter((token) => token.length > 0);
  const axis = (token: string): { x?: RadialLen; y?: RadialLen } | null => {
    if (token === "center") return {};
    if (token === "left") return { x: { pct: 0 } };
    if (token === "right") return { x: { pct: 100 } };
    if (token === "top") return { y: { pct: 0 } };
    if (token === "bottom") return { y: { pct: 100 } };
    return null;
  };
  if (tokens.length === 1) {
    const len = parseRadialLen(tokens[0]!);
    if (len !== null) return { x: len, y: { pct: 50 } };
    const side = axis(tokens[0]!);
    if (side === null) return null;
    return { x: side.x ?? { pct: 50 }, y: side.y ?? { pct: 50 } };
  }
  if (tokens.length !== 2) return null;
  const xLen = parseRadialLen(tokens[0]!);
  const yLen = parseRadialLen(tokens[1]!);
  if (xLen !== null && yLen !== null) return { x: xLen, y: yLen };
  const a = axis(tokens[0]!);
  const b = axis(tokens[1]!);
  if (a === null || b === null) return null;
  return { x: a.x ?? b.x ?? { pct: 50 }, y: a.y ?? b.y ?? { pct: 50 } };
}

function parseRadialEnding(head: string): RadialEnding | null {
  const parts = head.split(/\s+at\s+/);
  if (parts.length > 2) return null;
  const at = parts[1] === undefined ? { x: { pct: 50 }, y: { pct: 50 } } : parseRadialPosition(parts[1].trim());
  if (at === null) return null;
  const shapeTokens = (parts[0] ?? "").trim().split(/\s+/).filter((token) => token.length > 0);
  let shape: "circle" | "ellipse" = "ellipse";
  let index = 0;
  if (shapeTokens[0] === "circle" || shapeTokens[0] === "ellipse") {
    shape = shapeTokens[0];
    index = 1;
  }
  const rest = shapeTokens.slice(index);
  if (rest.length === 0) return { shape, size: "farthest-corner", at };
  const keyword = rest.join(" ");
  if (
    keyword === "closest-side" ||
    keyword === "farthest-side" ||
    keyword === "closest-corner" ||
    keyword === "farthest-corner"
  ) {
    return { shape, size: keyword, at };
  }
  const lens = rest.map(parseRadialLen);
  if (lens.some((len) => len === null) || lens.length > 2) return null;
  const first = lens[0];
  if (first === null || first === undefined) return null;
  if (lens.length === 1) return { shape: "circle", size: { rx: first, ry: first }, at };
  const second = lens[1];
  if (second === null || second === undefined) return null;
  return { shape: "ellipse", size: { rx: first, ry: second }, at };
}

function resolveRadialLen(len: RadialLen, axis: number): number {
  return "px" in len ? len.px : (len.pct / 100) * axis;
}

function resolveRadialEnding(
  ending: RadialEnding,
  originX: number,
  originY: number,
  width: number,
  height: number,
): { cx: number; cy: number; rx: number; ry: number } {
  const cx = originX + resolveRadialLen(ending.at.x, width);
  const cy = originY + resolveRadialLen(ending.at.y, height);
  const localX = cx - originX;
  const localY = cy - originY;
  const left = localX;
  const right = width - localX;
  const top = localY;
  const bottom = height - localY;
  const corners = [
    Math.hypot(left, top),
    Math.hypot(right, top),
    Math.hypot(left, bottom),
    Math.hypot(right, bottom),
  ];
  if (typeof ending.size !== "string") {
    if (ending.shape === "circle") {
      const basis = Math.hypot(width, height) / Math.SQRT2;
      const radius = "px" in ending.size.rx ? ending.size.rx.px : (ending.size.rx.pct / 100) * basis;
      return { cx, cy, rx: radius, ry: radius };
    }
    return {
      cx,
      cy,
      rx: resolveRadialLen(ending.size.rx, width),
      ry: resolveRadialLen(ending.size.ry, height),
    };
  }
  if (ending.shape === "circle") {
    const radius = ending.size === "closest-side"
      ? Math.min(left, right, top, bottom)
      : ending.size === "farthest-side"
        ? Math.max(left, right, top, bottom)
        : ending.size === "closest-corner"
          ? Math.min(...corners)
          : Math.max(...corners);
    return { cx, cy, rx: radius, ry: radius };
  }
  if (ending.size === "closest-side") {
    return { cx, cy, rx: Math.min(left, right), ry: Math.min(top, bottom) };
  }
  if (ending.size === "farthest-side") {
    return { cx, cy, rx: Math.max(left, right), ry: Math.max(top, bottom) };
  }
  const want = ending.size === "closest-corner" ? Math.min(...corners) : Math.max(...corners);
  let dx = left;
  let dy = top;
  for (const [x, y] of [[left, top], [right, top], [left, bottom], [right, bottom]] as const) {
    if (Math.abs(Math.hypot(x, y) - want) < 1e-6) {
      dx = x;
      dy = y;
      break;
    }
  }
  const ratio = height === 0 ? 0 : width / height;
  const rx = Math.sqrt(dx * dx + (dy * ratio) * (dy * ratio));
  const ry = ratio === 0 ? 0 : rx / ratio;
  return { cx, cy, rx, ry };
}

function gradientDirection(token: string): LinearDirection | null {
  if (token.endsWith("deg")) {
    const n = Number(token.slice(0, -3));
    return Number.isFinite(n) ? { kind: "angle", deg: n } : null;
  }
  const sides = token.slice(3).split(/\s+/).filter((s) => s.length > 0);
  if (sides.length === 1) {
    if (sides[0] === "top") return { kind: "angle", deg: 0 };
    if (sides[0] === "right") return { kind: "angle", deg: 90 };
    if (sides[0] === "bottom") return { kind: "angle", deg: 180 };
    if (sides[0] === "left") return { kind: "angle", deg: 270 };
    return null;
  }
  if (sides.length !== 2) return null;
  let vertical: "top" | "bottom" | undefined;
  let horizontal: "left" | "right" | undefined;
  for (const side of sides) {
    if (side === "top" || side === "bottom") {
      if (vertical !== undefined) return null;
      vertical = side;
    } else if (side === "left" || side === "right") {
      if (horizontal !== undefined) return null;
      horizontal = side;
    } else {
      return null;
    }
  }
  if (vertical === undefined || horizontal === undefined) return null;
  return { kind: "corner", vertical, horizontal };
}

/**
 * CSS corner keywords point at the opposite corner, so the angle depends on
 * the box. `0` is up and positive degrees go clockwise. A square
 * `to bottom right` is 135deg; a wider box tips toward the right.
 */
function linearGradientAngle(direction: LinearDirection, width: number, height: number): number {
  if (direction.kind === "angle") return direction.deg;
  const turn = Math.atan2(Math.max(height, 0), Math.max(width, 0)) * (180 / Math.PI);
  const { vertical, horizontal } = direction;
  if (vertical === "bottom" && horizontal === "right") return 90 + turn;
  if (vertical === "bottom" && horizontal === "left") return 270 - turn;
  if (vertical === "top" && horizontal === "right") return 90 - turn;
  return 270 + turn;
}

type GradientArg =
  | { kind: "stop"; color: Color; offset?: number }
  | { kind: "hint"; offset: number };

function percentageOffset(token: string): number | null {
  if (!/^[-+]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?%$/i.test(token)) return null;
  const n = Number(token.slice(0, -1));
  return Number.isFinite(n) ? n / 100 : null;
}

function parseGradientArg(text: string, parseOffset: (value: string) => number | null): GradientArg[] | null {
  const token = /^((?:rgba?\([^)]*\))|\S+)(?:\s+(.+))?$/i.exec(text.trim());
  if (token === null) return null;
  const color = parseGradientColor(token[1]!);
  const positions = token[2]?.split(/\s+/) ?? [];
  if (color === null && positions.length === 0) {
    const offset = parseOffset(token[1]!);
    return offset === null ? null : [{ kind: "hint", offset }];
  }
  if (color === null) return null;
  if (positions.length === 0) return [{ kind: "stop", color }];
  if (positions.length > 2) return null;
  const stops: GradientArg[] = [];
  for (const position of positions) {
    const offset = parseOffset(position);
    if (offset === null) return null;
    stops.push({ kind: "stop", color, offset });
  }
  return stops;
}

function parseGradientStops(
  args: readonly string[],
  start: number,
  parseOffset: (value: string) => number | null = percentageOffset,
): { color: Color; offset: number }[] | null {
  const raw: GradientArg[] = [];
  for (let i = start; i < args.length; i += 1) {
    const arg = parseGradientArg(args[i]!, parseOffset);
    if (arg === null) return null;
    raw.push(...arg);
  }
  const colors = raw.flatMap((arg) => {
    if (arg.kind !== "stop") return [];
    return arg.offset === undefined ? [{ color: arg.color }] : [{ color: arg.color, offset: arg.offset }];
  });
  if (colors.length < 2) return null;
  const placed = placeGradientStops(colors);
  const out: { color: Color; offset: number }[] = [];
  let index = 0;
  for (const arg of raw) {
    if (arg.kind === "stop") {
      out.push(placed[index]!);
      index += 1;
      continue;
    }
    const prev = out[out.length - 1];
    const next = placed[index];
    if (prev === undefined || next === undefined) continue;
    const offset = Math.min(next.offset, Math.max(prev.offset, arg.offset));
    out.push({ color: mixGradient(prev.color, next.color), offset });
  }
  return out;
}

function mixGradient(a: Color, b: Color): Color {
  return {
    r: Math.round((a.r + b.r) / 2),
    g: Math.round((a.g + b.g) / 2),
    b: Math.round((a.b + b.b) / 2),
    a: (a.a + b.a) / 2,
  };
}

function parseGradientColor(token: string): Color | null {
  const named = GRADIENT_COLORS[token.toLowerCase()];
  if (named !== undefined) return named;
  if (token.startsWith("#")) return parseHex(token);
  if (/^rgba?\(/i.test(token)) return parseRgbFunc(token);
  return null;
}

function placeGradientStops(
  stops: readonly { color: Color; offset?: number }[],
): { color: Color; offset: number }[] {
  const out = stops.map((stop) => ({ color: stop.color, offset: stop.offset }));
  const last = out.length - 1;
  if (out[0]!.offset === undefined) out[0]!.offset = 0;
  if (out[last]!.offset === undefined) out[last]!.offset = 1;
  let previous = -Infinity;
  for (const stop of out) {
    if (stop.offset === undefined) continue;
    previous = stop.offset = Math.max(previous, stop.offset);
  }
  let i = 1;
  while (i < last) {
    if (out[i]!.offset !== undefined) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < last && out[j]!.offset === undefined) j += 1;
    const left = out[i - 1]!.offset ?? 0;
    const right = out[j]!.offset ?? 1;
    const span = j - (i - 1);
    for (let k = i; k < j; k += 1) {
      out[k]!.offset = left + ((right - left) * (k - (i - 1))) / span;
    }
    i = j;
  }
  return out.map((stop) => ({ color: stop.color, offset: stop.offset ?? 0 }));
}

function firstUrl(value: string): string | null {
  return urlImageSource(value, 1)?.url ?? null;
}

export function borderImageSource(style: ComputedStyle): string | null {
  const value = style["borderImage"];
  return typeof value === "string" && value !== "none" ? firstUrl(value) : null;
}

export function maskImageSource(style: ComputedStyle, devicePixelRatio = 1): { url: string; density: number } | null {
  const value = style["maskImage"] ?? style["mask"];
  if (typeof value !== "string" || value === "none") return null;
  const layers = splitLayers(value);
  if (layers.length !== 1 || !/^\s*(?:url|(?:-webkit-)?image-set)\(/i.test(layers[0]!)) return null;
  const source = urlImageSource(layers[0]!, devicePixelRatio);
  return source === null || source.url.includes("#") && !source.url.startsWith("data:") ? null : source;
}

export function backgroundImageSources(value: string, devicePixelRatio: number): string[] {
  return splitLayers(value).flatMap((layer) => {
    const source = urlImageSource(layer, devicePixelRatio);
    return source === null ? [] : [source.url];
  });
}

export function cssImageSources(style: ComputedStyle, devicePixelRatio = 1): string[] {
  const background = stringField(style["backgroundImage"], "none");
  const sources = background === "none" ? [] : backgroundImageSources(background, devicePixelRatio);
  const border = borderImageSource(style);
  if (border !== null) sources.push(border);
  const mask = maskImageSource(style, devicePixelRatio);
  if (mask !== null) sources.push(mask.url);
  return sources;
}

const imageMimeTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/svg+xml"]);

function urlImageSource(value: string, devicePixelRatio: number): { url: string; density: number } | null {
  const wrapped = /^(?:-webkit-)?image-set\(([\s\S]*)\)$/i.exec(value.trim());
  if (wrapped === null) {
    const url = firstCssUrl(value);
    return url === null || url === "" ? null : { url, density: 1 };
  }
  const options: { url: string; density: number }[] = [];
  const seen = new Set<number>();
  for (const arg of splitLayers(wrapped[1] ?? "")) {
    const source = readCssString(arg, 0) ?? readCssUrl(arg, 0);
    if (source === null || source.text === "") continue;
    const url = source.text;
    const optionsText = arg.slice(source.end);
    const type = /\btype\(\s*(["'])([^"']+)\1\s*\)/i.exec(optionsText);
    if (type !== null && !imageMimeTypes.has(type[2]!.toLowerCase())) continue;
    const resolution = (type === null ? optionsText : optionsText.replace(type[0], "")).trim();
    const densityMatch = /^(\+?(?:\d*\.\d+|\d+))(x|dppx|dpi|dpcm)$/i.exec(resolution);
    if (resolution !== "" && densityMatch === null) continue;
    const unit = densityMatch?.[2]?.toLowerCase();
    const density = densityMatch === null ? 1 : Number(densityMatch[1]) *
      (unit === "dpi" ? 1 / 96 : unit === "dpcm" ? 2.54 / 96 : 1);
    if (!Number.isFinite(density) || density <= 0 || seen.has(density)) continue;
    seen.add(density);
    options.push({ url, density });
  }
  if (options.length === 0) return null;
  options.sort((a, b) => a.density - b.density);
  return options.find((option) => option.density >= devicePixelRatio) ?? options[options.length - 1]!;
}

function imageSampling(style: ComputedStyle): ImageSampling {
  const value = stringField(style["imageRendering"], "auto").trim().toLowerCase();
  return value === "pixelated" || value === "crisp-edges" ? "nearest" : "linear";
}

function pixelSnappedRect(rect: Rect): Rect {
  const x = Math.round(Number(rect.x));
  const y = Math.round(Number(rect.y));
  return {
    x: px(x),
    y: px(y),
    width: px(Math.round(Number(rect.x) + Number(rect.width)) - x),
    height: px(Math.round(Number(rect.y) + Number(rect.height)) - y),
  };
}

function emitImage(
  fragment: Fragment,
  style: ComputedStyle,
  image: DecodedImage,
  out: PaintCmd[],
  radiusHint = 0,
): void {
  const dest = fragment.box.contentBox;
  const destW = Number(dest.width);
  const destH = Number(dest.height);
  const fit = stringField(style["objectFit"], "fill");
  const intrinsic = image.intrinsicSize;
  const hasRatio = intrinsic?.aspectRatio !== undefined ||
    intrinsic?.relativeWidth !== true && intrinsic?.relativeHeight !== true;
  const sampling = imageSampling(style);
  const radius = Math.max(
    readBorderRadius(style, Number(fragment.box.borderBox.width), Number(fragment.box.borderBox.height)),
    radiusHint,
  );
  // `object-fit: contain` letterboxes the image: the WHOLE source scales to fit
  // inside the content box (preserving aspect), centered, with empty margins.
  // `cover` crops the source (handled by imageWithObjectFit); `fill`/`none`/
  // `scale-down` stretch the source into the full box.
  if (fit === "contain" && hasRatio && destW > 0 && destH > 0 && image.width > 0 && image.height > 0) {
    const srcAspect = intrinsic?.aspectRatio ?? image.width / image.height;
    const destAspect = destW / destH;
    let drawW: number;
    let drawH: number;
    if (srcAspect > destAspect) {
      drawW = destW;
      drawH = destW / srcAspect;
    } else {
      drawH = destH;
      drawW = destH * srcAspect;
    }
    const drawX = Number(dest.x) + (destW - drawW) / 2;
    const drawY = Number(dest.y) + (destH - drawH) / 2;
    const cmd: PaintCmd = {
      op: "image",
      rect: pixelSnappedRect({ x: px(drawX), y: px(drawY), width: px(drawW), height: px(drawH) }),
      src: rasterImageViewport(image, drawW, drawH),
      sampling,
    };
    if (radius > 0) (cmd as { radius?: Px }).radius = radius as Px;
    out.push(cmd);
    return;
  }
  let src = image;
  if (fit === "fill" || !hasRatio) src = rasterImageViewport(image, destW, destH);
  else if (fit === "cover" && destW > 0 && destH > 0 && image.width > 0 && image.height > 0) {
    const ratio = intrinsic?.aspectRatio ?? image.width / image.height;
    const width = Math.max(destW, destH * ratio);
    src = imageWithObjectFit(rasterImageViewport(image, width, width / ratio), destW, destH, fit);
  }
  const cmd: PaintCmd = { op: "image", rect: pixelSnappedRect(dest), src, sampling };
  if (radius > 0) (cmd as { radius?: Px }).radius = radius as Px;
  out.push(cmd);
}

function imageWithObjectFit(src: DecodedImage, destW: number, destH: number, fit: string): DecodedImage {
  if (fit !== "cover" || !(destW > 0) || !(destH > 0) || !(src.width > 0) || !(src.height > 0)) {
    return src;
  }
  const srcAspect = src.width / src.height;
  const destAspect = destW / destH;
  let cropW: number;
  let cropH: number;
  let cropX: number;
  let cropY: number;
  if (srcAspect > destAspect) {
    cropH = src.height;
    cropW = Math.max(1, Math.round(src.height * destAspect));
    cropX = Math.max(0, Math.floor((src.width - cropW) / 2));
    cropY = 0;
  } else {
    cropW = src.width;
    cropH = Math.max(1, Math.round(src.width / destAspect));
    cropX = 0;
    cropY = Math.max(0, Math.floor((src.height - cropH) / 2));
  }
  if (cropX === 0 && cropY === 0 && cropW === src.width && cropH === src.height) {
    return src;
  }
  if (cropX + cropW > src.width) cropW = src.width - cropX;
  if (cropY + cropH > src.height) cropH = src.height - cropY;
  if (!(cropW > 0) || !(cropH > 0)) return src;
  const pixels = new Uint8ClampedArray(cropW * cropH * 4);
  for (let y = 0; y < cropH; y += 1) {
    const srcRow = ((cropY + y) * src.width + cropX) * 4;
    pixels.set(src.pixels.subarray(srcRow, srcRow + cropW * 4), y * cropW * 4);
  }
  return { width: cropW, height: cropH, pixels };
}

/**
 * Emit a `text` command for a leaf fragment. When the fragment carries a shaped
 * glyph run (`fragment.text`, produced by layout), the command carries the real
 * positioned glyphs — each glyph's `offset` is its position relative to the
 * content-box origin (`at`) and `advance` its cell width — plus the run's
 * `fontSize`, so the backend can rasterize them. A fragment with no run (an
 * empty element leaf, or a hand-built test fragment) emits an empty glyph run at
 * the content origin, exactly as before (the documented Phase-1 no-op).
 */
function emitRunImage(
  fragment: Fragment,
  origin: Point,
  style: ComputedStyle,
  picture: {
    x: Px;
    y: Px;
    width: Px;
    height: Px;
    originX: Px;
    originY: Px;
    originWidth: Px;
    originHeight: Px;
    image: string;
    repeat: string;
    size: string;
    position: string;
  },
  imageBySrc: ((src: string) => DecodedImage | undefined) | undefined,
  out: PaintCmd[],
): void {
  const clip = {
    x: px(Number(origin.x) + Number(picture.x)),
    y: px(Number(origin.y) + Number(picture.y)),
    width: picture.width,
    height: picture.height,
  };
  const area = {
    x: px(Number(origin.x) + Number(picture.originX)),
    y: px(Number(origin.y) + Number(picture.originY)),
    width: picture.originWidth,
    height: picture.originHeight,
  };
  const host: Fragment = {
    node: fragment.node,
    children: [],
    box: {
      x: clip.x,
      y: clip.y,
      width: clip.width,
      height: clip.height,
      contentBox: area,
      paddingBox: area,
      borderBox: clip,
      marginBox: clip,
    },
  };
  const imageStyle = {
    backgroundImage: picture.image,
    backgroundRepeat: picture.repeat,
    backgroundSize: picture.size,
    backgroundPosition: picture.position,
    backgroundOrigin: "padding-box",
    backgroundClip: "border-box",
    backgroundAttachment: "scroll",
    imageRendering: style["imageRendering"],
  } as unknown as ComputedStyle;
  emitBackgroundLayers(host, imageStyle, 0, out, imageBySrc);
}

function emitImageFallbackIcon(rect: Rect, commands: PaintCmd[]): void {
  const sx = rect.width / 16;
  const sy = rect.height / 16;
  const at = (x: number, y: number): Point => ({ x: px(rect.x + x * sx), y: px(rect.y + y * sy) });
  const box = (x: number, y: number, w: number, h: number, fill: Color): void => {
    commands.push({ op: "rect", rect: { ...at(x, y), width: px(w * sx), height: px(h * sy) }, fill });
  };
  const line = (x: number, y: number, toX: number, toY: number, fill: Color): void => {
    commands.push({ op: "line", from: at(x, y), to: at(toX, toY), width: px(Math.min(sx, sy)), fill });
  };
  const outline = { r: 112, g: 112, b: 112, a: 1 };
  const paper = { r: 250, g: 250, b: 250, a: 1 };
  const landscape = { r: 75, g: 136, b: 84, a: 1 };
  box(0, 0, 16, 16, outline);
  box(1, 1, 14, 14, paper);
  box(3, 3, 3, 3, { r: 118, g: 173, b: 214, a: 1 });
  line(2, 12, 6, 8, landscape);
  line(6, 8, 8, 10, landscape);
  line(8, 10, 11, 7, landscape);
  line(11, 7, 14, 10, landscape);
  box(2, 13, 12, 1, landscape);
}

function emitText(
  fragment: Fragment,
  style: ComputedStyle,
  out: PaintCmd[],
  imageBySrc?: (src: string) => DecodedImage | undefined,
  styleOf?: (node: NodeId) => ComputedStyle,
  devicePixelRatio = 1,
): void {
  const origin = fragment.box.contentBox;
  const at: Point = { x: origin.x, y: origin.y };
  const run = fragment.text;
  const weight = run?.fontWeight ?? (numberField(style["fontWeight"]) || 400);
  if (run === undefined) {
    if (!(Number(origin.width) > 0 && Number(origin.height) > 0)) return;
    const cmd: PaintCmd = { op: "text", glyphs: [], at, fill: copyColor(style.color), fontSize: style.fontSize };
    if (weight >= 500) (cmd as { fontWeight?: number }).fontWeight = weight;
    out.push(cmd);
    return;
  }
  if (run.glyphs.length === 0) return;
  const lineFill = run.lineBackground;
  if (lineFill !== undefined && lineFill.color.a > 0) {
    out.push({
      op: "rect",
      rect: {
        x: px(Number(origin.x) + Number(lineFill.x)),
        y: px(Number(origin.y) + Number(lineFill.y)),
        width: lineFill.width,
        height: lineFill.height,
      },
      fill: copyColor(lineFill.color),
    });
  }
  if (run.lineImage !== undefined) {
    emitRunImage(fragment, origin, style, run.lineImage, imageBySrc, out);
  }
  const fill = run.letterBackground;
  if (fill !== undefined && fill.color.a > 0) {
    out.push({
      op: "rect",
      rect: {
        x: px(Number(origin.x) + Number(fill.x)),
        y: px(Number(origin.y) + Number(fill.y)),
        width: fill.width,
        height: fill.height,
      },
      fill: copyColor(fill.color),
    });
  }
  if (run.letterImage !== undefined) {
    emitRunImage(fragment, origin, style, run.letterImage, imageBySrc, out);
  }
  const frame = run.letterBorder;
  if (frame !== undefined) {
    out.push({
      op: "border",
      rect: {
        x: px(Number(origin.x) + Number(frame.x)),
        y: px(Number(origin.y) + Number(frame.y)),
        width: frame.width,
        height: frame.height,
      },
      edges: {
        top: { width: frame.top.width, style: frame.top.style, color: copyColor(frame.top.color) },
        right: { width: frame.right.width, style: frame.right.style, color: copyColor(frame.right.color) },
        bottom: { width: frame.bottom.width, style: frame.bottom.style, color: copyColor(frame.bottom.color) },
        left: { width: frame.left.width, style: frame.left.style, color: copyColor(frame.left.color) },
      },
    });
  }
  // A glyph with its own font-size, weight, style, or fill cannot share a command:
  // one command has one `fontSize`, one `fontWeight`, one `fontStyle`, and one `fill`.
  let batch: Glyph[] = [];
  let batchSize = run.fontSize;
  let batchFill = style.color;
  let batchWeight = weight;
  let batchStyle = "";
  let batchAscent = run.ascentEm;
  const palette = style["fontPalette"];
  const rotateLeft = run.writingMode === "sideways-lr";
  const flush = (): void => {
    if (batch.length === 0) return;
    const cmd: PaintCmd = {
      op: "text", glyphs: Object.freeze(batch), at, fill: copyColor(batchFill), fontSize: batchSize,
      ...(typeof palette === "string" && palette !== "normal" ? { fontPalette: palette } : {}),
      ...(batchAscent === undefined ? {} : { ascentEm: batchAscent }),
    };
    if (batchWeight >= 500) (cmd as { fontWeight?: number }).fontWeight = batchWeight;
    if (batchStyle === "normal" || batchStyle === "italic" || batchStyle === "oblique") {
      (cmd as { fontStyle?: "normal" | "italic" | "oblique" }).fontStyle = batchStyle;
    }
    if (run.synthesizeBold === false) (cmd as { synthesizeBold?: boolean }).synthesizeBold = false;
    if (run.synthesizeStyle === false) (cmd as { synthesizeStyle?: boolean }).synthesizeStyle = false;
    out.push(cmd);
    batch = [];
  };
  for (const g of run.glyphs) {
    if (g.invisible === true) continue;
    const scale = g.sizeScale ?? 1;
    const size = px((g.fontSize ?? run.fontSize) * scale);
    const fill = g.color ?? style.color;
    const glyphWeight = g.fontWeight ?? weight;
    const glyphStyle = g.fontStyle ?? "";
    const rotate = g.rotate90 === true;
    const ascent = g.atBaseline ? 0 : run.ascentEm === undefined ? undefined : run.ascentEm / scale;
    if (batch.length > 0 && (size !== batchSize || glyphWeight !== batchWeight || glyphStyle !== batchStyle ||
      ascent !== batchAscent || !sameColor(fill, batchFill))) {
      flush();
    }
    batchSize = size;
    batchFill = fill;
    batchWeight = glyphWeight;
    batchStyle = glyphStyle;
    batchAscent = ascent;
    const offset = Object.freeze({ x: g.x, y: g.y });
    const glyph: Glyph = { glyphId: g.glyphId, faceIndex: g.faceIndex, advance: g.advance, offset };
    if (g.variations === undefined && !rotate) batch.push(Object.freeze(glyph));
    else batch.push(Object.freeze({
      ...glyph,
      ...(g.variations === undefined ? {} : { variations: deepFreeze(g.variations) }),
      ...(rotate ? { rotation: rotateLeft ? -90 as const : 90 as const } : {}),
    }));
  }
  flush();
  for (const mark of run.decorations ?? []) {
    const fontSize = Number(run.fontSize);
    const requested = mark.thickness ?? Math.max(1, fontSize / 16);
    const width = mark.thickness === undefined ? requested : Math.max(1, Math.round(requested * devicePixelRatio)) / devicePixelRatio;
    const center = (position: number): number => mark.thickness === undefined ? position :
      Math.round((position - requested / 2) * devicePixelRatio) / devicePixelRatio + width / 2;
    const y = mark.vertical === true ? Number(origin.y) + Number(mark.y) : center(Number(origin.y) + Number(mark.y));
    const x = mark.vertical === true ? center(Number(origin.x) + Number(mark.x)) : Number(origin.x) + Number(mark.x);
    const decorator = mark.origin === undefined ? undefined : styleOf?.(mark.origin);
    const fill = decorator === undefined ? mark.color : readColor(decorator["textDecorationColor"]) ?? decorator.color;
    out.push({
      op: "line",
      from: { x: px(x), y: px(y) },
      to: { x: px(x + (mark.vertical === true ? 0 : Number(mark.width))),
        y: px(y + (mark.vertical === true ? Number(mark.width) : 0)) },
      fill: copyColor(fill),
      width: px(width),
    });
  }
}

function sameColor(a: Color, b: Color): boolean {
  return a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a;
}

/**
 * Emit a `border` command over the fragment's `borderBox` when the style carries
 * a well-formed border (Requirement 15.4). Two sources are tried, in order:
 *
 *   1. the REAL generated per-edge longhands — `borderTopWidth/Style/Color`,
 *      `borderRightWidth/Style/Color`, … — which the cascade now emits as typed
 *      ComputedStyle fields (Platform-as-Data). These are assembled into an
 *      `Edges<BorderSide>` when at least one edge is actually drawn (a non-`none`
 *      style and a positive width); a box whose four edges are all the initial
 *      `none`/0 emits nothing, so a plain document's command stream is unchanged.
 *   2. failing that, a synthetic `border` descriptor read defensively off the
 *      open `[k: string]: unknown` index signature (the original task 5.8 path,
 *      still exercised by tests that carry a whole `border` object).
 *
 * Every value is copied, so the command holds no reference into the
 * ComputedStyle (Req 3.5).
 */
const NO_BORDER_SIDE: BorderSide = { width: px(0), style: "none", color: { r: 0, g: 0, b: 0, a: 0 } };

function emitBorder(
  fragment: Fragment,
  style: ComputedStyle,
  out: PaintCmd[],
  sliced = false,
): void {
  let edges = readLonghandBorder(style) ?? readEdges(style["border"]);
  if (edges === null) return;
  if (sliced) {
    const { borderBox, paddingBox } = fragment.box;
    const top = paddingBox.y - borderBox.y;
    const left = paddingBox.x - borderBox.x;
    const bottom = borderBox.height - paddingBox.height - top;
    const right = borderBox.width - paddingBox.width - left;
    edges = {
      top: top > 0 ? edges.top : NO_BORDER_SIDE, right: right > 0 ? edges.right : NO_BORDER_SIDE,
      bottom: bottom > 0 ? edges.bottom : NO_BORDER_SIDE, left: left > 0 ? edges.left : NO_BORDER_SIDE,
    };
    if (edges.top.width === 0 && edges.right.width === 0 && edges.bottom.width === 0 && edges.left.width === 0) return;
  }
  const radius = readBorderRadius(
    style,
    Number(fragment.box.borderBox.width),
    Number(fragment.box.borderBox.height),
  );
  const cmd: PaintCmd = { op: "border", rect: copyRect(fragment.box.borderBox), edges };
  if (radius > 0) (cmd as { radius?: Px }).radius = radius as Px;
  out.push(cmd);
}

/**
 * Emit `text-decoration` as `line` commands (underline, overline, line-through).
 * Each decoration line spans the content-box width at the appropriate y position.
 * The decoration color defaults to the text `color`; the width is 1px (a simple
 * single-pixel line — CSS allows `text-decoration-thickness` but the initial
 * `auto` maps to 1px for our backend).
 */
function emitTextDecoration(fragment: Fragment, style: ComputedStyle, out: PaintCmd[]): void {
  const line = stringField(style["textDecorationLine"], "none");
  if (line === "none" || !fragment.text?.glyphs.length || fragment.text.decorations?.length) return;

  const cb = fragment.box.contentBox;
  const fontSize = numberField(style["fontSize"]);
  const fill = readColor(style["textDecorationColor"]) ?? readColor(style["color"]) ?? { r: 0, g: 0, b: 0, a: 1 };
  const width = Math.max(1, resolveLengthPercentage(style["textDecorationThickness"], fontSize) ?? fontSize / 16);
  const [start, end] = textDecorationInsets(style["textDecorationInset"], Number(cb.width), fontSize, effectiveZoom(style));
  const x1 = Number(cb.x) + (style["direction"] === "rtl" ? end : start);
  const w = Number(cb.width) - start - end;
  if (w <= 0) return;
  // Horizontal decorations are 1px-tall `rect`s: every backend paints `rect`,
  // while `line` is only on the Skia path (so underlines vanished on CPU/GPU).
  const bar = (y: number): void => {
    out.push({ op: "rect", rect: { x: px(x1), y: px(y), width: px(w), height: px(width) }, fill });
  };

  if (line === "underline" || line.includes("underline")) bar(Number(cb.y) + fontSize * 0.9);
  if (line === "overline" || line.includes("overline")) bar(Number(cb.y));
  if (line === "line-through" || line.includes("line-through")) bar(Number(cb.y) + fontSize * 0.5);
}

const WIDGET_BORDER: Color = { r: 118, g: 118, b: 118, a: 1 };

const BUTTON_PALETTES = {
  light: {
    normal: [239, 118, 1],
    hovered: [229, 79, 1],
    pressed: [245, 141, 1],
    disabled: [239, 118, 77 / 255],
  },
  dark: {
    normal: [107, 107, 1],
    hovered: [123, 123, 1],
    pressed: [97, 97, 1],
    disabled: [54, 54, 1],
  },
} as const;

function emitNativeButton(fragment: Fragment, appearance: NativeButtonAppearance, out: PaintCmd[]): void {
  const box = pixelSnappedRect(fragment.box.borderBox);
  if (box.width <= 0 || box.height <= 0) return;
  const [inside, stroke, alpha] = BUTTON_PALETTES[appearance.scheme][appearance.state];
  const fill: Color = { r: inside, g: inside, b: inside, a: alpha };
  const color: Color = { r: stroke, g: stroke, b: stroke, a: alpha };
  if (box.width < 5 || box.height < 5 || inside === stroke) {
    out.push({ op: "rect", rect: box, fill, ...(box.width >= 5 && box.height >= 5 ? { radius: px(2.5) } : {}) });
    return;
  }
  const center: Rect = {
    x: px(box.x + 0.5),
    y: px(box.y + 0.5),
    width: px(box.width - 1),
    height: px(box.height - 1),
  };
  const side: BorderSide = { width: px(1), style: "solid", color };
  if (appearance.state === "disabled") {
    out.push({ op: "rect", rect: center, fill: { r: 169, g: 169, b: 169, a: 0.2 }, radius: px(2) });
  }
  out.push(
    { op: "rect", rect: center, fill, radius: px(2) },
    { op: "border", rect: box, edges: { top: side, right: side, bottom: side, left: side }, radius: px(2.5) },
  );
}

function emitMenulistChrome(
  fragment: Fragment,
  style: ComputedStyle,
  control: { readonly tag: string; readonly listbox?: boolean } | undefined,
  out: PaintCmd[],
): void {
  if (!usedMenulist(style, control)) return;
  const pad = fragment.box.paddingBox;
  const x = Number(pad.x);
  const y = Number(pad.y);
  const w = Number(pad.width);
  const h = Number(pad.height);
  if (!(w >= 8) || !(h >= 6)) return;

  if (!hasVisibleBorder(style)) {
    const side: BorderSide = { width: px(1), style: "solid", color: WIDGET_BORDER };
    out.push({
      op: "border",
      rect: copyRect(fragment.box.borderBox),
      edges: { top: side, right: side, bottom: side, left: side },
    });
  }

  const fill = readColor(style["color"]) ?? { r: 32, g: 32, b: 32, a: 1 };
  if (fill.a <= 0) return;
  const inset = Math.min(6, w / 2);
  const center = style["direction"] === "rtl" ? x + inset : x + w - inset;
  const width = px(1.5);
  const radius = Math.min(3.5, inset - width / 2);
  const top = px(y + (h - radius) / 2);
  const bend = { x: px(center), y: px(top + radius) };
  out.push(
    { op: "line", from: { x: px(center - radius), y: top }, to: bend, fill, width },
    { op: "line", from: bend, to: { x: px(center + radius), y: top }, fill, width },
  );
}

/**
 * Native toggle chrome for `<input type=radio|checkbox>` with `appearance:auto`
 * (the UA default): a bordered circle / square, filled with an inner dot / tick
 * when checked. Real sites (e.g. Wikipedia's appearance panel) render these as
 * visible controls; without this they paint as empty boxes.
 */
function emitToggleChrome(
  fragment: Fragment,
  style: ComputedStyle,
  control: { readonly tag: string; readonly inputType?: string; readonly checked?: boolean } | undefined,
  out: PaintCmd[],
): void {
  if (control?.tag !== "input") return;
  const type = control.inputType;
  if (type !== "radio" && type !== "checkbox") return;
  const appearance = stringField(style["appearance"], "auto").trim().toLowerCase();
  if (appearance !== "auto") return;
  const box = fragment.box.borderBox;
  const x = Number(box.x);
  const y = Number(box.y);
  const w = Number(box.width);
  const h = Number(box.height);
  const size = Math.min(w, h);
  if (!(size >= 6)) return;
  const cx = x + (w - size) / 2;
  const cy = y + (h - size) / 2;
  const radius = type === "radio" ? size / 2 : Math.min(2, size * 0.15);
  const border = readColor(style["borderTopColor"]) ?? { r: 118, g: 118, b: 118, a: 1 };
  const accent = readColor(style["accentColor"]) ?? { r: 51, g: 102, b: 204, a: 1 };
  const rect = { x: px(cx), y: px(cy), width: px(size), height: px(size) };
  if (type === "checkbox" && control.checked === true) {
    const ink = accent.r * 0.299 + accent.g * 0.587 + accent.b * 0.114 > 165 ? 0 : 255;
    const fill = { r: ink, g: ink, b: ink, a: 1 };
    const elbow = { x: px(cx + size * 0.43), y: px(cy + size * 0.68) };
    const width = px(Math.max(1, size * 0.13));
    out.push({ op: "rect", rect, fill: accent, radius: px(radius) });
    out.push({ op: "line", from: { x: px(cx + size * 0.24), y: px(cy + size * 0.52) }, to: elbow, fill, width });
    out.push({ op: "line", from: elbow, to: { x: px(cx + size * 0.77), y: px(cy + size * 0.33) }, fill, width });
    return;
  }
  const bg = readColor(style["backgroundColor"]);
  if (bg !== null && bg.a > 0) {
    out.push({ op: "rect", rect, fill: bg, radius: px(radius) });
  }
  const side: BorderSide = { width: px(1), style: "solid", color: border };
  out.push({
    op: "border",
    rect,
    edges: { top: side, right: side, bottom: side, left: side },
    radius: px(radius),
  });
  if (control.checked === true) {
    const inset = size * 0.28;
    const inner = size - inset * 2;
    if (inner > 0) {
      out.push({
        op: "rect",
        rect: { x: px(cx + inset), y: px(cy + inset), width: px(inner), height: px(inner) },
        fill: accent,
        radius: px(inner / 2),
      });
    }
  }
}

function usedMenulist(
  style: ComputedStyle,
  control: { readonly tag: string; readonly listbox?: boolean } | undefined,
): boolean {
  const raw = stringField(style["appearance"], "none").trim().toLowerCase();
  if (raw === "menulist" || raw === "menulist-button") return true;
  if (raw === "auto") return control?.tag === "select" && control.listbox !== true;
  return false;
}

function hasVisibleBorder(style: ComputedStyle): boolean {
  for (const edge of ["Top", "Right", "Bottom", "Left"]) {
    const width = numberField(style[`border${edge}Width`]);
    const keyword = stringField(style[`border${edge}Style`], "none");
    if (width > 0 && keyword !== "none" && keyword !== "hidden") return true;
  }
  const border = style["border"];
  if (typeof border === "object" && border !== null) {
    const edges = border as Record<string, unknown>;
    for (const sideName of ["top", "right", "bottom", "left"]) {
      const side = edges[sideName];
      if (typeof side !== "object" || side === null) continue;
      const record = side as Record<string, unknown>;
      const width = numberField(record["width"]);
      const keyword = stringField(record["style"], "none");
      if (width > 0 && keyword !== "none" && keyword !== "hidden") return true;
    }
  }
  return false;
}

function outlineCommand(bb: Rect, style: ComputedStyle, keyword: string, radius: number): Extract<PaintCmd, { op: "border" | "rect" }> | null {
  const width = keyword === "auto" ? 3 : numberField(style["outlineWidth"]);
  if (width <= 0 || keyword === "none" || keyword === "hidden") {
    return null;
  }
  const offset = numberField(style["outlineOffset"]);
  const grow = offset + width;
  const growX = Math.max(grow, width - bb.width / 2);
  const growY = Math.max(grow, width - bb.height / 2);
  const rect: Rect = {
    x: px(bb.x - growX),
    y: px(bb.y - growY),
    width: px(bb.width + 2 * growX),
    height: px(bb.height + 2 * growY),
  };
  const side: BorderSide = {
    width: width as Px,
    style: toBorderSideStyle(keyword === "auto" ? "solid" : keyword),
    color: readColor(style["outlineColor"]) ?? { r: 0, g: 0, b: 0, a: 1 },
  };
  const corner = radius > 0 ? { radius: px(Math.max(0, radius + Math.min(growX, growY))) } : {};
  if ((keyword === "solid" || keyword === "auto") && (rect.width <= 2 * width || rect.height <= 2 * width)) {
    return { op: "rect", rect, fill: side.color, ...corner };
  }
  return { op: "border", rect, edges: { top: side, right: side, bottom: side, left: side }, ...corner };
}

interface ShadowSpec {
  readonly inset: boolean;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly blur: number;
  readonly spread: number;
  readonly color: Color;
}

const noShadows: readonly ShadowSpec[] = [];
const parsedShadows = new WeakMap<ComputedStyle, readonly ShadowSpec[]>();

function shadowLayers(style: ComputedStyle): readonly ShadowSpec[] {
  const value = style["boxShadow"];
  if (typeof value !== "string" || !value || value === "none") return noShadows;
  const cached = parsedShadows.get(style);
  if (cached) return cached;
  const layers: ShadowSpec[] = [];
  for (const layer of splitLayers(value).reverse()) {
    const inset = /\binset\b/i.test(layer);
    const tokens = layer.replace(/\binset\b/i, " ").match(/rgba?\([^)]*\)|[^\s]+/gi) ?? [];
    let color = style.color;
    const lengths: number[] = [];
    for (const token of tokens) {
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:px)?$/i.test(token)) lengths.push(Number.parseFloat(token));
      else if (token.toLowerCase() !== "currentcolor") {
        const parsed = parseGradientColor(token.toLowerCase());
        if (!parsed) return noShadows;
        color = parsed;
      }
    }
    if (lengths.length < 2 || lengths.length > 4 || !lengths.every(Number.isFinite) || (lengths[2] ?? 0) < 0) return noShadows;
    if (color.a > 0) layers.push({ inset, offsetX: lengths[0]!, offsetY: lengths[1]!, blur: lengths[2] ?? 0,
      spread: lengths[3] ?? 0, color });
  }
  parsedShadows.set(style, layers);
  return layers;
}

function shadowPadding(blur: number): number {
  return blur > 0 ? Math.ceil(blur / 2) * 3 + 1 : 0;
}

function emitShadow(bb: Rect, shadow: ShadowSpec, out: PaintCmd[]): void {
  if (bb.width <= 0 || bb.height <= 0) return;
  const spread = shadow.inset ? -shadow.spread : shadow.spread;
  const rect: Rect = {
    x: px(bb.x + shadow.offsetX - spread), y: px(bb.y + shadow.offsetY - spread),
    width: px(bb.width + 2 * spread), height: px(bb.height + 2 * spread),
  };
  const empty = rect.width <= 0 || rect.height <= 0;
  if (empty && !shadow.inset) return;
  const pad = shadowPadding(shadow.blur);
  const base = shadow.inset ? bb : rect;
  const bounds = {
    x: px(base.x - pad), y: px(base.y - pad), width: px(base.width + 2 * pad), height: px(base.height + 2 * pad),
  };
  out.push(shadow.inset ? { op: "push-clip", rect: copyRect(bb) } :
    { op: "push-clip", rect: bounds, exclude: copyRect(bb) });
  if (shadow.blur > 0) {
    out.push({ op: "push-layer", opacity: 1, transform: IDENTITY_MATRIX, filter: "blur(" + shadow.blur / 2 + "px)" });
  }
  if (shadow.inset && !empty) out.push({ op: "push-clip", rect: bounds, exclude: rect });
  out.push({ op: "rect", rect: shadow.inset ? bounds : rect, fill: shadow.color });
  if (shadow.inset && !empty) out.push({ op: "pop-clip" });
  if (shadow.blur > 0) out.push({ op: "pop-layer" });
  out.push({ op: "pop-clip" });
}

/** Parse `#rgb` / `#rgba` / `#rrggbb` / `#rrggbbaa` into a {@link Color}. */
function parseHex(token: string): Color | null {
  const hex = token.slice(1);
  const dup = (s: string): number => Number.parseInt(s + s, 16);
  if (hex.length === 3 || hex.length === 4) {
    return {
      r: dup(hex[0] as string),
      g: dup(hex[1] as string),
      b: dup(hex[2] as string),
      a: hex.length === 4 ? dup(hex[3] as string) / 255 : 1,
    };
  }
  if (hex.length === 6 || hex.length === 8) {
    return {
      r: Number.parseInt(hex.slice(0, 2), 16),
      g: Number.parseInt(hex.slice(2, 4), 16),
      b: Number.parseInt(hex.slice(4, 6), 16),
      a: hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1,
    };
  }
  return null;
}

/** Parse `rgb(r,g,b)` / `rgba(r,g,b,a)` into a {@link Color}. */
function parseRgbFunc(token: string): Color | null {
  const m = /rgba?\(([^)]*)\)/i.exec(token);
  if (m === null) return null;
  const parts = (m[1] ?? "").split(",").map((p) => Number.parseFloat(p.trim()));
  if (parts.length < 3 || parts.slice(0, 3).some((n) => Number.isNaN(n))) return null;
  return {
    r: clampChannel(parts[0] ?? 0),
    g: clampChannel(parts[1] ?? 0),
    b: clampChannel(parts[2] ?? 0),
    a: parts.length >= 4 && !Number.isNaN(parts[3]) ? Math.max(0, Math.min(1, parts[3] ?? 1)) : 1,
  };
}

function clampChannel(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

/** Read a numeric ComputedStyle field (Px or number), defaulting to 0. */
function numberField(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Read a string ComputedStyle field, defaulting to `fallback`. */
function stringField(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * Read the computed `border-radius` as a number of px (initial 0).
 * Also checks per-corner radii (border-top-left-radius, etc.) and returns the
 * maximum, since the current `rect`/`border` commands support a single uniform
 * radius. A PERCENTAGE radius (`50%`, common for circular avatars/icons) is
 * resolved against half the box's smaller dimension (matching CSS: `50%` ⇒ the
 * radius is 50% of the corresponding dimension; for a uniform circle that is
 * min(width, height) / 2).
 *
 * @param boxW/boxH the border-box dimensions, used only to resolve `%` radii.
 */
function readBorderRadius(style: ComputedStyle, boxW = 0, boxH = 0): number {
  const resolve = (value: unknown): number => {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    // Percentage specified-length ⇒ resolve against the box's smaller dimension.
    if (typeof value === "object" && value !== null) {
      const v = value as { kind?: unknown; unit?: unknown; value?: unknown };
      if (v.kind === "specified-length" && v.unit === "%" && typeof v.value === "number") {
        return (v.value * Math.min(boxW, boxH)) / 100;
      }
    }
    return 0;
  };
  const r = resolve(style["borderRadius"]);
  if (r > 0) return r;
  // Check per-corner radii.
  const tl = resolve(style["borderTopLeftRadius"]);
  const tr = resolve(style["borderTopRightRadius"]);
  const br = resolve(style["borderBottomRightRadius"]);
  const bl = resolve(style["borderBottomLeftRadius"]);
  return Math.max(tl, tr, br, bl);
}

// ---------------------------------------------------------------------------
// Value copying / narrowing helpers.
// ---------------------------------------------------------------------------

/** Copy a {@link Rect} into a fresh plain object (no FragmentTree reference). */
function copyRect(rect: Rect): Rect {
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

/** Copy a {@link Color} into a fresh plain object (no ComputedStyle reference). */
function copyColor(color: Color): Color {
  return { r: color.r, g: color.g, b: color.b, a: color.a };
}

/**
 * Narrow an `unknown` ComputedStyle field (generated properties are typed
 * `unknown` on the IR's open index signature) to a fresh {@link Color}, or
 * `null` when it is not a colour. Returning a copy keeps the command free of any
 * reference into the ComputedStyle.
 */
function readColor(value: unknown): Color | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const c = value as Record<string, unknown>;
  if (
    typeof c["r"] === "number" &&
    typeof c["g"] === "number" &&
    typeof c["b"] === "number" &&
    typeof c["a"] === "number"
  ) {
    return { r: c["r"], g: c["g"], b: c["b"], a: c["a"] };
  }
  return null;
}

/** The recognised `border-style` keywords (matches {@link BorderSide}). */
const BORDER_STYLES: ReadonlySet<string> = new Set([
  "none",
  "solid",
  "dashed",
  "dotted",
  "double",
]);

/**
 * Narrow an `unknown` border-edge value to a fresh {@link BorderSide}, or `null`
 * when it is not a well-formed `{ width: number, style: <keyword>, color }`
 * triple. The returned side is a deep copy, so it holds no reference into the
 * ComputedStyle (Req 3.5).
 */
function readBorderSide(value: unknown): BorderSide | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const side = value as Record<string, unknown>;
  const width = side["width"];
  const style = side["style"];
  const color = readColor(side["color"]);
  if (typeof width !== "number" || typeof style !== "string" || color === null) {
    return null;
  }
  if (!BORDER_STYLES.has(style)) {
    return null;
  }
  return {
    width: width as Px,
    style: style as BorderSide["style"],
    color,
  };
}

/**
 * Narrow an `unknown` ComputedStyle field (the open index signature's `border`
 * key) to a fresh {@link Edges}<{@link BorderSide}>, or `null` when it is absent
 * or any edge is malformed. All four edges must be well-formed border sides;
 * returning copies keeps the command free of any reference into the
 * ComputedStyle.
 */
function readEdges(value: unknown): Edges<BorderSide> | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const e = value as Record<string, unknown>;
  const top = readBorderSide(e["top"]);
  const right = readBorderSide(e["right"]);
  const bottom = readBorderSide(e["bottom"]);
  const left = readBorderSide(e["left"]);
  if (top === null || right === null || bottom === null || left === null) {
    return null;
  }
  return { top, right, bottom, left };
}

/**
 * Map a CSS `border-style` keyword (the full generated set) onto the paintable
 * {@link BorderSide} style subset. The 3D keywords (`groove`/`ridge`/`inset`/
 * `outset`) have no distinct fill in the Phase-1 raster, so they render as a
 * solid edge; `hidden` paints like `none`. This is an honest approximation at
 * the paint layer (the style value itself is preserved upstream), not a
 * fabricated value.
 */
function toBorderSideStyle(keyword: string): BorderSide["style"] {
  switch (keyword) {
    case "none":
    case "hidden":
      return "none";
    case "dashed":
      return "dashed";
    case "dotted":
      return "dotted";
    case "double":
      return "double";
    case "solid":
    case "groove":
    case "ridge":
    case "inset":
    case "outset":
      return "solid";
    default:
      return "none";
  }
}

/** Read one edge's longhand triple (`border-<edge>-width/style/color`). */
function readLonghandEdge(
  style: ComputedStyle,
  widthField: string,
  styleField: string,
  colorField: string,
  upperOrLeft: boolean,
): BorderSide {
  const widthValue = style[widthField];
  const width = typeof widthValue === "number" && Number.isFinite(widthValue) ? widthValue : 0;
  const styleValue = style[styleField];
  const sideStyle = toBorderSideStyle(typeof styleValue === "string" ? styleValue : "none");
  let color = readColor(style[colorField]) ?? { r: 0, g: 0, b: 0, a: 1 };
  if (width > 0 && (styleValue === "inset" || styleValue === "outset")) {
    color = bevelEdgeColor(color, upperOrLeft === (styleValue === "inset"));
  }
  return { width: width as Px, style: sideStyle, color };
}

function bevelEdgeColor(color: Color, darken: boolean): Color {
  const lum = 0.2126 * linearColorChannel(color.r) + 0.7152 * linearColorChannel(color.g) +
    0.0722 * linearColorChannel(color.b);
  if (lum <= linearColorChannel(32)) {
    const lighter = offsetColorBrightness(color, 0.33 * 255);
    return darken ? lighter : offsetColorBrightness(lighter, 0.33 * 255);
  }
  if (!darken && lum > linearColorChannel(235)) return color;
  return offsetColorBrightness(color, (darken ? -0.33 : 0.33) * 255);
}

function linearColorChannel(value: number): number {
  const channel = value / 255;
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function offsetColorBrightness(color: Color, delta: number): Color {
  const brightness = Math.max(color.r, color.g, color.b);
  if (brightness === 0) {
    const gray = Math.round(Math.max(0, delta));
    return { r: gray, g: gray, b: gray, a: color.a };
  }
  const multiplier = Math.min(255, Math.max(0, brightness + delta)) / brightness;
  return {
    r: Math.round(color.r * multiplier),
    g: Math.round(color.g * multiplier),
    b: Math.round(color.b * multiplier),
    a: color.a,
  };
}

/**
 * Assemble the four border edges from the REAL generated per-edge longhand
 * fields (`borderTopWidth`/`borderTopStyle`/`borderTopColor`, …). Returns the
 * `Edges<BorderSide>` only when at least one edge is actually drawn (a non-`none`
 * style and a positive width); otherwise `null`, so a box with the initial
 * `none`/0 border (the overwhelming common case) emits no `border` command and a
 * plain document's command stream is byte-for-byte unchanged.
 */
function readLonghandBorder(style: ComputedStyle): Edges<BorderSide> | null {
  const top = readLonghandEdge(style, "borderTopWidth", "borderTopStyle", "borderTopColor", true);
  const right = readLonghandEdge(style, "borderRightWidth", "borderRightStyle", "borderRightColor", false);
  const bottom = readLonghandEdge(style, "borderBottomWidth", "borderBottomStyle", "borderBottomColor", false);
  const left = readLonghandEdge(style, "borderLeftWidth", "borderLeftStyle", "borderLeftColor", true);
  const drawn = (side: BorderSide): boolean => side.style !== "none" && side.width > 0;
  if (!drawn(top) && !drawn(right) && !drawn(bottom) && !drawn(left)) {
    return null; // initial border on every edge ⇒ no command (unchanged output).
  }
  return { top, right, bottom, left };
}

/**
 * Narrow the generated `visibility` field to its keyword. Absent/invalid is the
 * initial `visible`. Used to gate a fragment's own paint (not its subtree).
 */
function readVisibility(style: ComputedStyle): string {
  const value = style["visibility"];
  return typeof value === "string" ? value : "visible";
}

/**
 * Whether this fragment CLIPS its descendants — true when its `overflow` (or
 * either axis longhand `overflow-x`/`overflow-y`) is anything other than
 * `visible`. CSS clips a box's content to its padding box whenever overflow is
 * `hidden`/`clip`/`scroll`/`auto`. The initial value is `visible` (no clip), so
 * absent fields ⇒ no clip ⇒ a plain document's command stream is unchanged.
 */
function readClips(style: ComputedStyle): boolean {
  if (containsPaint(style)) return true;
  const clipsAxis = (value: unknown): boolean =>
    typeof value === "string" && value !== "visible";
  return clipsAxis(style["overflow"]) || clipsAxis(style["overflowX"]) || clipsAxis(style["overflowY"]);
}

function overflowAxes(style: ComputedStyle): { x: unknown; y: unknown } {
  const shorthand = style["overflow"];
  if (containsPaint(style)) return { x: "clip", y: "clip" };
  let x = style["overflowX"];
  let y = style["overflowY"];
  if (x === undefined || x === "visible") x = shorthand ?? x;
  if (y === undefined || y === "visible") y = shorthand ?? y;
  const scrollable = (value: unknown): boolean => value === "hidden" || value === "auto" || value === "scroll";
  if (scrollable(y)) x = x === "visible" ? "auto" : x === "clip" ? "hidden" : x;
  if (scrollable(x)) y = y === "visible" ? "auto" : y === "clip" ? "hidden" : y;
  return { x, y };
}

function overflowClipRect(fragment: Fragment, style: ComputedStyle): Rect {
  const margin = style["overflowClipMargin"];
  const { x, y } = overflowAxes(style);
  if (typeof margin !== "object" || margin === null || !("box" in margin) || !("offset" in margin) ||
      typeof margin.box !== "string" || typeof margin.offset !== "number" || x !== "clip" || y !== "clip") {
    return copyRect(fragment.box.paddingBox);
  }
  const box = boxRect(fragment, boxName(margin.box, "padding"));
  const offset = margin.offset;
  return {
    x: px(box.x - offset), y: px(box.y - offset),
    width: px(Math.max(0, box.width + offset * 2)), height: px(Math.max(0, box.height + offset * 2)),
  };
}

// ---------------------------------------------------------------------------
// Compositing-layer readers (task 9.2; Requirement 17.2).
//
// `opacity` / `transform` / `z-index` are not yet emitted by the cascade
// generator into the ComputedStyle property table, so — exactly as `border` is
// read above — they are narrowed defensively off ComputedStyle's open
// `[k: string]: unknown` index signature. A plain real-cascade document carries
// none of them, so {@link readLayer} returns `null` and {@link readZIndex}
// returns 0, leaving the emitted command stream byte-for-byte unchanged. Wiring
// these as real generated properties is a PENDING generator extension; once it
// lands these readers consume the typed fields with no change to paint.
// ---------------------------------------------------------------------------

/** Narrow one `<length>`/`<number>`/`<percent>` token to px against `base`. */
function transformLen(tok: string, base: number): number | null {
  const t = tok.trim().toLowerCase();
  if (t.endsWith("%")) {
    const n = Number(t.slice(0, -1));
    return Number.isFinite(n) ? (n / 100) * base : null;
  }
  const pxm = /^(-?\d+(?:\.\d+)?)(px)?$/.exec(t);
  if (pxm !== null) return Number(pxm[1]);
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** Narrow an `<angle>` token to radians (`deg`/`rad`/`grad`/`turn`). */
function transformAngle(tok: string): number | null {
  const m = /^(-?\d+(?:\.\d+)?)(deg|rad|grad|turn)?$/.exec(tok.trim().toLowerCase());
  if (m === null) return null;
  const n = Number(m[1]);
  switch (m[2] ?? "deg") {
    case "deg": return (n * Math.PI) / 180;
    case "rad": return n;
    case "grad": return (n * Math.PI) / 200;
    case "turn": return n * 2 * Math.PI;
    default: return null;
  }
}

/**
 * The individual transform properties (CSS Transforms L2): `translate`,
 * `rotate`, `scale` — each a raw string in the computed style (`none` initial).
 * 2D subset: a 3D `rotate` axis (x/y or arbitrary vector) yields `null` rather
 * than a wrong 2D matrix. `%` translate resolves against the border box.
 */
function individualTransform(style: ComputedStyle, box: Rect): Matrix | null {
  const bw = Number(box.width);
  const bh = Number(box.height);
  const translateV = style["translate"];
  const rotateV = style["rotate"];
  const scaleV = style["scale"];
  let acc: Matrix | null = null;
  const fold = (m: Matrix): void => {
    acc = acc === null ? m : mulMatrix(acc, m);
  };
  if (typeof translateV === "string" && translateV.trim() !== "" && translateV.trim() !== "none") {
    const toks = translateV.trim().split(/\s+/);
    const x = transformLen(toks[0] ?? "0", bw);
    const y = toks.length >= 2 ? transformLen(toks[1] ?? "0", bh) : 0;
    if (x !== null && y !== null) fold([1, 0, 0, 1, x, y]);
  }
  if (typeof rotateV === "string" && rotateV.trim() !== "" && rotateV.trim() !== "none") {
    const toks = rotateV.trim().split(/\s+/);
    let angle: number | null = null;
    if (toks.length === 1) {
      angle = transformAngle(toks[0]!);
    } else if (toks.length === 2 && toks[0] === "z") {
      angle = transformAngle(toks[1]!);
    } else if (toks.length === 4) {
      // `x y z <angle>`: only the z axis (0 0 1) is a 2D rotation.
      if (toks[0] === "0" && toks[1] === "0") angle = transformAngle(toks[3]!);
    }
    if (angle !== null) {
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      fold([cos, sin, -sin, cos, 0, 0]);
    }
  }
  if (typeof scaleV === "string" && scaleV.trim() !== "" && scaleV.trim() !== "none") {
    const toks = scaleV.trim().split(/\s+/);
    const sx = toks[0] === "none" ? 1 : Number(toks[0]);
    const sy = toks.length >= 2 ? (toks[1] === "none" ? 1 : Number(toks[1])) : sx;
    if (Number.isFinite(sx) && Number.isFinite(sy)) fold([sx, 0, 0, sy, 0, 0]);
  }
  return acc;
}

/**
 * Resolve `transform-origin` to an absolute point inside `borderBox`
 * (CSS Transforms §4: offset from the reference box's top-left; keywords
 * `left/center/right/top/bottom`, lengths and `%` of the box's size; default
 * `50% 50%` — the centre). A single token sets x unless it is a y-axis
 * keyword; two tokens order as (x, y) unless the first is a y-axis keyword or
 * the second an x-axis one. A third (z) token is ignored — 2D only.
 */
function readTransformOrigin(
  value: unknown,
  box: Rect,
): { readonly x: number; readonly y: number } {
  const bx = Number(box.x);
  const by = Number(box.y);
  const bw = Number(box.width);
  const bh = Number(box.height);
  const cx = bx + bw / 2;
  const cy = by + bh / 2;
  if (typeof value !== "string" || value.trim() === "") {
    return { x: cx, y: cy };
  }
  const isXKw = (t: string): boolean => t === "left" || t === "right";
  const isYKw = (t: string): boolean => t === "top" || t === "bottom";
  const resolveTok = (t: string, axis: "x" | "y"): number | null => {
    const base = axis === "x" ? bw : bh;
    const off = axis === "x" ? bx : by;
    switch (t) {
      case "left": case "top": return off;
      case "center": return off + base / 2;
      case "right": case "bottom": return off + base;
      default: break;
    }
    const len = transformLen(t, base);
    return len === null ? null : off + len;
  };
  const toks = value.trim().toLowerCase().split(/\s+/).slice(0, 3);
  let xTok = "center";
  let yTok = "center";
  if (toks.length === 1) {
    if (isYKw(toks[0]!)) {
      yTok = toks[0]!;
    } else {
      xTok = toks[0]!;
    }
  } else {
    if (isYKw(toks[0]!) || isXKw(toks[1]!)) {
      yTok = toks[0]!;
      xTok = toks[1]!;
    } else {
      xTok = toks[0]!;
      yTok = toks[1]!;
    }
  }
  const x = resolveTok(xTok, "x");
  const y = resolveTok(yTok, "y");
  return { x: x ?? cx, y: y ?? cy };
}

/** A resolved compositing layer: its opacity, transform, and filter for `push-layer`. */
interface LayerProps {
  readonly opacity: number;
  readonly transform: Matrix;
  readonly filter: string | undefined;
}

/**
 * Resolve a fragment's compositing layer from its style, or `null` when the
 * fragment establishes no layer (the common case). A layer is established when
 * the style carries an `opacity` < 1, a non-identity `transform`, OR a non-`none`
 * `filter`. The returned `opacity` is clamped to `0..1`, `transform` is a fresh
 * 6-tuple, and `filter` is the raw functions string (or `undefined`), so the
 * emitted `push-layer` command holds only plain values (Req 3.5).
 */
function readLayer(style: ComputedStyle, transform: Matrix | null, masked = false): LayerProps | null {
  const opacity = readOpacity(style["opacity"]);
  const filter = readFilter(style["filter"]);
  const hinted = willChangePromotesLayer(style["willChange"]);
  const hasOpacity = opacity < 1;
  const hasTransform = transform !== null;
  if (!hasOpacity && !hasTransform && filter === undefined && !hinted && !masked) {
    return null; // establishes no layer.
  }
  return {
    opacity: hasOpacity ? opacity : 1,
    transform: transform ?? IDENTITY_MATRIX,
    filter,
  };
}

function boxTransform(style: ComputedStyle, box: Rect): Matrix | null {
  const individual = individualTransform(style, box);
  const declared = readMatrix(style["transform"], box);
  const matrix = individual === null
    ? declared
    : declared === null ? individual : mulMatrix(individual, declared);
  return matrix === null ? null
    : originRelativeMatrix(matrix, readTransformOrigin(style["transformOrigin"], box));
}

export function fragmentTransform(fragment: Fragment, style: ComputedStyle | null, x: number, y: number): Matrix | null {
  const css = style === null || (style["transform"] ?? "none") === "none" &&
    (style["translate"] ?? "none") === "none" && (style["rotate"] ?? "none") === "none" &&
    (style["scale"] ?? "none") === "none" ? null : boxTransform(style, projectRect(fragment.box.borderBox, x, y));
  const coordinates = fragment.coordinateTransform;
  return coordinates === undefined ? css : mulMatrix(originRelativeMatrix(coordinates, { x, y }), css ?? IDENTITY_MATRIX);
}

function intersectBounds(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return {
    x: px(x),
    y: px(y),
    width: px(Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x)),
    height: px(Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y)),
  };
}

export function scrollableOverflowBounds(
  tree: FragmentTree,
  root: Fragment,
  styleOf: (id: NodeId) => ComputedStyle | null,
): Rect {
  const clipped = (value: unknown): boolean =>
    value === "clip" || value === "hidden" || value === "auto" || value === "scroll";
  const descendants = (parent: Fragment): Rect | null => {
    let bounds: Rect | null = null;
    for (const id of parent.children) {
      const fragment = tree.fragments.get(id);
      if (fragment === undefined) continue;
      const style = fragment.paintStyle ?? styleOf(fragment.node);
      const { borderBox, marginBox } = fragment.box;
      let overflow = borderBox;
      const axes = style === null ? undefined : overflowAxes(style);
      const clipX = fragment.clipToContentBox === true || clipped(axes?.x);
      const clipY = fragment.clipToContentBox === true || clipped(axes?.y);
      const clip = fragment.clipToContentBox === true ? fragment.box.contentBox :
        style !== null && (clipX || clipY) ? overflowClipRect(fragment, style) : undefined;
      const clipWithinBorder = clip !== undefined && clipX && clipY && clip.x >= borderBox.x && clip.y >= borderBox.y &&
        clip.x + clip.width <= borderBox.x + borderBox.width && clip.y + clip.height <= borderBox.y + borderBox.height;
      if (!clipWithinBorder) {
        const contents = descendants(fragment);
        if (contents !== null) {
          const local = projectRect(contents, marginBox.x, marginBox.y, IDENTITY_MATRIX);
          const left = clip !== undefined && clipX ? Math.max(local.x, clip.x) : local.x;
          const top = clip !== undefined && clipY ? Math.max(local.y, clip.y) : local.y;
          const right = clip !== undefined && clipX ? Math.min(local.x + local.width, clip.x + clip.width) : local.x + local.width;
          const bottom = clip !== undefined && clipY ? Math.min(local.y + local.height, clip.y + clip.height) : local.y + local.height;
          if (right >= left && bottom >= top) {
            overflow = unionRect(overflow, { x: px(left), y: px(top), width: px(right - left), height: px(bottom - top) })!;
          }
        }
      }
      const transform = fragmentTransform(fragment, style, 0, 0);
      bounds = unionRect(bounds, transform === null ? overflow : projectRect(overflow, 0, 0, transform));
    }
    return bounds;
  };
  const { paddingBox, contentBox, marginBox } = root.box;
  const contents = descendants(root);
  let bounds = contents === null ? paddingBox
    : unionRect(paddingBox, projectRect(contents, marginBox.x, marginBox.y, IDENTITY_MATRIX))!;
  if (root.scrollFlowBounds !== undefined) {
    const flow = root.scrollFlowBounds;
    const left = contentBox.x - paddingBox.x;
    const top = contentBox.y - paddingBox.y;
    const right = paddingBox.x + paddingBox.width - contentBox.x - contentBox.width;
    const bottom = paddingBox.y + paddingBox.height - contentBox.y - contentBox.height;
    bounds = unionRect(bounds, {
      x: px(marginBox.x + flow.x - left),
      y: px(marginBox.y + flow.y - top),
      width: px(flow.width + left + right),
      height: px(flow.height + top + bottom),
    })!;
  }
  return bounds;
}

function bandChildren(ids: readonly FragmentId[], entries: Float64Array, top: number, bottom: number): readonly FragmentId[] {
  const leaves = entries.length / 4;
  const result: FragmentId[] = [];
  const visit = (at: number): void => {
    if (entries[2 * at]! >= bottom || entries[2 * at + 1]! <= top) return;
    if (at < leaves) {
      visit(at * 2);
      visit(at * 2 + 1);
    } else {
      const start = (at - leaves) * 8;
      for (let j = start; j < Math.min(start + 8, ids.length); j++) result.push(ids[j]!);
    }
  };
  visit(1);
  return result.length === ids.length ? ids : result;
}

const sourceOrders = new WeakMap<object, Map<NodeId, number>>();
const viewportBands = new WeakMap<object, WeakMap<readonly FragmentId[], Float64Array>>();
const plainPaintStyles = new WeakMap<ComputedStyle, boolean>();
const stackingStyles = new WeakMap<ComputedStyle, boolean>();

function simplePaint(style: ComputedStyle): boolean {
  return (style["boxShadow"] ?? "none") === "none" && plainGeometry(style);
}

function plainGeometry(style: ComputedStyle): boolean {
  const cached = plainPaintStyles.get(style);
  if (cached !== undefined) return cached;
  const simple = (style["transform"] ?? "none") === "none" && (style["translate"] ?? "none") === "none" &&
    (style["rotate"] ?? "none") === "none" && (style["scale"] ?? "none") === "none" &&
    (style["maskImage"] ?? style["mask"] ?? "none") === "none" &&
    (style["outlineStyle"] ?? "none") === "none" && !readLayer(style, null);
  if (Object.isFrozen(style)) plainPaintStyles.set(style, simple);
  return simple;
}

function establishesPaintStackingContext(style: ComputedStyle): boolean {
  const cached = stackingStyles.get(style);
  if (cached !== undefined) return cached;
  const stacked = createsStack(style);
  if (Object.isFrozen(style)) stackingStyles.set(style, stacked);
  return stacked;
}

function createsStack(style: ComputedStyle): boolean {
  if (Array.isArray(style["transform"]) || readOpacity(style["opacity"]) < 1 || style["isolation"] === "isolate") return true;
  for (const name of ["translate", "rotate", "scale", "filter", "backdropFilter", "clipPath", "maskImage"]) {
    if (readFilter(style[name]) !== undefined) return true;
  }
  const blend = style["mixBlendMode"];
  if (typeof blend === "string" && blend !== "normal") return true;
  if (typeof style["perspective"] === "number" && style["perspective"] > 0) return true;
  const contain = style["contain"];
  if (typeof contain === "string" && /(?:^|\s)(?:layout|paint|strict|content)(?:$|\s)/.test(contain)) return true;
  const willChange = style["willChange"];
  return typeof willChange === "string" && willChange.split(",").some(hint => /^(?:transform|translate|rotate|scale|opacity|filter|backdrop-filter|perspective|clip-path|mask-image|mix-blend-mode|isolation)$/.test(hint.trim()));
}

function walkPaintTree<State>(
  tree: FragmentTree,
  styleOf: (node: NodeId) => ComputedStyle,
  dom: DomTree | undefined,
  initial: State,
  visit: (
    id: FragmentId,
    fragment: Fragment,
    style: ComputedStyle,
    state: State,
    children: (state: State, boundary: boolean) => void,
  ) => void,
  visible?: (ids: readonly FragmentId[], state: State) => readonly FragmentId[],
  viewportIndex?: object,
): void {
  type Positioned = { id: FragmentId; state: State };
  let sourceOrder = viewportIndex ? sourceOrders.get(viewportIndex) : undefined;
  const orderOf = (id: FragmentId): number => {
    if (sourceOrder === undefined && dom !== undefined) {
      const order = new Map<NodeId, number>();
      const reordered = new Map<NodeId, readonly FragmentId[]>();
      for (const fragment of tree.fragments.values()) {
        if (fragment.paintChildren === undefined) continue;
        const { display } = fragment.paintStyle ?? styleOf(fragment.node);
        if (display === "flex" || display === "inline-flex" || display === "grid" || display === "inline-grid") {
          reordered.set(fragment.node, fragment.paintChildren);
        }
      }
      const add = (id: NodeId): void => {
        if (order.has(id)) return;
        const node = dom.nodes.get(id);
        if (node === undefined) return;
        order.set(id, order.size);
        for (const child of reordered.get(id) ?? []) {
          const fragment = tree.fragments.get(child);
          if (fragment !== undefined) add(fragment.node);
        }
        if (node.shadow !== undefined) add(node.shadow);
        for (const child of node.children) add(child);
      };
      add(dom.root);
      sourceOrder = order;
      if (viewportIndex) sourceOrders.set(viewportIndex, order);
    }
    const node = tree.fragments.get(id)?.node;
    return node === undefined ? 0 : sourceOrder?.get(node) ?? 0;
  };
  type Item = { id: FragmentId; fragment: Fragment; style: ComputedStyle; z: number };
  const pool: Item[][] = [];
  const leaf = (): void => {};
  const walk = (id: FragmentId, state: State, pending?: Positioned[], item?: Item): void => {
    const fragment = item?.fragment ?? tree.fragments.get(id);
    if (fragment === undefined) return;
    const style = item?.style ?? fragment.paintStyle ?? styleOf(fragment.node);
    const position = style["position"];
    const positioned = position === "relative" || position === "absolute" || position === "fixed" || position === "sticky";
    const stacked = positioned || (dom?.nodes.get(fragment.node)?.kind === "element" && establishesPaintStackingContext(style));
    const z = item?.z ?? readZIndex(style);
    if (pending !== undefined && stacked && z === 0 && fragment.paintStyle === undefined) {
      pending.push({ id, state });
      return;
    }
    const all = fragment.paintChildren ?? fragment.children;
    if (!all.length) {
      visit(id, fragment, style, state, leaf);
      return;
    }
    visit(id, fragment, style, state, (childState, boundary) => {
      const ids = visible && all.length >= 48 ? visible(all, childState) : all;
      if (!ids.length) return;
      const shareable = pending !== undefined && !boundary && !stacked && fragment.paintStyle === undefined &&
        style["isolation"] !== "isolate" && z === 0;
      if (ids.length === 1) {
        walk(ids[0]!, childState, shareable ? pending : undefined);
        return;
      }
      const children = ids.length <= 64 ? pool.pop() ?? [] : undefined;
      let count = 0;
      let ordered = true;
      let previous = -Infinity;
      let positive = 0;
      for (const childId of ids) {
        const child = tree.fragments.get(childId);
        if (!child) continue;
        const childStyle = child.paintStyle ?? styleOf(child.node);
        const childZ = readZIndex(childStyle);
        if (childZ < previous) ordered = false;
        if (childZ > 0) positive++;
        previous = childZ;
        if (!children) continue;
        const slot = children[count];
        if (slot) {
          slot.id = childId;
          slot.fragment = child;
          slot.style = childStyle;
          slot.z = childZ;
        } else children.push({ id: childId, fragment: child, style: childStyle, z: childZ });
        count++;
      }
      let sequence = ids;
      if (children) {
        if (count !== children.length) children.length = count;
        if (!ordered) children.sort((a, b) => a.z - b.z);
      } else if (!ordered) {
        sequence = ids.map(id => {
          const child = tree.fragments.get(id);
          return { id, z: child ? readZIndex(child.paintStyle ?? styleOf(child.node)) : 0 };
        }).sort((a, b) => a.z - b.z).map(child => child.id);
      }
      const length = children?.length ?? sequence.length;
      const split = length - positive;
      const shared = shareable && !positive;
      const positionedChildren = dom === undefined ? undefined : shared ? pending : [];
      for (let i = 0; i < split; i++) {
        const entry = children?.[i];
        walk(entry?.id ?? sequence[i]!, childState, positionedChildren, entry);
      }
      if (!shared && positionedChildren?.length) {
        if (positionedChildren.length > 1) positionedChildren.sort((a, b) => orderOf(a.id) - orderOf(b.id));
        for (const child of positionedChildren) walk(child.id, child.state);
      }
      for (let i = split; i < length; i++) {
        const entry = children?.[i];
        walk(entry?.id ?? sequence[i]!, childState, undefined, entry);
      }
      if (children && pool.length < 32) pool.push(children);
    });
  };
  walk(tree.root, initial);
}

export function walkViewportBounds(
  tree: FragmentTree,
  styleOf: (node: NodeId) => ComputedStyle,
  visit: (id: FragmentId, fragment: Fragment, style: ComputedStyle, x: number, y: number, width: number, height: number,
    clip: Rect | undefined, fixed: boolean) => void,
): void {
  const offsets = tree.scrollOffsets;
  const walk = (id: FragmentId, x: number, y: number, matrix: Matrix, clip: Rect | undefined,
    rootChild: boolean, fixed: boolean): void => {
    const fragment = tree.fragments.get(id);
    if (!fragment) return;
    const style = fragment.paintStyle ?? styleOf(fragment.node);
    const ox = x + (fragment.paintOffset?.x ?? 0);
    const oy = y + (fragment.paintOffset?.y ?? 0);
    const transform = fragmentTransform(fragment, style, ox, oy);
    const world = transform === null ? matrix : mulMatrix(matrix, transform);
    const pinned = fixed || rootChild && style["position"] === "fixed";
    const box = fragment.box;
    const border = box.borderBox;
    if (world === IDENTITY_MATRIX) {
      visit(id, fragment, style, ox + border.x, oy + border.y, border.width, border.height, clip, pinned);
    } else {
      const bounds = projectRect(border, ox, oy, world);
      visit(id, fragment, style, bounds.x, bounds.y, bounds.width, bounds.height, clip, pinned);
    }
    const children = fragment.paintChildren ?? fragment.children;
    if (!children.length) return;
    const crop = childClipBox(fragment, style, tree);
    if (crop) {
      const bounds = projectRect(crop, ox, oy, world);
      clip = clip ? intersectBounds(clip, bounds) : bounds;
    }
    const scroll = fragment.paintStyle === undefined ? offsets?.get(fragment.node) : undefined;
    const left = ox + box.marginBox.x - (scroll?.x ?? 0);
    const top = oy + box.marginBox.y - (scroll?.y ?? 0);
    for (let i = 0; i < children.length; i++) walk(children[i]!, left, top, world, clip, id === tree.root, pinned);
  };
  walk(tree.root, 0, 0, IDENTITY_MATRIX, undefined, false, false);
}

function childClipBox(fragment: Fragment, style: ComputedStyle, tree: FragmentTree): Rect | undefined {
  if (fragment.clipToContentBox === true) return fragment.box.contentBox;
  if (fragment.inlineBoxes === undefined && fragment.node !== tree.viewportOverflowSource && readClips(style)) {
    return overflowClipRect(fragment, style);
  }
  return;
}

export function walkPaintBounds(
  tree: FragmentTree,
  styleOf: (node: NodeId) => ComputedStyle,
  visit: (id: FragmentId, fragment: Fragment, bounds: Rect, clip: Rect | undefined, viewportFixed: boolean, style: ComputedStyle) => void,
  dom?: DomTree,
): void {
  walkProjectedPaintBounds(tree, styleOf, visit, dom);
}

function insidePaintAxis(value: number, start: number, end: number, projected: boolean): boolean {
  const tolerance = projected ? 8 * Number.EPSILON * Math.max(1, Math.abs(value), Math.abs(start), Math.abs(end)) : 0;
  return value >= start - tolerance && value < end - tolerance;
}

function pointInPaintBox(x: number, y: number, box: Rect, radius: number, projected: boolean): boolean {
  const right = box.x + box.width;
  const bottom = box.y + box.height;
  if (!insidePaintAxis(x, box.x, right, projected) || !insidePaintAxis(y, box.y, bottom, projected)) return false;
  const corner = Math.min(radius, box.width / 2, box.height / 2);
  if (corner <= 0) return true;
  const dx = x - Math.max(box.x + corner, Math.min(x, right - corner));
  const dy = y - Math.max(box.y + corner, Math.min(y, bottom - corner));
  return dx * dx + dy * dy <= corner * corner;
}

function walkProjectedPaintBounds(
  tree: FragmentTree,
  styleOf: (node: NodeId) => ComputedStyle,
  visit: (id: FragmentId, fragment: Fragment, bounds: Rect, clip: Rect | undefined, viewportFixed: boolean, style: ComputedStyle,
    localX: number, localY: number, world: Matrix, originX: number, originY: number) => void,
  dom?: DomTree,
  point?: { x: number; y: number },
  viewportIndex?: object,
): void {
  type State = { x: number; y: number; matrix: Matrix; clip: Rect | undefined; viewportChild: boolean; viewportFixed: boolean };
  const initial = { x: 0, y: 0, matrix: IDENTITY_MATRIX, clip: undefined, viewportChild: false, viewportFixed: false };
  const bands = point && viewportIndex ? viewportBands.get(viewportIndex) : undefined;
  walkPaintTree<State>(tree, styleOf, dom, initial,
    (id, fragment, style, state, children) => {
      const box = fragment.box;
      const ox = state.x + (fragment.paintOffset?.x ?? 0);
      const oy = state.y + (fragment.paintOffset?.y ?? 0);
      const local = projectRect(box.borderBox, ox, oy, IDENTITY_MATRIX);
      const transform = fragmentTransform(fragment, style, ox, oy);
      const layer = dom === undefined || !(fragment.paintChildren ?? fragment.children).length
        ? null : readLayer(style, transform, maskImageSource(style) !== null);
      const world = transform === null ? state.matrix : mulMatrix(state.matrix, transform);
      const radius = dom !== undefined || point !== undefined ? readBorderRadius(style, local.width, local.height) : 0;
      let x = point?.x ?? 0;
      let y = point?.y ?? 0;
      const projected = point !== undefined && world !== IDENTITY_MATRIX;
      if (projected) {
        const inverse = invertMatrix(world);
        if (inverse === null) return;
        const [a, b, c, d, e, f] = inverse;
        const transformedX = a * x + c * y + e;
        y = b * x + d * y + f;
        x = transformedX;
      }
      const viewportFixed = state.viewportFixed || (state.viewportChild && style["position"] === "fixed");
      let hitBox: Rect | undefined = box.borderBox;
      if (point !== undefined) {
        if (fragment.inlineBoxes === undefined) {
          if (!pointInPaintBox(x, y, local, radius, projected)) hitBox = undefined;
        } else hitBox = fragment.inlineBoxes.find(({ box: piece }) => {
          const rect = projectRect(piece.borderBox, ox, oy);
          return pointInPaintBox(x, y, rect, readBorderRadius(style, rect.width, rect.height), projected);
        })?.box.borderBox;
      }
      if (hitBox !== undefined) {
        const bounds = world === IDENTITY_MATRIX && hitBox === box.borderBox ? local : projectRect(hitBox, ox, oy, world);
        visit(id, fragment, bounds, state.clip, viewportFixed, style, x - ox, y - oy, world, ox, oy);
      }
      if (!(fragment.paintChildren ?? fragment.children).length) return;
      let childClip = state.clip;
      const clipBox = childClipBox(fragment, style, tree);
      const clips = clipBox !== undefined;
      if (clipBox) {
        const localClip = projectRect(clipBox, ox, oy, IDENTITY_MATRIX);
        if (point !== undefined && !pointInPaintBox(x, y, localClip, radius, projected)) return;
        const clipBounds = projectRect(localClip, 0, 0, world);
        childClip = childClip === undefined ? clipBounds : intersectBounds(childClip, clipBounds);
      }
      const scroll = fragment.paintStyle === undefined ? tree.scrollOffsets?.get(fragment.node) : undefined;
      children({
        x: ox + box.marginBox.x - (scroll?.x ?? 0),
        y: oy + box.marginBox.y - (scroll?.y ?? 0),
        matrix: world,
        clip: childClip,
        viewportChild: id === tree.root,
        viewportFixed,
      }, clips || layer !== null || fragment.coordinateTransform !== undefined || radius > 0);
    }, bands && point ? (ids, state) => {
      const entries = state.matrix === IDENTITY_MATRIX && bands.get(ids);
      if (!entries) return ids;
      const local = point.y - state.y;
      return bandChildren(ids, entries, local - 1, local + 1);
    } : undefined, viewportIndex);
}

function walkPaintedHits(
  tree: FragmentTree,
  styleOf: (node: NodeId) => ComputedStyle,
  x: number,
  y: number,
  dom: DomTree | undefined,
  visit: (node: NodeId, bounds: Rect, fragment: Fragment, localX: number, localY: number) => void,
  viewportIndex?: object,
): void {
  walkProjectedPaintBounds(tree, styleOf, (_id, fragment, bounds, _clip, _fixed, style, localX, localY) => {
    if (fragment.paintStyle !== undefined && fragment.pseudoOwner === undefined) return;
    if (style["pointerEvents"] === "none" || style["visibility"] === "hidden" || style["visibility"] === "collapse") return;
    visit(fragment.pseudoOwner ?? fragment.node, bounds, fragment, localX, localY);
  }, dom, { x, y }, viewportIndex);
}

function textCaretAtPoint(fragment: Fragment, localX: number, localY: number): number | undefined {
  const field = fragment.controlText;
  const run = field?.run ?? fragment.text;
  const ranges = run?.ranges;
  if (ranges === undefined || ranges.length === 0) return undefined;
  const vertical = run?.advanceAxis === "y";
  const x = localX - fragment.box.contentBox.x - (field?.rect.x ?? 0);
  const y = localY - fragment.box.contentBox.y - (field?.rect.y ?? 0);
  const inline = vertical ? y : x;
  const block = vertical ? x : y;
  let blockDistance = Infinity;
  let inlineDistance = Infinity;
  let caret: number | undefined;
  for (const { rect, start, end, reverse } of ranges) {
    const origin = vertical ? rect.x : rect.y;
    const depth = vertical ? rect.width : rect.height;
    const lineDistance = Math.max(origin - block, block - origin - depth, 0);
    if (lineDistance > blockDistance) continue;
    const first = vertical ? rect.y : rect.x;
    const last = first + (vertical ? rect.height : rect.width);
    const chooseLast = Math.abs(inline - last) < Math.abs(inline - first);
    const distance = Math.abs(inline - (chooseLast ? last : first));
    if (lineDistance === blockDistance && distance >= inlineDistance) continue;
    blockDistance = lineDistance;
    inlineDistance = distance;
    caret = chooseLast !== reverse ? end : start;
  }
  return caret;
}

export function hitTestPaintBounds(
  tree: FragmentTree,
  styleOf: (node: NodeId) => ComputedStyle,
  x: number,
  y: number,
  dom?: DomTree,
  resolveCaret = false,
  resolveContentPoint = false,
  viewportIndex?: object,
): (Rect & { node: NodeId; caret?: number; contentPoint?: { x: number; y: number } }) | null {
  let hit: ReturnType<typeof hitTestPaintBounds> = null;
  walkPaintedHits(tree, styleOf, x, y, dom, (node, bounds, fragment, localX, localY) => {
    const caret = resolveCaret ? textCaretAtPoint(fragment, localX, localY) : undefined;
    const content = fragment.box.contentBox;
    const contentPoint = resolveContentPoint && localX >= content.x && localY >= content.y &&
      localX < content.x + content.width && localY < content.y + content.height
      ? { x: localX - content.x, y: localY - content.y } : undefined;
    hit = { node, ...bounds, ...(caret === undefined ? {} : { caret }), ...(contentPoint === undefined ? {} : { contentPoint }) };
  }, viewportIndex);
  return hit;
}

export function hitTestTextCaret(
  tree: FragmentTree, styleOf: (node: NodeId) => ComputedStyle, x: number, y: number, dom: DomTree,
): { readonly node: NodeId; readonly caret: number } | null {
  const hit = hitTestPaintBounds(tree, styleOf, x, y, dom, true);
  if (hit === null) return null;
  if (hit.caret !== undefined) return { node: hit.node, caret: hit.caret };
  const target = dom.nodes.get(hit.node);
  if (target?.tag === "audio" || target?.tag === "video") {
    const parent = target.parent === null ? undefined : dom.nodes.get(target.parent);
    if (parent !== undefined) return { node: parent.id, caret: parent.children.indexOf(target.id) };
  }
  if (target === undefined || target.children.length === 0) return { node: hit.node, caret: 0 };
  let best: { node: NodeId; caret: number } = { node: hit.node, caret: 0 };
  let bestDistance = Infinity;
  walkProjectedPaintBounds(tree, styleOf, (_id, fragment, bounds, clip, _fixed, style, _x, _y, matrix, ox, oy) => {
    if (!fragment.text || fragment.node < 0) return;
    if (style["visibility"] === "hidden" || style["visibility"] === "collapse") return;
    let ancestor: NodeId | null = fragment.node;
    while (ancestor !== null && ancestor !== hit.node) ancestor = dom.nodes.get(ancestor)?.parent ?? null;
    if (ancestor === null || !fragment.text.ranges) return;
    const visible = clip === undefined ? bounds : intersectBounds(bounds, clip);
    if (visible.width <= 0 || visible.height <= 0) return;
    const dx = Math.max(visible.x - x, x - visible.x - visible.width, 0);
    const dy = Math.max(visible.y - y, y - visible.y - visible.height, 0);
    const distance = dx * dx + dy * dy;
    if (distance > bestDistance) return;
    const inverse = invertMatrix(matrix);
    if (inverse === null) return;
    const [a, b, c, d, e, f] = inverse;
    const caret = textCaretAtPoint(fragment, a * x + c * y + e - ox, b * x + d * y + f - oy);
    if (caret === undefined) return;
    bestDistance = distance;
    best = { node: fragment.node, caret };
  }, dom);
  return best;
}

export function hitTestPaintNodes(
  tree: FragmentTree,
  styleOf: (node: NodeId) => ComputedStyle,
  x: number,
  y: number,
  dom?: DomTree,
): NodeId[] {
  const hits: NodeId[] = [];
  walkPaintedHits(tree, styleOf, x, y, dom, (node) => { hits.push(node); });
  return hits.reverse();
}

/**
 * Properties whose `will-change` hint promotes a compositing layer.
 * `scroll-position` and `contents` are included so a scroll-driven animation
 * has a layer before the first frame, not only `transform` / `opacity` / `filter`.
 */
const WILL_CHANGE_LAYER: ReadonlySet<string> = new Set([
  "transform",
  "opacity",
  "filter",
  "backdrop-filter",
  "perspective",
  "scroll-position",
  "contents",
]);

/** `will-change` promotes a layer for compositing and scroll-timeline hints. */
function willChangePromotesLayer(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return value.split(",").some((part) => WILL_CHANGE_LAYER.has(part.trim().toLowerCase()));
}

/** Narrow a `filter` field to a non-empty functions string, or `undefined`. */
function readFilter(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" || trimmed === "none" ? undefined : trimmed;
}

/** Narrow an `unknown` `opacity` to a `0..1` number; absent/invalid ⇒ 1 (opaque). */
function readOpacity(value: unknown): number {
  if (typeof value !== "number" || Number.isNaN(value)) {
    return 1;
  }
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * Narrow an `unknown` `transform` to a fresh affine {@link Matrix}, or `null`
 * when absent / not a well-formed 6-number tuple. A tuple equal to the identity
 * also returns `null` (no layer needed). Accepts a 6-element number array (the
 * `matrix(a,b,c,d,e,f)` form).
 */
export function resolveCssTransformMatrix(value: unknown, width: number, height: number): Matrix | null {
  if (!Array.isArray(value) || (value.length !== 6 && value.length !== 10)) {
    return null;
  }
  const m: number[] = [];
  for (const entry of value) {
    if (typeof entry !== "number" || !Number.isFinite(entry)) {
      return null;
    }
    m.push(entry);
  }
  return [
    m[0]!, m[1]!, m[2]!, m[3]!,
    m[4]! + (m[6] ?? 0) * width + (m[8] ?? 0) * height,
    m[5]! + (m[7] ?? 0) * width + (m[9] ?? 0) * height,
  ];
}

function readMatrix(value: unknown, box: Rect): Matrix | null {
  const matrix = resolveCssTransformMatrix(value, box.width, box.height);
  if (matrix === null) return null;
  // An identity transform establishes no layer.
  let identity = true;
  for (let i = 0; i < 6; i += 1) {
    if (matrix[i] !== IDENTITY_MATRIX[i]) {
      identity = false;
      break;
    }
  }
  return identity ? null : matrix;
}

/**
 * Narrow an `unknown` `z-index` to an integer (default 0 / `auto`). Used to
 * order sibling paint within a stacking context (Req 17.2). A non-integer or
 * absent value is the initial `auto`, modelled as 0.
 */
function readZIndex(style: ComputedStyle): number {
  const value = style["zIndex"];
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  return 0;
}
