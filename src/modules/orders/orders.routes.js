const express = require("express");
const router = express.Router();
const {
  createOrder,
  checkRenewalEligibility,
  getOrderByRef,
  getAllOrders,
  updateStatus,
  deleteOrder,
} = require("./orders.controller");
const { isAdmin } = require("../../middleware/auth");

router.post("/", createOrder);
router.get("/reabonnement/:ref", checkRenewalEligibility);
router.get("/", isAdmin, getAllOrders);
router.get("/:ref", getOrderByRef);
router.patch("/:ref/status", isAdmin, updateStatus);
router.delete("/:ref", isAdmin, deleteOrder);

module.exports = router;
