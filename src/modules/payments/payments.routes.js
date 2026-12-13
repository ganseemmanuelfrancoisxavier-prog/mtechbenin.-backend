const express = require("express");
const router = express.Router();
const {
  fedapayWebhook,
  getPaymentMethods,
  createCheckoutPayment,
  getCheckoutPaymentStatus,
} = require("./payments.controller");
const { strictLimiter } = require("../../middleware/rateLimiter");

router.get("/methods", getPaymentMethods);
router.post("/checkout", strictLimiter, createCheckoutPayment);
router.get("/status/:ref", getCheckoutPaymentStatus);

// FedaPay envoie le body en raw — important pour vérification signature
router.post(
  "/webhook",
  express.raw({ type: "*/*" }),
  fedapayWebhook,
);

module.exports = router;
