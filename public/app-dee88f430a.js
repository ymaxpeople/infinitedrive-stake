/**
 * Infinite Drive MsgDelegate helper
 * Verified params from docs + https://assets.infinitedrive.xyz/mainnet/network-data.json
 * CosmJS 0.39.0 / cosmjs-types 0.11.0 / ethers 6.13.4 are self-hosted (esbuild bundles under /vendor/,
 * pinned by content hash + SRI). No runtime code is loaded from external CDNs (CSP script-src 'self').
 */
import {
  connectComet,
  QueryClient,
  setupStakingExtension,
  setupBankExtension,
  setupDistributionExtension,
  SigningStargateClient,
  BaseAccount,
  TxRaw,
  makeAuthInfoBytes,
  makeSignDoc,
  fromBech32, toBech32, toHex, fromHex, toBase64, fromBase64,
} from "/vendor/cosmjs-21427771b1.js"; // self-hosted bundle: @cosmjs/* 0.39.0 + cosmjs-types 0.11.0

const CHAIN = {
  chainId: "infinite_421018-1",
  chainName: "Infinite Improbability Drive",
  bech32Prefix: "infinite",
  denom: "drop",
  displayDenom: "42",
  decimals: 18,
  coinType: 60, // ethsecp256k1 on-chain: /cosmos.evm.crypto.v1.ethsecp256k1.PubKey
  explorerTx: (hash) => `https://scan.infinitedrive.xyz/tx/${hash}`,
  defaultRpc: "https://comet-rpc.infinitedrive.xyz",
  // Official network-data.json lists endpoints.rest: [] — no public LCD published.
  defaultLcd: "",
  backupRpcs: [
    "https://comet-rpc-infinite.mschihuahua.org",
    "https://comet-rpc.infinitepanda.xyz",
  ],
};

const ETH_SECP_TYPE = "/cosmos.evm.crypto.v1.ethsecp256k1.PubKey";
const ETH_SECP_TYPE_LEGACY = "/ethermint.crypto.v1.ethsecp256k1.PubKey";

const $ = (id) => document.getElementById(id);
const state = {
  wallet: null, // 'keplr' | 'leap'
  address: null,
  offlineSigner: null,
};

function setStatus(el, text, kind = "") {
  el.classList.remove("hidden", "err", "ok");
  if (kind) el.classList.add(kind);
  el.textContent = "";
  // Make explorer links tappable (text nodes + <a>; never innerHTML)
  const parts = String(text).split(/(https:\/\/[^\s）)]+)/);
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) { if (parts[i]) el.append(parts[i]); continue; }
    const a = document.createElement("a");
    a.href = parts[i]; a.textContent = parts[i]; a.target = "_blank"; a.rel = "noopener";
    el.append(a);
  }
}

function getRpc() {
  return ($("rpcUrl").value || CHAIN.defaultRpc).trim().replace(/\/$/, "");
}
/**
 * Browser-usable Comet RPC (verified 2026-10-06 with Origin/OPTIONS tests):
 *  - comet-rpc.infinitedrive.xyz / comet-rpc.infinitepanda.xyz: no Access-Control-Allow-Origin at all
 *  - comet-rpc-infinite.mschihuahua.org: ACAO only for http(s)://localhost / 127.0.0.1 origins
 * => From the published HTTPS page none of them pass CORS. The hosting server provides a
 *    same-origin relay at /comet-rpc (server-side fallback across all 3 upstreams).
 * Order: same-origin relay (unless user typed a custom RPC) → entered RPC → backups.
 */
const RELAY_PATH = "/comet-rpc";
function relayUrl() {
  return /^https?:$/.test(location.protocol) ? `${location.origin}${RELAY_PATH}` : null;
}
const rpcCache = { input: null, url: null, upstream: null, tried: [] };
async function probeRpc(u) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(`${u}/status`, { signal: ctl.signal, cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const net = j?.result?.node_info?.network;
    if (net !== CHAIN.chainId) throw new Error(`network=${net} (期待 ${CHAIN.chainId})`);
    return { upstream: r.headers.get("X-Upstream"), status: j };
  } catch (e) {
    if (e.name === "AbortError") throw new Error("タイムアウト(8s)");
    // fetch() TypeError here is almost always CORS (or DNS/network)
    if (e instanceof TypeError) throw new Error("CORS 拒否またはネットワーク到達不可");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
async function browserRpc(force = false) {
  const primary = getRpc();
  if (!force && rpcCache.input === primary && rpcCache.url) return rpcCache.url;
  const relay = relayUrl();
  const custom = primary !== CHAIN.defaultRpc && !CHAIN.backupRpcs.includes(primary);
  let cands = custom ? [primary, relay] : [relay, primary];
  cands = [...cands, ...CHAIN.backupRpcs].filter((u, i, a) => u && a.indexOf(u) === i);
  const tried = [];
  for (const u of cands) {
    try {
      const { upstream } = await probeRpc(u);
      tried.push(`✔ ${u}`);
      Object.assign(rpcCache, { input: primary, url: u, upstream, tried });
      return u;
    } catch (e) {
      tried.push(`✘ ${u} — ${e.message || e}`);
    }
  }
  rpcCache.tried = tried;
  throw new Error(
    `ブラウザから利用可能な Comet RPC がありません。\n${tried.join("\n")}\n` +
    `公開 Comet RPC はこのページのドメインに CORS を許可していません。` +
    `ページ配信サーバーの中継 (${RELAY_PATH}) が停止している可能性があります。`
  );
}
function describeRpc(u) {
  if (u === relayUrl()) return `同一オリジン中継 ${u}${rpcCache.upstream ? ` → ${rpcCache.upstream}` : ""}`;
  return u;
}

function getLcd() {
  return ($("lcdUrl").value || "").trim().replace(/\/$/, "");
}

/** Parse human decimal amount into base units (drop) as string */
function toBaseUnits(amountStr, decimals = 18) {
  const s = String(amountStr || "").trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error("量が不正です（例: 1 または 1.5）");
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) throw new Error(`小数は最大 ${decimals} 桁まで`);
  const fracPadded = (frac + "0".repeat(decimals)).slice(0, decimals);
  const combined = (whole + fracPadded).replace(/^0+(?=\d)/, "");
  return combined === "" ? "0" : combined;
}

function updateDropPreview() {
  try {
    const drop = toBaseUnits($("amount42").value || "0");
    $("amountDrop").textContent = `${drop} drop`;
  } catch {
    $("amountDrop").textContent = "—";
  }
}
$("amount42").addEventListener("input", updateDropPreview);

function decodeEthSecpPubkey(anyPub) {
  if (!anyPub) return null;
  const typeUrl = anyPub.typeUrl || "";
  if (typeUrl !== ETH_SECP_TYPE && typeUrl !== ETH_SECP_TYPE_LEGACY && typeUrl !== "/cosmos.crypto.secp256k1.PubKey") {
    // fall through: try raw
  }
  // PubKey { bytes key = 1; } => field tag 0x0a
  const value = anyPub.value;
  let keyBytes = value;
  if (value.length === 33 || value.length === 65) {
    keyBytes = value;
  } else if (value.length > 2 && value[0] === 0x0a) {
    const len = value[1];
    keyBytes = value.slice(2, 2 + len);
  }
  return {
    type: "tendermint/PubKeySecp256k1",
    value: toBase64(keyBytes),
  };
}

function accountParser(anyAccount) {
  // Mainnet accounts are /cosmos.auth.v1beta1.BaseAccount (verified via ABCI).
  // EthAccount wrappers (if any) nest BaseAccount as field 1.
  let base;
  const url = anyAccount.typeUrl;
  if (url === "/cosmos.auth.v1beta1.BaseAccount") {
    base = BaseAccount.decode(anyAccount.value);
  } else if (
    url === "/cosmos.evm.types.v1.EthAccount" ||
    url === "/ethermint.types.v1.EthAccount"
  ) {
    const raw = anyAccount.value;
    if (raw[0] !== 0x0a) throw new Error(`未対応アカウント型: ${url}`);
    const len = raw[1];
    if (len > 127) throw new Error("EthAccount のネストが長すぎます");
    base = BaseAccount.decode(raw.slice(2, 2 + len));
  } else {
    throw new Error(`未対応アカウント typeUrl: ${url}`);
  }
  return {
    address: base.address,
    pubkey: base.pubKey ? decodeEthSecpPubkey(base.pubKey) : null,
    accountNumber: Number(base.accountNumber),
    sequence: Number(base.sequence),
  };
}

function chainInfoForSuggest(rpc, lcd) {
  const rest = lcd || rpc; // Keplr requires rest; official LCD list is empty
  return {
    chainId: CHAIN.chainId,
    chainName: CHAIN.chainName,
    rpc,
    rest,
    bip44: { coinType: CHAIN.coinType },
    bech32Config: {
      bech32PrefixAccAddr: "infinite",
      bech32PrefixAccPub: "infinitepub",
      bech32PrefixValAddr: "infinitevaloper",
      bech32PrefixValPub: "infinitevaloperpub",
      bech32PrefixConsAddr: "infinitevalcons",
      bech32PrefixConsPub: "infinitevalconspub",
    },
    currencies: [
      {
        coinDenom: CHAIN.displayDenom,
        coinMinimalDenom: CHAIN.denom,
        coinDecimals: CHAIN.decimals,
        coinImageUrl: "https://assets.infinitedrive.xyz/tokens/42/icon.png",
      },
    ],
    feeCurrencies: [
      {
        coinDenom: CHAIN.displayDenom,
        coinMinimalDenom: CHAIN.denom,
        coinDecimals: CHAIN.decimals,
        gasPriceStep: {
          low: 1000000000,
          average: 1000000000,
          high: 2000000000,
        },
      },
    ],
    stakeCurrency: {
      coinDenom: CHAIN.displayDenom,
      coinMinimalDenom: CHAIN.denom,
      coinDecimals: CHAIN.decimals,
    },
    features: ["eth-address-gen", "eth-key-sign", "ibc-transfer", "ibc-go"],
  };
}

function detectProvider(kind) {
  if (kind === "keplr") {
    if (window.keplr) return window.keplr;
    if (window.leap?.mode === "extension" && window.keplr) return window.keplr;
    return null;
  }
  if (kind === "leap") return window.leap || null;
  return null;
}

async function suggestAndEnable(provider, rpc, lcd) {
  const info = chainInfoForSuggest(rpc, lcd);
  try {
    await provider.experimentalSuggestChain(info);
  } catch (e) {
    // some wallets already have the chain
    console.warn("suggestChain", e);
  }
  await provider.enable(CHAIN.chainId);
}

async function connect(kind) {
  const provider = detectProvider(kind);
  if (!provider) {
    setStatus(
      $("walletStatus"),
      kind === "keplr"
        ? "Keplr が見つかりません。Keplr アプリのアプリ内ブラウザで開くか、拡張機能を入れてください。\nhttps://www.keplr.app/"
        : "Leap が見つかりません。Leap アプリのアプリ内ブラウザで開いてください。\nhttps://www.leapwallet.io/",
      "err"
    );
    return;
  }
  const rpc = getRpc();
  const lcd = getLcd();
  setStatus($("walletStatus"), "接続中…");
  try {
    await suggestAndEnable(provider, rpc, lcd);
    const signer = provider.getOfflineSigner
      ? provider.getOfflineSigner(CHAIN.chainId)
      : provider.getOfflineSignerAuto
        ? await provider.getOfflineSignerAuto(CHAIN.chainId)
        : null;
    if (!signer) throw new Error("OfflineSigner を取得できませんでした");
    const accounts = await signer.getAccounts();
    if (!accounts?.length) throw new Error("アカウントがありません");
    state.wallet = kind;
    state.offlineSigner = signer;
    state.address = accounts[0].address;
    $("chainPill").textContent = `接続済み · ${kind === "leap" ? "Leap" : "Keplr"}`;
    $("chainPill").classList.remove("err");
    $("chainPill").classList.add("ok");
    $("walletStatus").classList.add("hidden");
    renderAccount(kind === "leap" ? "Leap（Cosmos）" : "Keplr（Cosmos）");
    await refreshBalance();
    loadRewards().catch(() => {});
    loadDelegationInfo().catch(() => {});
    loadRedelegations().catch(() => {});
  } catch (e) {
    console.error(e);
    setStatus($("walletStatus"), `接続失敗: ${e.message || e}`, "err");
  }
}

async function makeQueryClient() {
  const tm = await connectComet(await browserRpc());
  return {
    tm,
    query: QueryClient.withExtensions(tm, setupStakingExtension, setupBankExtension, setupDistributionExtension),
  };
}

async function refreshBalance() {
  if (!state.address) return;
  try {
    const { query } = await makeQueryClient();
    const bal = await query.bank.balance(state.address, CHAIN.denom);
    const raw = bal?.amount || "0";
    const human = formatHuman(raw, CHAIN.decimals);
    showAmount($("balanceText"), raw);
    $("balanceText").title = `${human} 42（${raw} drop）`;
  } catch (e) {
    $("balanceText").textContent = `取得失敗: ${e.message || e}`;
  }
}

function formatHuman(baseStr, decimals) {
  const s = baseStr.padStart(decimals + 1, "0");
  const whole = s.slice(0, -decimals) || "0";
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

async function pingEndpoints() {
  setStatus($("endpointStatus"), "RPC を確認中…（自動フォールバックあり）");
  try {
    const rpc = await browserRpc(true);
    const res = await fetch(`${rpc}/status`, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    const net = j?.result?.node_info?.network;
    const h = j?.result?.sync_info?.latest_block_height;
    const catching = j?.result?.sync_info?.catching_up;
    if (net && net !== CHAIN.chainId) {
      setStatus($("endpointStatus"), `警告: network=${net} (期待 ${CHAIN.chainId}) height=${h}`, "err");
    } else {
      setStatus(
        $("endpointStatus"),
        `RPC OK · 使用中: ${describeRpc(rpc)}\n` +
          `network=${net || "?"} · height=${h} · catching_up=${catching}\n` +
          `試行結果:\n${rpcCache.tried.join("\n")}\n` +
          `（Keplr/Leap へのチェーン登録には入力欄の ${getRpc()} を使用）\n` +
          `LCD: ${getLcd() || "（未設定）"}\nEVM RPC: ${getEvmRpc()} · chainId ${EVM.chainIdHex} · staking ${EVM.stakingPrecompile}`,
        "ok"
      );
    }
  } catch (e) {
    setStatus($("endpointStatus"), `RPC 失敗: ${e.message || e}`, "err");
  }
}

function renderValidators(validators) {
  const box = $("validatorList");
  box.innerHTML = "";
  box.classList.remove("hidden");
  const isBonded = (v) => v.status === "BOND_STATUS_BONDED" || v.status === 3 || v.status === "3";
  const rankOf = (v) => (v.jailed ? 2 : isBonded(v) ? 0 : 1);
  const bonded = validators
    .slice()
    .sort((a, b) => rankOf(a) - rankOf(b) || (BigInt(b.tokens || 0) > BigInt(a.tokens || 0) ? 1 : BigInt(b.tokens || 0) < BigInt(a.tokens || 0) ? -1 : 0));
  if (!bonded.length) {
    box.innerHTML = `<div class="empty">バリデータがありません</div>`;
    ui.updateValCount(0);
    return;
  }
  const activePower = bonded.filter((v) => rankOf(v) === 0).reduce((a, v) => a + BigInt(v.tokens || 0), 0n);
  const selected = ($("valoper").value || "").trim().toLowerCase();
  for (const v of bonded) {
    const el = document.createElement("div");
    const vRank = rankOf(v);
    el.className = "val" + (vRank === 2 ? " jailed" : vRank === 1 ? " inactive" : "");
    el.dataset.addr = v.operatorAddress;
    el.dataset.state = vRank === 2 ? "jail" : vRank === 1 ? "off" : "on";
    el.setAttribute("role", "option");
    el.tabIndex = 0;
    const moniker = v.description?.moniker || "(no moniker)";
    el.dataset.search = `${moniker} ${v.operatorAddress}`.toLowerCase();
    const tokens = v.tokens || "0";
    const commPct = decToPct(v.commission?.commissionRates?.rate);
    const share = vRank === 0 && activePower > 0n ? Number((BigInt(tokens) * 10000n) / activePower) / 100 : null;
    el.innerHTML = `<div class="vbody"><div class="vtop"><span class="name"></span>${vRank === 2 ? `<span class="vbadge jail">⚠ ジェイル中</span>` : vRank === 1 ? `<span class="vbadge off">非アクティブ</span>` : `<span class="vbadge on">アクティブ</span>`}</div><div class="addr"></div><div class="facts"><span>手数料 <b class="c"></b></span><span>委任量 <b class="t"></b></span></div></div><button type="button" class="icon-btn" aria-label="アドレスをコピー">コピー</button>`;
    el.querySelector(".name").textContent = moniker;
    el.querySelector(".addr").textContent = short(v.operatorAddress);
    el.querySelector(".addr").title = v.operatorAddress;
    el.querySelector(".c").textContent = commPct;
    el.querySelector(".t").textContent = `${Number(formatHuman(tokens, CHAIN.decimals)).toLocaleString("ja-JP", { maximumFractionDigits: BigInt(tokens) < 10n ** 21n ? 2 : 0 })} 42${share != null ? `（${share.toFixed(2)}%）` : ""}`;
    el.querySelector(".t").title = `${formatHuman(tokens, CHAIN.decimals)} 42`;
    const rw = (typeof rewardsState !== "undefined" ? rewardsState.rows : []).find(
      (r) => r.validator === v.operatorAddress || r.validator.toLowerCase() === String(v.operatorAddress).toLowerCase()
    );
    if (rw && BigInt(rw.drop) > 0n) {
      const hint = document.createElement("div");
      hint.className = "rw-hint";
      hint.textContent = `未受取 ≈ ${fmt42(rw.drop)} 42`;
      el.querySelector(".vbody").appendChild(hint);
    }
    el.querySelector(".icon-btn").addEventListener("click", (ev) => {
      ev.stopPropagation();
      ui.copy(v.operatorAddress, ev.currentTarget);
    });
    const select = () => {
      box.querySelectorAll(".val").forEach((x) => { x.classList.remove("active"); x.setAttribute("aria-selected", "false"); });
      el.classList.add("active");
      el.setAttribute("aria-selected", "true");
      $("valoper").value = v.operatorAddress;
      syncClaimSelected();
      ui.renderSelected();
      loadDelegationInfo().catch(() => {});
      if (vRank === 2) setStatus($("valStatus"), `⚠ ${moniker} はジェイル中です。\n報酬は発生せず、ダウンタイム等でスラッシュされた可能性があります。委任や乗り換えの先には選ばないでください。\n既に委任している場合は、委任解除または乗り換えを検討してください。`, "err");
      else if (vRank === 1) setStatus($("valStatus"), `⚠ ${moniker} は非アクティブ（アクティブセット外）です。委任しても報酬は発生しません。`, "err");
      else $("valStatus").classList.add("hidden");
    };
    el.addEventListener("click", select);
    el.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); select(); } });
    if (selected && v.operatorAddress.toLowerCase() === selected) { el.classList.add("active"); el.setAttribute("aria-selected", "true"); }
    box.appendChild(el);
  }
  ui.updateValCount(bonded.length);
  ui.applyValFilter();
}

async function loadValidators() {
  ui.showValSkeleton();
  $("valStatus").classList.add("hidden");
  try {
    // All statuses (bonded list for selection + jailed/inactive kept for the redelegate destination warnings)
    let all = null;
    try { all = await fetchAllValidatorsCosmos(); } catch (e) { console.warn("validators(all)", e); }
    let list;
    if (all) {
      list = all.slice();
      setValCache(all.map(normalizeCosmosValidator), "Cosmos RPC (x/staking)");
    } else {
      const { query } = await makeQueryClient();
      list = (await query.staking.validators("BOND_STATUS_BONDED")).validators || [];
      setValCache(list.map(normalizeCosmosValidator), "Cosmos RPC (bonded のみ)");
    }
    renderValidators(list);
    const nJail = list.filter((v) => v.jailed).length;
    const nOn = list.filter((v) => !v.jailed && (v.status === 3 || v.status === "BOND_STATUS_BONDED")).length;
    const nOff = list.length - nJail - nOn;
    ui.setValCounts({ all: list.length, on: nOn, off: nOff, jail: nJail });
    if (!$("valStatus").classList.contains("err")) $("valStatus").classList.add("hidden");
  } catch (e) {
    console.error(e);
    ui.showValError();
    setStatus(
      $("valStatus"),
      `取得失敗: ${e.message || e}\nvaloper アドレスを手入力すれば委任は可能です。`,
      "err"
    );
  }
}

function assertValoper(addr) {
  const a = (addr || "").trim();
  if (!a.startsWith("infinitevaloper1") || a.length < 20) {
    throw new Error("バリデータは infinitevaloper1... 形式で指定してください");
  }
  return a;
}

/**
 * Sign (SIGN_MODE_DIRECT) + broadcast with an ethsecp256k1 pubkey in AuthInfo.
 * CosmJS signAndBroadcast always puts /cosmos.crypto.secp256k1.PubKey in AuthInfo, whose
 * address (ripemd160(sha256)) != the keccak-derived infinite1... address → SetPubKeyDecorator
 * rejects with "pubKey does not match signer address". Keplr/Leap sign keccak for coinType 60.
 */
async function cosmosSignAndBroadcast(msgs, fee, memo) {
  const client = await SigningStargateClient.connectWithSigner(await browserRpc(), state.offlineSigner, { accountParser });
  const { accountNumber, sequence } = await client.getSequence(state.address);
  const acct = (await state.offlineSigner.getAccounts()).find((a) => a.address === state.address);
  if (!acct?.pubkey?.length) throw new Error("ウォレットから公開鍵を取得できませんでした");
  const pubkey = {
    typeUrl: ETH_SECP_TYPE,
    value: Uint8Array.from([0x0a, acct.pubkey.length, ...acct.pubkey]), // PubKey { bytes key = 1 }
  };
  const bodyBytes = client.registry.encode({ typeUrl: "/cosmos.tx.v1beta1.TxBody", value: { messages: msgs, memo } });
  const authInfoBytes = makeAuthInfoBytes([{ pubkey, sequence }], fee.amount, Number(fee.gas), undefined, undefined);
  const signDoc = makeSignDoc(bodyBytes, authInfoBytes, CHAIN.chainId, accountNumber);
  const { signed, signature } = await state.offlineSigner.signDirect(state.address, signDoc);
  const txBytes = TxRaw.encode(
    TxRaw.fromPartial({
      bodyBytes: signed.bodyBytes,
      authInfoBytes: signed.authInfoBytes,
      signatures: [fromBase64(signature.signature)],
    })
  ).finish();
  return client.broadcastTx(txBytes);
}

async function delegate() {
  if (!state.offlineSigner || !state.address) {
    setStatus($("txStatus"), "先にウォレットを接続してください", "err");
    return;
  }
  let valoper, amountDrop, gas, gasPrice;
  try {
    valoper = assertValoper($("valoper").value);
    amountDrop = toBaseUnits($("amount42").value);
    if (BigInt(amountDrop) <= 0n) throw new Error("量は 0 より大きくしてください");
    gas = String(parseInt($("gasLimit").value, 10) || 350000);
    gasPrice = String($("gasPrice").value || "1000000000");
    if (!/^\d+$/.test(gasPrice)) throw new Error("gas price が不正です");
  } catch (e) {
    setStatus($("txStatus"), e.message || String(e), "err");
    return;
  }
  if (!confirmJailedTarget($("valoper").value)) { setStatus($("txStatus"), "委任を中止しました", "err"); return; }

  const feeAmount = (BigInt(gas) * BigInt(gasPrice)).toString();
  const fee = {
    amount: [{ denom: CHAIN.denom, amount: feeAmount }],
    gas,
  };

  const msg = {
    typeUrl: "/cosmos.staking.v1beta1.MsgDelegate",
    value: {
      delegatorAddress: state.address,
      validatorAddress: valoper,
      amount: { denom: CHAIN.denom, amount: amountDrop },
    },
  };

  setStatus(
    $("txStatus"),
    `署名・送信中…\nfrom: ${state.address}\nto: ${valoper}\namount: ${amountDrop} drop\nfee: ${feeAmount} drop / gas ${gas}`
  );

  try {
    const result = await cosmosSignAndBroadcast([msg], fee, "delegate via mobile web");
    if (result.code !== undefined && result.code !== 0) {
      setStatus(
        $("txStatus"),
        `Tx 失敗 code=${result.code}\n${result.rawLog || ""}`,
        "err"
      );
      return;
    }
    const hash = result.transactionHash;
    const link = CHAIN.explorerTx(hash);
    setStatus(
      $("txStatus"),
      `成功\ntxhash: ${hash}\nExplorer (EVM Blockscout — Cosmos tx は表示されない場合あり):\n${link}\n高さ: ${result.height ?? "?"}`,
      "ok"
    );
    await refreshBalance();
    loadDelegationInfo().catch(() => {});
  } catch (e) {
    console.error(e);
    setStatus($("txStatus"), `送信エラー: ${e.message || e}`, "err");
  }
}


// ---- MetaMask / EVM staking precompile path ----
// Evidence: genesis active_static_precompiles includes 0x...0800;
// live eth_call validators() returns 23 bonded; estimateGas(delegate) reaches staking module.
const EVM = {
  chainIdDec: 421018,
  chainIdHex: "0x66c9a",
  chainName: "Infinite Drive",
  nativeCurrency: { name: "Improbability", symbol: "42", decimals: 18 },
  defaultRpc: "https://evm-rpc.infinitedrive.xyz",
  backupRpcs: [
    "https://evm-rpc-infinite.mschihuahua.org",
    "https://evm-rpc.infinitepanda.xyz",
  ],
  explorer: "https://scan.infinitedrive.xyz",
  stakingPrecompile: "0x0000000000000000000000000000000000000800",
  // Minimal ABI — cosmos/evm StakingI.delegate
  delegateAbi: [
    "function delegate(address delegatorAddress, string validatorAddress, uint256 amount) returns (bool)",
    "function validators(string status, (bytes key,uint64 offset,uint64 limit,bool countTotal,bool reverse) pageRequest) view returns ((string operatorAddress,string consensusPubkey,bool jailed,uint8 status,uint256 tokens,uint256 delegatorShares,string description,int64 unbondingHeight,int64 unbondingTime,uint256 commission,uint256 minSelfDelegation)[] validators, (bytes nextKey,uint64 total) pageResponse)",
    "function delegation(address delegatorAddress, string validatorAddress) view returns (uint256 shares, (string denom, uint256 amount) balance)",
  ],
};

function getEvmRpc() {
  return ($("evmRpcUrl").value || EVM.defaultRpc).trim().replace(/\/$/, "");
}

function getEthereum() {
  return window.ethereum || null;
}

async function ensureInfiniteDriveChain(eth) {
  const params = {
    chainId: EVM.chainIdHex,
    chainName: EVM.chainName,
    nativeCurrency: EVM.nativeCurrency,
    rpcUrls: [getEvmRpc(), ...EVM.backupRpcs],
    blockExplorerUrls: [EVM.explorer],
  };
  try {
    await eth.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: EVM.chainIdHex }],
    });
  } catch (switchErr) {
    // 4902 = unrecognized chain
    if (switchErr?.code === 4902 || /Unrecognized chain/i.test(String(switchErr?.message || ""))) {
      await eth.request({ method: "wallet_addEthereumChain", params: [params] });
    } else {
      throw switchErr;
    }
  }
}

async function connectMetaMask() {
  const eth = getEthereum();
  if (!eth) {
    setStatus(
      $("walletStatus"),
      "MetaMask が見つかりません。拡張機能を入れるか、MetaMask アプリ内ブラウザで開いてください。\nhttps://metamask.io/",
      "err"
    );
    return;
  }
  setStatus($("walletStatus"), "MetaMask 接続中…");
  try {
    const accounts = await eth.request({ method: "eth_requestAccounts" });
    if (!accounts?.length) throw new Error("アカウントがありません");
    await ensureInfiniteDriveChain(eth);
    // re-read after switch
    const chainId = await eth.request({ method: "eth_chainId" });
    if (String(chainId).toLowerCase() !== EVM.chainIdHex.toLowerCase()) {
      throw new Error(`チェーン切替失敗: got ${chainId}, want ${EVM.chainIdHex}`);
    }
    state.wallet = "metamask";
    state.offlineSigner = null;
    state.address = accounts[0];
    state.evmAddress = accounts[0];
    $("chainPill").textContent = "接続済み · MetaMask";
    $("chainPill").classList.remove("err");
    $("chainPill").classList.add("ok");
    $("walletStatus").classList.add("hidden");
    renderAccount(`MetaMask（EVM · ${EVM.stakingPrecompile.slice(0, 4)}…${EVM.stakingPrecompile.slice(-4)}）`);
    await refreshEvmBalance();
    loadRewards().catch(() => {});
    loadDelegationInfo().catch(() => {});
    loadRedelegations().catch(() => {});
  } catch (e) {
    console.error(e);
    setStatus($("walletStatus"), `MetaMask 接続失敗: ${e.message || e}`, "err");
  }
}

async function refreshEvmBalance() {
  if (!state.evmAddress && state.wallet !== "metamask") return;
  const addr = state.evmAddress || state.address;
  try {
    const eth = getEthereum();
    const balHex = await eth.request({
      method: "eth_getBalance",
      params: [addr, "latest"],
    });
    const raw = BigInt(balHex).toString();
    const human = formatHuman(raw, CHAIN.decimals);
    showAmount($("balanceText"), raw);
    $("balanceText").title = `${human} 42（${raw} drop）· EVM`;
  } catch (e) {
    $("balanceText").textContent = `EVM 残高取得失敗: ${e.message || e}`;
  }
}

function assertValidatorAny(addr) {
  const a = (addr || "").trim();
  if (a.startsWith("infinitevaloper1") && a.length >= 20) return a;
  if (/^0x[0-9a-fA-F]{40}$/.test(a)) return a;
  throw new Error("バリデータは infinitevaloper1... または 0x + 40 hex で指定してください");
}

async function loadValidatorsEvm() {
  setStatus($("valStatus"), "バリデータを EVM プリコンパイル経由で取得中…");
  try {
    const { BrowserProvider, Contract, formatEther } = await import("/vendor/ethers-c9f32311d4.js");
    // Prefer injected provider when on MetaMask; else public RPC
    let provider;
    if (getEthereum() && state.wallet === "metamask") {
      provider = new BrowserProvider(getEthereum());
    } else {
      const { JsonRpcProvider } = await import("/vendor/ethers-c9f32311d4.js");
      provider = new JsonRpcProvider(getEvmRpc());
    }
    const c = new Contract(EVM.stakingPrecompile, EVM.delegateAbi, provider);
    const dataHex = await provider.call({
      to: EVM.stakingPrecompile,
      data: c.interface.encodeFunctionData("validators", [
        "BOND_STATUS_BONDED",
        { key: "0x", offset: 0n, limit: 50n, countTotal: true, reverse: false },
      ]),
    });
    const decoded = c.interface.decodeFunctionResult("validators", dataHex);
    const vals = decoded[0];
    const total = decoded[1][1];
    const mapped = [];
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      // Avoid named access on description (ABI quirk); use indices
      const operatorAddress = v[0];
      const jailed = v[2];
      const status = Number(v[3]);
      const tokens = v[4].toString();
      mapped.push({
        operatorAddress,
        jailed,
        status: status === 3 ? "BOND_STATUS_BONDED" : String(status),
        tokens,
        description: { moniker: operatorAddress.slice(0, 10) + "…" },
        commission: { commissionRates: { rate: v[9].toString() } }, // LegacyDec × 1e18
      });
    }
    renderValidators(mapped);
    if (!valCache.list.length) {
      setValCache(mapped.map((m) => ({
        operatorAddress: hexToBech32(m.operatorAddress, "infinitevaloper"),
        moniker: m.description.moniker, jailed: !!m.jailed, statusNum: m.status === "BOND_STATUS_BONDED" ? 3 : Number(m.status),
        tokens: m.tokens, rate: m.commission.commissionRates.rate, maxRate: null,
      })), "EVM Staking precompile（bonded のみ）");
    }
    setStatus(
      $("valStatus"),
      `${mapped.length} 件取得 (staking precompile) · total bonded≈${total}\n※ operatorAddress は 0x hex。delegate() は bech32 / hex 双方可（検証済み）。`,
      "ok"
    );
  } catch (e) {
    console.error(e);
    setStatus($("valStatus"), `EVM 一覧失敗: ${e.message || e}`, "err");
  }
}

async function delegateEvm() {
  if (state.wallet !== "metamask" || !state.address) {
    setStatus($("txStatus"), "先に MetaMask を接続してください（または Cosmos ボタンを使ってください）", "err");
    return;
  }
  let validator, amountDrop;
  try {
    validator = assertValidatorAny($("valoper").value);
    amountDrop = toBaseUnits($("amount42").value);
    if (BigInt(amountDrop) <= 0n) throw new Error("量は 0 より大きくしてください");
  } catch (e) {
    setStatus($("txStatus"), e.message || String(e), "err");
    return;
  }
  if (!confirmJailedTarget($("valoper").value)) { setStatus($("txStatus"), "委任を中止しました", "err"); return; }

  setStatus(
    $("txStatus"),
    `MetaMask で署名…\nto: ${EVM.stakingPrecompile}\ndelegate(${state.address}, ${validator}, ${amountDrop})\n※ msg.value = 0（残高 drop から減算）`
  );

  try {
    const eth = getEthereum();
    await ensureInfiniteDriveChain(eth);
    const { BrowserProvider, Contract } = await import("/vendor/ethers-c9f32311d4.js");
    const provider = new BrowserProvider(eth);
    const signer = await provider.getSigner();
    const from = await signer.getAddress();
    if (from.toLowerCase() !== state.address.toLowerCase()) {
      state.address = from;
      state.evmAddress = from;
    }
    const c = new Contract(EVM.stakingPrecompile, EVM.delegateAbi, signer);
    // Important: do NOT send value — bond denom is taken from account balance
    const tx = await c.delegate(from, validator, BigInt(amountDrop));
    setStatus($("txStatus"), `送信済み\ntxhash: ${tx.hash}\n確認待ち…`);
    const receipt = await tx.wait();
    const link = `${EVM.explorer}/tx/${tx.hash}`;
    setStatus(
      $("txStatus"),
      `成功 (EVM)\ntxhash: ${tx.hash}\nstatus: ${receipt?.status}\nExplorer:\n${link}`,
      "ok"
    );
    await refreshEvmBalance();
    loadDelegationInfo().catch(() => {});
  } catch (e) {
    console.error(e);
    const msg = e?.shortMessage || e?.reason || e?.message || String(e);
    setStatus($("txStatus"), `MetaMask delegate 失敗: ${msg}`, "err");
  }
}


// ---- Staking rewards (claim / withdraw) ----
// Verified 2026-10-06 JST against live mainnet (app infinited 0.3.1):
//  - x/distribution EVM params: active_static_precompiles includes 0x...0801
//  - eth_call delegationTotalRewards / delegationRewards / delegatorValidators /
//    delegatorWithdrawAddress succeed; eth_estimateGas withdrawDelegatorRewards & claimRewards succeed
//  - withdrawDelegatorRewards requires validatorAddress as bech32 (infinitevaloper1...); 0x hex is rejected
//  - claimRewards: maxRetrieve must be <= staking MaxValidators (100); msg.sender must equal delegatorAddress
//  - there is NO withdrawAll() in the distribution precompile ("no method with id")
//  - Cosmos /cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward simulates OK (~48k + ~71k gas per msg)
const DIST = {
  precompile: "0x0000000000000000000000000000000000000801",
  // Subset of cosmos/evm precompiles/distribution/abi.json (see distribution-precompile-abi.json)
  abi: [
    "function withdrawDelegatorRewards(address delegatorAddress, string validatorAddress) returns ((string denom, uint256 amount)[] amount)",
    "function claimRewards(address delegatorAddress, uint32 maxRetrieve) returns (bool success)",
    "function delegationTotalRewards(address delegatorAddress) view returns ((string validatorAddress, (string denom, uint256 amount, uint8 precision)[] reward)[] rewards, (string denom, uint256 amount, uint8 precision)[] total)",
    "function delegatorWithdrawAddress(address delegatorAddress) view returns (string withdrawAddress)",
  ],
  maxRetrieveCap: 100, // staking params max_validators (live)
  cosmosGasBase: 100000,
  cosmosGasPerMsg: 100000,
};

const rewardsState = { rows: [], source: null }; // rows: [{ validator, drop }]

function bech32ToHex(addr) {
  return "0x" + toHex(fromBech32(addr, 90).data);
}
function hexToBech32(hex, prefix = CHAIN.bech32Prefix) {
  return toBech32(prefix, fromHex(hex.replace(/^0x/i, "")));
}
/** LegacyDec proto string (value × 1e18, no point) → integer drop string (truncated) */
function decStringToDrop(decStr) {
  const s = String(decStr || "0").replace(/^0+(?=\d)/, "");
  if (s.includes(".")) return s.split(".")[0] || "0"; // already human-formatted Dec
  return s.length > 18 ? s.slice(0, -18) : "0";
}
function short(addr) {
  return addr.length > 24 ? `${addr.slice(0, 16)}…${addr.slice(-6)}` : addr;
}
function fmt42(drop) {
  const h = formatHuman(String(drop), CHAIN.decimals);
  const [w, f = ""] = h.split(".");
  return f ? `${w}.${f.slice(0, 6)}` : w;
}

async function evmReadProvider() {
  const { BrowserProvider, JsonRpcProvider } = await import("/vendor/ethers-c9f32311d4.js");
  if (getEthereum() && state.wallet === "metamask") return new BrowserProvider(getEthereum());
  return new JsonRpcProvider(getEvmRpc(), EVM.chainIdDec, { staticNetwork: true });
}

/** Cosmos query (distribution gRPC via Comet ABCI) */
async function queryRewardsCosmos(bech32Addr) {
  const { query } = await makeQueryClient();
  const res = await query.distribution.delegationTotalRewards(bech32Addr);
  const rows = (res.rewards || []).map((r) => {
    const c = (r.reward || []).find((x) => x.denom === CHAIN.denom);
    return { validator: r.validatorAddress, drop: c ? decStringToDrop(c.amount) : "0" };
  });
  let withdrawAddr = null;
  try {
    withdrawAddr = (await query.distribution.delegatorWithdrawAddress(bech32Addr)).withdrawAddress;
  } catch {}
  return { rows, withdrawAddr, source: "Cosmos RPC (x/distribution)" };
}

/** EVM query (Distribution precompile eth_call) */
async function queryRewardsEvm(hexAddr) {
  const { Interface } = await import("/vendor/ethers-c9f32311d4.js");
  const iface = new Interface(DIST.abi);
  const provider = await evmReadProvider();
  const ret = await provider.call({
    to: DIST.precompile,
    data: iface.encodeFunctionData("delegationTotalRewards", [hexAddr]),
  });
  const [rewards] = iface.decodeFunctionResult("delegationTotalRewards", ret);
  // DecCoin.amount is already truncated to integer drop; precision (18) is informational
  const rows = rewards.map((r) => {
    const c = r[1].find((x) => x[0] === CHAIN.denom);
    return { validator: r[0], drop: c ? c[1].toString() : "0" };
  });
  let withdrawAddr = null;
  try {
    const w = await provider.call({
      to: DIST.precompile,
      data: iface.encodeFunctionData("delegatorWithdrawAddress", [hexAddr]),
    });
    withdrawAddr = iface.decodeFunctionResult("delegatorWithdrawAddress", w)[0];
  } catch {}
  return { rows, withdrawAddr, source: "EVM Distribution precompile 0x…0801" };
}

function renderRewards() {
  const box = $("rewardList");
  box.innerHTML = "";
  const rows = rewardsState.rows;
  const total = rows.reduce((a, r) => a + BigInt(r.drop), 0n);
  showAmount($("rewardsTotal"), total);
  $("rewardsTotal").title = `${total} drop`;
  const claimable = rows.filter((r) => BigInt(r.drop) > 0n);
  $("btnClaimAll").disabled = claimable.length === 0;
  $("btnClaimAll").textContent = claimable.length > 1 ? `すべて受け取る（${claimable.length} 件）` : "すべて受け取る";
  if (!rows.length) {
    box.classList.remove("hidden");
    box.innerHTML = `<div class="empty">まだ委任がありません（報酬なし）</div>`;
    return;
  }
  box.classList.remove("hidden");
  for (const r of rows) {
    const el = document.createElement("div");
    el.className = "rw";
    el.innerHTML = `<div><div class="amt mono"></div><div class="meta mono muted"></div></div>`;
    el.querySelector(".amt").textContent = `${fmt42(r.drop)} 42`;
    el.querySelector(".meta").textContent = valLabel(r.validator);
    el.querySelector(".meta").title = r.validator;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "secondary";
    b.textContent = "受け取る";
    b.disabled = BigInt(r.drop) === 0n;
    b.addEventListener("click", () => claimRewards([r.validator]));
    el.appendChild(b);
    box.appendChild(el);
  }
  syncClaimSelected();
}

async function loadRewards({ quiet = false } = {}) {
  if (!state.address) {
    setStatus($("rewardStatus"), "先にウォレットを接続してください", "err");
    return;
  }
  if (!quiet) setStatus($("rewardStatus"), "報酬を照会中…");
  const isEvm = state.wallet === "metamask";
  const bech = isEvm ? hexToBech32(state.address) : state.address;
  const hex = isEvm ? state.address : bech32ToHex(state.address);
  let res, firstErr;
  // Primary path matches the wallet; fallback to the other endpoint (same account bytes, coin type 60)
  const order = isEvm ? [() => queryRewardsEvm(hex), () => queryRewardsCosmos(bech)]
                      : [() => queryRewardsCosmos(bech), () => queryRewardsEvm(hex)];
  for (const fn of order) {
    try { res = await fn(); break; } catch (e) { console.warn("rewards query", e); firstErr ||= e; }
  }
  if (!res) {
    if (quiet) return;
    setStatus($("rewardStatus"), `照会失敗: ${firstErr?.message || firstErr}`, "err");
    return;
  }
  rewardsState.rows = res.rows;
  rewardsState.source = res.source;
  renderRewards();
  $("withdrawAddrText").textContent = res.withdrawAddr
    ? (res.withdrawAddr === bech ? "受取先: このウォレット" : `受取先: ${short(res.withdrawAddr)}（※ 本人以外のアドレスに設定済み）`)
    : "";
  if (!quiet) setStatus($("rewardStatus"), `${res.rows.length} バリデータ · 照会元: ${res.source}\n${bech}\n${hex}`, "ok");
  // Refresh validator list reward hints if already shown
  const vbox = $("validatorList");
  if (vbox && !vbox.classList.contains("hidden") && vbox.querySelector(".val")) {
    // soft re-annotate: update rw-hint nodes without full reload
    vbox.querySelectorAll(".val").forEach((el) => {
      const addr = el.dataset.addr || "";
      const existing = el.querySelector(".rw-hint");
      const row = rewardsState.rows.find(
        (r) => r.validator === addr || r.validator.toLowerCase() === addr.toLowerCase()
      );
      if (row && BigInt(row.drop) > 0n) {
        if (existing) existing.textContent = `未受取 ≈ ${fmt42(row.drop)} 42`;
        else {
          const hint = document.createElement("div");
          hint.className = "rw-hint";
          hint.textContent = `未受取 ≈ ${fmt42(row.drop)} 42`;
          el.querySelector(".vbody")?.appendChild(hint);
        }
      } else if (existing) {
        existing.remove();
      }
    });
  }
}

async function claimRewards(validators) {
  if (!state.address) {
    setStatus($("rewardStatus"), "先にウォレットを接続してください", "err");
    return;
  }
  validators = validators.filter(Boolean);
  if (!validators.length) {
    setStatus($("rewardStatus"), "受け取れる報酬がありません", "err");
    return;
  }
  const btns = [$("btnClaimAll"), ...$("rewardList").querySelectorAll("button")];
  btns.forEach((b) => (b.disabled = true));
  try {
    if (state.wallet === "metamask") await claimEvm(validators);
    else await claimCosmos(validators);
  } finally {
    await loadRewards({ quiet: true }).catch(() => {});
    if (state.wallet === "metamask") await refreshEvmBalance(); else await refreshBalance();
  }
}

async function claimCosmos(validators) {
  if (!state.offlineSigner) {
    setStatus($("rewardStatus"), "Keplr / Leap を接続してください", "err");
    return;
  }
  const gasPrice = String($("gasPrice").value || "1000000000");
  if (!/^\d+$/.test(gasPrice)) {
    setStatus($("rewardStatus"), "gas price が不正です", "err");
    return;
  }
  const gas = String(DIST.cosmosGasBase + DIST.cosmosGasPerMsg * validators.length);
  const fee = { amount: [{ denom: CHAIN.denom, amount: (BigInt(gas) * BigInt(gasPrice)).toString() }], gas };
  const msgs = validators.map((v) => ({
    typeUrl: "/cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward",
    value: { delegatorAddress: state.address, validatorAddress: v },
  }));
  setStatus(
    $("rewardStatus"),
    `署名・送信中…\nMsgWithdrawDelegatorReward × ${msgs.length}\n${validators.map(short).join("\n")}\nfee: ${fee.amount[0].amount} drop / gas ${gas}`
  );
  try {
    const result = await cosmosSignAndBroadcast(msgs, fee, "claim rewards via mobile web");
    if (result.code !== undefined && result.code !== 0) {
      setStatus($("rewardStatus"), `Tx 失敗 code=${result.code}\n${result.rawLog || ""}`, "err");
      return;
    }
    setStatus($("rewardStatus"), `受け取り成功\ntxhash: ${result.transactionHash}\n高さ: ${result.height ?? "?"}`, "ok");
  } catch (e) {
    console.error(e);
    setStatus($("rewardStatus"), `送信エラー: ${e.message || e}`, "err");
  }
}

async function claimEvm(validators) {
  const eth = getEthereum();
  if (!eth) {
    setStatus($("rewardStatus"), "MetaMask が見つかりません", "err");
    return;
  }
  try {
    await ensureInfiniteDriveChain(eth);
    const { BrowserProvider, Contract } = await import("/vendor/ethers-c9f32311d4.js");
    const signer = await new BrowserProvider(eth).getSigner();
    const from = await signer.getAddress(); // msg.sender must equal delegatorAddress
    state.address = from;
    state.evmAddress = from;
    const c = new Contract(DIST.precompile, DIST.abi, signer);
    let tx;
    if (validators.length === 1) {
      // withdrawDelegatorRewards requires bech32 valoper (0x hex is rejected on-chain)
      const v = /^0x/i.test(validators[0]) ? hexToBech32(validators[0], "infinitevaloper") : validators[0];
      setStatus($("rewardStatus"), `MetaMask で署名…\nto: ${DIST.precompile}\nwithdrawDelegatorRewards(${from}, ${v})`);
      tx = await c.withdrawDelegatorRewards(from, v);
    } else {
      // claimRewards withdraws from up to maxRetrieve delegated validators (all if >= count)
      const n = Math.max(1, Math.min(DIST.maxRetrieveCap, rewardsState.rows.length || validators.length));
      setStatus($("rewardStatus"), `MetaMask で署名…\nto: ${DIST.precompile}\nclaimRewards(${from}, ${n})`);
      tx = await c.claimRewards(from, n);
    }
    setStatus($("rewardStatus"), `送信済み\ntxhash: ${tx.hash}\n確認待ち…`);
    const receipt = await tx.wait();
    setStatus(
      $("rewardStatus"),
      `受け取り成功 (EVM)\ntxhash: ${tx.hash}\nstatus: ${receipt?.status}\nExplorer:\n${EVM.explorer}/tx/${tx.hash}`,
      receipt?.status === 1 ? "ok" : "err"
    );
  } catch (e) {
    console.error(e);
    const msg = e?.shortMessage || e?.reason || e?.message || String(e);
    setStatus($("rewardStatus"), `MetaMask claim 失敗: ${msg}`, "err");
  }
}

function syncClaimSelected() {
  const btn = $("btnClaimSelected");
  if (!btn) return;
  const v = ($("valoper").value || "").trim();
  if (!v || !rewardsState.rows.length) {
    btn.disabled = true;
    btn.textContent = "このバリデータの報酬";
    return;
  }
  const row = rewardsState.rows.find(
    (r) => r.validator === v || r.validator.toLowerCase() === v.toLowerCase()
  );
  const drop = row ? BigInt(row.drop) : 0n;
  btn.disabled = drop === 0n;
  btn.textContent = drop > 0n
    ? `このバリデータの報酬（≈ ${fmt42(drop)} 42）`
    : "このバリデータの報酬";
}

function delegateSmart() {
  if (state.wallet === "metamask") return delegateEvm();
  if (state.wallet === "keplr" || state.wallet === "leap") return delegate();
  setStatus($("txStatus"), "先にウォレットを接続してください（Keplr / Leap / MetaMask）", "err");
}

// ---- Undelegate (委任解除) ----
// Verified 2026-10-06 JST against live mainnet (height ≈ 3,794,000):
//  - ABI: cosmos/evm precompiles/staking/abi.json (identical to staking-precompile-abi.json):
//      undelegate(address delegatorAddress, string validatorAddress, uint256 amount) returns (int64 completionTime)
//      selector 0x3edab33c, nonpayable
//  - validatorAddress MUST be bech32 (infinitevaloper1...): 0x hex reverts with
//    "decoding bech32 failed: invalid separator index 40" (unlike delegate()/delegation(), which accept hex)
//  - msg.sender must equal delegatorAddress; amount > delegation reverts "invalid shares amount"
//  - eth_estimateGas (real delegator, unsigned): ≈ 193k gas partial / ≈ 170k full
//  - Cosmos Simulate MsgUndelegate: ≈ 214k gas partial / ≈ 190k full; events include withdraw_rewards
//    (pending rewards of that validator are auto-withdrawn on undelegate)
//  - staking params: unbonding_time = 1814400s (21 days), max_entries = 7
//  - ethers Result: a struct field named "entries" collides with Array.prototype.entries → use index access
const UNBOND = {
  abi: [
    "function undelegate(address delegatorAddress, string validatorAddress, uint256 amount) returns (int64 completionTime)",
    "function delegation(address delegatorAddress, string validatorAddress) view returns (uint256 shares, (string denom, uint256 amount) balance)",
    "function unbondingDelegation(address delegatorAddress, string validatorAddress) view returns ((string delegatorAddress, string validatorAddress, (int64 creationHeight, int64 completionTime, uint256 initialBalance, uint256 balance, uint64 unbondingId, int64 unbondingOnHoldRefCount)[] entries) unbondingDelegation)",
  ],
  gasMultiplier: 1.4,
  fallbackSeconds: 1814400, // last verified value, only used for wording if live query fails
};
const unbondState = { seconds: null, maxEntries: null, paramsLive: false, validator: null, delegatedDrop: null, entries: [], source: null };

function toValoperBech32(v) {
  const a = assertValidatorAny(v);
  return /^0x/i.test(a) ? hexToBech32(a, "infinitevaloper") : a;
}
function isNotFound(e) {
  return /NotFound|not found|code = 5|\(22\)/i.test(String(e?.message || e));
}
function fmtDays(sec) {
  const d = Number(sec) / 86400;
  return Number.isInteger(d) ? `${d} 日` : `${d.toFixed(2)} 日`;
}
function fmtDate(ms) {
  return new Date(ms).toLocaleString("ja-JP", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}
function remainText(ms) {
  const left = ms - Date.now();
  if (left <= 0) return "まもなく完了";
  const d = Math.floor(left / 86400000), h = Math.floor((left % 86400000) / 3600000);
  return d > 0 ? `残り約 ${d} 日 ${h} 時間` : `残り約 ${h} 時間`;
}

function renderUnbondingInfo() {
  const el = $("unbondingInfo");
  if (unbondState.seconds == null) {
    el.textContent = `解除期間を照会できませんでした（直近の確認値は ${fmtDays(UNBOND.fallbackSeconds)}）。解除中のトークンはロックされ、報酬は発生しません。`;
    return;
  }
  el.textContent =
    `解除期間: ${fmtDays(unbondState.seconds)}（staking params unbonding_time = ${unbondState.seconds} 秒・ライブ照会）。` +
    `解除中のトークンはロックされ送金できず、報酬も発生しません。` +
    (unbondState.maxEntries ? `同一バリデータの解除エントリは最大 ${unbondState.maxEntries} 件。` : "");
}

async function loadUnbondingParams() {
  try {
    const { query } = await makeQueryClient();
    const { params } = await query.staking.params();
    unbondState.seconds = Number(params.unbondingTime.seconds);
    unbondState.maxEntries = Number(params.maxEntries) || null;
    unbondState.paramsLive = true;
  } catch (e) {
    console.warn("staking params", e);
  }
  renderUnbondingInfo();
}

async function queryDelegationCosmos(bech, val) {
  const { query } = await makeQueryClient();
  let drop = "0";
  try {
    drop = (await query.staking.delegation(bech, val)).delegationResponse?.balance?.amount || "0";
  } catch (e) { if (!isNotFound(e)) throw e; }
  let entries = [];
  try {
    const u = await query.staking.unbondingDelegation(bech, val);
    entries = (u.unbond?.entries || []).map((x) => ({
      creationHeight: String(x.creationHeight),
      completionMs: Number(x.completionTime?.seconds ?? 0) * 1000,
      balance: String(x.balance),
    }));
  } catch (e) { if (!isNotFound(e)) throw e; }
  return { drop, entries, source: "Cosmos RPC (x/staking)" };
}

async function queryDelegationEvm(hex, val) {
  const { Interface } = await import("/vendor/ethers-c9f32311d4.js");
  const iface = new Interface(UNBOND.abi);
  const provider = await evmReadProvider();
  let drop = "0";
  try {
    const d = iface.decodeFunctionResult("delegation", await provider.call({
      to: EVM.stakingPrecompile, data: iface.encodeFunctionData("delegation", [hex, val]),
    }));
    drop = d[1][1].toString();
  } catch (e) { if (!isNotFound(e)) throw e; }
  let entries = [];
  try {
    const u = iface.decodeFunctionResult("unbondingDelegation", await provider.call({
      to: EVM.stakingPrecompile, data: iface.encodeFunctionData("unbondingDelegation", [hex, val]),
    }));
    entries = [...u[0][2]].map((x) => ({
      creationHeight: x[0].toString(),
      completionMs: Number(x[1]) * 1000,
      balance: x[3].toString(),
    }));
  } catch (e) { if (!isNotFound(e)) throw e; }
  return { drop, entries, source: "EVM Staking precompile 0x…0800" };
}

function renderUnbondingEntries() {
  const box = $("unbondingList");
  box.innerHTML = "";
  const list = unbondState.entries;
  if (!unbondState.validator || !list.length) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  const head = document.createElement("div");
  head.className = "unb muted";
  head.textContent = `解除中のエントリ（${list.length}${unbondState.maxEntries ? ` / ${unbondState.maxEntries}` : ""} 件）`;
  box.appendChild(head);
  for (const x of list.slice().sort((a, b) => a.completionMs - b.completionMs)) {
    const el = document.createElement("div");
    el.className = "unb";
    el.innerHTML = `<div class="mono"></div><div class="muted"></div>`;
    el.children[0].textContent = `${fmt42(x.balance)} 42`;
    el.children[0].title = `${x.balance} drop`;
    el.children[1].textContent = `完了予定 ${fmtDate(x.completionMs)}（${remainText(x.completionMs)}）· 高さ ${x.creationHeight}`;
    box.appendChild(el);
  }
}

let delegationSeq = 0;
async function loadDelegationInfo() {
  const seq = ++delegationSeq;
  const raw = ($("valoper").value || "").trim();
  Object.assign(unbondState, { validator: null, delegatedDrop: null, entries: [], source: null });
  $("delegatedText").textContent = "—";
  $("delegatedText").title = "";
  $("btnUndelegateMax").disabled = true;
  renderUnbondingEntries();
  onRedelegateSourceChanged();
  if (!state.address) {
    $("delegatedSub").textContent = "ウォレット接続後、バリデータを選ぶと表示されます";
    return;
  }
  let val;
  try { val = toValoperBech32(raw); } catch {
    $("delegatedSub").textContent = raw ? "バリデータアドレスが不正です" : "バリデータを選択してください";
    return;
  }
  $("delegatedSub").textContent = "照会中…";
  const isEvm = state.wallet === "metamask";
  const bech = isEvm ? hexToBech32(state.address) : state.address;
  const hex = isEvm ? state.address : bech32ToHex(state.address);
  const order = isEvm ? [() => queryDelegationEvm(hex, val), () => queryDelegationCosmos(bech, val)]
                      : [() => queryDelegationCosmos(bech, val), () => queryDelegationEvm(hex, val)];
  let res, firstErr;
  for (const fn of order) {
    try { res = await fn(); break; } catch (e) { console.warn("delegation query", e); firstErr ||= e; }
  }
  if (seq !== delegationSeq) return; // a newer selection superseded this query
  if (!res) {
    $("delegatedSub").textContent = `照会失敗: ${firstErr?.message || firstErr}`;
    return;
  }
  Object.assign(unbondState, { validator: val, delegatedDrop: res.drop, entries: res.entries, source: res.source });
  showAmount($("delegatedText"), res.drop);
  $("delegatedText").title = `${res.drop} drop`;
  $("delegatedSub").textContent = `${short(val)} · ${res.drop} drop · 照会元: ${res.source}`;
  $("btnUndelegateMax").disabled = BigInt(res.drop) === 0n;
  renderUnbondingEntries();
  onRedelegateSourceChanged();
}

function updateUndelegateDrop() {
  try {
    $("undelegateDrop").textContent = `${toBaseUnits($("undelegateAmount42").value || "0")} drop`;
  } catch {
    $("undelegateDrop").textContent = "—";
  }
}

// --- Cosmos dry-run: /cosmos.tx.v1beta1.Service/Simulate with the ethsecp256k1 pubkey (same tx shape as cosmosSignAndBroadcast) ---
function encodeVarint(n) {
  const out = [];
  let v = BigInt(n);
  while (v > 127n) { out.push(Number((v & 127n) | 128n)); v >>= 7n; }
  out.push(Number(v));
  return out;
}
function readVarint(buf, pos) {
  let r = 0n, shift = 0n;
  for (;;) {
    const b = buf[pos++];
    if (b === undefined) throw new Error("protobuf 読み取りエラー");
    r |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) return [r, pos];
    shift += 7n;
  }
}
/** SimulateResponse { GasInfo gas_info = 1 { uint64 gas_wanted = 1; uint64 gas_used = 2; } ... } */
function parseSimulateGasUsed(buf) {
  let pos = 0;
  while (pos < buf.length) {
    let key; [key, pos] = readVarint(buf, pos);
    const field = Number(key >> 3n), wt = Number(key & 7n);
    if (wt === 2) {
      let len; [len, pos] = readVarint(buf, pos);
      const end = pos + Number(len);
      if (field === 1) {
        let p = pos;
        while (p < end) {
          let k, v; [k, p] = readVarint(buf, p); [v, p] = readVarint(buf, p);
          if (Number(k >> 3n) === 2) return Number(v);
        }
        return 0;
      }
      pos = end;
    } else if (wt === 0) {
      [, pos] = readVarint(buf, pos);
    } else {
      throw new Error(`未対応 wire type ${wt}`);
    }
  }
  throw new Error("SimulateResponse に gas_info がありません");
}
async function cosmosSimulate(msgs, memo) {
  const rpc = await browserRpc();
  const client = await SigningStargateClient.connectWithSigner(rpc, state.offlineSigner, { accountParser });
  const { sequence } = await client.getSequence(state.address);
  const acct = (await state.offlineSigner.getAccounts()).find((a) => a.address === state.address);
  if (!acct?.pubkey?.length) throw new Error("ウォレットから公開鍵を取得できませんでした");
  const pubkey = { typeUrl: ETH_SECP_TYPE, value: Uint8Array.from([0x0a, acct.pubkey.length, ...acct.pubkey]) };
  const bodyBytes = client.registry.encode({ typeUrl: "/cosmos.tx.v1beta1.TxBody", value: { messages: msgs, memo } });
  const authInfoBytes = makeAuthInfoBytes([{ pubkey, sequence }], [{ denom: CHAIN.denom, amount: "0" }], 0, undefined, undefined);
  const txBytes = TxRaw.encode(TxRaw.fromPartial({ bodyBytes, authInfoBytes, signatures: [new Uint8Array()] })).finish();
  const req = Uint8Array.from([0x12, ...encodeVarint(txBytes.length), ...txBytes]); // SimulateRequest.tx_bytes = 2
  const tm = await connectComet(rpc);
  const res = await tm.abciQuery({ path: "/cosmos.tx.v1beta1.Service/Simulate", data: req });
  if (res.code) {
    const err = new Error(res.log || `code ${res.code}`);
    err.isChainError = true;
    throw err;
  }
  return parseSimulateGasUsed(res.value);
}

async function prepareUndelegateCosmos(val, amountDrop) {
  if (!state.offlineSigner) throw new Error("Keplr / Leap を接続してください");
  const gasPrice = String($("gasPrice").value || "1000000000");
  if (!/^\d+$/.test(gasPrice)) throw new Error("gas price が不正です");
  const memo = "undelegate via mobile web";
  const msg = {
    typeUrl: "/cosmos.staking.v1beta1.MsgUndelegate",
    value: { delegatorAddress: state.address, validatorAddress: val, amount: { denom: CHAIN.denom, amount: amountDrop } },
  };
  let gas, simNote;
  try {
    const used = await cosmosSimulate([msg], memo);
    gas = Math.ceil(used * UNBOND.gasMultiplier);
    simNote = `Simulate 成功: gasUsed ${used} → gas limit ${gas}`;
  } catch (e) {
    if (e.isChainError) throw new Error(`事前シミュレーションでチェーンが拒否しました:\n${e.message}`);
    gas = parseInt($("gasLimit").value, 10) || 350000;
    simNote = `Simulate 不可（${e.message || e}）→ Gas limit ${gas} を使用`;
  }
  const feeDrop = (BigInt(gas) * BigInt(gasPrice)).toString();
  const fee = { amount: [{ denom: CHAIN.denom, amount: feeDrop }], gas: String(gas) };
  return {
    route: "Cosmos MsgUndelegate（Keplr / Leap）",
    feeText: `${fmt42(feeDrop)} 42（gas ${gas} × ${gasPrice} drop）`,
    simNote,
    completionMs: null,
    async execute(st) {
      setStatus(st, `署名・送信中…\nMsgUndelegate\nfrom: ${state.address}\nvalidator: ${val}\namount: ${amountDrop} drop\nfee: ${feeDrop} drop / gas ${gas}`);
      const result = await cosmosSignAndBroadcast([msg], fee, memo);
      if (result.code !== undefined && result.code !== 0) {
        setStatus(st, `Tx 失敗 code=${result.code}\n${result.rawLog || ""}`, "err");
        return;
      }
      const eta = unbondState.seconds != null ? `\n完了予定（目安）: ${fmtDate(Date.now() + unbondState.seconds * 1000)}` : "";
      setStatus(st, `委任解除を送信しました\ntxhash: ${result.transactionHash}\n高さ: ${result.height ?? "?"}${eta}`, "ok");
    },
  };
}

async function prepareUndelegateEvm(val, amountDrop) {
  const eth = getEthereum();
  if (!eth) throw new Error("MetaMask が見つかりません");
  await ensureInfiniteDriveChain(eth);
  const { BrowserProvider, Contract } = await import("/vendor/ethers-c9f32311d4.js");
  const signer = await new BrowserProvider(eth).getSigner();
  const from = await signer.getAddress(); // msg.sender must equal delegatorAddress
  state.address = from;
  state.evmAddress = from;
  const c = new Contract(EVM.stakingPrecompile, UNBOND.abi, signer);
  let gasEst;
  try {
    gasEst = await c.undelegate.estimateGas(from, val, BigInt(amountDrop));
  } catch (e) {
    throw new Error(`事前見積もり（eth_estimateGas）で失敗しました:\n${e?.shortMessage || e?.reason || e?.message || e}`);
  }
  let completionMs = null;
  try {
    completionMs = Number(await c.undelegate.staticCall(from, val, BigInt(amountDrop))) * 1000;
  } catch {}
  return {
    route: `MetaMask undelegate() @ ${EVM.stakingPrecompile}`,
    feeText: `MetaMask が表示（見積もり ${gasEst} gas）`,
    simNote: `eth_estimateGas 成功: ${gasEst} gas`,
    completionMs,
    async execute(st) {
      setStatus(st, `MetaMask で署名…\nto: ${EVM.stakingPrecompile}\nundelegate(${from}, ${val}, ${amountDrop})`);
      const tx = await c.undelegate(from, val, BigInt(amountDrop));
      setStatus(st, `送信済み\ntxhash: ${tx.hash}\n確認待ち…`);
      const receipt = await tx.wait();
      const eta = completionMs ? `\n完了予定（目安）: ${fmtDate(completionMs)}` : "";
      setStatus(
        st,
        `委任解除 ${receipt?.status === 1 ? "成功" : "失敗"} (EVM)\ntxhash: ${tx.hash}\nstatus: ${receipt?.status}${eta}\nExplorer:\n${EVM.explorer}/tx/${tx.hash}`,
        receipt?.status === 1 ? "ok" : "err"
      );
    },
  };
}

function confirmUndelegate({ val, amountDrop, plan }) {
  const secs = unbondState.seconds;
  const daysText = secs != null ? fmtDays(secs) : `照会失敗（直近確認値 ${fmtDays(UNBOND.fallbackSeconds)}）`;
  const completionMs = plan.completionMs || (secs != null ? Date.now() + secs * 1000 : null);
  const isAll = unbondState.delegatedDrop != null && BigInt(amountDrop) === BigInt(unbondState.delegatedDrop);
  const rows = [
    ["バリデータ", val],
    ["解除する量", `${formatHuman(amountDrop, CHAIN.decimals)} 42${isAll ? "（全額）" : ""}\n${amountDrop} drop`],
    ["現在の委任量", unbondState.delegatedDrop != null ? `${fmt42(unbondState.delegatedDrop)} 42` : "不明"],
    ["経路", plan.route],
    ["手数料", plan.feeText],
    ["事前チェック", plan.simNote],
  ];
  const warn = [
    `⚠️ 解除期間（アンボンディング期間）は ${daysText} です${secs != null ? `（ライブ staking params unbonding_time = ${secs} 秒）` : ""}。`,
    `・期間中、解除したトークンはロックされ、送金・利用できません。`,
    `・解除中のトークンはステーキング報酬を生みません（解除した時点で報酬対象外）。`,
    completionMs ? `・完了予定（目安）: ${fmtDate(completionMs)}。完了後、自動で利用可能残高に戻ります。` : `・期間終了後、自動で利用可能残高に戻ります。`,
    `・このバリデータの未受取報酬は、解除と同時に自動で受け取られます。`,
    unbondState.maxEntries ? `・同一バリデータの解除エントリは最大 ${unbondState.maxEntries} 件（現在 ${unbondState.entries.length} 件）。` : "",
  ].filter(Boolean);

  return openConfirm({
    title: "委任解除の確認",
    rows,
    monoKeys: ["バリデータ"],
    warn,
    okText: isAll ? "全額を委任解除する" : "委任解除する",
    danger: true,
    fallbackQuestion: "委任解除しますか？",
  });
}

/** Shared confirm dialog (委任解除 / 乗り換え). Resolves true only on explicit OK. */
function openConfirm({ title, rows, monoKeys = [], info = [], warn = [], okText, danger, fallbackQuestion }) {
  const dlg = $("confirmDialog");
  if (typeof dlg?.showModal !== "function") {
    const text = rows.map(([k, v]) => `${k}: ${v}`).join("\n") + "\n\n" + [...info, ...warn].join("\n") + `\n\n${fallbackQuestion}`;
    return Promise.resolve(window.confirm(text));
  }
  $("confirmTitle").textContent = title;
  const body = $("confirmBody");
  body.innerHTML = "";
  const dl = document.createElement("dl");
  for (const [k, v] of rows) {
    const dt = document.createElement("dt"); dt.textContent = k;
    const dd = document.createElement("dd"); dd.textContent = v; dd.style.whiteSpace = "pre-wrap";
    if (monoKeys.includes(k)) dd.className = "mono";
    dl.append(dt, dd);
  }
  body.append(dl);
  for (const [cls, lines] of [["infobox", info], ["warnbox", warn]]) {
    if (!lines.length) continue;
    const b = document.createElement("div");
    b.className = cls;
    b.style.whiteSpace = "pre-wrap";
    b.textContent = lines.join("\n");
    body.append(b);
  }
  const ok = $("confirmOk");
  ok.textContent = okText;
  ok.classList.toggle("danger", !!danger);
  dlg.returnValue = "";
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true });
    dlg.showModal();
    $("confirmCancel").focus();
  });
}

async function undelegateFlow() {
  const st = $("undelegateStatus");
  if (!state.address || !state.wallet) {
    setStatus(st, "先にウォレットを接続してください（Keplr / Leap / MetaMask）", "err");
    return;
  }
  let val, amountDrop;
  try {
    val = toValoperBech32($("valoper").value);
    amountDrop = toBaseUnits($("undelegateAmount42").value);
    if (BigInt(amountDrop) <= 0n) throw new Error("量は 0 より大きくしてください");
  } catch (e) {
    setStatus(st, e.message || String(e), "err");
    return;
  }
  const btn = $("btnUndelegate");
  btn.disabled = true;
  try {
    if (unbondState.validator !== val || unbondState.delegatedDrop == null) await loadDelegationInfo();
    if (unbondState.validator === val && unbondState.delegatedDrop != null) {
      if (BigInt(unbondState.delegatedDrop) === 0n) throw new Error("このバリデータへの委任がありません");
      if (BigInt(amountDrop) > BigInt(unbondState.delegatedDrop)) {
        throw new Error(`委任量（${fmt42(unbondState.delegatedDrop)} 42）を超えています。「最大」で全額を指定できます`);
      }
    }
    if (unbondState.maxEntries && unbondState.entries.length >= unbondState.maxEntries) {
      throw new Error(`このバリデータの解除エントリが上限（${unbondState.maxEntries} 件）です。既存の解除の完了を待ってください`);
    }
    setStatus(st, "事前チェック中…（Cosmos: Simulate / MetaMask: eth_estimateGas。送信はしません）");
    const plan = state.wallet === "metamask"
      ? await prepareUndelegateEvm(val, amountDrop)
      : await prepareUndelegateCosmos(val, amountDrop);
    setStatus(st, `${plan.simNote}\n確認ダイアログで内容を確認してください`);
    const ok = await confirmUndelegate({ val, amountDrop, plan });
    if (!ok) {
      setStatus(st, "キャンセルしました（送信していません）");
      return;
    }
    await plan.execute(st);
    $("undelegateAmount42").value = "";
    updateUndelegateDrop();
  } catch (e) {
    console.error(e);
    setStatus(st, `委任解除エラー: ${e?.shortMessage || e?.reason || e?.message || e}`, "err");
  } finally {
    btn.disabled = false;
    loadDelegationInfo().catch(() => {});
    loadRewards({ quiet: true }).catch(() => {});
    if (state.wallet === "metamask") refreshEvmBalance(); else refreshBalance();
  }
}

// ---- Redelegate (バリデータ乗り換え) ----
// Verified 2026-10-06 ~15:20 JST against live mainnet (cosmos-sdk v0.54.3, unsigned / not broadcast):
//  - ABI (staking-precompile-abi.json == cosmos/evm main precompiles/staking/abi.json):
//      redelegate(address delegatorAddress, string validatorSrcAddress, string validatorDstAddress, uint256 amount)
//        returns (int64 completionTime)  selector 0x54b826f5, nonpayable
//      redelegations(address,string,string,(bytes,uint64,uint64,bool,bool)) view  selector 0x10a2851c
//      redelegation(address,string,string) view  selector 0x7d9f939c
//  - BOTH validatorSrcAddress and validatorDstAddress MUST be bech32 (infinitevaloper1...): hex in either slot reverts
//    "decoding bech32 failed: invalid separator index 40" (same for redelegation()); redelegations("","") = all of delegator
//  - eth_estimateGas: ≈ 251k partial / ≈ 228k full / ≈ 264k to a jailed (unbonded) dst; staticCall completionTime = now + 21 days
//  - Cosmos Simulate MsgBeginRedelegate: ≈ 267k partial / ≈ 244k full; events include withdraw_rewards (src rewards auto-withdrawn)
//  - Chain errors: same validator → "cannot redelegate to the same validator"; over amount → "invalid shares amount";
//    src has an in-progress incoming redelegation for this delegator → "redelegation to this validator already in progress;
//    first redelegation to this validator must complete before next redelegation" — applies to the WHOLE delegation at
//    that validator, not just the moved amount (verified with a delegator holding 14,000 [42] of which 1,000 was redelegated in)
//  - Redelegating to a jailed / unbonded validator is NOT rejected by the chain → UI warns
const REDEL = {
  abi: [
    "function redelegate(address delegatorAddress, string validatorSrcAddress, string validatorDstAddress, uint256 amount) returns (int64 completionTime)",
    "function redelegations(address delegatorAddress, string srcValidatorAddress, string dstValidatorAddress, (bytes key, uint64 offset, uint64 limit, bool countTotal, bool reverse) pageRequest) view returns (((string delegatorAddress, string validatorSrcAddress, string validatorDstAddress, (int64 creationHeight, int64 completionTime, uint256 initialBalance, uint256 sharesDst)[] entries) redelegation, ((int64 creationHeight, int64 completionTime, uint256 initialBalance, uint256 sharesDst) redelegationEntry, uint256 balance)[] entries)[] response, (bytes nextKey, uint64 total) pageResponse)",
  ],
  gasMultiplier: 1.4,
  fallbackMaxEntries: 7,
};
const valCache = { list: [], byAddr: new Map(), source: null };
const redState = { list: [], loaded: false, source: null, err: null }; // list: [{ src, dst, entries: [{ completionMs, balance, creationHeight }] }]

/** LegacyDec (proto: value × 1e18 integer string, or "0.10…" human form) → "10.00%" */
function decToPct(dec) {
  if (dec == null || dec === "") return "?";
  const s = String(dec);
  const n = s.includes(".") ? Number(s) * 100 : Number(s) / 1e16;
  return Number.isFinite(n) ? `${n.toFixed(2)}%` : "?";
}
function decToNum(dec) {
  if (dec == null || dec === "") return null;
  const s = String(dec);
  return s.includes(".") ? Number(s) : Number(s) / 1e18;
}
/** Warn before delegating to a jailed / inactive validator. Returns false when the user cancels. */
function confirmJailedTarget(raw) {
  let addr = null;
  try { addr = toValoperBech32(raw); } catch { return true; }
  const v = valCache.byAddr.get(addr);
  if (!v) return true;
  if (v.jailed) return window.confirm(`⚠ ${v.moniker} はジェイル中です。\n報酬は発生せず、スラッシュされた可能性があります。\n本当にこのバリデータに委任しますか？`);
  if (v.statusNum !== 3) return window.confirm(`⚠ ${v.moniker} は非アクティブです。委任しても報酬は発生しません。\n本当に委任しますか？`);
  return true;
}
function normalizeCosmosValidator(v) {
  const st = v.status;
  return {
    operatorAddress: v.operatorAddress,
    moniker: v.description?.moniker || "(no moniker)",
    jailed: !!v.jailed,
    statusNum: st === "BOND_STATUS_BONDED" ? 3 : st === "BOND_STATUS_UNBONDING" ? 2 : st === "BOND_STATUS_UNBONDED" ? 1 : Number(st),
    tokens: String(v.tokens || "0"),
    rate: v.commission?.commissionRates?.rate ?? null,
    maxRate: v.commission?.commissionRates?.maxRate ?? null,
  };
}
function setValCache(list, source) {
  valCache.list = list;
  valCache.byAddr = new Map(list.map((v) => [v.operatorAddress, v]));
  valCache.source = source;
  renderDstOptions();
  renderRedelegations();
}
async function fetchAllValidatorsCosmos() {
  const { query } = await makeQueryClient();
  const all = [];
  let key;
  do {
    const r = await query.staking.validators("", key);
    all.push(...(r.validators || []));
    key = r.pagination?.nextKey;
  } while (key && key.length);
  return all;
}
async function ensureValCache(force = false) {
  if (valCache.list.length && !force) return;
  try {
    setValCache((await fetchAllValidatorsCosmos()).map(normalizeCosmosValidator), "Cosmos RPC (x/staking)");
    return;
  } catch (e) { console.warn("validators via Cosmos", e); }
  // EVM fallback (no moniker: the description field fails ABI decoding on this chain)
  const { Interface } = await import("/vendor/ethers-c9f32311d4.js");
  const iface = new Interface(EVM.delegateAbi);
  const provider = await evmReadProvider();
  const out = iface.decodeFunctionResult("validators", await provider.call({
    to: EVM.stakingPrecompile,
    data: iface.encodeFunctionData("validators", ["", { key: "0x", offset: 0n, limit: 200n, countTotal: true, reverse: false }]),
  }))[0];
  setValCache([...out].map((v) => {
    const op = hexToBech32(v[0], "infinitevaloper");
    return { operatorAddress: op, moniker: short(op), jailed: !!v[2], statusNum: Number(v[3]), tokens: v[4].toString(), rate: v[9].toString(), maxRate: null };
  }), "EVM Staking precompile");
}
function valLabel(addr) {
  const v = valCache.byAddr.get(addr);
  return v ? `${v.moniker}（${short(addr)}）` : short(addr);
}
function valWarnings(v) {
  const w = [];
  if (!v) return w;
  if (v.jailed) w.push("⚠ jailed（投獄中）: 報酬は発生せず、ダウンタイム等でスラッシュされた可能性があります");
  else if (v.statusNum !== 3) w.push(`⚠ 非アクティブ（${v.statusNum === 2 ? "unbonding" : "unbonded"}）: アクティブセット外のため報酬は発生しません`);
  return w;
}

function currentSrc() {
  try { return toValoperBech32($("valoper").value); } catch { return null; }
}
/** Destination: manual input wins over the picker; always normalized to bech32 (redelegate() requires bech32). */
function currentDst() {
  const manual = ($("redDstManual").value || "").trim();
  if (manual) return toValoperBech32(manual);
  const sel = $("redDst").value;
  if (!sel) throw new Error("乗り換え先を選択してください");
  return sel;
}

function renderDstOptions() {
  const sel = $("redDst");
  const prev = sel.value;
  const src = currentSrc();
  sel.innerHTML = "";
  const ph = document.createElement("option");
  ph.value = "";
  ph.textContent = valCache.list.length ? "— 乗り換え先を選択 —" : "— バリデータ一覧を取得中… —";
  sel.appendChild(ph);
  const rank = (v) => (v.jailed ? 2 : v.statusNum === 3 ? 0 : 1);
  const list = valCache.list
    .filter((v) => v.operatorAddress !== src)
    .sort((a, b) => rank(a) - rank(b) || (BigInt(b.tokens) > BigInt(a.tokens) ? 1 : BigInt(b.tokens) < BigInt(a.tokens) ? -1 : 0));
  for (const v of list) {
    const o = document.createElement("option");
    o.value = v.operatorAddress;
    const tag = v.jailed ? " ⚠ jailed" : v.statusNum !== 3 ? " ⚠ 非アクティブ" : "";
    o.textContent = `${v.moniker} · 手数料 ${decToPct(v.rate)} · ${fmt42(v.tokens).split(".")[0]} 42${tag}`;
    sel.appendChild(o);
  }
  if (prev && list.some((v) => v.operatorAddress === prev)) sel.value = prev;
  renderDstInfo();
}

function pairEntries(src, dst) {
  const r = redState.list.find((x) => x.src === src && x.dst === dst);
  return r ? r.entries.filter((e) => e.completionMs > Date.now()) : [];
}
/** In-progress redelegation INTO `val` (for this delegator) → `val` cannot be used as a source until it completes. */
function incomingBlock(val) {
  let until = 0;
  for (const r of redState.list) {
    if (r.dst !== val) continue;
    for (const e of r.entries) if (e.completionMs > until) until = e.completionMs;
  }
  return until > Date.now() ? until : 0;
}
function maxEntries() {
  return unbondState.maxEntries || REDEL.fallbackMaxEntries;
}

function renderDstInfo() {
  const box = $("redDstInfo");
  let dst;
  try { dst = currentDst(); } catch (e) {
    if (($("redDstManual").value || "").trim()) {
      box.className = "dst-info err";
      box.textContent = e.message || String(e);
    } else box.className = "dst-info hidden";
    return;
  }
  const src = currentSrc();
  const v = valCache.byAddr.get(dst);
  const s = src ? valCache.byAddr.get(src) : null;
  const lines = [];
  let kind = "";
  if (src && dst === src) {
    box.className = "dst-info err";
    box.textContent = "乗り換え元と同じバリデータです（チェーンが拒否します）";
    return;
  }
  lines.push(v ? `${v.moniker}\n${dst}` : `${dst}\n（一覧に無いバリデータ — 状態を確認できません）`);
  if (v) {
    const st = v.jailed ? "jailed" : v.statusNum === 3 ? "アクティブ (bonded)" : v.statusNum === 2 ? "unbonding" : "unbonded";
    lines.push(`状態: ${st} · 委任総量 ≈ ${fmt42(v.tokens).split(".")[0]} 42`);
    lines.push(`手数料率: ${decToPct(v.rate)}${v.maxRate != null ? `（上限 ${decToPct(v.maxRate)}）` : ""}` +
      (s && s.rate != null && v.rate != null
        ? decToNum(v.rate) > decToNum(s.rate) ? ` ⚠ 乗り換え元（${decToPct(s.rate)}）より高い`
          : decToNum(v.rate) < decToNum(s.rate) ? ` · 乗り換え元（${decToPct(s.rate)}）より低い` : " · 乗り換え元と同じ"
        : ""));
    const w = valWarnings(v);
    if (w.length) { lines.push(...w); kind = "warn"; }
  } else kind = "warn";
  if (src && redState.loaded) {
    const n = pairEntries(src, dst).length;
    if (n) lines.push(`この組み合わせの乗り換え中エントリ: ${n} / ${maxEntries()} 件${n >= maxEntries() ? " ⚠ 上限" : ""}`);
    if (n >= maxEntries()) kind = "err";
  }
  box.className = `dst-info ${kind}`;
  box.textContent = lines.join("\n");
}

function onRedelegateSourceChanged() {
  const src = unbondState.validator;
  const drop = unbondState.delegatedDrop;
  if (src && drop != null) {
    showAmount($("redSrcAmount"), drop);
    $("redSrcAmount").title = `${drop} drop`;
    const v = valCache.byAddr.get(src);
    const lines = [v ? `${v.moniker} · 手数料 ${decToPct(v.rate)}` : short(src), src];
    if (v) lines.push(...valWarnings(v));
    const until = redState.loaded ? incomingBlock(src) : 0;
    if (until) lines.push(`⚠ このバリデータへの乗り換えが進行中のため、${fmtDate(until)}（${remainText(until)}）まで乗り換え元にできません`);
    $("redSrcText").textContent = lines.join("\n");
    $("redSrcText").style.whiteSpace = "pre-wrap";
    $("btnRedMax").disabled = BigInt(drop) === 0n;
  } else {
    $("redSrcAmount").textContent = "—";
    $("redSrcAmount").title = "";
    $("redSrcText").textContent = $("delegatedSub").textContent || "ウォレット接続後、上でバリデータを選ぶと表示されます";
    $("btnRedMax").disabled = true;
  }
  renderDstOptions();
  renderRedelegations();
}

async function queryRedelegationsCosmos(bech) {
  const { query } = await makeQueryClient();
  const out = [];
  let key;
  try {
    do {
      const r = await query.staking.redelegations(bech, "", "", key);
      for (const x of r.redelegationResponses || []) {
        out.push({
          src: x.redelegation.validatorSrcAddress,
          dst: x.redelegation.validatorDstAddress,
          entries: (x.entries || []).map((e) => ({
            creationHeight: String(e.redelegationEntry?.creationHeight ?? ""),
            completionMs: Number(e.redelegationEntry?.completionTime?.seconds ?? 0) * 1000,
            balance: String(e.balance ?? e.redelegationEntry?.initialBalance ?? "0"),
          })),
        });
      }
      key = r.pagination?.nextKey;
    } while (key && key.length);
  } catch (e) { if (!isNotFound(e)) throw e; }
  return { list: out, source: "Cosmos RPC (x/staking Redelegations)" };
}
async function queryRedelegationsEvm(hex) {
  const { Interface } = await import("/vendor/ethers-c9f32311d4.js");
  const iface = new Interface(REDEL.abi);
  const provider = await evmReadProvider();
  let res;
  try {
    res = iface.decodeFunctionResult("redelegations", await provider.call({
      to: EVM.stakingPrecompile,
      data: iface.encodeFunctionData("redelegations", [hex, "", "", { key: "0x", offset: 0n, limit: 100n, countTotal: true, reverse: false }]),
    }))[0];
  } catch (e) { if (isNotFound(e)) return { list: [], source: "EVM Staking precompile 0x…0800" }; throw e; }
  // index access only (struct field "entries" collides with Array.prototype.entries on ethers Result)
  const list = [...res].map((x) => ({
    src: x[0][1],
    dst: x[0][2],
    entries: [...x[1]].map((e) => ({ creationHeight: e[0][0].toString(), completionMs: Number(e[0][1]) * 1000, balance: e[1].toString() })),
  }));
  return { list, source: "EVM Staking precompile 0x…0800" };
}
let redSeq = 0;
async function loadRedelegations() {
  if (!state.address) return;
  const seq = ++redSeq;
  const isEvm = state.wallet === "metamask";
  const bech = isEvm ? hexToBech32(state.address) : state.address;
  const hex = isEvm ? state.address : bech32ToHex(state.address);
  const order = isEvm ? [() => queryRedelegationsEvm(hex), () => queryRedelegationsCosmos(bech)]
                      : [() => queryRedelegationsCosmos(bech), () => queryRedelegationsEvm(hex)];
  let res, firstErr;
  for (const fn of order) {
    try { res = await fn(); break; } catch (e) { console.warn("redelegations query", e); firstErr ||= e; }
  }
  if (seq !== redSeq) return;
  if (!res) {
    Object.assign(redState, { loaded: false, err: firstErr?.message || String(firstErr) });
  } else {
    Object.assign(redState, { list: res.list, loaded: true, source: res.source, err: null });
  }
  onRedelegateSourceChanged();
}

function renderRedelegations() {
  const box = $("redList");
  box.innerHTML = "";
  const info = $("redInfo");
  const me = maxEntries();
  const base = `乗り換えは即時に反映されます（解除期間なし・報酬は継続）。乗り換え先からの再乗り換えは完了（${unbondState.seconds != null ? fmtDays(unbondState.seconds) : "21 日"}）まで不可、同じ組み合わせの乗り換え中エントリは最大 ${me} 件です。`;
  if (!state.address) { info.textContent = base; box.classList.add("hidden"); return; }
  if (!redState.loaded) {
    info.textContent = base + (redState.err ? `\n乗り換え中エントリの照会に失敗: ${redState.err}` : "");
    box.classList.add("hidden");
    return;
  }
  const now = Date.now();
  const list = redState.list
    .map((r) => ({ ...r, entries: r.entries.filter((e) => e.completionMs > now) }))
    .filter((r) => r.entries.length);
  if (!list.length) {
    info.textContent = `${base}\n現在、乗り換え中のエントリはありません（照会元: ${redState.source}）。`;
    box.classList.add("hidden");
    return;
  }
  info.textContent = `${base}\n照会元: ${redState.source}`;
  box.classList.remove("hidden");
  const total = list.reduce((a, r) => a + r.entries.length, 0);
  const head = document.createElement("div");
  head.className = "unb muted";
  head.textContent = `乗り換え中のエントリ（${list.length} 組・${total} 件）`;
  box.appendChild(head);
  const src = currentSrc();
  for (const r of list) {
    const ph = document.createElement("div");
    ph.className = "unb pair";
    ph.textContent = `${valLabel(r.src)} → ${valLabel(r.dst)}（${r.entries.length} / ${me} 件）`;
    ph.title = `${r.src} → ${r.dst}`;
    box.appendChild(ph);
    if (src && r.dst === src) {
      const b = document.createElement("div");
      b.className = "unb block";
      b.textContent = "⚠ 選択中のバリデータへの乗り換えが進行中: 完了するまで、ここを乗り換え元にした乗り換えはできません（委任解除は可能）";
      box.appendChild(b);
    }
    for (const e of r.entries.slice().sort((a, b) => a.completionMs - b.completionMs)) {
      const el = document.createElement("div");
      el.className = "unb";
      el.innerHTML = `<div class="mono"></div><div class="muted"></div>`;
      el.children[0].textContent = `${fmt42(e.balance)} 42`;
      el.children[0].title = `${e.balance} drop`;
      el.children[1].textContent = `完了予定 ${fmtDate(e.completionMs)}（${remainText(e.completionMs)}）· 高さ ${e.creationHeight}`;
      box.appendChild(el);
    }
  }
}

function updateRedDrop() {
  try { $("redDrop").textContent = `${toBaseUnits($("redAmount42").value || "0")} drop`; }
  catch { $("redDrop").textContent = "—"; }
}

async function prepareRedelegateCosmos(src, dst, amountDrop) {
  if (!state.offlineSigner) throw new Error("Keplr / Leap を接続してください");
  const gasPrice = String($("gasPrice").value || "1000000000");
  if (!/^\d+$/.test(gasPrice)) throw new Error("gas price が不正です");
  const memo = "redelegate via mobile web";
  const msg = {
    typeUrl: "/cosmos.staking.v1beta1.MsgBeginRedelegate",
    value: {
      delegatorAddress: state.address,
      validatorSrcAddress: src,
      validatorDstAddress: dst,
      amount: { denom: CHAIN.denom, amount: amountDrop },
    },
  };
  let gas, simNote;
  try {
    const used = await cosmosSimulate([msg], memo);
    gas = Math.ceil(used * REDEL.gasMultiplier);
    simNote = `Simulate 成功: gasUsed ${used} → gas limit ${gas}（× ${REDEL.gasMultiplier}）`;
  } catch (e) {
    if (e.isChainError) throw new Error(`事前シミュレーションでチェーンが拒否しました:\n${e.message}`);
    gas = parseInt($("gasLimit").value, 10) || 350000;
    simNote = `Simulate 不可（${e.message || e}）→ Gas limit ${gas} を使用`;
  }
  const feeDrop = (BigInt(gas) * BigInt(gasPrice)).toString();
  const fee = { amount: [{ denom: CHAIN.denom, amount: feeDrop }], gas: String(gas) };
  return {
    route: "Cosmos MsgBeginRedelegate（Keplr / Leap）",
    feeText: `${fmt42(feeDrop)} 42（gas ${gas} × ${gasPrice} drop）`,
    simNote,
    completionMs: null,
    async execute(st) {
      setStatus(st, `署名・送信中…\nMsgBeginRedelegate\nfrom: ${state.address}\n元: ${src}\n先: ${dst}\namount: ${amountDrop} drop\nfee: ${feeDrop} drop / gas ${gas}`);
      const result = await cosmosSignAndBroadcast([msg], fee, memo);
      if (result.code !== undefined && result.code !== 0) {
        setStatus(st, `Tx 失敗 code=${result.code}\n${result.rawLog || ""}`, "err");
        return;
      }
      const eta = unbondState.seconds != null ? `\n再乗り換え可能になる目安: ${fmtDate(Date.now() + unbondState.seconds * 1000)}` : "";
      setStatus(st, `乗り換えを送信しました（即時反映）\ntxhash: ${result.transactionHash}\n高さ: ${result.height ?? "?"}${eta}`, "ok");
    },
  };
}

async function prepareRedelegateEvm(src, dst, amountDrop) {
  const eth = getEthereum();
  if (!eth) throw new Error("MetaMask が見つかりません");
  await ensureInfiniteDriveChain(eth);
  const { BrowserProvider, Contract } = await import("/vendor/ethers-c9f32311d4.js");
  const signer = await new BrowserProvider(eth).getSigner();
  const from = await signer.getAddress(); // msg.sender must equal delegatorAddress
  state.address = from;
  state.evmAddress = from;
  const c = new Contract(EVM.stakingPrecompile, REDEL.abi, signer);
  // src / dst are already bech32 here (hex reverts on-chain)
  let gasEst;
  try {
    gasEst = await c.redelegate.estimateGas(from, src, dst, BigInt(amountDrop));
  } catch (e) {
    throw new Error(`事前見積もり（eth_estimateGas）で失敗しました:\n${e?.shortMessage || e?.reason || e?.message || e}`);
  }
  let completionMs = null;
  try {
    completionMs = Number(await c.redelegate.staticCall(from, src, dst, BigInt(amountDrop))) * 1000;
  } catch {}
  return {
    route: `MetaMask redelegate() @ ${EVM.stakingPrecompile}`,
    feeText: `MetaMask が表示（見積もり ${gasEst} gas）`,
    simNote: `eth_estimateGas 成功: ${gasEst} gas${completionMs ? ` · staticCall completionTime ${completionMs / 1000}` : ""}`,
    completionMs,
    async execute(st) {
      setStatus(st, `MetaMask で署名…\nto: ${EVM.stakingPrecompile}\nredelegate(${from}, ${src}, ${dst}, ${amountDrop})`);
      const tx = await c.redelegate(from, src, dst, BigInt(amountDrop));
      setStatus(st, `送信済み\ntxhash: ${tx.hash}\n確認待ち…`);
      const receipt = await tx.wait();
      const eta = completionMs ? `\n再乗り換え可能になる目安: ${fmtDate(completionMs)}` : "";
      setStatus(
        st,
        `乗り換え ${receipt?.status === 1 ? "成功" : "失敗"} (EVM)\ntxhash: ${tx.hash}\nstatus: ${receipt?.status}${eta}\nExplorer:\n${EVM.explorer}/tx/${tx.hash}`,
        receipt?.status === 1 ? "ok" : "err"
      );
    },
  };
}

function confirmRedelegate({ src, dst, amountDrop, plan }) {
  const secs = unbondState.seconds;
  const days = secs != null ? fmtDays(secs) : `${fmtDays(UNBOND.fallbackSeconds)}（直近確認値）`;
  const completionMs = plan.completionMs || Date.now() + (secs ?? UNBOND.fallbackSeconds) * 1000;
  const isAll = unbondState.delegatedDrop != null && BigInt(amountDrop) === BigInt(unbondState.delegatedDrop);
  const sv = valCache.byAddr.get(src), dv = valCache.byAddr.get(dst);
  const me = maxEntries();
  const n = pairEntries(src, dst).length;
  const rw = rewardsState.rows.find((r) => r.validator === src);
  const dstName = dv?.moniker || short(dst);
  const rows = [
    ["乗り換え元", `${sv?.moniker || ""}\n${src}`.trim()],
    ["乗り換え先", `${dv?.moniker || "（一覧に無いバリデータ）"}\n${dst}`],
    ["乗り換える量", `${formatHuman(amountDrop, CHAIN.decimals)} 42${isAll ? "（全額）" : ""}\n${amountDrop} drop`],
    ["元の委任量", unbondState.delegatedDrop != null ? `${fmt42(unbondState.delegatedDrop)} 42` : "不明"],
    ["先の手数料率", dv ? `${decToPct(dv.rate)}${dv.maxRate != null ? `（上限 ${decToPct(dv.maxRate)}）` : ""}` : "不明"],
    ["経路", plan.route],
    ["手数料", plan.feeText],
    ["事前チェック", plan.simNote],
  ];
  const info = [
    `✅ 乗り換えは即時に反映されます。委任解除と違い、解除期間（${days}）を待つ必要はありません。`,
    "・移したトークンはロックされず、乗り換え先ですぐにステーキング報酬の対象になります（報酬は途切れません）。",
  ];
  const warn = [
    `⚠️ 推移的な乗り換えの制限: 乗り換え先「${dstName}」からさらに別のバリデータへ乗り換えることは、この乗り換えが完了する ${fmtDate(completionMs)}（${days}後）までできません。`,
    `　 移した分だけでなく、「${dstName}」への委任全体が対象です（委任解除は可能）。`,
    `・同じ組み合わせ（元→先）の乗り換え中エントリは最大 ${me} 件（現在 ${n} 件 → 送信後 ${n + 1} 件）。`,
    `・乗り換え元の未受取報酬${rw && BigInt(rw.drop) > 0n ? `（≈ ${fmt42(rw.drop)} 42）` : ""}は、乗り換えと同時に自動で受け取られます。乗り換え先に既存の委任がある場合、その未受取報酬も自動で受け取られます。`,
    dv
      ? `・乗り換え先の手数料率は ${decToPct(dv.rate)} です（報酬からこの割合がバリデータに差し引かれます）${sv?.rate != null && dv.rate != null && decToNum(dv.rate) > decToNum(sv.rate) ? `。乗り換え元（${decToPct(sv.rate)}）より高くなります` : ""}。`
      : "・乗り換え先の手数料率を確認できませんでした。",
    ...valWarnings(dv),
    sv && sv.statusNum !== 3 ? "・乗り換え元が非アクティブのため、完了時刻・制限期間が上記と異なる場合があります（チェーンの計算値が優先）。" : "",
    "・完了までの間に、乗り換え元の過去の違反によるスラッシュが確定した場合、移した分も減額されることがあります。",
  ].filter(Boolean);
  return openConfirm({
    title: "バリデータ乗り換えの確認",
    rows,
    monoKeys: ["乗り換え元", "乗り換え先"],
    info,
    warn,
    okText: isAll ? "全額を乗り換える" : "乗り換える",
    danger: false,
    fallbackQuestion: "乗り換えますか？",
  });
}

async function redelegateFlow() {
  const st = $("redStatus");
  if (!state.address || !state.wallet) {
    setStatus(st, "先にウォレットを接続してください（Keplr / Leap / MetaMask）", "err");
    return;
  }
  let src, dst, amountDrop;
  try {
    src = toValoperBech32($("valoper").value); // hex → bech32 (required by redelegate())
    dst = currentDst();
    if (src === dst) throw new Error("乗り換え元と乗り換え先が同じです");
    amountDrop = toBaseUnits($("redAmount42").value);
    if (BigInt(amountDrop) <= 0n) throw new Error("量は 0 より大きくしてください");
  } catch (e) {
    setStatus(st, e.message || String(e), "err");
    return;
  }
  const btn = $("btnRedelegate");
  btn.disabled = true;
  try {
    if (unbondState.validator !== src || unbondState.delegatedDrop == null) await loadDelegationInfo();
    if (unbondState.validator === src && unbondState.delegatedDrop != null) {
      if (BigInt(unbondState.delegatedDrop) === 0n) throw new Error("乗り換え元のバリデータへの委任がありません");
      if (BigInt(amountDrop) > BigInt(unbondState.delegatedDrop)) {
        throw new Error(`委任量（${fmt42(unbondState.delegatedDrop)} 42）を超えています。「最大」で全額を指定できます`);
      }
    }
    if (!redState.loaded) await loadRedelegations().catch(() => {});
    if (redState.loaded) {
      const until = incomingBlock(src);
      if (until) {
        throw new Error(
          `このバリデータ（${valLabel(src)}）へは乗り換えが進行中のため、${fmtDate(until)}（${remainText(until)}）まで乗り換え元にできません。\n` +
          `（推移的な乗り換えの制限。チェーンは "redelegation to this validator already in progress" で拒否します）`
        );
      }
      if (pairEntries(src, dst).length >= maxEntries()) {
        throw new Error(`この組み合わせ（元→先）の乗り換え中エントリが上限（${maxEntries()} 件）です。既存の乗り換えの完了を待つか、別の乗り換え先を選んでください`);
      }
    }
    setStatus(st, "事前チェック中…（Cosmos: Simulate / MetaMask: eth_estimateGas。送信はしません）");
    const plan = state.wallet === "metamask"
      ? await prepareRedelegateEvm(src, dst, amountDrop)
      : await prepareRedelegateCosmos(src, dst, amountDrop);
    setStatus(st, `${plan.simNote}\n確認ダイアログで内容を確認してください`);
    const ok = await confirmRedelegate({ src, dst, amountDrop, plan });
    if (!ok) {
      setStatus(st, "キャンセルしました（送信していません）");
      return;
    }
    await plan.execute(st);
    $("redAmount42").value = "";
    updateRedDrop();
  } catch (e) {
    console.error(e);
    setStatus(st, `乗り換えエラー: ${e?.shortMessage || e?.reason || e?.message || e}`, "err");
  } finally {
    btn.disabled = false;
    loadDelegationInfo().catch(() => {});
    loadRedelegations().catch(() => {});
    loadRewards({ quiet: true }).catch(() => {});
    if (state.wallet === "metamask") refreshEvmBalance(); else refreshBalance();
  }
}

// ---- UI helpers (presentation only: no signing / tx / chain logic here) ----
const ui = (() => {
  const valCounts = { all: 0, on: 0, off: 0, jail: 0 };
  let filter = "all";
  let toastTimer;

  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add("hidden"), 1600);
  }

  async function copy(text, btn) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch {
      const ta = document.createElement("textarea");
      ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.append(ta); ta.select();
      try { ok = document.execCommand("copy"); } catch { ok = false; }
      ta.remove();
    }
    toast(ok ? "コピーしました" : "コピーできませんでした");
    if (ok && btn) {
      btn.classList.add("copied");
      setTimeout(() => btn.classList.remove("copied"), 1200);
    }
  }

  /** Wrap a click handler: shows a spinner and ignores repeat taps until the promise settles. */
  function busy(id, fn) {
    return async (ev) => {
      const btn = $(id);
      if (btn.getAttribute("aria-busy") === "true") return;
      btn.setAttribute("aria-busy", "true");
      try { await fn(ev); } finally { btn.removeAttribute("aria-busy"); }
    };
  }

  function showValSkeleton() {
    const box = $("validatorList");
    if (box.querySelector(".val")) return; // keep the current list while refreshing
    box.classList.remove("hidden");
    box.innerHTML = '<div class="skeleton"><i></i><i></i><i></i></div>'.repeat(3);
  }
  function showValError() {
    const box = $("validatorList");
    if (box.querySelector(".val")) return;
    box.innerHTML = `<div class="empty">一覧を取得できませんでした。「再読み込み」を押すか、下の「アドレスを手入力する」から指定してください。</div>`;
  }
  function updateValCount(n) {
    const c = $("valCount");
    c.textContent = String(n);
    c.classList.toggle("hidden", !n);
  }
  function setValCounts(counts) {
    Object.assign(valCounts, counts);
    const labels = { all: "すべて", on: "アクティブ", off: "非アクティブ", jail: "ジェイル中" };
    document.querySelectorAll(".chip[data-filter]").forEach((chip) => {
      const k = chip.dataset.filter;
      if (k in labels) chip.textContent = `${labels[k]} ${valCounts[k]}`;
      if (k === "off") chip.classList.toggle("hidden", !valCounts.off);
    });
  }
  function applyValFilter() {
    const box = $("validatorList");
    const q = ($("valSearch").value || "").trim().toLowerCase();
    let shown = 0;
    box.querySelectorAll(".val").forEach((el) => {
      const okFilter = filter === "all" || (filter === "mine" ? !!el.querySelector(".rw-hint") : el.dataset.state === filter);
      const okSearch = !q || (el.dataset.search || "").includes(q);
      el.classList.toggle("hidden", !(okFilter && okSearch));
      if (okFilter && okSearch) shown++;
    });
    let empty = box.querySelector(".empty.filter");
    if (box.querySelector(".val") && !shown) {
      if (!empty) {
        empty = document.createElement("div");
        empty.className = "empty filter";
        box.append(empty);
      }
      empty.textContent = filter === "mine" ? "報酬が出ているバリデータはありません（ウォレット接続後に表示されます）" : "条件に合うバリデータはありません";
    } else if (empty) empty.remove();
  }

  function renderSelected() {
    const raw = ($("valoper").value || "").trim();
    const box = $("selectedVal");
    box.classList.toggle("none", !raw);
    $("btnClearVal").classList.toggle("hidden", !raw);
    if (!raw) {
      $("selectedName").textContent = "未選択（一覧からタップ）";
      $("selectedAddr").textContent = "";
      return;
    }
    let v = null;
    try { v = valCache.byAddr.get(toValoperBech32(raw)); } catch { /* not a valid address yet */ }
    const tag = !v ? "" : v.jailed ? "  ⚠ ジェイル中" : v.statusNum !== 3 ? "  ⚠ 非アクティブ" : "";
    $("selectedName").textContent = v ? `${v.moniker}${tag}` : "手入力のアドレス";
    $("selectedAddr").textContent = short(raw);
    $("selectedAddr").title = raw;
  }

  function renderAccount(kindLabel) {
    $("accountBox").classList.remove("hidden");
    $("connectBox").classList.add("hidden");
    $("btnSwitchWallet").classList.remove("hidden");
    $("accountKind").textContent = kindLabel;
    $("accountAddr").textContent = short(state.address);
    $("accountAddr").title = state.address;
  }

  function selectTab(name) {
    document.querySelectorAll(".tab").forEach((t) => {
      const on = t.id === `tab-${name}`;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      $(t.getAttribute("aria-controls")).classList.toggle("hidden", !on);
    });
  }

  function init() {
    document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => selectTab(t.id.slice(4))));
    document.querySelectorAll(".chip[data-filter]").forEach((chip) =>
      chip.addEventListener("click", () => {
        filter = chip.dataset.filter;
        document.querySelectorAll(".chip[data-filter]").forEach((c) => c.setAttribute("aria-pressed", String(c === chip)));
        applyValFilter();
      })
    );
    $("valSearch").addEventListener("input", applyValFilter);
    $("valoper").addEventListener("input", () => {
      const v = ($("valoper").value || "").trim().toLowerCase();
      $("validatorList").querySelectorAll(".val").forEach((el) => el.classList.toggle("active", !!v && el.dataset.addr.toLowerCase() === v));
      renderSelected();
    });
    $("btnCopyAddr").addEventListener("click", (ev) => state.address && copy(state.address, ev.currentTarget));
    $("btnSwitchWallet").addEventListener("click", () => $("connectBox").classList.toggle("hidden"));
    // Reflect RPC health in the header pill while no wallet is connected
    new MutationObserver(() => {
      if (state.address) return;
      const st = $("endpointStatus");
      const pill = $("chainPill");
      const bad = st.classList.contains("err");
      pill.classList.toggle("err", bad);
      pill.textContent = bad ? "RPC エラー" : "未接続";
      if (bad) $("endpointCard").open = true;
    }).observe($("endpointStatus"), { attributes: true, attributeFilter: ["class"] });
    renderSelected();
  }

  return { toast, copy, busy, showValSkeleton, showValError, updateValCount, setValCounts, applyValFilter, renderSelected, renderAccount, selectTab, init };
})();

/** Show a drop amount as "1,234.5678 42" (full value in the element title). */
function showAmount(el, drop) {
  const [w, f = ""] = formatHuman(String(drop), CHAIN.decimals).split(".");
  const frac = f.slice(0, 4).replace(/0+$/, "");
  el.textContent = `${BigInt(w).toLocaleString("ja-JP")}${frac ? `.${frac}` : ""}`;
  const unit = document.createElement("span");
  unit.className = "unit";
  unit.textContent = "42";
  el.append(unit);
  el.title = `${formatHuman(String(drop), CHAIN.decimals)} 42（${drop} drop）`;
}
function renderAccount(kindLabel) { ui.renderAccount(kindLabel); }
ui.init();

// Wire UI
$("btnLoadRewards").addEventListener("click", () => loadRewards());
$("btnClaimAll").addEventListener("click", ui.busy("btnClaimAll", () =>
  claimRewards(rewardsState.rows.filter((r) => BigInt(r.drop) > 0n).map((r) => r.validator))
));
$("btnClaimSelected").addEventListener("click", () => {
  const v = ($("valoper").value || "").trim();
  const row = rewardsState.rows.find(
    (r) => r.validator === v || r.validator.toLowerCase() === v.toLowerCase()
  );
  if (!row || BigInt(row.drop) === 0n) {
    setStatus($("rewardStatus"), "選択中のバリデータに受け取れる報酬がありません", "err");
    return;
  }
  claimRewards([row.validator]);
});
$("valoper").addEventListener("input", syncClaimSelected);
let valoperTimer;
$("valoper").addEventListener("input", () => {
  clearTimeout(valoperTimer);
  valoperTimer = setTimeout(() => loadDelegationInfo().catch(() => {}), 500);
});
$("undelegateAmount42").addEventListener("input", updateUndelegateDrop);
$("btnUndelegateMax").addEventListener("click", () => {
  if (unbondState.delegatedDrop == null) return;
  $("undelegateAmount42").value = formatHuman(String(unbondState.delegatedDrop), CHAIN.decimals);
  updateUndelegateDrop();
});
$("btnUndelegate").addEventListener("click", ui.busy("btnUndelegate", () => undelegateFlow()));
$("redAmount42").addEventListener("input", updateRedDrop);
$("btnRedMax").addEventListener("click", () => {
  if (unbondState.delegatedDrop == null) return;
  $("redAmount42").value = formatHuman(String(unbondState.delegatedDrop), CHAIN.decimals);
  updateRedDrop();
});
$("redDst").addEventListener("change", () => { $("redDstManual").value = ""; renderDstInfo(); });
$("redDstManual").addEventListener("input", renderDstInfo);
$("btnRedelegate").addEventListener("click", ui.busy("btnRedelegate", () => redelegateFlow()));
$("btnDelegateSmart").addEventListener("click", ui.busy("btnDelegateSmart", () => delegateSmart()));
$("btnConnectKeplr").addEventListener("click", ui.busy("btnConnectKeplr", () => connect("keplr")));
$("btnConnectLeap").addEventListener("click", ui.busy("btnConnectLeap", () => connect("leap")));
$("btnConnectMetaMask").addEventListener("click", ui.busy("btnConnectMetaMask", () => connectMetaMask()));
$("btnLoadValidators").addEventListener("click", (ev) => {
  // Prefer Cosmos RPC (moniker付き bech32)。MetaMask でも bech32 を delegate() に渡せる。
  // Shift+クリックで EVM プリコンパイル一覧（0x operator）に切替。
  if (ev.shiftKey) return loadValidatorsEvm();
  return loadValidators();
});
$("btnDelegateEvm").addEventListener("click", ui.busy("btnDelegateEvm", delegateEvm));
$("btnClearVal").addEventListener("click", () => {
  $("valoper").value = "";
  $("validatorList").querySelectorAll(".val").forEach((x) => { x.classList.remove("active"); x.setAttribute("aria-selected", "false"); });
  $("valStatus").classList.add("hidden");
  syncClaimSelected();
  ui.renderSelected();
  loadDelegationInfo().catch(() => {});
});
$("btnDelegate").addEventListener("click", ui.busy("btnDelegate", delegate));
$("btnPing").addEventListener("click", pingEndpoints);
$("btnResetEndpoints").addEventListener("click", () => {
  $("rpcUrl").value = CHAIN.defaultRpc;
  $("evmRpcUrl").value = EVM.defaultRpc;
  $("lcdUrl").value = CHAIN.defaultLcd;
});

// Auto-detect wallet presence for hint
if (window.keplr || window.leap) {
  $("mobileHint").classList.add("hidden");
}

// Initial ping (non-blocking)
pingEndpoints().catch(() => {});
loadUnbondingParams().then(() => renderRedelegations()).catch(() => {});
loadValidators().then(() => ensureValCache()).catch((e) => {
  console.warn("validator cache", e);
  $("redDst").options[0].textContent = "— 一覧の取得に失敗（下に手入力） —";
});
