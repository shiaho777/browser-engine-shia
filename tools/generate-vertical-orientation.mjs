import { readFileSync, writeFileSync } from "node:fs";

const source = "https://www.unicode.org/Public/18.0.0/ucd/VerticalOrientation.txt";
const input = process.argv[2];
const data = input === undefined
  ? await fetch(source).then((response) => {
      if (!response.ok) throw new Error(`Unicode data request failed (${response.status})`);
      return response.text();
    })
  : readFileSync(input, "utf8");
const ranges = [];
for (const line of data.split("\n")) {
  const match = /^([A-F0-9]+)(?:\.\.([A-F0-9]+))?\s*;\s*(U|Tu|Tr)\s*#/.exec(line);
  if (match === null) continue;
  const start = Number.parseInt(match[1], 16);
  const end = Number.parseInt(match[2] ?? match[1], 16);
  const kind = match[3];
  const last = ranges.at(-1);
  if (last !== undefined && last[1] + 1 === start && last[2] === kind) last[1] = end;
  else ranges.push([start, end, kind]);
}
if (ranges.length === 0) throw new Error("No Unicode vertical orientation ranges");

const hex = (value) => `0x${value.toString(16)}`;
const entries = ranges.map(([start, end, kind]) => `  [${hex(start)}, ${hex(end)}, "${kind}"],\n`);
writeFileSync(new URL("../packages/layout/src/generated/vertical-orientation.ts", import.meta.url),
  `export const VERTICAL_ORIENTATION_RANGES = [\n${entries.join("")}] as const;\n`);
