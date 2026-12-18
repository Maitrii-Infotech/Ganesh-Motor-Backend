import express from "express";
import * as activityController from "../controllers/activityController";
import { rateLimit } from "../middlewares/rateLimit";

const router = express.Router();

// Global activity log (every create / change / delete in the system).
router.get("/activity", activityController.listActivity);
router.get("/activity/filters", activityController.activityFilters);

// Delete and restore need the user's password. One shared limit so the
// password can't be guessed through these endpoints.
const passwordLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: "Too many password attempts. Please try again in a few minutes.",
});

router.delete("/loans/:caseNo", passwordLimit, activityController.deleteLoanCase);

// Deleted cases (archived copies) and putting one back.
router.get("/deleted-cases", activityController.getDeletedCases);
router.post("/deleted-cases/:id/restore", passwordLimit, activityController.restoreDeletedCase);

export default router;
