import express from "express";
import { changePassword, loginUser, registerUser } from "../controllers/userController";


const router = express.Router();

// POST /api/auth/register
router.post("/register", registerUser);

// POST /api/auth/login
router.post("/login", loginUser);

// POST /api/auth/change-password  (Authorization: Bearer <token>)
router.post("/change-password", changePassword);



export default router;
