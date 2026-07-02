/**
 * Privacy Pool · 多面额前端（0.1 / 0.5 / 10 / 50 BNB）
 */
const POOL_ABI = [
  "function denomination() view returns (uint256)",
  "function withdrawalAmount() view returns (uint256)",
  "function marketingFeeBps() view returns (uint256)",
  "function nullifierWithdrawalAmount(bytes32) view returns (uint256)",
  "function poolEpoch() view returns (uint256)",
  "function nullifierHashes(bytes32) view returns (bool)",
  "function isKnownRoot(uint256 root) view returns (bool)",
  "function deposit(bytes32 commitment) payable",
  "function depositWithNullifier(bytes32 commitment, bytes32 nullifierHash) payable",
  "function withdraw(bytes proof, bytes32 root, bytes32 nullifierHash, address recipient, address relayer, uint256 fee, uint256 refund)",
  "function getLastRoot() view returns (uint256)",
  "function nextIndex() view returns (uint32)",
  "function computeCommitment(uint256 nullifier, uint256 secret) view returns (uint256)",
  "event Deposit(bytes32 indexed commitment, uint32 leafIndex, uint256 timestamp)",
  "event PoolReset(uint256 indexed newEpoch)",
];

const FIELD_SIZE = BigInt(
  "21888242871839275222246405745257275088548364400416034343698204186575808495617"
);

const MAX_DEPOSIT_COUNT = 50;
const MAX_WITHDRAW_COUNT = 20;
const POOL_KEYS = ["0.1", "0.5", "10", "50"];
const EXPECTED_DENOM_WEI = {
  "0.1": "100000000000000000",
  "0.5": "500000000000000000",
  "10": "10000000000000000000",
  "50": "50000000000000000000",
};
const WASM_PATH = "build/withdraw_js/withdraw.wasm";
const ZKEY_PATH = "build/withdraw.zkey";

/** 汇编 MiMC Hasher 实测首笔 ~1.45M / 后续 ~1.09M；BSC estimateGas 失败时用 LEGACY 兜底 */
const DEPOSIT_GAS_LIMIT = 2_500_000n;
const DEPOSIT_GAS_LIMIT_LEGACY = 2_500_000n;
const WITHDRAW_GAS_LIMIT = 6_500_000n;

const CHAIN_PARAMS = {
  56: {
    chainName: "BNB Smart Chain",
    nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
    rpcUrls: [
      "https://bsc-dataseed.binance.org/",
      "https://bsc-dataseed1.binance.org/",
      "https://bsc-dataseed2.binance.org/",
      "https://bsc.publicnode.com",
    ],
    blockExplorerUrls: ["https://bscscan.com"],
  },
  97: {
    chainName: "BNB Smart Chain Testnet",
    nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
    rpcUrls: [
      "https://data-seed-prebsc-1-s1.binance.org:8545",
      "https://data-seed-prebsc-2-s1.binance.org:8545",
      "https://bsc-testnet.publicnode.com",
    ],
    blockExplorerUrls: ["https://testnet.bscscan.com"],
  },
  31337: {
    chainName: "Hardhat Local",
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: ["http://127.0.0.1:8545"],
  },
};

let globalConfig = null;
/** @type {object|null} 当前选中池的运行时配置 */
let activePool = null;
let activePoolKey = null;
let provider = null;
let signer = null;
let pool = null;
let connectedAddress = null;
let mimcSponge = null;
let Fr = null;
let lastGeneratedNotes = [];
let pendingRemoveNotes = null;
let readProvider = null;
let readPoolCache = { address: null, contract: null };
let connectInFlight = false;
let uiBusy = false;
let connectGeneration = 0;
let activeConnectGeneration = 0;
let operationInFlight = false;

function setUiBusy(busy) {
  uiBusy = busy;
  const connectBtn = $("connectBtn");
  if (connectBtn) connectBtn.disabled = busy || connectInFlight;
  document.querySelectorAll(".pool-tab").forEach((btn) => {
    btn.disabled = busy;
  });
  if (busy) {
    $("depositBtn").disabled = true;
    $("withdrawBtn").disabled = true;
    $("depositCountMinus").disabled = true;
    $("depositCountPlus").disabled = true;
  } else {
    updateActionButtons();
    if (connectedAddress && pool) {
      $("depositCountMinus").disabled = false;
      $("depositCountPlus").disabled = false;
    }
  }
}

const $ = (id) => document.getElementById(id);

function resetReadPoolCache() {
  readPoolCache = { address: null, contract: null };
}

function getReadProvider(rpcUrl) {
  const chainId = Number(globalConfig.chainId);
  if (!rpcUrl) {
    if (readProvider) return readProvider;
    const params = CHAIN_PARAMS[chainId];
    rpcUrl = params?.rpcUrls?.[0] || "https://bsc-dataseed.binance.org/";
    readProvider = new ethers.JsonRpcProvider(rpcUrl, chainId);
    return readProvider;
  }
  return new ethers.JsonRpcProvider(rpcUrl, chainId);
}

function getReadPool() {
  const addr = activePool?.privacyPool;
  if (isZeroAddress(addr)) throw new Error("当前池未配置合约地址");
  if (readPoolCache.address === addr && readPoolCache.contract) {
    return readPoolCache.contract;
  }
  const contract = new ethers.Contract(addr, POOL_ABI, getReadProvider());
  readPoolCache = { address: addr, contract };
  return contract;
}

function getRpcUrlList() {
  const chainId = Number(globalConfig.chainId);
  return CHAIN_PARAMS[chainId]?.rpcUrls?.length
    ? CHAIN_PARAMS[chainId].rpcUrls
    : ["https://bsc-dataseed.binance.org/"];
}

function hydratePoolLabelsFromConfig() {
  if (!activePool?.denomination) return;
  const denom = BigInt(activePool.denomination);
  const bps = activePool.marketingFeeBps ?? 200;
  const withdraw = activePool.withdrawalAmount
    ? BigInt(activePool.withdrawalAmount)
    : (denom * BigInt(10000 - bps)) / 10000n;
  const currency = getNativeCurrency();
  activePool.denominationLabel = `${ethers.formatEther(denom)} ${currency}`;
  activePool.withdrawalAmountLabel = `${ethers.formatEther(withdraw)} ${currency}`;
  if (!activePool.withdrawalAmount) {
    activePool.withdrawalAmount = withdraw.toString();
  }
}

function disconnectWallet() {
  signer = null;
  provider = null;
  pool = null;
  connectedAddress = null;
}

function getWritePoolAddress() {
  if (!pool) return null;
  return pool.target ?? pool.address ?? null;
}

function needsPoolReattach() {
  if (!connectedAddress || !signer || !pool || !activePool?.privacyPool) return true;
  const expected = activePool.privacyPool.toLowerCase();
  const current = String(getWritePoolAddress() || "").toLowerCase();
  return expected !== current;
}

async function assetExists(url) {
  try {
    let res = await fetch(url, { method: "HEAD", cache: "no-store" });
    if (res.ok) return true;
  } catch {
    /* HEAD 可能不被静态服务器支持 */
  }
  try {
    const res = await fetch(url, { method: "GET", headers: { Range: "bytes=0-0" }, cache: "no-store" });
    return res.ok || res.status === 206;
  } catch {
    return false;
  }
}

function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(message)), ms);
    }),
  ]);
}

function getNativeCurrency() {
  return globalConfig?.nativeCurrency || "BNB";
}

function isZeroAddress(addr) {
  return !addr || addr === ethers.ZeroAddress || /^0x0+$/i.test(addr);
}

function getPoolEntry(key) {
  const entry = globalConfig?.pools?.[key];
  if (!entry) throw new Error(`config.json 缺少 pools.${key}`);
  return entry;
}

async function loadConfig() {
  const res = await fetch("config.json", { cache: "no-store" });
  if (!res.ok) throw new Error("缺少 config.json，请按 README 填写 4 个池地址");
  globalConfig = await res.json();
  if (!globalConfig.pools) throw new Error("config.json 需包含 pools 对象");
  if (!globalConfig.chainId) throw new Error("config.json 需包含 chainId");

  for (const key of POOL_KEYS) {
    const entry = globalConfig.pools[key];
    if (!entry) throw new Error(`config.json 缺少 pools.${key}`);
    if (!entry.denomination) throw new Error(`pools.${key} 缺少 denomination`);
    if (!entry.label) entry.label = `${key} BNB`;
    const expectWei = EXPECTED_DENOM_WEI[key];
    if (expectWei && entry.denomination !== expectWei) {
      console.warn(`pools.${key}.denomination=${entry.denomination}，预期 ${expectWei}`);
    }
    if (entry.privacyPool && !ethers.isAddress(entry.privacyPool)) {
      throw new Error(`pools.${key}.privacyPool 不是合法地址：${entry.privacyPool}`);
    }
    if (entry.privacyPool) {
      entry.privacyPool = ethers.getAddress(entry.privacyPool);
    }
    if (entry.deployBlock == null || Number(entry.deployBlock) <= 0) {
      console.warn(`pools.${key} 未配置 deployBlock，取款查询事件会很慢`);
    }
  }

  const defaultKey = globalConfig.defaultPoolKey || "0.1";
  selectPool(defaultKey, { skipChainSync: true });
  markUnconfiguredTabs();
  updateNotePlaceholder();
}

function markUnconfiguredTabs() {
  document.querySelectorAll(".pool-tab").forEach((btn) => {
    const key = btn.dataset.poolKey;
    const entry = getPoolEntry(key);
    btn.classList.toggle("unconfigured", isZeroAddress(entry.privacyPool));
  });
}

function selectPool(key, options = {}) {
  if (!POOL_KEYS.includes(key)) key = globalConfig?.defaultPoolKey || "0.1";
  activePoolKey = key;
  const entry = getPoolEntry(key);

  activePool = {
    key,
    label: entry.label || `${key} BNB`,
    denomination: entry.denomination,
    privacyPool: entry.privacyPool,
    deployBlock: entry.deployBlock != null ? Number(entry.deployBlock) : 0,
    withdrawalAmount: entry.withdrawalAmount || null,
    withdrawalAmountLabel: entry.withdrawalAmountLabel || null,
    marketingFeeBps:
      entry.marketingFeeBps != null
        ? Number(entry.marketingFeeBps)
        : globalConfig.marketingFeeBps != null
          ? Number(globalConfig.marketingFeeBps)
          : 200,
  };

  resetReadPoolCache();

  document.querySelectorAll(".pool-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.poolKey === key);
    btn.setAttribute("aria-selected", btn.dataset.poolKey === key ? "true" : "false");
  });

  if (connectedAddress && signer && !isZeroAddress(activePool.privacyPool)) {
    pool = new ethers.Contract(activePool.privacyPool, POOL_ABI, signer);
    if (!options.skipChainSync) {
      syncPoolConfigFromChain().catch((err) => console.warn("sync on selectPool:", err));
    }
  } else {
    pool = null;
  }

  updatePoolMeta();
  hydratePoolLabelsFromConfig();
  applyUiLabels();
  updateNotePlaceholder();
}

function updateNotePlaceholder() {
  const el = $("noteInput");
  if (!el || !activePool?.denomination) return;
  el.placeholder = `privacy-pool-1-${activePool.denomination}-...`;
}

function updatePoolMeta() {
  const meta = $("poolMeta");
  if (!meta || !activePool) return;
  const addr = activePool.privacyPool;
  if (isZeroAddress(addr)) {
    meta.textContent = `⚠ ${activePool.label} 池：请在 config.json 填写 privacyPool 地址`;
    meta.style.color = "#fb923c";
    return;
  }
  meta.style.color = "";
  const explorer = globalConfig.explorer;
  const short = `${addr.slice(0, 10)}…${addr.slice(-8)}`;
  meta.innerHTML = explorer
    ? `当前池 <strong>${activePool.label}</strong> · <a href="${explorer}/address/${addr}" target="_blank" rel="noopener">${short}</a>`
    : `当前池 <strong>${activePool.label}</strong> · ${addr}`;
}

function applyUiLabels() {
  if (!activePool) return;
  const label = globalConfig.networkLabel || globalConfig.network || "BSC";
  const denomLabel = activePool.denominationLabel || activePool.label;
  const withdrawLabel = activePool.withdrawalAmountLabel || "—";
  const marketingPct =
    activePool.marketingFeeBps != null ? activePool.marketingFeeBps / 100 : 2;

  $("networkSubtitle").textContent = `${label} · 当前池 ${denomLabel}`;

  const feeSummary = $("feeSummary");
  if (feeSummary) {
    const currency = getNativeCurrency();
    let feeAbs = "";
    if (activePool.denomination && activePool.marketingFeeBps != null) {
      const feeWei =
        (BigInt(activePool.denomination) * BigInt(activePool.marketingFeeBps)) / 10000n;
      feeAbs = `（${ethers.formatEther(feeWei)} ${currency}）`;
    }
    feeSummary.innerHTML =
      `【${denomLabel} 池】每次存入 <strong>${denomLabel}</strong>，其中 <strong>${marketingPct}%${feeAbs}</strong> 为营销费。`;
  }

  const withdrawableLabel = $("withdrawableLabel");
  if (withdrawableLabel) withdrawableLabel.textContent = withdrawLabel;

  const withdrawHint = $("withdrawHint");
  if (withdrawHint) {
    withdrawHint.textContent =
      `请确认 Note 面额为 ${activePool.denomination} wei（${denomLabel}）。到账 ${withdrawLabel} 至当前连接钱包。`;
  }

  $("depositHint").textContent =
    `向【${denomLabel} 池】存入，生成 Note；切换上方 Tab 可换其他面额池。`;
  $("depositFeeReminder").textContent =
    withdrawLabel !== "—"
      ? `⚠ ${denomLabel} 池：营销费后每张 Note 可取 ${withdrawLabel}`
      : `⚠ 连接钱包后从链上读取费率`;

  updateDepositTotalHint();
  updateActionButtons();
}

function updateActionButtons() {
  const configured = activePool && !isZeroAddress(activePool.privacyPool);
  const connected = Boolean(connectedAddress && pool);
  const denomLabel = activePool?.denominationLabel || activePool?.label || "—";
  const marketingPct = activePool?.marketingFeeBps != null ? activePool.marketingFeeBps / 100 : 2;
  const canAct = configured && connected && !uiBusy && !connectInFlight && !operationInFlight;

  $("depositBtn").disabled = !canAct;
  $("withdrawBtn").disabled = !canAct;

  if (canAct) {
    const count = getDepositCount();
    $("depositBtn").textContent =
      count === 1
        ? `存入 ${denomLabel}（扣 ${marketingPct}% 费用）`
        : `批量存入 ${count} 笔 · ${denomLabel}`;
    $("withdrawBtn").textContent = "生成证明并取出";
  } else if (!configured) {
    $("depositBtn").textContent = "请先配置池地址";
    $("withdrawBtn").textContent = "请先配置池地址";
  } else if (!connected) {
    $("depositBtn").textContent = "连接钱包后存入";
    $("withdrawBtn").textContent = "连接钱包后取款";
  } else {
    $("depositBtn").textContent = "处理中…";
    $("withdrawBtn").textContent = "处理中…";
  }
}

function getDepositCount() {
  const raw = parseInt($("depositCount").value, 10);
  if (!Number.isFinite(raw) || raw < 1) return 1;
  return Math.min(raw, MAX_DEPOSIT_COUNT);
}

function clampDepositCountInput() {
  const el = $("depositCount");
  const raw = parseInt(el.value, 10);
  if (!Number.isFinite(raw) || raw < 1) el.value = "1";
  else if (raw > MAX_DEPOSIT_COUNT) el.value = String(MAX_DEPOSIT_COUNT);
  updateDepositTotalHint();
}

function setDepositCount(next) {
  $("depositCount").value = String(Math.max(1, Math.min(MAX_DEPOSIT_COUNT, next)));
  updateDepositTotalHint();
}

function setDepositProgress(text) {
  const el = $("depositTotalHint");
  if (el) el.textContent = text;
}

function updateDepositTotalHint() {
  if (!activePool) return;
  const count = getDepositCount();
  const denomLabel = activePool.denominationLabel || activePool.label;
  const withdrawLabel = activePool.withdrawalAmountLabel || "—";
  const denomination = BigInt(activePool.denomination || "0");
  const totalWei = denomination * BigInt(count);
  const totalLabel = `${ethers.formatEther(totalWei)} ${getNativeCurrency()}`;
  const hint = $("depositTotalHint");
  if (!hint) return;
  hint.textContent =
    count === 1
      ? `【${denomLabel} 池】共需 ${denomLabel}，1 张 Note（可取 ${withdrawLabel}）`
      : `【${denomLabel} 池】共需 ${totalLabel}（${count} 笔），每张 Note 可取 ${withdrawLabel}`;
  updateActionButtons();
}

function depositFromBlock() {
  const block = activePool?.deployBlock;
  if (block == null || Number(block) <= 0) {
    throw new Error(
      `【${activePool?.label || "当前"}】池未配置 deployBlock，请在 config.json 填写合约部署区块号`
    );
  }
  return Number(block);
}

async function getGasPrice() {
  const feeData = await withTimeout(
    getReadProvider().getFeeData(),
    15000,
    "读取 Gas 价格超时"
  );
  return feeData.maxFeePerGas ?? feeData.gasPrice ?? ethers.parseUnits("3", "gwei");
}

async function getAccountBalance(addr) {
  return withTimeout(getReadProvider().getBalance(addr), 15000, "读取余额超时");
}

function assertWritePoolReady() {
  if (needsPoolReattach()) {
    throw new Error("当前池合约已变更，请重新连接钱包");
  }
}

async function getDepositGasLimit() {
  if (!connectedAddress || !activePool) return DEPOSIT_GAS_LIMIT;
  const readPool = getReadPool();
  const sampleCommitment = ethers.zeroPadValue("0x01", 32);
  const sampleNullifier = ethers.zeroPadValue("0x02", 32);
  try {
    const estimated = await readPool.depositWithNullifier.estimateGas(
      sampleCommitment,
      sampleNullifier,
      { from: connectedAddress, value: BigInt(activePool.denomination) }
    );
    const withBuffer = (estimated * 115n) / 100n;
    return withBuffer > DEPOSIT_GAS_LIMIT ? withBuffer : DEPOSIT_GAS_LIMIT;
  } catch {
    return DEPOSIT_GAS_LIMIT_LEGACY;
  }
}

async function estimateDepositGasReserve(count, denomination) {
  const gasLimit = await getDepositGasLimit();
  const gasPrice = await getGasPrice();
  const perTx = (gasLimit * gasPrice * 110n) / 100n;
  return { reserve: perTx * BigInt(count), usedFallback: false, gasLimit };
}

async function estimateWithdrawGasReserve(count) {
  const gasPrice = await getGasPrice();
  const perTx = (WITHDRAW_GAS_LIMIT * gasPrice * 110n) / 100n;
  return { reserve: perTx * BigInt(count), usedFallback: false };
}

function updateNoteInputRemaining(allNotes, succeededIndices) {
  const remaining = allNotes.filter((_, idx) => !succeededIndices.includes(idx));
  $("noteInput").value = remaining.length ? remaining.join(",") : "";
}

function hideRemoveWithdrawnNotesBtn() {
  pendingRemoveNotes = null;
  const btn = $("removeWithdrawnNotesBtn");
  if (btn) btn.classList.add("hidden");
}

function showRemoveWithdrawnNotesBtn(allNotes, succeededIndices) {
  if (!succeededIndices.length) {
    hideRemoveWithdrawnNotesBtn();
    return;
  }
  pendingRemoveNotes = { allNotes, indices: succeededIndices.slice() };
  const btn = $("removeWithdrawnNotesBtn");
  if (!btn) return;
  btn.textContent = `移除已成功取款的 Note（${succeededIndices.length} 张）`;
  btn.classList.remove("hidden");
}

function removeWithdrawnNotesFromInput() {
  if (!pendingRemoveNotes) return;
  const { allNotes, indices } = pendingRemoveNotes;
  updateNoteInputRemaining(allNotes, indices);
  hideRemoveWithdrawnNotesBtn();
  $("withdrawStatus").textContent = `已移除 ${indices.length} 张已成功取款的 Note`;
}

function setConnectStatus(text) {
  const el = $("accountInfo");
  if (el) el.textContent = text;
}

/** 优先取 MetaMask（避免多钱包插件抢占 window.ethereum） */
function getEthereum() {
  const eth = window.ethereum;
  if (!eth) return null;
  if (eth.isMetaMask) return eth;
  if (Array.isArray(eth.providers)) {
    const mm = eth.providers.find((p) => p.isMetaMask);
    if (mm) return mm;
  }
  return eth;
}

async function readChainId(ethereum, { forceRpc = false } = {}) {
  if (!forceRpc && ethereum.chainId) return ethereum.chainId;
  return withTimeout(
    ethereum.request({ method: "eth_chainId" }),
    15000,
    "读取网络超时，请确认 MetaMask 已解锁"
  );
}

async function waitForExpectedChain(ethereum, expected) {
  for (let i = 0; i < 10; i++) {
    const hex = await readChainId(ethereum, { forceRpc: true });
    if (BigInt(hex) === expected) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  const hex = await readChainId(ethereum, { forceRpc: true });
  const current = BigInt(hex);
  throw new Error(
    `请切换到 ${globalConfig.networkLabel} (chainId ${globalConfig.chainId})，当前 chainId ${current}`
  );
}

/** 获取已授权地址；未授权时弹出 MetaMask 连接（不设短超时，避免误报） */
async function resolveWalletAddress(ethereum) {
  if (ethereum.selectedAddress) {
    return ethers.getAddress(ethereum.selectedAddress);
  }

  let accounts = null;
  try {
    accounts = await withTimeout(
      ethereum.request({ method: "eth_accounts" }),
      5000,
      "__eth_accounts_timeout__"
    );
  } catch (err) {
    if (err?.message !== "__eth_accounts_timeout__") throw err;
  }

  if (accounts?.length) {
    return ethers.getAddress(accounts[0]);
  }

  setConnectStatus("请在 MetaMask 弹窗中点「连接」（窗口可能在浏览器后面）…");
  accounts = await ethereum.request({ method: "eth_requestAccounts" });
  if (!accounts?.length) {
    throw new Error("未获取到钱包地址");
  }
  return ethers.getAddress(accounts[0]);
}

function attachSigner(ethereum, addr, generation) {
  if (generation != null && isStaleConnect(generation)) return;
  const chainId = Number(globalConfig.chainId);
  provider = new ethers.BrowserProvider(ethereum, chainId);
  // 禁止 provider.getSigner()：ethers 内部会再调 eth_accounts + getNetwork，MetaMask 常卡死
  signer = new ethers.JsonRpcSigner(provider, addr);
  pool = new ethers.Contract(activePool.privacyPool, POOL_ABI, signer);
  connectedAddress = addr;
}

function toHexQty(value) {
  const v = typeof value === "bigint" ? value : BigInt(value);
  return "0x" + v.toString(16);
}

async function assertWalletAccountMatches() {
  const ethereum = getEthereum();
  if (!ethereum?.selectedAddress) {
    throw new Error("MetaMask 未连接账户，请点击「连接 / 刷新 MetaMask」");
  }
  const selected = ethers.getAddress(ethereum.selectedAddress);
  if (connectedAddress && selected !== connectedAddress) {
    throw new Error("MetaMask 当前账户与页面不一致，请重新连接钱包");
  }
}

/** 直接 eth_sendTransaction，避免 ethers Contract 内部 estimateGas 在 BSC 上卡死、不弹 MetaMask */
async function walletSendTransaction(txReq) {
  const ethereum = getEthereum();
  if (!ethereum) throw new Error("未找到 MetaMask，请安装后刷新页面");
  await assertWalletAccountMatches();

  const params = {
    from: connectedAddress,
    to: txReq.to,
    data: txReq.data,
    gas: toHexQty(txReq.gasLimit),
  };
  if (txReq.value != null && BigInt(txReq.value) !== 0n) {
    params.value = toHexQty(txReq.value);
  }
  if (txReq.maxFeePerGas) {
    params.maxFeePerGas = toHexQty(txReq.maxFeePerGas);
    params.maxPriorityFeePerGas = toHexQty(txReq.maxPriorityFeePerGas ?? txReq.maxFeePerGas);
  } else if (txReq.gasPrice) {
    params.gasPrice = toHexQty(txReq.gasPrice);
  }

  return ethereum.request({ method: "eth_sendTransaction", params: [params] });
}

async function applyFeeDataToTx(txReq) {
  const feeData = await getReadProvider().getFeeData();
  if (feeData.maxFeePerGas) {
    txReq.maxFeePerGas = feeData.maxFeePerGas;
    txReq.maxPriorityFeePerGas = feeData.maxPriorityFeePerGas ?? feeData.maxFeePerGas;
  } else if (feeData.gasPrice) {
    txReq.gasPrice = feeData.gasPrice;
  }
  return txReq;
}

async function waitForTxReceipt(txHash, timeoutMs = 180000) {
  const rp = getReadProvider();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const receipt = await rp.getTransactionReceipt(txHash);
    if (receipt) {
      if (receipt.status === 0) {
        throw new Error("交易链上 revert，请在 BscScan 查看详情");
      }
      return receipt;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("交易确认超时，请在 BscScan 查看状态");
}

async function ensureCorrectNetwork(ethereum) {
  const expected = BigInt(globalConfig.chainId);
  const chainIdHex = await readChainId(ethereum);
  const current = BigInt(chainIdHex);
  if (current === expected) return;

  const targetHex = "0x" + expected.toString(16);
  setConnectStatus(`请在 MetaMask 中切换到 ${globalConfig.networkLabel}…`);
  try {
    await withTimeout(
      ethereum.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: targetHex }],
      }),
      120000,
      "切换网络超时：请在 MetaMask 弹窗中点「批准」"
    );
  } catch (err) {
    if (err?.code === 4902) {
      const params = CHAIN_PARAMS[Number(globalConfig.chainId)];
      if (!params) throw new Error(`请手动切换到 chainId ${globalConfig.chainId}`);
      setConnectStatus(`添加并切换到 ${globalConfig.networkLabel}…`);
      await ethereum.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: targetHex, ...params }],
      });
    } else if (err?.code === 4001) {
      throw new Error("已取消切换网络，请在 MetaMask 中手动选 BNB Smart Chain");
    } else {
      throw err;
    }
  }

  await waitForExpectedChain(ethereum, expected);
}

function finishConnectedUI(addr) {
  const short = `${addr.slice(0, 6)}…${addr.slice(-4)}`;
  setConnectStatus(`已连接: ${short} · ${globalConfig.networkLabel} · 池 ${activePool.label}`);
  $("withdrawRecipientHint").textContent = `当前取款到账：${addr}`;
  applyUiLabels();
}

function isStaleConnect(gen) {
  return gen !== connectGeneration;
}

async function connect(options = {}) {
  const ethereum = getEthereum();
  if (!ethereum) {
    alert("请安装 MetaMask");
    return;
  }
  if (isZeroAddress(activePool?.privacyPool)) {
    alert(`请先在 config.json 配置【${activePool?.label}】池的 privacyPool 地址`);
    return;
  }
  if (connectInFlight && !options.force) return;
  if (operationInFlight) {
    alert("存/取进行中，请完成后再连接钱包");
    return;
  }

  const generation = ++connectGeneration;
  activeConnectGeneration = generation;
  const connectBtn = $("connectBtn");
  const connectBtnLabel = connectBtn.textContent;
  connectInFlight = true;
  connectBtn.disabled = true;
  connectBtn.textContent = "连接中…";
  setUiBusy(true);

  try {
    let addr = connectedAddress;

    setConnectStatus("检查网络…");
    await ensureCorrectNetwork(ethereum);
    if (isStaleConnect(generation)) return;

    const selected = ethereum.selectedAddress
      ? ethers.getAddress(ethereum.selectedAddress)
      : null;
    // MetaMask 已断开或换号时，清掉过期的 signer/pool，避免假「已连接」
    if (connectedAddress && (!selected || selected !== connectedAddress)) {
      disconnectWallet();
      addr = null;
    }
    const canFastRefresh =
      addr && selected && addr === selected && signer && pool && !needsPoolReattach();

    if (canFastRefresh) {
      setConnectStatus("刷新链上费率…");
    } else {
      setConnectStatus("读取钱包账户…");
      addr = await resolveWalletAddress(ethereum);
      if (isStaleConnect(generation)) return;
      setConnectStatus("初始化合约…");
      attachSigner(ethereum, addr, generation);
    }
    if (isStaleConnect(generation)) return;

    hydratePoolLabelsFromConfig();
    applyUiLabels();

    setConnectStatus(canFastRefresh ? "刷新链上费率…" : "读取链上费率…");
    try {
      await withTimeout(syncPoolConfigFromChain(), 25000, "链上费率读取超时");
    } catch (syncErr) {
      console.warn("syncPoolConfigFromChain:", syncErr);
    }
    if (isStaleConnect(generation)) return;

    finishConnectedUI(addr);
  } catch (err) {
    if (err?.code === 4001) {
      disconnectWallet();
      setConnectStatus("未连接");
      $("withdrawRecipientHint").textContent = "当前取款到账：未连接";
      applyUiLabels();
    } else if (!connectedAddress) {
      setConnectStatus("未连接");
    } else {
      finishConnectedUI(connectedAddress);
    }
    throw err;
  } finally {
    if (activeConnectGeneration === generation) {
      activeConnectGeneration = 0;
      connectInFlight = false;
      setUiBusy(false);
      connectBtn.disabled = false;
      connectBtn.textContent = connectBtnLabel;
    }
  }
}

function setupWalletListeners() {
  const ethereum = getEthereum();
  if (!ethereum || ethereum._ppMultiListeners) return;
  ethereum._ppMultiListeners = true;

  ethereum.on("accountsChanged", (accounts) => {
    if (!accounts || !accounts.length) {
      connectGeneration += 1;
      activeConnectGeneration = 0;
      connectInFlight = false;
      operationInFlight = false;
      disconnectWallet();
      setUiBusy(false);
      const connectBtn = $("connectBtn");
      if (connectBtn) {
        connectBtn.disabled = false;
        connectBtn.textContent = "连接 / 刷新 MetaMask";
      }
      setConnectStatus("未连接");
      $("withdrawRecipientHint").textContent = "当前取款到账：未连接";
      applyUiLabels();
      return;
    }
    disconnectWallet();
    connectGeneration += 1;
    connect({ force: true }).catch(showError);
  });

  ethereum.on("chainChanged", () => {
    window.location.reload();
  });
}

async function syncPoolConfigFromChain() {
  const expectedAddr = activePool?.privacyPool;
  if (isZeroAddress(expectedAddr)) throw new Error("当前池未配置合约地址");

  const errors = [];

  for (const rpcUrl of getRpcUrlList()) {
    try {
      const rp = getReadProvider(rpcUrl);
      const readPool = new ethers.Contract(expectedAddr, POOL_ABI, rp);
      const [denomination, withdrawalAmount, marketingFeeBps, nextIndex] = await withTimeout(
        Promise.all([
          readPool.denomination(),
          readPool.withdrawalAmount(),
          readPool.marketingFeeBps(),
          readPool.nextIndex(),
        ]),
        15000,
        "读取池配置超时"
      );

      if (activePool?.privacyPool !== expectedAddr) {
        console.warn("sync 已过期（已切换池子），忽略结果");
        return;
      }

      readProvider = rp;
      resetReadPoolCache();

      const chainDenom = denomination.toString();
      if (activePool.denomination && chainDenom !== activePool.denomination) {
        console.warn(
          `链上面额 ${chainDenom} 与 config ${activePool.denomination} 不一致，以链上为准`
        );
      }

      activePool.denomination = chainDenom;
      activePool.withdrawalAmount = withdrawalAmount.toString();
      activePool.marketingFeeBps = Number(marketingFeeBps);
      activePool.isFirstDeposit = nextIndex === 0;
      const currency = getNativeCurrency();
      activePool.denominationLabel = `${ethers.formatEther(denomination)} ${currency}`;
      activePool.withdrawalAmountLabel = `${ethers.formatEther(withdrawalAmount)} ${currency}`;

      const entry = globalConfig.pools[activePoolKey];
      if (entry) {
        entry.denomination = activePool.denomination;
        entry.withdrawalAmount = activePool.withdrawalAmount;
        entry.marketingFeeBps = activePool.marketingFeeBps;
      }

      applyUiLabels();
      updateNotePlaceholder();
      return;
    } catch (err) {
      errors.push(err);
      console.warn(`RPC ${rpcUrl} 失败:`, err.message || err);
    }
  }

  throw errors[errors.length - 1] || new Error("无法从链上读取池配置，请检查网络");
}

async function ensureMimc() {
  if (mimcSponge && Fr) return;
  if (!window.buildMimcSponge) throw new Error("circomlibjs 未加载，请用 start.bat 启动页面");
  mimcSponge = await window.buildMimcSponge();
  const { getCurveFromName } = await import("./vendor/ffjavascript.esm.js");
  const curve = await getCurveFromName("bn128");
  Fr = curve.Fr;
}

function hash2(a, b) {
  const h = mimcSponge.multiHash([BigInt(a), BigInt(b)], BigInt(0), 1);
  return Fr.toString(Fr.e(h));
}

function toFieldHex(value) {
  const n = BigInt(value);
  if (n === 0n || n >= FIELD_SIZE) {
    throw new Error("__invalid_field_element__");
  }
  return ethers.zeroPadValue(ethers.toBeHex(n), 32);
}

function randomField() {
  const arr = crypto.getRandomValues(new Uint8Array(32));
  let v = BigInt(0);
  for (const b of arr) v = (v << BigInt(8)) + BigInt(b);
  return v % FIELD_SIZE || BigInt(1);
}

function encodeNote(nullifier, secret, denomination) {
  return `privacy-pool-1-${denomination}-${nullifier}-${secret}`;
}

function parseNote(note) {
  const m = note.trim().match(/^privacy-pool-1-(\d+)-(\d+)-(\d+)$/);
  if (!m) throw new Error("Note 格式无效");
  const noteDenom = m[1];
  if (activePool.denomination && noteDenom !== activePool.denomination) {
    const expectLabel = activePool.denominationLabel || activePool.label;
    throw new Error(
      `Note 面额与当前【${expectLabel}】池不匹配（Note=${noteDenom}，池=${activePool.denomination}）`
    );
  }
  return { nullifier: BigInt(m[2]), secret: BigInt(m[3]), denomination: noteDenom };
}

function showNoteResult(notes, options = {}) {
  const { partial = false, succeeded = notes.length, total = notes.length } = options;
  lastGeneratedNotes = notes.slice();
  $("noteOutput").textContent = notes.join("\n");
  $("noteResult").classList.remove("hidden");
  const label = $("noteResultLabel");
  if (label) {
    label.textContent = partial
      ? `【${activePool.label} 池】部分成功 ${succeeded}/${total} 笔`
      : `【${activePool.label} 池】生成的 Note（每行一张）`;
  }
  $("copyNotesBtn").disabled = false;
  $("copyNotesBtn").textContent = "一键复制全部";
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.left = "-9999px";
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  document.body.removeChild(ta);
  if (!ok) throw new Error("复制失败");
}

async function copyAllNotes() {
  const notes =
    lastGeneratedNotes.length > 0
      ? lastGeneratedNotes
      : $("noteOutput").textContent.split("\n").map((s) => s.trim()).filter(Boolean);
  if (!notes.length) return alert("没有可复制的 Note");
  await copyTextToClipboard(notes.join(","));
  const btn = $("copyNotesBtn");
  const prev = btn.textContent;
  btn.textContent = "已复制 ✓";
  setTimeout(() => {
    btn.textContent = prev;
  }, 2000);
}

function encodeProofBytes(proof) {
  const pA = [proof.pi_a[0], proof.pi_a[1]].map((x) => BigInt(x));
  const pB = [
    [proof.pi_b[0][1], proof.pi_b[0][0]].map((x) => BigInt(x)),
    [proof.pi_b[1][1], proof.pi_b[1][0]].map((x) => BigInt(x)),
  ];
  const pC = [proof.pi_c[0], proof.pi_c[1]].map((x) => BigInt(x));
  return ethers.AbiCoder.defaultAbiCoder().encode(
    ["uint256[2]", "uint256[2][2]", "uint256[2]"],
    [pA, pB, pC]
  );
}

function parseNotesInput(text) {
  const notes = text
    .split(/[,，\n\r]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!notes.length) throw new Error("请粘贴至少一个 Note");
  if (notes.length > MAX_WITHDRAW_COUNT) {
    throw new Error(`最多 ${MAX_WITHDRAW_COUNT} 张 Note`);
  }
  const seen = new Set();
  for (const note of notes) {
    if (seen.has(note)) throw new Error("输入中有重复 Note");
    seen.add(note);
  }
  return notes;
}

function nullifierHashHexFromNote(noteText) {
  const { nullifier } = parseNote(noteText);
  return ethers.zeroPadValue(ethers.toBeHex(BigInt(hash2(nullifier, 0))), 32);
}

async function assertNullifierUnused(nullifierHashHex, noteIndex) {
  if (await getReadPool().nullifierHashes(nullifierHashHex)) {
    throw new Error(`第 ${noteIndex + 1} 张 Note 已取款`);
  }
}

async function assertNullifierHashAvailable(nullifierHashHex, noteIndex) {
  const readPool = getReadPool();
  if (await readPool.nullifierHashes(nullifierHashHex)) {
    throw new Error(`第 ${noteIndex + 1} 笔：nullifier 已使用`);
  }
  const locked = await readPool.nullifierWithdrawalAmount(nullifierHashHex);
  if (locked !== 0n) {
    throw new Error(`第 ${noteIndex + 1} 笔：nullifier 已被其他存款占用，请重新生成`);
  }
}

async function buildDepositPayload(noteIndex) {
  const readPool = getReadPool();
  for (let attempt = 0; attempt < 64; attempt++) {
    const nullifier = randomField();
    const secret = randomField();
    try {
      const commitmentHex = toFieldHex(hash2(nullifier, secret));
      const nullifierHashHex = toFieldHex(hash2(nullifier, 0));
      setDepositProgress(`【${activePool.label}】校验 commitment（第 ${noteIndex + 1} 笔）…`);
      const onChain = await withTimeout(
        readPool.computeCommitment(nullifier, secret),
        30000,
        "链上 commitment 校验超时，请检查网络后重试"
      );
      if (onChain !== BigInt(commitmentHex)) continue;
      await withTimeout(
        assertNullifierHashAvailable(nullifierHashHex, noteIndex),
        15000,
        "读取 nullifier 状态超时，请检查网络后重试"
      );
      return { nullifier, secret, commitmentHex, nullifierHashHex };
    } catch (err) {
      if (err.message === "__invalid_field_element__") continue;
      throw err;
    }
  }
  throw new Error("生成有效 commitment 失败，请刷新页面后重试");
}

async function preflightDepositCall(commitmentHex, nullifierHashHex, denomination) {
  const readPool = getReadPool();
  const data = readPool.interface.encodeFunctionData("depositWithNullifier", [
    commitmentHex,
    nullifierHashHex,
  ]);
  await getReadProvider().call({
    from: connectedAddress,
    to: activePool.privacyPool,
    value: denomination,
    data,
  });
}

async function submitDepositOnChain(commitmentHex, nullifierHashHex, denomination, gasLimit) {
  assertWritePoolReady();
  const resolvedGasLimit = gasLimit ?? (await getDepositGasLimit());

  setDepositProgress(`【${activePool.label}】链上预检…`);
  try {
    await withTimeout(
      preflightDepositCall(commitmentHex, nullifierHashHex, denomination),
      20000,
      "__preflight_timeout__"
    );
  } catch (err) {
    if (err?.message === "__preflight_timeout__") {
      console.warn("链上预检超时，继续请求 MetaMask 签名");
    } else {
      const hint = decodeRevertHint(err);
      throw new Error(hint || `链上预检失败：${err.shortMessage || err.message}`);
    }
  }

  setDepositProgress(
    `【${activePool.label}】请在 MetaMask 弹窗中确认存入（窗口可能在浏览器后面）…`
  );

  const readPool = getReadPool();
  const data = readPool.interface.encodeFunctionData("depositWithNullifier", [
    commitmentHex,
    nullifierHashHex,
  ]);
  const txReq = await applyFeeDataToTx({
    to: activePool.privacyPool,
    value: denomination,
    data,
    gasLimit: resolvedGasLimit,
  });

  const txHash = await withTimeout(
    walletSendTransaction(txReq),
    180000,
    "等待 MetaMask 确认超时：请检查任务栏或浏览器后方是否有 MetaMask 弹窗；若无弹窗请点「连接/刷新 MetaMask」后重试"
  );

  setDepositProgress(
    `【${activePool.label}】交易已提交 ${txHash.slice(0, 10)}…，等待链上确认…`
  );
  const receipt = await waitForTxReceipt(txHash);
  return receipt.hash;
}

async function assertAllNullifiersUnused(notes) {
  for (let i = 0; i < notes.length; i++) {
    await assertNullifierUnused(nullifierHashHexFromNote(notes[i]), i);
  }
}

async function prepareWithdrawProof(noteText, recipient, poolEvents) {
  const { nullifier, secret } = parseNote(noteText);
  const nullifierHash = hash2(nullifier, 0);
  const commitment = hash2(nullifier, secret);
  const commitmentHex = toFieldHex(commitment);
  const { deposits, resets } = poolEvents;

  const leafIndex = findLeafIndexInCurrentEpoch(deposits, resets, commitmentHex);
  if (leafIndex < 0) {
    throw new Error(`在【${activePool.label}】池中未找到该 Note 的存款记录`);
  }

  const leaves = buildCurrentEpochLeaves(deposits, resets);
  const levels = globalConfig.merkleLevels || 20;
  const { pathElements, pathIndices, root } = buildMerklePathFromLeaves(
    leaves,
    leafIndex,
    levels,
    (a, b) => hash2(a, b)
  );

  if (!(await getReadPool().isKnownRoot(BigInt(root)))) {
    throw new Error("Merkle Root 无效，请确认 Note 属于当前池且未花费");
  }

  const input = {
    root,
    nullifierHash: nullifierHash.toString(),
    recipient: BigInt(recipient).toString(),
    relayer: "0",
    fee: "0",
    refund: "0",
    nullifier: nullifier.toString(),
    secret: secret.toString(),
    pathElements,
    pathIndices,
  };

  let proof, publicSignals;
  try {
    ({ proof, publicSignals } = await snarkjs.groth16.fullProve(input, WASM_PATH, ZKEY_PATH));
  } catch (err) {
    console.error(err);
    throw new Error("证明生成失败 — 请确认 build/withdraw.zkey 存在且通过 start.bat 启动");
  }

  return {
    proofBytes: encodeProofBytes(proof),
    rootHex: ethers.zeroPadValue(ethers.toBeHex(BigInt(publicSignals[0])), 32),
    nullifierHashHex: ethers.zeroPadValue(ethers.toBeHex(BigInt(publicSignals[1])), 32),
  };
}

async function submitWithdraw(proofBytes, rootHex, nullifierHashHex, recipient) {
  assertWritePoolReady();
  const readPool = getReadPool();
  const data = readPool.interface.encodeFunctionData("withdraw", [
    proofBytes,
    rootHex,
    nullifierHashHex,
    recipient,
    ethers.ZeroAddress,
    0,
    0,
  ]);
  const txReq = await applyFeeDataToTx({
    to: activePool.privacyPool,
    data,
    gasLimit: WITHDRAW_GAS_LIMIT,
  });
  const txHash = await walletSendTransaction(txReq);
  const receipt = await waitForTxReceipt(txHash);
  return receipt.hash;
}

function getEventQueryProviders() {
  const chainId = Number(globalConfig.chainId);
  const providers = [];
  const ethereum = getEthereum();
  if (ethereum) {
    providers.push({
      label: "MetaMask",
      provider: new ethers.BrowserProvider(ethereum, chainId),
    });
  }
  for (const rpcUrl of getRpcUrlList()) {
    providers.push({
      label: rpcUrl.replace(/^https?:\/\//, "").split("/")[0],
      provider: new ethers.JsonRpcProvider(rpcUrl, chainId),
    });
  }
  return providers;
}

async function fetchPoolEventsForWithdraw(fromBlock, commitmentHex, onProgress) {
  const expectedAddr = activePool?.privacyPool;
  if (isZeroAddress(expectedAddr)) throw new Error("当前池未配置合约地址");

  const errors = [];
  for (const { label, provider } of getEventQueryProviders()) {
    try {
      onProgress?.(`查询存款（${label}）…`);
      const pool = new ethers.Contract(expectedAddr, POOL_ABI, provider);
      const result = await withTimeout(
        queryPoolEventsForWithdraw(pool, fromBlock, {
          commitmentHex,
          onProgress,
          chunkSize: 500,
        }),
        45000,
        `__timeout_${label}__`
      );
      if (activePool?.privacyPool !== expectedAddr) {
        throw new Error("池子已切换，请重新发起取款");
      }
      if (!result.deposits.length) {
        throw new Error("未找到该 Note 的链上存款记录，请确认 Note 属于当前池");
      }
      readProvider = provider;
      resetReadPoolCache();
      return result;
    } catch (err) {
      const msg = err?.message || String(err);
      if (msg.startsWith("__timeout_")) {
        errors.push({ label, err: new Error(`${label} 响应超时`) });
      } else {
        errors.push({ label, err });
      }
      console.warn(`取款事件查询 ${label} 失败:`, msg);
    }
  }

  const last = errors[errors.length - 1]?.err;
  const msg = last?.message || String(last || "unknown");
  if (
    msg.includes("rate limit") ||
    msg.includes("missing response") ||
    msg.includes("-32005") ||
    msg.includes("超时")
  ) {
    throw new Error(
      "查询存款事件失败（节点限流或超时）。请等 20 秒后重试，或打开 MetaMask 后刷新页面（Ctrl+F5）"
    );
  }
  throw new Error(`查询存款事件失败：${msg}`);
}

async function ensureZkArtifacts() {
  const [wasmOk, zkeyOk] = await Promise.all([assetExists(WASM_PATH), assetExists(ZKEY_PATH)]);
  const missing = [];
  if (!wasmOk) missing.push("build/withdraw_js/withdraw.wasm");
  if (!zkeyOk) missing.push("build/withdraw.zkey");
  if (missing.length) {
    throw new Error(
      `缺少 ZK 证明文件：${missing.join("、")}。请从主项目 privacy-pool 运行 npm run build:zkey 后复制 build 目录`
    );
  }
}

async function getPoolDenominationWei() {
  const expectedAddr = activePool?.privacyPool;
  if (isZeroAddress(expectedAddr)) throw new Error("当前池未配置合约地址");
  const readPool = new ethers.Contract(expectedAddr, POOL_ABI, getReadProvider());
  const [chainDenomRaw, withdrawalAmount, marketingFeeBps] = await withTimeout(
    Promise.all([
      readPool.denomination(),
      readPool.withdrawalAmount(),
      readPool.marketingFeeBps(),
    ]),
    15000,
    "读取池面额超时"
  );

  if (activePool?.privacyPool !== expectedAddr) {
    throw new Error("池子已切换，请重试");
  }
  const chainDenom = chainDenomRaw.toString();
  let changed = false;
  if (activePool.denomination !== chainDenom) {
    console.warn(`面额以链上为准：${chainDenom}（config 为 ${activePool.denomination}）`);
    activePool.denomination = chainDenom;
    changed = true;
  }
  const withdrawStr = withdrawalAmount.toString();
  const bps = Number(marketingFeeBps);
  if (activePool.withdrawalAmount !== withdrawStr || activePool.marketingFeeBps !== bps) {
    activePool.withdrawalAmount = withdrawStr;
    activePool.marketingFeeBps = bps;
    changed = true;
  }
  if (changed) {
    const entry = globalConfig.pools[activePoolKey];
    if (entry) {
      entry.denomination = activePool.denomination;
      entry.withdrawalAmount = activePool.withdrawalAmount;
      entry.marketingFeeBps = activePool.marketingFeeBps;
    }
    const currency = getNativeCurrency();
    activePool.denominationLabel = `${ethers.formatEther(chainDenomRaw)} ${currency}`;
    activePool.withdrawalAmountLabel = `${ethers.formatEther(withdrawalAmount)} ${currency}`;
    applyUiLabels();
    updateNotePlaceholder();
  }
  return BigInt(chainDenom);
}

async function deposit() {
  if (!pool || !connectedAddress) throw new Error("请先连接钱包");
  if (operationInFlight) return;
  operationInFlight = true;
  setUiBusy(true);
  const count = getDepositCount();
  try {
    await ensureMimc();
    const denomination = await getPoolDenominationWei();
    const depositTotal = denomination * BigInt(count);
    const { reserve: gasReserve, gasLimit } = await estimateDepositGasReserve(count, denomination);
    const totalRequired = depositTotal + gasReserve;
    const addr = connectedAddress;
    const bal = await getAccountBalance(addr);
    const currency = getNativeCurrency();

    if (bal < totalRequired) {
      throw new Error(
        `余额不足：${count} 笔需 ${ethers.formatEther(depositTotal)} + Gas 约 ${ethers.formatEther(gasReserve)} ${currency}`
      );
    }

    $("depositBtn").disabled = true;
    const notes = [];
    let depositError = null;
    let failedAt = 0;

    for (let i = 0; i < count; i++) {
      setDepositProgress(`【${activePool.label}】准备第 ${i + 1}/${count} 笔…`);
      try {
        let { nullifier, secret, commitmentHex, nullifierHashHex } = await buildDepositPayload(i);
        let deposited = false;
        for (let attempt = 0; attempt < 8 && !deposited; attempt++) {
          try {
            await submitDepositOnChain(commitmentHex, nullifierHashHex, denomination, gasLimit);
            deposited = true;
          } catch (err) {
            const retryable =
              err.message?.includes("commitment 无效") ||
              err.message?.includes("链上预检失败");
            if (!retryable || attempt === 7) throw err;
            ({ nullifier, secret, commitmentHex, nullifierHashHex } = await buildDepositPayload(i));
          }
        }
        notes.push(encodeNote(nullifier.toString(), secret.toString(), denomination.toString()));
      } catch (err) {
        failedAt = i + 1;
        depositError = err;
        break;
      }
    }

    if (notes.length) showNoteResult(notes, { partial: Boolean(depositError), succeeded: notes.length, total: count });
    if (depositError) {
      throw new Error(`第 ${failedAt} 笔失败（已成功 ${notes.length} 笔）：${depositError.message}`);
    }
    alert(
      count === 1
        ? `【${activePool.label} 池】存入成功！请立即备份 Note。`
        : `【${activePool.label} 池】批量存入 ${count} 笔成功！`
    );
  } finally {
    operationInFlight = false;
    setUiBusy(false);
    updateDepositTotalHint();
  }
}

async function withdraw() {
  if (!pool || !connectedAddress) throw new Error("请先连接钱包");
  if (operationInFlight) return;
  operationInFlight = true;
  setUiBusy(true);
  try {
    await ensureZkArtifacts();
    await ensureMimc();
    await getPoolDenominationWei();

    const notes = parseNotesInput($("noteInput").value);
    notes.forEach((n, i) => {
      try {
        parseNote(n);
      } catch (err) {
        throw new Error(`第 ${i + 1} 张 Note：${err.message}`);
      }
    });

    const recipient = connectedAddress;
    const fromBlock = depositFromBlock();
    $("withdrawBtn").disabled = true;
    hideRemoveWithdrawnNotesBtn();
    const succeeded = [];
    let withdrawError = null;
    let failedAt = 0;
    const withdrawLabel = activePool.withdrawalAmountLabel || "—";

    const { nullifier, secret } = parseNote(notes[0]);
    const commitmentHex = toFieldHex(hash2(nullifier, secret));
    const setWithdrawProgress = (text) => {
      $("withdrawStatus").textContent = `【${activePool.label}】${text}`;
    };

    setWithdrawProgress("查询存款记录…");
    const poolEvents = await fetchPoolEventsForWithdraw(
      fromBlock,
      commitmentHex,
      setWithdrawProgress
    );
    await assertAllNullifiersUnused(notes);

    setWithdrawProgress("生成 ZK 证明（约 10–30 秒）…");

    const firstProof = await prepareWithdrawProof(notes[0], recipient, poolEvents);
    const { reserve: gasReserve } = await estimateWithdrawGasReserve(notes.length);
    const bal = await getAccountBalance(recipient);
    if (bal < gasReserve) {
      throw new Error(`Gas 不足（约需 ${ethers.formatEther(gasReserve)}）`);
    }

    for (let i = 0; i < notes.length; i++) {
      try {
        $("withdrawStatus").textContent = `【${activePool.label}】第 ${i + 1}/${notes.length} 张...`;
        const proofData =
          i === 0 ? firstProof : await prepareWithdrawProof(notes[i], recipient, poolEvents);
        await submitWithdraw(
          proofData.proofBytes,
          proofData.rootHex,
          proofData.nullifierHashHex,
          recipient
        );
        succeeded.push(i);
      } catch (err) {
        failedAt = i + 1;
        withdrawError = err;
        break;
      }
    }

    if (withdrawError) {
      if (succeeded.length) showRemoveWithdrawnNotesBtn(notes, succeeded);
      const msg = succeeded.length
        ? `部分成功 ${succeeded.length}/${notes.length}，第 ${failedAt} 张失败：${withdrawError.message}`
        : `第 ${failedAt} 张失败：${withdrawError.message}`;
      $("withdrawStatus").textContent = msg;
      throw new Error(msg);
    }

    showRemoveWithdrawnNotesBtn(notes, succeeded);
    $("withdrawStatus").textContent =
      notes.length === 1
        ? `【${activePool.label}】取款成功 → ${recipient}（${withdrawLabel}）`
        : `【${activePool.label}】批量完成 ${succeeded.length} 笔`;
  } catch (err) {
    const msg = err?.message || String(err);
    const statusEl = $("withdrawStatus");
    if (statusEl && !statusEl.textContent.includes("失败") && !statusEl.textContent.includes("部分成功")) {
      statusEl.textContent = msg;
    }
    throw err;
  } finally {
    operationInFlight = false;
    setUiBusy(false);
  }
}

function setupPoolTabs() {
  document.querySelectorAll(".pool-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (uiBusy || connectInFlight || operationInFlight) return;
      const key = btn.dataset.poolKey;
      const entry = getPoolEntry(key);
      if (isZeroAddress(entry.privacyPool)) {
        alert(`【${entry.label || key}】池尚未配置合约地址，请编辑 config.json`);
        return;
      }
      selectPool(key);
      if (connectedAddress) {
        finishConnectedUI(connectedAddress);
      }
      $("noteResult").classList.add("hidden");
      hideRemoveWithdrawnNotesBtn();
      $("withdrawStatus").textContent = "";
    });
  });
}

function showFileProtocolWarning() {
  if (location.protocol !== "file:") return;
  const banner = document.createElement("div");
  banner.className = "file-warn-banner";
  banner.innerHTML =
    "⚠ 检测到用文件方式打开页面，MetaMask 可能无法正常工作。请双击 <strong>start.bat</strong>，用浏览器打开 <strong>http://localhost:3080</strong>";
  document.body.prepend(banner);
}

async function main() {
  showFileProtocolWarning();

  $("connectBtn").addEventListener("click", () => connect().catch(showError));
  $("depositBtn").addEventListener("click", () => deposit().catch(showError));
  $("withdrawBtn").addEventListener("click", () => withdraw().catch(showError));
  $("depositCountMinus").addEventListener("click", () => setDepositCount(getDepositCount() - 1));
  $("depositCountPlus").addEventListener("click", () => setDepositCount(getDepositCount() + 1));
  $("depositCount").addEventListener("change", () => setDepositCount(getDepositCount()));
  $("depositCount").addEventListener("input", () => clampDepositCountInput());
  $("copyNotesBtn").addEventListener("click", () => copyAllNotes().catch(showError));
  $("removeWithdrawnNotesBtn").addEventListener("click", () => removeWithdrawnNotesFromInput());

  await loadConfig();
  setupPoolTabs();
  setupWalletListeners();
  warnMissingZkBuild();
  tryAutoConnect().catch((e) => console.warn("auto connect:", e));
}

async function tryAutoConnect() {
  const ethereum = getEthereum();
  if (!ethereum?.selectedAddress || isZeroAddress(activePool?.privacyPool)) return;
  await connect();
}

async function warnMissingZkBuild() {
  try {
    await ensureZkArtifacts();
  } catch (err) {
    const banner = document.createElement("div");
    banner.className = "file-warn-banner";
    banner.innerHTML = `⚠ ${err.message}`;
    document.body.prepend(banner);
  }
}

const REVERT_HINTS = {
  "0xc06789fa": "commitment 或 nullifierHash 无效（超出 BN254 域），请重试存入",
  "0xf067b3c6": "存入金额与池面额不一致，请刷新页面后重试",
  "0x1a85f740": "该 commitment 已存入过",
  "0x90b8ec18": "营销费转账失败，请检查营销钱包地址",
  "0xb48f2cf8": "Merkle 树已满，无法继续存入",
  "0x435eab91": "请使用 depositWithNullifier（普通 deposit 已禁用）",
  "0x92bdc912": "nullifier 已被占用，请重新生成 Note",
  "0xcad2ae02": "nullifier 已取款，不能再次存入",
  "0x51fbc112": "该 nullifier 未通过 depositWithNullifier 锁定 payout",
  "0x1f716ffd": "营销费率为 100%，无法存入（locked payout 为 0）",
};

function decodeRevertHint(err) {
  const infoMsg = err?.info?.error?.message || "";
  if (infoMsg.includes("gas required exceeds allowance")) {
    return "Gas 估算超过节点上限。请刷新到最新页面（app.js?v=29）后重试";
  }
  const data = err?.data || err?.info?.error?.data;
  if (typeof data === "string" && data.startsWith("0x")) {
    return REVERT_HINTS[data.slice(0, 10).toLowerCase()] || null;
  }
  return null;
}

function formatUserError(err) {
  const hint = decodeRevertHint(err);
  if (hint) return hint;
  const msg = err?.shortMessage || err?.message || String(err);
  if (msg.includes("missing revert data") || err?.code === "CALL_EXCEPTION") {
    return "交易模拟失败。请确保 BSC 主网、余额充足（含约 0.03–0.05 BNB Gas），并刷新到 app.js?v=29";
  }
  if (
    msg.includes("rate limit") ||
    msg.includes("missing response") ||
    msg.includes("-32005")
  ) {
    return "BSC 节点限流，请等 30 秒后重试取款；或 Ctrl+F5 刷新页面";
  }
  if (err?.code === "ACTION_REJECTED" || err?.code === 4001) {
    return "你已在 MetaMask 中取消了交易";
  }
  if (err?.code === -32603 || err?.message?.includes("insufficient funds")) {
    return "余额不足（含 Gas）。0.1 BNB 存入建议钱包至少 0.15 BNB";
  }
  return msg;
}

function showError(e) {
  console.error(e);
  alert(formatUserError(e));
}

main().catch(showError);
