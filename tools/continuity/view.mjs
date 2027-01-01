import { readFileSync, writeFileSync } from "node:fs";
const get = file => JSON.parse(readFileSync(new URL("../live-collections/" + file + ".json", import.meta.url)));
const { results, input, segment } = get("relay");
const { gaps } = get("continuity");
const data = JSON.stringify({ gaps, times: results.map(p => p.receipts.map(f => [f.id, +f.ms.toFixed(2)])), edge: input[segment],
  start: results[0].stallStartMs, end: results[0].stallStartMs + results[0].stallMs }).replaceAll("<", "\\u003c");
const template = readFileSync(new URL("view.html", import.meta.url), "utf8");
writeFileSync(process.argv[2], template.replace("__DATA__", data));
