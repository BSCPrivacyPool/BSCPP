/**
 * Incremental Merkle path builder — matches on-chain MerkleTreeWithHistory insertion order.
 * Used by frontend (browser) and scripts/utils/crypto.js (Node).
 */
function buildMerklePathFromLeaves(leaves, leafIndex, levels, hash2Fn) {
  const zeros = ["0"];
  for (let i = 0; i < levels; i++) {
    zeros.push(hash2Fn(zeros[i], zeros[i]));
  }

  let layer = leaves.slice();
  const pathElements = [];
  const pathIndices = [];
  let idx = leafIndex;

  for (let level = 0; level < levels; level++) {
    const isRight = idx % 2;
    const siblingIdx = isRight ? idx - 1 : idx + 1;
    const sibling = siblingIdx < layer.length ? layer[siblingIdx] : zeros[level];
    pathElements.push(sibling);
    pathIndices.push(String(isRight));

    const next = [];
    for (let i = 0; i < Math.max(layer.length, idx + 1); i += 2) {
      const left = layer[i] !== undefined ? layer[i] : zeros[level];
      const right = layer[i + 1] !== undefined ? layer[i + 1] : zeros[level];
      next.push(hash2Fn(left, right));
    }
    layer = next;
    idx = Math.floor(idx / 2);
  }

  return { pathElements, pathIndices, root: layer[0] };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { buildMerklePathFromLeaves };
}

if (typeof window !== "undefined") {
  window.buildMerklePathFromLeaves = buildMerklePathFromLeaves;
}
