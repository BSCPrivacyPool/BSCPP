/**
 * Chunked queryFilter for Deposit + PoolReset — avoids RPC log range limits on BSC.
 * Retries on -32005 rate limit; withdraw fast-path uses indexed commitment filter.
 */
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isRetryableLogError(err) {
  const msg = String(
    err?.message || err?.shortMessage || err?.info?.error?.message || err || ""
  ).toLowerCase();
  const code = err?.code ?? err?.error?.code ?? err?.info?.error?.code;
  return (
    code === -32005 ||
    code === "BAD_DATA" ||
    code === "TIMEOUT" ||
    code === "SERVER_ERROR" ||
    msg.includes("rate limit") ||
    msg.includes("missing response") ||
    msg.includes("timeout") ||
    msg.includes("too many requests")
  );
}

async function queryFilterWithRetry(pool, filter, from, to, maxRetries = 4) {
  let lastErr;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await pool.queryFilter(filter, from, to);
    } catch (err) {
      lastErr = err;
      if (!isRetryableLogError(err) || attempt === maxRetries - 1) throw err;
      await sleep(400 * (attempt + 1) + Math.floor(Math.random() * 200));
    }
  }
  throw lastErr;
}

async function queryPoolEventsInChunks(pool, fromBlock, toBlock = "latest", chunkSize = 500) {
  const runner = pool.runner ?? pool.signer;
  const provider =
    runner && typeof runner.getBlockNumber === "function"
      ? runner
      : pool.runner?.provider ?? pool.provider;
  if (!provider) throw new Error("Pool contract has no provider");

  let endBlock = toBlock;
  if (endBlock === "latest") {
    endBlock = await provider.getBlockNumber();
  }

  const start = Number(fromBlock);
  endBlock = Number(endBlock);
  if (!Number.isFinite(start) || !Number.isFinite(endBlock) || start < 0 || endBlock < start) {
    throw new Error(`Invalid block range: ${fromBlock} → ${toBlock}`);
  }

  const hasPoolReset = pool.interface.hasEvent("PoolReset");
  const deposits = [];
  const resets = [];
  const totalBlocks = endBlock - start + 1;

  async function fetchChunk(blockStart, blockEnd) {
    const chunkDeposits = await queryFilterWithRetry(
      pool,
      pool.filters.Deposit(),
      blockStart,
      blockEnd
    );
    deposits.push(...chunkDeposits);
    if (hasPoolReset) {
      const chunkResets = await queryFilterWithRetry(
        pool,
        pool.filters.PoolReset(),
        blockStart,
        blockEnd
      );
      resets.push(...chunkResets);
    }
  }

  if (totalBlocks <= 4000) {
    try {
      await fetchChunk(start, endBlock);
      return { deposits, resets };
    } catch (err) {
      if (!isRetryableLogError(err)) throw err;
    }
  }

  async function queryRange(blockStart, blockEnd, size) {
    for (let cursor = blockStart; cursor <= blockEnd; cursor += size) {
      const chunkEnd = Math.min(cursor + size - 1, blockEnd);
      try {
        await fetchChunk(cursor, chunkEnd);
      } catch (err) {
        if (size > 200) {
          await queryRange(cursor, chunkEnd, Math.floor(size / 2));
        } else {
          throw err;
        }
      }
      if (cursor + size <= blockEnd) {
        await sleep(100);
      }
    }
  }

  await queryRange(start, endBlock, chunkSize);
  return { deposits, resets };
}

/**
 * Withdraw-optimized: indexed commitment lookup first; full scan only if pool has multiple deposits.
 */
async function queryPoolEventsForWithdraw(pool, fromBlock, options = {}) {
  const { commitmentHex, onProgress, chunkSize = 500 } = options;
  const hasPoolReset = pool.interface.hasEvent("PoolReset");

  if (commitmentHex) {
    onProgress?.("按 Note 精确查询存款…");
    const matched = await queryFilterWithRetry(
      pool,
      pool.filters.Deposit(commitmentHex),
      fromBlock,
      "latest"
    );
    if (!matched.length) {
      return { deposits: [], resets: [] };
    }
    const nextIndex = Number(await pool.nextIndex());
    if (nextIndex <= 1) {
      return { deposits: matched, resets: [] };
    }
    onProgress?.(`池中已有 ${nextIndex} 笔，加载 Merkle 列表…`);
  }

  const result = await queryPoolEventsInChunks(pool, fromBlock, "latest", chunkSize);
  if (!hasPoolReset) {
    result.resets = [];
  }
  return result;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    queryPoolEventsInChunks,
    queryPoolEventsForWithdraw,
    queryFilterWithRetry,
    isRetryableLogError,
  };
}

if (typeof window !== "undefined") {
  window.queryPoolEventsInChunks = queryPoolEventsInChunks;
  window.queryPoolEventsForWithdraw = queryPoolEventsForWithdraw;
}
