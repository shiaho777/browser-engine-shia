import assert from "node:assert/strict";
import test from "node:test";
import { nodeId, nodePositions } from "./index.js";

void test("irregular child positions preserve gaps, wide lists and reordered ids", () => {
  for (const count of [96, 65536]) {
    const ids = Array.from({ length: count }, (_, i) => nodeId(300 + i * 3 + (i % 5 === 3 ? 1 : 0)));
    const positions = nodePositions(ids);
    assert.equal(positions.get(ids[3]!), 3);
    assert.equal(positions.get(nodeId(309)), undefined);
    assert.equal(positions.get(nodeId(299)), undefined);
    assert.equal(positions.get(ids[count - 1]!), count - 1);
    assert.equal(nodePositions(ids), positions);
    const moved = ids.slice();
    moved[5] = nodeId(4);
    const updated = nodePositions(moved);
    assert.equal(updated.get(nodeId(4)), 5);
    assert.equal(updated.get(ids[5]!), undefined);
    assert.equal(positions.get(ids[5]!), 5);
  }
});
