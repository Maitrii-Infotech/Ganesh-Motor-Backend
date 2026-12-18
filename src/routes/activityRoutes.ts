import express from "express";
import * as activityController from "../controllers/activityController";
import { rateLimit } from "../middlewares/rateLimit";

const router = express.Router();

// Global activity log (every create / change / delete in the system).
router.get("/activity", activityController.listActivity);
router.get("/activity/filters", activityController.activityFilters);

// Delete a whole case; needs the user's password. Limited so the password
// can't be guessed through this endpoint.
router.delete(
  "/loans/:caseNo",
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: "Too many delete attempts. Please try again in a few minutes.",
  }),
  activityController.deleteLoanCase
);

export default router;
