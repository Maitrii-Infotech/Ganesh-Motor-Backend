import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveLifecycle, lifecycleMove } from "./loanStats";
import { toLoanSummaryDto, toTransactionDto } from "../v1/dto";

test("foreclosed loan is FORECLOSED whatever its schedule says", () => {
  assert.equal(deriveLifecycle("foreclosed", ["Pending", "Due"]), "FORECLOSED");
  assert.equal(deriveLifecycle("foreclosed", []), "FORECLOSED");
});

test("every installment Paid is CLOSED", () => {
  assert.equal(deriveLifecycle("active", ["Paid"]), "CLOSED");
});

test("any Pending installment keeps the loan ACTIVE", () => {
  assert.equal(deriveLifecycle("active", ["Paid", "Due", "Pending"]), "ACTIVE");
  assert.equal(deriveLifecycle(undefined, ["Pending"]), "ACTIVE");
});

test("no Pending but something Due is MATURED_OVERDUE", () => {
  assert.equal(deriveLifecycle("active", ["Paid", "Due"]), "MATURED_OVERDUE");
  assert.equal(deriveLifecycle("active", ["Due"]), "MATURED_OVERDUE");
});

test("no schedule or unknown statuses has no lifecycle", () => {
  assert.equal(deriveLifecycle("active", []), null);
  assert.equal(deriveLifecycle("active", ["Weird"]), null);
});

test("v1 DTOs rename legacy fields and derive excess", () => {
  const loan = toLoanSummaryDto({ caseNo: "MG1", name: "A", umrnNo: "", principalOutstands: 900, ledgerBalance: 500, dueAmount: 300 });
  assert.equal(loan.umrn, null);
  assert.equal(loan.principalOutstanding, 900);
  assert.equal(loan.excessAmount, 200);
  const nach = toTransactionDto({ _id: "x", Amount: 1500, VocharId: "V1", Transaction_Reference: "R" });
  assert.deepEqual([nach.amount, nach.voucherId, nach.reference], [1500, "V1", "R"]);
  assert.equal(toTransactionDto({ _id: "y", amount: 10, Amount: 99 }).amount, 10);
});

test("lifecycle moves log closing, maturing overdue and reopening only", () => {
  assert.equal(lifecycleMove("ACTIVE", "CLOSED", 0)?.type, "case_closed");
  assert.equal(lifecycleMove("ACTIVE", "MATURED_OVERDUE", 2)?.message, "Tenure ended with 2 EMIs still due");
  assert.equal(lifecycleMove("MATURED_OVERDUE", "CLOSED", 0)?.type, "case_closed");
  assert.equal(lifecycleMove("CLOSED", "ACTIVE", 0)?.type, "case_reopened");
  assert.deepEqual(lifecycleMove("CLOSED", "MATURED_OVERDUE", 1), {
    type: "case_reopened",
    message: "Case reopened — 1 EMI due again",
  });
  // No entry: unchanged, first stats fill, or foreclosure (logged by its own action).
  assert.equal(lifecycleMove("ACTIVE", "ACTIVE", 0), null);
  assert.equal(lifecycleMove(undefined, "ACTIVE", 0), null);
  assert.equal(lifecycleMove("ACTIVE", "FORECLOSED", 0), null);
  assert.equal(lifecycleMove("FORECLOSED", "ACTIVE", 0), null);
});
