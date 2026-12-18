import express from "express";
import * as loanController from "../controllers/loanController";
import upload from "../middlewares/upload";
import { bindRequestContext } from "../lib/requestContext";
const router = express.Router();
router.post("/loans", loanController.createLoan);
router.post(
  "/loans/upload",
  upload.single("file"),
  bindRequestContext,
  loanController.uploadLoansCSV
);
router.post(
  "/upload-umrn-file",
  upload.single("file"),
  bindRequestContext,
  loanController.uploadUmrnFile
);
router.get("/loans-fetch", loanController.getAllLoans);
router.get("/loans-paid", loanController.getPaidLoans);
router.get("/loans-foreclosed", loanController.getForeclosedLoans);
router.get("/loans-expired", loanController.getExpiredLoans);
router.get("/loans-filter", loanController.filterLoans);
router.get("/ledger-fetch", loanController.getLedgerLoans);
router.get("/ledger-csv-download", loanController.downloadLedgerCSV);
router.get("/loan-schedule-filter", loanController.filterLoanSchedule);
router.get("/loan-schedule/:caseNo", loanController.getLoanSchedule);
router.put("/loans/:caseNo", loanController.updateLoanDetails);
router.get("/principal-due", loanController.getPrincipalDue);
router.get("/loan-csv-download", loanController.downloadLoanCSV);
router.get("/loans-master-export", loanController.downloadMasterExport);
router.get("/loans/:caseNo/amort-export", loanController.downloadCaseAmortExport);
router.get("/loans/:caseNo/noc", loanController.getLoanNoc);
router.post("/loans/:caseNo/noc/issue", loanController.issueLoanNoc);
router.get("/noc-settings", loanController.getNocSettings);
router.put("/noc-settings", loanController.updateNocSettings);
router.delete("/noc-settings", loanController.resetNocSettings);
router.post(
  "/upload-transactions",
  upload.single("file"),
  bindRequestContext,
  loanController.uploadTransactions
);
router.get("/transactions", loanController.getUploadedTransactions);
router.post("/update-ledger-balance", loanController.updateLedgerBalance);
router.post("/transfer-ledger-balance", loanController.transferLedgerBalance);
router.get("/case-remarks/:caseNo", loanController.getCaseRemarks);
router.post("/case-remarks/:caseNo", loanController.addCaseRemark);
router.delete("/case-remarks/:id", loanController.deleteCaseRemark);
router.get("/case-activity/:caseNo", loanController.getCaseActivity);
router.post(
  "/bulk-ledger-upload",
  upload.single("file"),
  bindRequestContext,
  loanController.bulkLedgerUpload
);
router.get("/installments/:caseNo", loanController.getInstallmentsByCaseNo);
router.get("/run-cron", loanController.runCronJob);
router.post("/run-cron", loanController.runCronJob);
router.delete("/transactions/:id", loanController.deleteTransaction);
router.put("/transactions/:id", loanController.editTransaction);
router.post("/loan/:caseNo/foreclose", loanController.foreclosureLoan);
router.post("/loan/:caseNo/unforeclose", loanController.unforecloseLoan);
router.post("/loans/foreclose-bulk", loanController.foreclosureLoansBulk);

export default router;
