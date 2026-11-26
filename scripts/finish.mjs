// Finishes a proof run of scripts/prove.mjs that lost its network connection after D, from what it saved in
// results/proof.json: E's capture deadline, the buyer's reclaim from the escrow, and the money to the unit. Every step
// before it is already on chain and in the file; nothing is judged or sent twice.
//   PADV=... PPUB=... PCHG=... node scripts/finish.mjs
import { Contract, Interface, JsonRpcProvider, formatUnits, parseUnits } from 'ethers';
import fs from 'fs'; import path from 'path'; import { fileURLToPath } from 'url';
import { key } from './keys.mjs';
import { EXPLORER } from './net.mjs';
import { piTuple } from '../lib/x402.mjs';
import { SERVICES } from '../lib/seller.mjs';
import { ChainProvider } from '../lib/rpc.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dep = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployment.json'), 'utf8'));
const abi = (n) => JSON.parse(fs.readFileSync(path.join(ROOT, 'evm', 'abi', n + '.json'), 'utf8'));
const OUT = path.join(ROOT, 'results', 'proof.json');
const proof = JSON.parse(fs.readFileSync(OUT, 'utf8'));
// A rerun only counts the money again.
const recount = proof.checks.length === 33;
if (recount) { proof.checks.pop(); delete proof.finished; }
else if (proof.finished || proof.checks.length !== 30) { console.error('this run is not one that stopped after D'); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class Patient extends ChainProvider {
  async send(m, a) { for (let i = 0; ; i++) { try { return await super.send(m, a); } catch (e) { if (/^eth_send/.test(m) || i >= 8 || !/TIMEOUT|SERVER_ERROR|ECONN|ENOTFOUND|rate limit|exceeds defined limit|Internal error|-32603/i.test(`${e.code} ${e.message} ${JSON.stringify(e.info?.error || {})}`)) throw e; await sleep(3000); } } }
}
const provider = new Patient();
const buyer = (await key('padv', process.env.PADV)).connect(provider);
const weatherSeller = (await key('ppub', process.env.PPUB)).connect(provider);
const budgetSeller = (await key('pchg', process.env.PCHG)).connect(provider);
const OP_ABI = abi('RecourseOperator'), ESCROW_ABI = abi('AuthCaptureEscrow');
const escrow = (who) => new Contract(dep.auth_capture_escrow.address, ESCROW_ABI, who);
const usdc = new Contract(dep.test_usdc.address, abi('TestUSDC'), provider);
const errs = new Interface([...OP_ABI, ...ESCROW_ABI].filter((x) => x.type === 'error'));
const save = () => fs.writeFileSync(OUT, JSON.stringify(proof, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
function check(name, ok, detail = {}) {
  proof.checks.push({ n: proof.checks.length + 1, name, ok: !!ok, ...detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${String(proof.checks.length).padStart(2)} ${name}${detail.note ? '  (' + detail.note + ')' : ''}`);
  save();
}
async function refused(name, fn, expect) {
  try { await fn(); check(name, false, { note: 'it went through' }); }
  catch (e) {
    let why = e.reason || e.revert?.name || '';
    if (!why && e.data) { try { why = errs.parseError(e.data)?.name || ''; } catch {} }
    why = why || e.shortMessage || String(e.message).slice(0, 120);
    check(name, why.includes(expect), { note: 'reverted: ' + why });
  }
}
async function balances() {
  const store = await escrow(provider).getTokenStore(dep.operator.address);
  return { buyer: await usdc.balanceOf(buyer.address), weather_seller: await usdc.balanceOf(weatherSeller.address), budget_seller: await usdc.balanceOf(budgetSeller.address), escrow_store: await usdc.balanceOf(store) };
}
const fmt = (b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, formatUnits(v, 6)]));
const pi = proof.payments.E.payment_info;
const E = { ...pi, maxAmount: BigInt(pi.maxAmount), preApprovalExpiry: BigInt(pi.preApprovalExpiry), authorizationExpiry: BigInt(pi.authorizationExpiry), refundExpiry: BigInt(pi.refundExpiry), salt: BigInt(pi.salt) };
if (!recount) {
proof.resumed = { at: new Date().toISOString(), why: 'the run lost its connection to the network (getaddrinfo ENOTFOUND) while waiting for E\'s capture deadline' };
proof.balances_before_reclaim = fmt(await balances());

for (;;) { const now = (await provider.getBlock('latest')).timestamp; if (now > Number(E.authorizationExpiry)) break; console.log(`  waiting ${Number(E.authorizationExpiry) - now}s`); await sleep(60000); }
await refused('After the capture deadline nobody can capture E any more', () => escrow(provider).capture.staticCall(piTuple(E), E.maxAmount, 0, '0x0000000000000000000000000000000000000000', { from: dep.operator.address }), 'AfterAuthorizationExpiry');
const recE = await escrow(buyer).reclaim(piTuple(E)); await recE.wait();
proof.payments.E.reclaim_tx = recE.hash;
check('E: the buyer reclaims its money from Coinbase\'s escrow directly, without the operator or the court', true, { tx: recE.hash });
}

const start = Object.fromEntries(Object.entries(proof.balances_start).map(([k, v]) => [k, parseUnits(v, 6)]));
const end = await balances();
proof.balances_end = fmt(end);
const now = SERVICES['weather-now'].price;
const want = { buyer: -2n * now, weather_seller: 2n * now, budget_seller: 0n, escrow_store: 0n };
// Payments of earlier, interrupted runs on the same operator can settle while this one runs, when their own rulings
// land. They are found by the operator's own events since this run's first transaction and taken out of the count.
// Logs come from GenLayer Chain's own endpoint, a few thousand blocks at a time. A court's ruling moves the money with
// Ruled alone; a capture or a void by anybody else emits Captured or Voided.
const logs = new Contract(dep.operator.address, OP_ABI, new JsonRpcProvider('https://rpc.testnet-chain.genlayer.com', 4221, { staticNetwork: true }));
const mine = new Set(Object.values(proof.payments).map((x) => x.hash.toLowerCase()));
const from = (await provider.getTransactionReceipt(proof.payments.A.authorize_tx)).blockNumber, last = await provider.getBlockNumber();
const outside = [], seen = new Set();
for (const ev of ['Ruled', 'Captured', 'Voided']) {
  let found = [];
  for (let b = from; b <= last; b += 5000) found = found.concat(await logs.queryFilter(logs.filters[ev](), b, Math.min(b + 4999, last)));
  for (const log of found) {
    const h = log.args.paymentHash.toLowerCase();
    if (mine.has(h) || seen.has(h)) continue;
    seen.add(h);
    const f = await logs.facts(h);
    const to = ev === 'Voided' || (ev === 'Ruled' && !log.args.delivered) ? 'buyer' : 'seller';
    outside.push({ payment: h, event: ev, to, amount: f[4], seller: f[3], tx: log.transactionHash });
    if (to === 'buyer') want.buyer += f[4];
    else want[f[3].toLowerCase() === weatherSeller.address.toLowerCase() ? 'weather_seller' : 'budget_seller'] += f[4];
    want.escrow_store -= f[4];
  }
}
proof.settled_from_earlier_runs = outside.map((o) => ({ ...o, amount: formatUnits(o.amount, 6) }));
const got = Object.fromEntries(Object.keys(want).map((k) => [k, end[k] - start[k]]));
proof.balance_changes = fmt(got);
check('The money, to the unit: the buyer paid for A and C only (0.50); the honest seller got exactly that; the filler seller got nothing; nothing is left in the escrow',
  Object.keys(want).every((k) => got[k] === want[k]), { note: JSON.stringify(fmt(got)) + (outside.length ? `; ${outside.length} payment of an earlier, interrupted run settled meanwhile and is taken out` : '') });
proof.finished = new Date().toISOString();
proof.passed = proof.checks.filter((c) => c.ok).length;
proof.total = proof.checks.length;
save();
console.log(`\n${proof.passed}/${proof.total} checks passed. ${OUT}`);
console.log('court', EXPLORER + '/address/' + dep.court.address);
process.exit(proof.passed === proof.total ? 0 : 1);
