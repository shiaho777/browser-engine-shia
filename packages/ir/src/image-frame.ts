/**
 * Pick the frame an animated image shows at a document time.
 *
 * `timeMs` is milliseconds since the image's timeline started (`0` is frame
 * 0). A still image is returned as-is, so a paint at time 0 keeps the decoded
 * object's identity.
 */
import type { DecodedImage } from "./display-list.js";

const views = new WeakMap<DecodedImage, Map<number, DecodedImage>>();
const timelines = new WeakMap<DecodedImage, Float64Array>();

function frameEnds(image: DecodedImage, count: number): Float64Array {
  const cached = timelines.get(image);
  if (cached !== undefined) return cached;
  const ends = new Float64Array(count);
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    const delay = image.animation?.delaysMs[i] ?? image.frames?.[i]?.delayMs ?? 0;
    total += delay > 0 ? delay : 100;
    ends[i] = total;
  }
  timelines.set(image, ends);
  return ends;
}

function viewAt(image: DecodedImage, index: number): DecodedImage {
  if (index <= 0) return image;
  let cached = views.get(image);
  if (cached === undefined) {
    cached = new Map();
    views.set(image, cached);
  }
  const existing = cached.get(index);
  if (existing !== undefined) return existing;
  const pixels = image.frames?.[index]?.pixels ?? image.animation?.pixelsAt(index);
  if (pixels === undefined) return Array.from(cached.values()).at(-1) ?? image;
  const view: DecodedImage = {
    width: image.width,
    height: image.height,
    pixels,
    ...(image.format !== undefined ? { format: image.format } : {}),
  };
  cached.set(index, view);
  if (image.animation !== undefined && cached.size > 2) {
    const oldest = cached.keys().next().value;
    if (oldest !== undefined) cached.delete(oldest);
  }
  return view;
}

/**
 * The bitmap to paint at `timeMs`. Frame 0 (and every still image) is `image`
 * itself. A later frame is a stable still view of that frame's pixels, so two
 * paints of the same frame compare equal by identity.
 */
export function presentedImage(
  image: DecodedImage,
  timeMs: number,
  nextChange?: (timeMs: number) => void,
): DecodedImage {
  const count = image.animation?.delaysMs.length ?? image.frames?.length ?? 0;
  if (count < 2) return image;
  const ends = frameEnds(image, count);
  const total = ends[ends.length - 1]!;
  const time = Number.isFinite(timeMs) && timeMs > 0 ? timeMs : 0;
  const loops = image.loopCount ?? 0;
  if (loops > 0 && time >= total * loops) return viewAt(image, count - 1);
  const elapsed = time % total;
  let first = 0;
  let last = ends.length - 1;
  while (first < last) {
    const mid = Math.floor((first + last) / 2);
    if (elapsed < ends[mid]!) last = mid;
    else first = mid + 1;
  }
  const deadline = time - elapsed + ends[first]!;
  if (loops === 0 || deadline < total * loops) nextChange?.(deadline);
  return viewAt(image, first);
}
