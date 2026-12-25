// Replay of one recorded week of the three COMMUNITAS pilots as a pair of runs (see sim/ODD.md), on its own anvil
// or, with RPC_URL, live on a real chain at wall-clock time.
// Baseline: EnergyBiddingMarket behind an ERC1967 proxy, one wallet per household, placeBid.
// Treatment: PrivateEnergyBiddingMarket, one Semaphore group per pilot, households enrolled through the mock DSO
// and admission, bids relayed with placeBidWithProof, refund = relayer. Same input, same clock, so rounds pair.
// Writes public_record.csv, ground_truth.csv, cost.csv and summary.md to OUT.
//
// Env: ORDERS (orders.csv), PILOTS_TS (the bot's config/pilots.ts), WEEK_START (unix s), ROUNDS (168),
// QUANTITY (deployed | bucketed), STEP (W, for bucketed), ORDER (treatment order: shuffled | deployed),
// SEED, PORT (8547), OUT (sim/out, live sim/out-live). Runs forge build, then starts and stops its own anvil on PORT.
//
// Live, with RPC_URL: the recorded week moves by whole days to LIVE_START (unix s, default 18 Dec 2026 00:00 UTC) and
// each cycle waits for its wall-clock minute. Keys are made on the first run and kept, with every transaction sent, in
// the journal STATE (default state/replay-<chainId>-<LIVE_START>.jsonl; it holds private keys). A restart reads the
// journal and carries on: nothing is sent twice, and bids whose hour has begun are counted as missed. The deployer
// pays for the run: the first start says how much it needs. GAS_BUDGET_WEI (2e12) is the fee allowed per transaction.
// Exit code 2: the deployer is short of ETH.
import { spawn, execFileSync } from "node:child_process"
import { readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { createPublicClient, http, encodeFunctionData, encodeDeployData, toHex, keccak256, formatEther } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { createDso, createHolder, createAdmission, bindingNonce } from "../dso/lib.mjs"
import { rebuildGroup, proveBid, bidScope, placePrivateBid } from "../client/index.mjs"

const t0 = Date.now()
const path = (p) => new URL(p, import.meta.url).pathname
const env = process.env
const ORDERS = env.ORDERS ?? path("../../28thjunepaper/analysis/investigation/orders.csv")
const PILOTS_TS = env.PILOTS_TS ?? path("../../simulation-bot/src/config/pilots.ts")
const WEEK = Number(env.WEEK_START ?? 1793664000)
const ROUNDS = Number(env.ROUNDS ?? 168)
const END = WEEK + ROUNDS * 3600
const QUANTITY = env.QUANTITY ?? "deployed"
const STEP = Number(env.STEP ?? 100)
const ORDER = env.ORDER ?? "shuffled"
const SEED = Number(env.SEED ?? 1)
const PORT = Number(env.PORT ?? 8547)
const LIVE = Boolean(env.RPC_URL)
const LIVE_START = Number(env.LIVE_START ?? 1797552000) // 18 Dec 2026 00:00 UTC
const SHIFT = LIVE ? LIVE_START - WEEK : 0
if (SHIFT % 86400 !== 0) throw new Error("LIVE_START must be WEEK_START plus whole days")
const T = (h) => BigInt(h + SHIFT) // chain time of a recorded hour
const GAS_BUDGET = BigInt(Number(env.GAS_BUDGET_WEI ?? 2e12))
const OUT = env.OUT ?? path(LIVE ? "out-live/" : "out/")
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))
const PRICE = 5_700_000_000n // wei per W, the bot's PRICE_WEI_PER_WATT default
const PILOTS = ["danish", "spanish", "italian"]
const RUNS = ["baseline", "treatment"]

// Policies (M1_REVIEW 4.4). Quantity: the record already holds the bot's 50% of the positive delta.
const quantity = { deployed: (w) => w, bucketed: (w) => Math.max(STEP, Math.ceil(w / STEP) * STEP) }[QUANTITY]
const price = () => PRICE // fixed reference price; zero-intelligence pricing is not implemented
if (!quantity || !["shuffled", "deployed"].includes(ORDER)) throw new Error("QUANTITY must be deployed|bucketed, ORDER shuffled|deployed")

// Seeded RNG (mulberry32) for the shuffled order, so a run can be repeated.
let s = SEED >>> 0
const rand = () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), s | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32 }
// Live: one seed per pilot and hour, so a restart in the middle of an hour gives the same order.
const reseed = (p, h) => { s = (SEED ^ Math.imul(h / 3600, 0x9e3779b1) ^ Math.imul(PILOTS.indexOf(p) + 1, 0x85ebca6b)) >>> 0 }
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] } return a }

// Households and locations in the bot's configured order, read from its source (never copied here).
const cfg = readFileSync(PILOTS_TS, "utf8")
const list = (name, key) => [...cfg.match(new RegExp(`export const ${name}\\b[^=]*=\\s*\\[([\\s\\S]*?)\\];`))[1].matchAll(new RegExp(`${key}: "([^"]+)"`, "g"))].map((m) => m[1])
const households = Object.fromEntries(PILOTS.map((p) => [p, list(`${p.toUpperCase()}_HOUSEHOLDS`, "componentId")]))
const locations = Object.fromEntries(PILOTS.map((p) => [p, list(`${p.toUpperCase()}_LOCATIONS`, "locationId")]))

// The week's record, kept in row order: within a pilot and hour that is the chain's log order, i.e. bid index.
const book = Object.fromEntries(PILOTS.map((p) => [p, {}]))
const agents = Object.fromEntries(PILOTS.map((p) => [p, Object.fromEntries(households[p].map((label) => [label, { pilot: p, label, trace: new Map() }]))]))
for (const line of readFileSync(ORDERS, "utf8").trim().split("\n").slice(1)) {
  const [p, kind, label, h, w] = line.split(","), hour = Number(h)
  if (hour < WEEK || hour >= END || !book[p]) continue
  const slot = (book[p][hour] ??= { bids: [], asks: [] })
  if (kind === "bid") {
    const a = agents[p][label]
    if (!a || a.trace.has(hour)) throw new Error(`bid row not a configured household, or a second bid in one hour: ${p} ${hour}`)
    a.trace.set(hour, Number(w))
    slot.bids.push(a)
  } else {
    if (!locations[p].includes(label)) throw new Error(`ask row not a configured location: ${p} ${hour}`)
    slot.asks.push({ label, w: Number(w) })
  }
}

// anvil on PORT, genesis three hours before the week so setup lands before the first bids; or the live chain.
const url = env.RPC_URL ?? `http://127.0.0.1:${PORT}`
const pub = createPublicClient({ transport: http(url) })
execFileSync("forge", ["build"], { cwd: path(".."), stdio: "ignore" })
let nodeInfo
if (!LIVE) {
  const up = () => pub.request({ method: "eth_chainId" }).then(() => true, () => false)
  if (await up()) throw new Error(`something already listens on ${url}`)
  const anvil = spawn("anvil", ["--port", String(PORT), "--timestamp", String(WEEK - 3 * 3600), "--accounts", "80", "--silent"], { stdio: "ignore" })
  process.on("exit", () => anvil.kill())
  while (!(await up())) await sleep(100)
  nodeInfo = `${execFileSync("anvil", ["--version"]).toString().split("\n")[0]} (local node, chain 31337)`
}
const chainId = await pub.getChainId()
if (LIVE) nodeInfo = `chain ${chainId} at ${url}, the recorded week moved ${SHIFT / 86400} days to ${new Date(LIVE_START * 1000).toISOString().slice(0, 16)}Z`

// Live journal: keys, values fixed once (group ids, nullifiers) and every transaction, sent and confirmed.
const JOURNAL = env.STATE ?? path(`../state/replay-${chainId}-${LIVE_START}.jsonl`)
const done = {}, pending = {}, vars = {}
if (LIVE && existsSync(JOURNAL)) for (const line of readFileSync(JOURNAL, "utf8").split("\n")) {
  let e
  try { e = JSON.parse(line, (k, v) => (typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v)) } catch { continue } // empty, or cut by a crash
  if (e.t === "done") done[e.key] = e.rec
  else if (e.t === "pending") pending[e.key] = e.hash
  else if (e.t === "var") vars[e.k] = e.v
}
if (LIVE) mkdirSync(dirname(JOURNAL), { recursive: true })
const journal = (e) => LIVE && appendFileSync(JOURNAL, JSON.stringify(e, (k, v) => (typeof v === "bigint" ? `${v}n` : v)) + "\n", { mode: 0o600 })
const memo = async (k, f) => { if (!(k in vars)) { vars[k] = await f(); journal({ t: "var", k, v: vars[k] }) } return vars[k] }

// Accounts: deployer (owner, group admin, admission), operator (whitelisted seller, clears), relayer,
// then one wallet per household and one per location. anvil signs for them; live, local keys do.
const signer = {}
let accts
if (LIVE) {
  const n = 3 + PILOTS.reduce((t, p) => t + households[p].length + locations[p].length, 0)
  const keys = await memo("keys", () => Array.from({ length: n }, () => generatePrivateKey()))
  accts = keys.map((k) => { const a = privateKeyToAccount(k); signer[a.address.toLowerCase()] = a; return a.address })
} else accts = await pub.request({ method: "eth_accounts" })
const [D, OPERATOR, RELAYER] = accts
let next = 3
for (const p of PILOTS) for (const label of households[p]) agents[p][label].wallet = accts[next++]
const locWallet = Object.fromEntries(PILOTS.map((p) => [p, Object.fromEntries(locations[p].map((l) => [l, accts[next++]]))]))

const art = (n) => JSON.parse(readFileSync(path(`../out/${n}.sol/${n}.json`)))
const [EBM, PEBM, PROXY, VERIFIER, POSEIDON, SEM] = ["EnergyBiddingMarket", "PrivateEnergyBiddingMarket", "ERC1967Proxy", "SemaphoreVerifier", "PoseidonT3", "Semaphore"].map(art)
const abiOf = { baseline: EBM.abi, treatment: PEBM.abi }

// Every transaction becomes one cost row. Execution gas = gasUsed - gasUsedForL1 (the latter is 0 on anvil).
// A transaction is named by its meta; live, a name already in the journal is not sent again, its receipt is reused.
const cost = []
const keyOf = (m) => [m.run, m.pilot, m.hour, m.role, m.function, m.id ?? ""].join("|")
const used = new Set()
const receipt = (hash) => pub.request({ method: "eth_getTransactionReceipt", params: [hash] })
const sent = async (k) => Boolean(done[k] || (pending[k] && (await receipt(pending[k]))))
async function send(key, from, to, data, value) {
  if (!LIVE) return pub.request({ method: "eth_sendTransaction", params: [{ from, to, data, value: toHex(value) }] })
  // Orbit charges the parent-chain data as gas, so the limit is the node's estimate plus 30%, as the client sets it
  const [nonce, gas, gasPrice] = await Promise.all([pub.getTransactionCount({ address: from, blockTag: "pending" }), pub.estimateGas({ account: from, to, data, value }), pub.getGasPrice()])
  const signed = await signer[from.toLowerCase()].signTransaction({ chainId, type: "legacy", nonce, gas: (gas * 13n) / 10n, gasPrice: gasPrice * 2n, to, data, value })
  const hash = keccak256(signed)
  journal({ t: "pending", key, hash }) // before sending, so a crash in between cannot send it twice
  await pub.request({ method: "eth_sendRawTransaction", params: [signed] })
  return hash
}
async function tx(meta, from, to, data, value = 0n) {
  const key = keyOf(meta)
  if (used.has(key)) throw new Error(`two transactions named ${key}`)
  used.add(key)
  let r = done[key]
  if (!r) {
    let raw = pending[key] && (await receipt(pending[key])) // sent before a restart
    if (!raw) {
      const hash = await send(key, from, to, data, value)
      while (!(raw = await receipt(hash))) await sleep(LIVE ? 250 : 5)
    }
    if (raw.status !== "0x1") throw new Error(`${meta.function} reverted: ${raw.transactionHash}`)
    r = { hash: raw.transactionHash, gasUsed: raw.gasUsed, gasUsedForL1: raw.gasUsedForL1, effectiveGasPrice: raw.effectiveGasPrice, contractAddress: raw.contractAddress, bytes: (data.length - 2) / 2 }
    done[key] = r
    journal({ t: "done", key, rec: r })
  }
  const l1 = BigInt(r.gasUsedForL1 ?? 0), exec_gas = BigInt(r.gasUsed) - l1
  cost.push({ ...meta, tx_hash: r.hash, exec_gas, l1_gas: l1, calldata_bytes: r.bytes, effective_gas_price: BigInt(r.effectiveGasPrice) })
  return { ...r, exec_gas } // callers measure exec_gas; r.gasUsed includes the parent-chain part
}
const call = (meta, from, address, abi, functionName, args, value) => tx({ ...meta, function: functionName }, from, address, encodeFunctionData({ abi, functionName, args }), value)
const deploy = async (meta, a, name, args = [], bytecode = a.bytecode.object) =>
  (await tx({ ...meta, function: `new ${name}` }, D, undefined, encodeDeployData({ abi: a.abi, bytecode, args }))).contractAddress
const read = (address, abi, functionName, args) => pub.readContract({ address, abi, functionName, args })

// Live: the deployer funds the operator, the relayer and every household wallet for the whole week, bids plus fees.
if (LIVE) {
  const need = new Map([[OPERATOR, BigInt((ROUNDS + 2) * 7) * GAS_BUDGET]]) // six clearings and a clock transaction per cycle
  for (const p of PILOTS) for (const [h, slot] of Object.entries(book[p])) for (const a of slot.bids) {
    const v = BigInt(quantity(a.trace.get(Number(h)))) * price() + GAS_BUDGET
    need.set(RELAYER, (need.get(RELAYER) ?? 0n) + v)
    need.set(a.wallet, (need.get(a.wallet) ?? 0n) + v)
  }
  const fundMeta = (w) => ({ run: "fund", pilot: "", hour: "", role: "deployer", function: "fund", id: w })
  const topUp = []
  for (const [w, n] of need) if (!(await sent(keyOf(fundMeta(w))))) { const b = await pub.getBalance({ address: w }); if (n > b) topUp.push([w, n - b]) }
  const total = topUp.reduce((t, [, v]) => t + v, 0n) + 400n * GAS_BUDGET // plus the deployer's own setup, enrolment and probes
  const have = await pub.getBalance({ address: D })
  console.error(`deployer ${D} holds ${formatEther(have)} ETH; this start needs ${formatEther(total)}`)
  if (have < total) { console.error(`send ${D} at least ${formatEther(total - have)} ETH, then start again`); process.exit(2) }
  for (const [w, v] of topUp) await tx(fundMeta(w), D, w, "0x", v)
}

// Setup, baseline: one implementation, a proxy per pilot, the operator whitelisted as the bot's seller.
const market = { baseline: {}, treatment: {} }
const setup = (run, pilot, role = "deployer") => ({ run, pilot, hour: "", role })
const baseImpl = await deploy(setup("baseline", ""), EBM, "EnergyBiddingMarket")
for (const p of PILOTS) {
  market.baseline[p] = await deploy(setup("baseline", p), PROXY, "ERC1967Proxy", [baseImpl, encodeFunctionData({ abi: EBM.abi, functionName: "initialize", args: [D] })])
  await call(setup("baseline", p), D, market.baseline[p], EBM.abi, "whitelistSeller", [OPERATOR, true])
}

// Setup, treatment: Semaphore v4 (PoseidonT3 linked), a group and a proxy per pilot, then enrolment of every
// configured household: DSO credential, presentation bound to the commitment, admission, addMember.
const verifier = await deploy(setup("treatment", ""), VERIFIER, "SemaphoreVerifier")
const poseidon = await deploy(setup("treatment", ""), POSEIDON, "PoseidonT3")
const semaphore = await deploy(setup("treatment", ""), SEM, "Semaphore", [verifier], SEM.bytecode.object.replace(/__\$[0-9a-f]{34}\$__/g, poseidon.slice(2).toLowerCase()))
const privImpl = await deploy(setup("treatment", ""), PEBM, "PrivateEnergyBiddingMarket")
const dso = await createDso()
const groupId = {}, group = {}
for (const p of PILOTS) {
  groupId[p] = await memo(`group:${p}`, async () => (await pub.simulateContract({ account: D, address: semaphore, abi: SEM.abi, functionName: "createGroup", args: [D] })).result)
  await call(setup("treatment", p, "admission"), D, semaphore, SEM.abi, "createGroup", [D])
  market.treatment[p] = await deploy(setup("treatment", p), PROXY, "ERC1967Proxy", [privImpl, encodeFunctionData({ abi: PEBM.abi, functionName: "initializePrivate", args: [D, semaphore, groupId[p]] })])
  await call(setup("treatment", p), D, market.treatment[p], PEBM.abi, "whitelistSeller", [OPERATOR, true])
  const aud = `admission:${market.treatment[p].toLowerCase()}`
  const admission = await createAdmission({ dsoPublicJwk: dso.publicJwk, aud, statusListFetcher: () => dso.statusList() })
  for (const label of households[p]) {
    const holder = await createHolder(`communitas-sim-${SEED}-${p}-${label}`)
    const credential = await dso.issue({ community: "COMMUNITAS", pilot: p, meter_id: label }, holder.publicJwk)
    const r = admission.challenge()
    const presentation = await holder.present(credential, { nonce: bindingNonce(r, holder.identity.commitment), aud })
    const admitted = await admission.admit(presentation, holder.identity.commitment, r)
    if (admitted.pilot !== p) throw new Error("admission returned another pilot")
    await call({ ...setup("treatment", p, "admission"), id: label }, D, semaphore, SEM.abi, "addMember", [groupId[p], admitted.commitment])
    agents[p][label].identity = holder.identity
  }
  group[p] = await rebuildGroup(pub, semaphore, groupId[p]) // as a household would, from chain events
  if ((await read(market.treatment[p], PEBM.abi, "bidScope", [T(WEEK)])) !== bidScope(market.treatment[p], groupId[p], T(WEEK))) throw new Error("bidScope encoding differs")
}

const publicRecord = [], truth = [], submitted = {}, plainGas = {}, privGas = {}, verifGas = []
const note = (run, p, h, i, sender, amount, hash, label) => {
  publicRecord.push([run, p, h, i, sender, amount, hash]); truth.push([run, p, h, i, label])
  ;((submitted[run] ??= {})[`${p},${h}`] ??= []).push({ amount, bidder: run === "baseline" ? sender : RELAYER })
}

// Live: a bid must reach the chain before its hour begins. One that would not is skipped and counted as missed.
const late = (h) => LIVE && Date.now() / 1000 > Number(T(h)) - 30
const missed = []

async function bidBaseline(p, h) {
  let i = 0
  for (const a of book[p][h]?.bids ?? []) { // deployed order: the record's
    const meta = { run: "baseline", pilot: p, hour: h, role: "household", id: a.label }
    if (!(await sent(keyOf({ ...meta, function: "placeBid" }))) && late(h)) { missed.push(meta); continue }
    const amount = BigInt(quantity(a.trace.get(h)))
    const r = await call(meta, a.wallet, market.baseline[p], EBM.abi, "placeBid", [T(h), amount], amount * price())
    plainGas[`${p},${h},${a.label}`] = { gas: r.exec_gas, index: i }
    note("baseline", p, h, i++, a.wallet, amount, r.hash, a.label)
  }
}

const findCall = (c, to) => (c.to?.toLowerCase() === to.toLowerCase() ? c : (c.calls ?? []).map((x) => findCall(x, to)).find(Boolean))

async function bidTreatment(p, h) {
  const bids = (book[p][h]?.bids ?? []).map((a) => ({ a, amount: BigInt(quantity(a.trace.get(h))), meta: { run: "treatment", pilot: p, hour: h, role: "relayer", id: a.label } }))
  if (ORDER === "shuffled") { if (LIVE) reseed(p, h); shuffle(bids) }
  let i = 0
  for (const { a, amount, meta } of bids) {
    const k = keyOf({ ...meta, function: "placeBidWithProof" })
    if (!(await sent(k)) && late(h)) { missed.push(meta); continue }
    let r, nullifier = vars[`nullifier:${k}`]
    if (done[k]) r = await tx({ ...meta, function: "placeBidWithProof" }, RELAYER, market.treatment[p], "0x") // on chain already: journal entry
    else { // the household proves its own bid, then hands it to the relayer
      const proof = await proveBid({ identity: a.identity, group: group[p], market: market.treatment[p], groupId: groupId[p], hour: T(h), amount, price: price(), refund: RELAYER })
      nullifier = await memo(`nullifier:${k}`, () => proof.nullifier)
      const send = (address, abi, fn, args, value) => call(meta, RELAYER, address, abi, fn, args, value)
      r = await placePrivateBid({ send, market: market.treatment[p], hour: T(h), amount, price: price(), refund: RELAYER, proof })
    }
    // verification proper: the Semaphore.validateProof subcall (checks the proof, records the nullifier);
    // proxy -> delegatecall to the implementation -> call to Semaphore
    const v = await memo(`verif:${r.hash}`, async () => Number(BigInt(findCall(await pub.request({ method: "debug_traceTransaction", params: [r.hash, { tracer: "callTracer" }] }), semaphore).gasUsed)))
    verifGas.push({ hour: h, gas: v })
    privGas[`${p},${h},${a.label}`] = { gas: r.exec_gas, index: i }
    note("treatment", p, h, i++, nullifier.toString(), amount, r.hash, a.label)
  }
}

// Clearing as the bot does it: asks of the hour from the operator with price-sorted indices, or clearMarket
// when the hour has bids but no asks, nothing when it has no bids. Checks the chain holds what was submitted.
const chainCount = {}
async function clear(run, p, h) {
  const m = market[run][p], abi = abiOf[run]
  const bids = await read(m, abi, "getBidsByHour", [T(h)])
  const mine = submitted[run]?.[`${p},${h}`] ?? []
  if (run === "baseline") chainCount[`${p},${h}`] = bids.length
  if (bids.length !== mine.length || bids.some((b, i) => b.amount !== mine[i].amount || b.bidder.toLowerCase() !== mine[i].bidder.toLowerCase())) throw new Error(`${run} ${p} ${h}: chain bids differ from submitted`)
  if (bids.length === 0) return
  const meta = { run, pilot: p, hour: h, role: "operator" }
  const asks = book[p][h]?.asks ?? []
  if (asks.length === 0) return call(meta, OPERATOR, m, abi, "clearMarket", [T(h)])
  const sorted = bids.map((b, i) => ({ price: b.price, i })).sort((x, y) => (x.price < y.price) - (x.price > y.price)).map((x) => BigInt(x.i))
  await call(meta, OPERATOR, m, abi, "placeAsksAndClearMarket", [T(h), asks.map((a) => ({ receiver: locWallet[p][a.label], amount: BigInt(a.w) })), sorted])
}

// The bot's cycle, run at minute 5 of each hour c: bids for c + 1 h, then asks and clearing for c - 1 h.
// Live, the cycle waits for minute 5 of hour c + SHIFT; a restart runs the past cycles at once from the journal.
for (let c = WEEK - 3600; c <= END; c += 3600) {
  if (LIVE) { let ms; while ((ms = (c + SHIFT + 300) * 1000 - Date.now()) > 0) await sleep(Math.min(ms, 600_000)) }
  else {
    await pub.request({ method: "evm_setNextBlockTimestamp", params: [c + 300] })
    await pub.request({ method: "evm_mine", params: [] })
  }
  const bidHour = c + 3600, clearHour = c - 3600
  if (bidHour < END) for (const p of PILOTS) { await bidBaseline(p, bidHour); await bidTreatment(p, bidHour) }
  if (clearHour >= WEEK) {
    // Orbit makes a block only on a transaction: after a quiet spell the latest block can predate the hour's end
    const clock = { run: "clock", pilot: "", hour: clearHour, role: "operator", function: "clock" } // a resumed run keeps the clock transaction it sent
    if (LIVE && ((await sent(keyOf(clock))) || (await pub.getBlock()).timestamp < T(clearHour) + 3600n)) await tx(clock, OPERATOR, OPERATOR, "0x")
    for (const p of PILOTS) for (const run of RUNS) await clear(run, p, clearHour)
  }
  if (LIVE || (c - WEEK) % (24 * 3600) === 0) console.error(`${new Date(c * 1000).toISOString()} ${cost.length} transactions, ${((Date.now() - t0) / 1000).toFixed(0)} s`)
}

// Probes, measured and then reverted (live: left on chain, outside both runs), so they are not part of either run:
// enrolment as one addMembers per pilot (the path scripts/market-demo.mjs takes), and one direct validateProof
// transaction (what the Semaphore gas report measures, as opposed to the subcall inside placeBidWithProof).
const snap = LIVE ? null : await pub.request({ method: "evm_snapshot", params: [] })
const keep = cost.length
const batch = []
for (const p of PILOTS) {
  const g = await memo(`probe-group:${p}`, async () => (await pub.simulateContract({ account: D, address: semaphore, abi: SEM.abi, functionName: "createGroup", args: [D] })).result)
  await call({ run: "probe", pilot: p }, D, semaphore, SEM.abi, "createGroup", [D])
  const r = await call({ run: "probe", pilot: p }, D, semaphore, SEM.abi, "addMembers", [g, households[p].map((l) => agents[p][l].identity.commitment)])
  batch.push({ p, gas: Math.round(Number(r.exec_gas) / households[p].length) })
}
const a0 = agents.danish[households.danish[0]]
const probe = await proveBid({ identity: a0.identity, group: group.danish, market: semaphore, groupId: groupId.danish, hour: 0n, amount: 1n, price: 1n, refund: D })
const direct = Number((await call({ run: "probe" }, D, semaphore, SEM.abi, "validateProof", [groupId.danish, probe])).exec_gas)
cost.length = keep
if (!LIVE) await pub.request({ method: "evm_revert", params: [snap] })

// Outputs.
mkdirSync(OUT, { recursive: true })
const csv = (file, header, rows) => writeFileSync(join(OUT, file), [header, ...rows.map((r) => r.join(","))].join("\n") + "\n")
csv("public_record.csv", "run,pilot,hour,index,sender,amount_W,tx_hash", publicRecord)
csv("ground_truth.csv", "run,pilot,hour,index,household", truth)
const cols = ["run", "pilot", "hour", "role", "function", "tx_hash", "exec_gas", "l1_gas", "calldata_bytes", "effective_gas_price"]
csv("cost.csv", cols.join(","), cost.map((r) => cols.map((k) => r[k])))

// Summary of the cost instrument.
const q = (xs, p) => { const a = [...xs].sort((x, y) => x - y); return a[Math.max(0, Math.ceil(p * a.length) - 1)] } // nearest rank
const fmt = (x) => (typeof x === "number" && !Number.isInteger(x) ? x.toFixed(2) : Number(x).toLocaleString("en-US"))
const rows = (run, fn) => cost.filter((r) => r.run === run && r.function === fn)
const sum = (rs, k) => rs.reduce((t, r) => t + Number(r[k]), 0)
const hours = Array.from({ length: ROUNDS }, (_, i) => WEEK + i * 3600)
const per = (run, h) => cost.filter((r) => r.run === run && r.hour === h)
const played = hours.filter((h) => per("baseline", h).length > 0)
const gasRatio = played.map((h) => sum(per("treatment", h), "exec_gas") / sum(per("baseline", h), "exec_gas"))
const byteRatio = played.map((h) => sum(per("treatment", h), "calldata_bytes") / sum(per("baseline", h), "calldata_bytes"))
const verifPerRound = played.map((h) => verifGas.filter((v) => v.hour === h).reduce((t, v) => t + v.gas, 0))
const bidsPerRound = played.map((h) => rows("treatment", "placeBidWithProof").filter((r) => r.hour === h).length)
const privExec = rows("treatment", "placeBidWithProof").map((r) => Number(r.exec_gas))
const plainExec = rows("baseline", "placeBid").map((r) => Number(r.exec_gas))
const pairs = Object.keys(privGas).map((k) => ({ d: Number(privGas[k].gas - plainGas[k].gas), first: privGas[k].index === 0 || plainGas[k].index === 0 }))
const later = pairs.filter((x) => !x.first).map((x) => x.d)
const enrol = rows("treatment", "addMember").map((r) => Number(r.exec_gas))
const verif = verifGas.map((v) => v.gas)
const clearB = cost.filter((r) => r.run === "baseline" && r.role === "operator").map((r) => Number(r.exec_gas))
const clearT = cost.filter((r) => r.run === "treatment" && r.role === "operator").map((r) => Number(r.exec_gas))
const bytesOf = (run, fn) => [...new Set(rows(run, fn).map((r) => r.calldata_bytes))].join(", ")
const empty = PILOTS.map((p) => `${p} ${hours.filter((h) => !book[p][h]?.bids.length).length}`).join(", ")
const recordMatch = PILOTS.flatMap((p) => hours.map((h) => (book[p][h]?.bids.length ?? 0) === (chainCount[`${p},${h}`] ?? 0))).filter(Boolean).length
const dev = (m, p) => `${(((m - p) / p) * 100).toFixed(1)}%`
const pass = (ok) => (ok ? "met" : "MISSED")
const maxVerif = Math.max(...verif), maxEnrol = Math.max(...enrol), maxRound = Math.max(...verifPerRound)
const runtime = (Date.now() - t0) / 1000
const l1Of = (run) => cost.filter((r) => r.run === run)
const l1Gas = (run) => l1Of(run).reduce((t, r) => t + r.l1_gas, 0n)
const l1Wei = (run) => l1Of(run).reduce((t, r) => t + r.l1_gas * r.effective_gas_price, 0n)
const live = `## Parent-chain cost

The chain charges for the data it posts to its parent as gas (the receipt's gasUsedForL1), priced at the transaction's gas price.

| Run | Transactions | Calldata bytes | Parent-chain gas | Parent-chain fee (wei) | Fee per calldata byte (wei) |
|---|---|---|---|---|---|
${RUNS.map((run) => `| ${run} | ${l1Of(run).length} | ${fmt(sum(l1Of(run), "calldata_bytes"))} | ${fmt(l1Gas(run))} | ${fmt(l1Wei(run))} | ${fmt(Number(l1Wei(run)) / sum(l1Of(run), "calldata_bytes"))} |`).join("\n")}

Clock transactions sent before clearings: ${cost.filter((r) => r.run === "clock").length}. Bids missed because their hour had begun when the replay reached them: ${missed.length}${missed.length ? ` (${missed.map((m) => `${m.run} ${m.pilot} ${new Date(m.hour * 1000).toISOString().slice(0, 13)} ${m.id}`).join("; ")})` : ""}.

`

const md = `# Cost instrument, replay of ${new Date(WEEK * 1000).toISOString().slice(0, 16)}Z + ${ROUNDS} h

Generated ${new Date().toISOString()} by \`node sim/replay.mjs\` in ${runtime.toFixed(0)} s on ${nodeInfo}.
Parameters: QUANTITY=${QUANTITY}${QUANTITY === "bucketed" ? ` STEP=${STEP}` : ""}, price ${PRICE} wei/W, baseline order deployed (the record's), treatment ORDER=${ORDER}, SEED=${SEED}.
Baseline: EnergyBiddingMarket (lib/energy-bidding-market) behind an ERC1967 proxy, one wallet per household, placeBid.
Treatment: PrivateEnergyBiddingMarket, Semaphore v4 group per pilot, ${enrol.length} households enrolled, placeBidWithProof through one relayer, refund = relayer.
Execution gas is gasUsed minus the receipt's parent-chain part; ${LIVE ? "the parent-chain part is reported in its own section below. Hours are the recorded ones; on chain each is later by the shift above." : "anvil reports no parent-chain part, so l1_gas is 0 throughout and bytes are reported as calldata length."}

## Predicted and measured

| Component | Predicted | Measured | Deviation | Threshold | Result |
|---|---|---|---|---|---|
| Calldata, plain bid (bytes) | 68 | ${bytesOf("baseline", "placeBid")} | | | |
| Calldata, private bid (bytes) | 484 | ${bytesOf("treatment", "placeBidWithProof")} | ${dev(Number(bytesOf("treatment", "placeBidWithProof")), 484)} | | |
| Plain bid, placeBid (gas), median / max | 133,528 (first bid of an hour) | ${fmt(q(plainExec, 0.5))} / ${fmt(Math.max(...plainExec))} | ${dev(Math.max(...plainExec), 133528)} (max) | | |
| Clearing, baseline (gas), median | 343,738 (field median) | ${fmt(q(clearB, 0.5))} | ${dev(q(clearB, 0.5), 343738)} | | |
| Verification, Semaphore.validateProof subcall (gas), median / max | 288,798 | ${fmt(q(verif, 0.5))} / ${fmt(maxVerif)} | ${dev(maxVerif, 288798)} (max) | <= 300,000 (O2, max) | ${pass(maxVerif <= 300000)} |
| Verification, one direct validateProof transaction (gas, probe) | 288,798 | ${fmt(direct)} | ${dev(direct, 288798)} | <= 300,000 (O2) | ${pass(direct <= 300000)} |
| Verification per round, sum over the round's private bids (gas), max | | ${fmt(maxRound)} | | <= 15,000,000 (O2) | ${pass(maxRound <= 15e6)} |
| Enrolment, addMember per household (gas), median / max | 133,880 | ${fmt(q(enrol, 0.5))} / ${fmt(maxEnrol)} | ${dev(maxEnrol, 133880)} (max) | <= 150,000 (O2) | ${pass(maxEnrol <= 150000)} |
| Enrolment, one addMembers per pilot, per household (gas, probe) | 133,880 | ${batch.map((b) => `${b.p} ${fmt(b.gas)}`).join(", ")} | | <= 150,000 (O2) | ${pass(batch.every((b) => b.gas <= 150000))} |
| Round execution gas, treatment / baseline, median / p95 | | ${fmt(q(gasRatio, 0.5))} / ${fmt(q(gasRatio, 0.95))} | | <= 5 (O1a, median) | ${pass(q(gasRatio, 0.5) <= 5)} |
| Round calldata bytes, treatment / baseline, median / p95 | | ${fmt(q(byteRatio, 0.5))} / ${fmt(q(byteRatio, 0.95))} | | <= 10 (O1b, median) | ${pass(q(byteRatio, 0.5) <= 10)} |

The private bid carries one word more than predicted: the refund address, bound into the proof's message. The
verification subcall excludes the transaction's intrinsic 21,000 gas and its calldata, which the Semaphore report's
figure includes; the direct transaction is the like-for-like comparison. A single addMember costs more as the
group's tree gets deeper (the Poseidon hashes and stored side nodes per insertion grow with the depth), so in a group
of 32 most insertions exceed the report's average; one batch insertion per pilot shares that work and costs much
less per household. The methodology's baseline round took 133,528 gas per plain bid, a test-harness figure; the
deployed bytecode measures less, so the measured baseline round is smaller and the round ratios larger than that
derivation implied. Rounds carry different numbers of bids, and the ratio rises with them.

## Per call

- placeBidWithProof execution gas: median ${fmt(q(privExec, 0.5))}, max ${fmt(Math.max(...privExec))} (${privExec.length} bids).
- placeBid execution gas: median ${fmt(q(plainExec, 0.5))}, max ${fmt(Math.max(...plainExec))} (${plainExec.length} bids).
- placeBidWithProof minus placeBid, same household, hour and amount (${pairs.length} pairs): median ${fmt(q(pairs.map((x) => x.d), 0.5))}, max ${fmt(Math.max(...pairs.map((x) => x.d)))}; median ${fmt(q(later, 0.5))} over the ${later.length} pairs where neither bid is the first of its hour (the first pays to initialise the hour's bid counter, in either run). The difference holds the verification subcall plus the proof's calldata, the scope and message checks and the extra event.
- Clearing execution gas (placeAsksAndClearMarket or clearMarket): baseline median ${fmt(q(clearB, 0.5))}, max ${fmt(Math.max(...clearB))}; treatment median ${fmt(q(clearT, 0.5))}, max ${fmt(Math.max(...clearT))} (${clearB.length} clearings per run). Treatment refunds all go to one address, which makes its storage writes cheaper.
- Private bids per round: median ${q(bidsPerRound, 0.5)}, max ${Math.max(...bidsPerRound)}.

## Rounds

${played.length} of ${ROUNDS} rounds replayed, ${ROUNDS - played.length} skipped (a round is skipped only when no instance has a bid in the record).
Instance-hours with no bids in the record: ${empty}. The record does not say whether these are upstream outages or hours without a positive delta; the ingestion service's audit log would, and it was not read. Those instance-hours have no bids and no clearing in either run, as with the bot.
The baseline's on-chain bid count matches the record in ${recordMatch} of ${ROUNDS * PILOTS.length} instance-hours${QUANTITY === "deployed" ? "; amounts and index order were checked equal to the record's before every clearing" : ""}.

Not replayed: the bot's claims (claimBalance)${LIVE ? " and wallet top-ups" : ", wallet top-ups and the empty transaction it sends to move the L3's clock"}. They are outside the methodology's round (bids plus clearings).

${LIVE ? live : ""}`
writeFileSync(join(OUT, "summary.md"), md)
console.log(md)
process.exit(0)
