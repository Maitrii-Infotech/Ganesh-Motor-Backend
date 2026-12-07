import express from "express";
import { changePassword, loginUser } from "../controllers/userController";


const router = express.Router();

// No public /register route: users are created on the server with
// `npm run register-user`.

// POST /api/auth/login
router.post("/login", loginUser);

// POST /api/auth/change-password  (Authorization: Bearer <token>)
router.post("/change-password", changePassword);



export default router;
