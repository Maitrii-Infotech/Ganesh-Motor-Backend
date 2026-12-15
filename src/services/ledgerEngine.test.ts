import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyEmi,
  countSettleable,
  revertEmi,
  selectRollback,
} from "./ledgerEngine";

const emi = (amount: number, interestAmt = 0, principalReduction = amount - interestAmt) => ({
  emi: amount,
  interestAmt,
  principalReduction,
});

test("countSettleable pays oldest EMIs the balance fully covers", () => {
  assert.equal(countSettleable(0, [emi(1000)]), 0);
  assert.equal(countSettleable(999, [emi(1000)]), 0);
  assert.equal(countSettleable(1000, [emi(1000), emi(1000)]), 1);
  assert.equal(countSettleable(2500, [emi(1000), emi(1000), emi(1000)]), 2);
  assert.equal(countSettleable(5000, [emi(1000), emi(1000)]), 2);
});

test("countSettleable never pays a later EMI ahead of an older one", () => {
  // Older EMI of 1500 can't be covered, so the cheaper later one waits too.
  assert.equal(countSettleable(1000, [emi(1500), emi(500)]), 0);
});

test("countSettleable handles empty and missing amounts", () => {
  assert.equal(countSettleable(100, []), 0);
  assert.equal(countSettleable(0, [{ emi: null }]), 1);
});

test("applyEmi moves one EMI from ledger to principal and interest", () => {
  const after = applyEmi(
    { ledgerBalance: 5000, principalOutstands: 20000, futureUnearnedInterest: 3000 },
    emi(1200, 200, 1000)
  );
  assert.deepEqual(after, {
    ledgerBalance: 3800,
    principalOutstands: 19000,
    futureUnearnedInterest: 2800,
  });
});

test("applyEmi clamps outstanding amounts at zero (rounding leftovers)", () => {
  const after = applyEmi(
    { ledgerBalance: 1200, principalOutstands: 990, futureUnearnedInterest: 150 },
    emi(1200, 200, 1000)
  );
  assert.equal(after.ledgerBalance, 0);
  assert.equal(after.principalOutstands, 0);
  assert.equal(after.futureUnearnedInterest, 0);
});

test("revertEmi is the inverse of applyEmi when nothing was clamped", () => {
  const start = { ledgerBalance: 5000, principalOutstands: 20000, futureUnearnedInterest: 3000 };
  const s = emi(1200, 200, 1000);
  assert.deepEqual(revertEmi(applyEmi(start, s), s), start);
});

test("selectRollback reverts newest EMIs until the ledger is not negative", () => {
  const paidNewestFirst = [emi(1000), emi(1000), emi(1000)];
  assert.deepEqual(selectRollback(0, paidNewestFirst), []);
  assert.deepEqual(selectRollback(500, paidNewestFirst), []);
  assert.deepEqual(selectRollback(-1, paidNewestFirst), [0]);
  assert.deepEqual(selectRollback(-1000, paidNewestFirst), [0]);
  assert.deepEqual(selectRollback(-1500, paidNewestFirst), [0, 1]);
  assert.deepEqual(selectRollback(-10000, paidNewestFirst), [0, 1, 2]);
});

test("deleting a top-up smaller than the EMI it completed reverts that EMI", () => {
  // Ledger 3,784 + payment 946 paid a 4,730 EMI, leaving 0. Deleting the
  // 946 payment takes the ledger to -946; the EMI must go back to Due.
  const paid = [emi(4730, 400, 4330)];
  let b = { ledgerBalance: -946, principalOutstands: 0, futureUnearnedInterest: 0 };
  selectRollback(b.ledgerBalance, paid).forEach((i) => (b = revertEmi(b, paid[i])));
  assert.deepEqual(b, { ledgerBalance: 3784, principalOutstands: 4330, futureUnearnedInterest: 400 });
});

test("settle then rollback of the same payment restores balances", () => {
  const schedules = [emi(1200, 300, 900), emi(1200, 250, 950)];
  let b = { ledgerBalance: 2400, principalOutstands: 10000, futureUnearnedInterest: 900 };
  const start = { ...b };

  const n = countSettleable(b.ledgerBalance, schedules);
  schedules.slice(0, n).forEach((s) => (b = applyEmi(b, s)));
  assert.equal(b.ledgerBalance, 0);

  // Paid list is newest first for rollback.
  const paidNewestFirst = schedules.slice(0, n).reverse();
  b = { ...b, ledgerBalance: b.ledgerBalance - 2400 }; // payment deleted
  selectRollback(b.ledgerBalance, paidNewestFirst).forEach((i) => (b = revertEmi(b, paidNewestFirst[i])));
  // Back to the balances before the payment arrived.
  assert.deepEqual(b, { ...start, ledgerBalance: start.ledgerBalance - 2400 });
});
