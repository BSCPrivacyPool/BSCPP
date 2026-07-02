/**
 * Rebuild Merkle leaves for the current pool epoch from Deposit events.
 * Legacy deployments may emit PoolReset — replay still supports that for reading old chains.
 */

function mergeDepositAndResetEvents(depositEvents, poolResetEvents) {
  const timeline = [];
  for (const e of depositEvents) {
    timeline.push({
      kind: "deposit",
      blockNumber: Number(e.blockNumber),
      logIndex: Number(e.index),
      commitment: e.args.commitment.toString(),
    });
  }
  for (const e of poolResetEvents) {
    timeline.push({
      kind: "reset",
      blockNumber: Number(e.blockNumber),
      logIndex: Number(e.index),
    });
  }
  timeline.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  return timeline;
}

function buildCurrentEpochLeaves(depositEvents, poolResetEvents) {
  const timeline = mergeDepositAndResetEvents(depositEvents, poolResetEvents);
  let leaves = [];
  for (const ev of timeline) {
    if (ev.kind === "reset") {
      leaves = [];
    } else {
      leaves.push(BigInt(ev.commitment).toString());
    }
  }
  return leaves;
}

function findLeafIndexInCurrentEpoch(depositEvents, poolResetEvents, commitmentHex) {
  const target = BigInt(commitmentHex).toString();
  const timeline = mergeDepositAndResetEvents(depositEvents, poolResetEvents);
  let leaves = [];
  let foundIndex = -1;
  for (const ev of timeline) {
    if (ev.kind === "reset") {
      leaves = [];
      foundIndex = -1;
    } else {
      const c = BigInt(ev.commitment).toString();
      if (c === target) foundIndex = leaves.length;
      leaves.push(c);
    }
  }
  return foundIndex;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    mergeDepositAndResetEvents,
    buildCurrentEpochLeaves,
    findLeafIndexInCurrentEpoch,
  };
}

if (typeof window !== "undefined") {
  window.buildCurrentEpochLeaves = buildCurrentEpochLeaves;
  window.findLeafIndexInCurrentEpoch = findLeafIndexInCurrentEpoch;
}
