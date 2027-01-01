const BOLD_WEIGHT = 600;

export function needsSyntheticBold(
  requestedWeight: number | undefined,
  faceWeight: number | undefined,
  synthesisAllowed: boolean,
): boolean {
  const weight = requestedWeight ?? 400;
  return synthesisAllowed && weight >= BOLD_WEIGHT && (faceWeight ?? 400) < BOLD_WEIGHT;
}

/**
 * Synthetic italic. `italic` and `oblique` shear by the same amount the canvas
 * text path uses (`setSkewX(-0.2)`). `font-synthesis` without `style` suppresses
 * it. A face that is already italic is not detected here.
 */
export function needsSyntheticItalic(
  style: string | undefined,
  synthesisAllowed: boolean,
  faceItalic = false,
): boolean {
  return synthesisAllowed && !faceItalic && (style === "italic" || style === "oblique");
}

/** Horizontal pixel shift of one coverage row under `setSkewX(-0.2)`. Row 0 is the top. */
export function syntheticItalicShift(rowFromTop: number): number {
  const shift = Math.round(-0.2 * rowFromTop);
  return shift === 0 ? 0 : shift;
}
