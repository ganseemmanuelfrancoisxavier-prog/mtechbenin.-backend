const prisma = require("../../services/prisma");
const whatsapp = require("../../services/whatsapp");
const emailSvc = require("../../services/email");
const logger = require("../../utils/logger");
const crypto = require("crypto");
const { choisirParMontant } = require("./matching");
const { enregistrerRecompensesPaiement } = require("../rewards/rewards.service");
const { FedaPay, Transaction } = require("fedapay");

const PAYMENT_COUNTRIES = [
  { code: "BJ", name: "Bénin", dialCode: "+229", flag: "", phoneLength: 10 },
  { code: "TG", name: "Togo", dialCode: "+228", flag: "", phoneLength: 8 },
  { code: "CI", name: "Côte d’Ivoire", dialCode: "+225", flag: "", phoneLength: 10 },
  { code: "NE", name: "Niger", dialCode: "+227", flag: "", phoneLength: 8 },
  { code: "SN", name: "Sénégal", dialCode: "+221", flag: "", phoneLength: 9 },
];

const PAYMENT_METHODS = [
  { id: "mtn_open", label: "MTN Mobile Money", kind: "mobile_money", country: "BJ" },
  { id: "moov", label: "Moov Money", kind: "mobile_money", country: "BJ" },
  { id: "sbin", label: "Celtiis Cash", kind: "mobile_money", country: "BJ" },
  { id: "moov_tg", label: "Moov Money", kind: "mobile_money", country: "TG" },
  { id: "togocel", label: "Mixx by Yas", kind: "mobile_money", country: "TG" },
  { id: "mtn_ci", label: "MTN Mobile Money", kind: "mobile_money", country: "CI" },
  { id: "airtel_ne", label: "Airtel Money", kind: "mobile_money", country: "NE" },
  { id: "free_sn", label: "Free Sénégal", kind: "mobile_money", country: "SN" },
  { id: "card", label: "Visa · Mastercard", kind: "hosted_card", country: null },
];
const DEFAULT_ENABLED_METHODS = "mtn_open,moov,sbin,moov_tg,togocel,mtn_ci,airtel_ne,free_sn,card";

function fedapayEnabledMethods() {
  const raw = process.env.FEDAPAY_ENABLED_METHODS ?? DEFAULT_ENABLED_METHODS;
  const configured = new Set(String(raw).split(",").map((method) => method.trim().toLowerCase()).filter(Boolean));
  return PAYMENT_METHODS.filter((method) => configured.has(method.id));
}

function configureFedaPay() {
  if (!process.env.FEDAPAY_SECRET_KEY) throw new Error("FEDAPAY_SECRET_KEY absent");
  const environment = String(process.env.FEDAPAY_ENV || "sandbox").toLowerCase();
  if (!["sandbox", "live"].includes(environment)) throw new Error("FEDAPAY_ENV invalide");
  FedaPay.setApiKey(process.env.FEDAPAY_SECRET_KEY);
  FedaPay.setEnvironment(environment);
}

function hostedCheckoutUrl(tokenObject) {
  const parsed = new URL(String(tokenObject?.url || ""));
  if (parsed.protocol !== "https:" || !(parsed.hostname === "fedapay.com" || parsed.hostname.endsWith(".fedapay.com"))) {
    throw new Error("Lien de paiement FedaPay invalide");
  }
  return parsed.toString();
}

function appendPaymentEvent(rawData, event) {
  const previous = rawData && typeof rawData === "object" && !Array.isArray(rawData) ? rawData : {};
  const events = Array.isArray(previous.events) ? previous.events : [];
  return { ...previous, ...event, events: [...events, event].slice(-20) };
}

function getPaymentMethods(_req, res) {
  const methods = fedapayEnabledMethods();
  const activeCountries = new Set(methods.filter((method) => method.kind === "mobile_money").map((method) => method.country));
  const countries = methods.some((method) => method.kind === "hosted_card")
    ? PAYMENT_COUNTRIES
    : PAYMENT_COUNTRIES.filter((country) => activeCountries.has(country.code));
  return res.json({ countries, methods });
}

async function createCheckoutPayment(req, res) {
  const orderRef = String(req.body?.orderRef || "").trim();
  const methodId = String(req.body?.method || "").trim().toLowerCase();
  const countryCode = String(req.body?.country || "").trim().toUpperCase();
  const phoneNumber = String(req.body?.phone || "").replace(/\D/g, "");
  const method = fedapayEnabledMethods().find((candidate) => candidate.id === methodId);
  const country = PAYMENT_COUNTRIES.find((candidate) => candidate.code === countryCode);
  if (!orderRef || orderRef.length > 40 || !method || !country || (method.kind === "mobile_money" && phoneNumber.length !== country.phoneLength)) {
    return res.status(400).json({ error: "Moyen de paiement ou référence invalide." });
  }
  if (method.kind === "mobile_money" && method.country !== countryCode) {
    return res.status(400).json({ error: "Cet opérateur n’est pas disponible dans le pays sélectionné." });
  }

  try {
    configureFedaPay();
    const order = await prisma.order.findUnique({ where: { reference: orderRef }, include: { payment: true, items: { select: { productSlug: true } } } });
    if (!order) return res.status(404).json({ error: "Commande introuvable." });
    if (order.status !== "PENDING") return res.status(409).json({ error: "Cette commande ne peut plus être payée." });

    const deliveryPayment = order.paymentMode === "delivery";
    const onlyPhysicalProducts = order.items.length > 0 && order.items.every((item) => !item.productSlug.startsWith("abonnement-"));
    if (deliveryPayment && (!onlyPhysicalProducts || method.kind !== "mobile_money")) {
      return res.status(400).json({ error: "Le paiement de confirmation à la livraison est disponible uniquement par Mobile Money pour les produits physiques." });
    }
    const amount = deliveryPayment ? 125 : order.total - (order.feeAmount || 0);
    if (deliveryPayment && order.total <= amount) return res.status(400).json({ error: "Le montant de la commande doit dépasser 125 FCFA." });
    if (!Number.isSafeInteger(amount) || amount <= 0) return res.status(400).json({ error: "Montant de commande invalide." });

    let existingPayment = order.payment;
    if (existingPayment?.status === "CONFIRMED") return res.status(409).json({ error: "Cette commande est déjà payée." });
    if (existingPayment?.status === "PENDING") {
      if (existingPayment.method === "card") {
        const previousTransaction = await Transaction.retrieve(existingPayment.fedapayTxId);
        const previousStatus = String(previousTransaction.status || "").toLowerCase();
        if (["approved", "transferred"].includes(previousStatus)) {
          return res.json({ status: "VERIFYING", transactionId: existingPayment.fedapayTxId });
        }
        if (["declined", "canceled"].includes(previousStatus)) {
          existingPayment = await prisma.payment.update({
            where: { fedapayTxId: existingPayment.fedapayTxId },
            data: { status: "FAILED", rawData: appendPaymentEvent(existingPayment.rawData, { source: "mtech_pay", providerStatus: previousStatus, recordedAt: new Date().toISOString() }) },
          });
        } else {
          const resumedToken = await previousTransaction.generateToken();
          return res.json({ status: "PENDING", transactionId: existingPayment.fedapayTxId, checkoutUrl: hostedCheckoutUrl(resumedToken), publicKey: process.env.FEDAPAY_PUBLIC_KEY || null, environment: String(process.env.FEDAPAY_ENV || "live").toLowerCase() });
        }
      } else {
        return res.json({ status: "PENDING", transactionId: existingPayment.fedapayTxId });
      }
    }

    const [firstname, ...lastnameParts] = String(order.guestName || "Client").trim().split(/\s+/);
    const orderContactDigits = String(order.guestWhatsapp || "").replace(/\D/g, "");
    const orderContactCountry = PAYMENT_COUNTRIES
      .filter((candidate) => orderContactDigits.startsWith(candidate.dialCode.replace(/\D/g, "")))
      .sort((left, right) => right.dialCode.length - left.dialCode.length)[0];
    const fallbackPhoneCountry = orderContactCountry || country;
    const fallbackDialCode = fallbackPhoneCountry.dialCode.replace(/\D/g, "");
    const checkoutPhone = phoneNumber || (orderContactDigits.startsWith(fallbackDialCode)
      ? orderContactDigits.slice(fallbackDialCode.length)
      : orderContactDigits);
    const checkoutPhoneCountry = phoneNumber ? countryCode : fallbackPhoneCountry.code;
    const customer = {
      firstname: firstname || "Client",
      lastname: lastnameParts.join(" ") || firstname || "Client",
      ...(checkoutPhone ? { phone_number: { number: checkoutPhone, country: checkoutPhoneCountry } } : {}),
      ...(order.guestEmail ? { email: order.guestEmail } : {}),
    };
    const frontendUrl = String(process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
    const callback = new URL(`${frontendUrl}/paiement`);
    callback.searchParams.set("orderRef", order.reference);
    const transaction = await Transaction.create({
      description: deliveryPayment ? `Confirmation livraison MTECHBENIN ${order.reference}` : `Commande MTECHBENIN ${order.reference}`,
      amount,
      currency: { iso: "XOF" },
      callback_url: callback.toString(),
      customer,
      custom_metadata: { orderRef: order.reference, source: "mtech_pay", method: method.id, phoneCountry: countryCode, purpose: deliveryPayment ? "delivery_confirmation" : "full" },
    });
    const transactionId = String(transaction.id || "");
    if (!transactionId) throw new Error("FedaPay n’a pas retourné d’identifiant de transaction");

    const paymentData = {
      fedapayTxId: transactionId,
      amount,
      method: method.id,
      purpose: deliveryPayment ? "delivery_confirmation" : "full",
      status: "PENDING",
      rawData: appendPaymentEvent(existingPayment?.rawData, { source: "mtech_pay", providerStatus: transaction.status || "pending", transactionId, method: method.id, recordedAt: new Date().toISOString() }),
      orderId: order.id,
    };
    let payment;
    try {
      payment = existingPayment
        ? await prisma.payment.update({ where: { id: existingPayment.id }, data: paymentData })
        : await prisma.payment.create({ data: paymentData });
    } catch (err) {
      if (err.code === "P2002") {
        const raced = await prisma.payment.findUnique({ where: { orderId: order.id } });
        if (raced) return res.json({ status: raced.status, transactionId: raced.fedapayTxId });
      }
      throw err;
    }
    if (!payment) throw new Error("Impossible d’enregistrer le paiement");

    const tokenObject = await transaction.generateToken();
    if (method.kind === "hosted_card") {
      return res.json({ status: "PENDING", transactionId, checkoutUrl: hostedCheckoutUrl(tokenObject), publicKey: process.env.FEDAPAY_PUBLIC_KEY || null, environment: String(process.env.FEDAPAY_ENV || "live").toLowerCase() });
    }
    await transaction.sendNowWithToken(method.id, tokenObject.token);
    return res.status(202).json({ status: "PENDING", transactionId });
  } catch (err) {
    logger.error("Initialisation MTECH PAY échouée", { err: err.message, orderRef, method: methodId });
    if (err.code === "P2002") return res.status(409).json({ error: "Un paiement est déjà en cours pour cette commande." });
    return res.status(502).json({ error: "Le paiement n’a pas pu être démarré. Réessayez." });
  }
}

async function getCheckoutPaymentStatus(req, res) {
  const orderRef = String(req.params.ref || "").trim();
  if (!orderRef || orderRef.length > 40) return res.status(400).json({ error: "Référence invalide." });
  try {
    const order = await prisma.order.findUnique({
      where: { reference: orderRef },
      select: { reference: true, status: true, total: true, feeAmount: true, payment: { select: { fedapayTxId: true, status: true, method: true, purpose: true, amount: true, paidAt: true, rawData: true } } },
    });
    if (!order) return res.status(404).json({ error: "Commande introuvable." });
    if (order.payment?.status === "CONFIRMED" && order.payment.purpose === "delivery_confirmation") {
      return res.json({ status: "DELIVERY_CONFIRMED", orderRef: order.reference, method: order.payment.method || null, paidAt: order.payment.paidAt || null, paymentAmount: order.payment.amount, orderTotal: order.total, remainingAmount: order.total - order.payment.amount });
    }
    if (order.payment?.status === "CONFIRMED" || ["CONFIRMED", "PREPARING", "SHIPPED", "DELIVERED"].includes(order.status)) {
      return res.json({ status: "CONFIRMED", orderRef: order.reference, method: order.payment?.method || null, paidAt: order.payment?.paidAt || null });
    }
    if (!order.payment) return res.json({ status: "NOT_STARTED", orderRef: order.reference });
    if (order.payment.status === "FAILED") return res.json({ status: "FAILED", orderRef: order.reference, method: order.payment.method });

    configureFedaPay();
    const transaction = await Transaction.retrieve(order.payment.fedapayTxId);
    const expectedAmount = order.payment.purpose === "delivery_confirmation" ? order.payment.amount : order.total - (order.feeAmount || 0);
    if (String(transaction.id) !== order.payment.fedapayTxId || Number(transaction.amount) !== expectedAmount || transaction.custom_metadata?.orderRef !== order.reference || (order.payment.purpose && transaction.custom_metadata?.purpose !== order.payment.purpose)) {
      logger.error("Vérification MTECH PAY incohérente", { orderRef, transactionId: order.payment.fedapayTxId });
      return res.status(502).json({ error: "La vérification du paiement est temporairement indisponible." });
    }
    const providerStatus = String(transaction.status || "").toLowerCase();
    if (["declined", "canceled"].includes(providerStatus)) {
      await prisma.payment.update({ where: { fedapayTxId: order.payment.fedapayTxId }, data: { status: "FAILED", rawData: appendPaymentEvent(order.payment.rawData, { source: "mtech_pay", providerStatus, recordedAt: new Date().toISOString() }) } });
      return res.json({ status: "FAILED", orderRef: order.reference, method: order.payment.method });
    }
    if (providerStatus === "refunded") {
      await prisma.payment.update({ where: { fedapayTxId: order.payment.fedapayTxId }, data: { status: "REFUNDED", rawData: appendPaymentEvent(order.payment.rawData, { source: "mtech_pay", providerStatus, recordedAt: new Date().toISOString() }) } });
      return res.json({ status: "REFUNDED", orderRef: order.reference, method: order.payment.method });
    }
    if (["approved", "transferred"].includes(providerStatus)) return res.json({ status: "VERIFYING", orderRef: order.reference, method: order.payment.method });
    return res.json({ status: "PENDING", orderRef: order.reference, method: order.payment.method });
  } catch (err) {
    logger.error("Vérification MTECH PAY échouée", { err: err.message, orderRef });
    return res.status(502).json({ error: "La vérification du paiement est temporairement indisponible." });
  }
}

// ── Vérification signature FedaPay (format : "t=<ts>,s=<hmac>") ──────────────
// Retourne true si valide, false si invalide, null si pas de secret configuré
function verifyFedaPaySignature(rawBody, header, secret) {
  if (!secret) return null; // pas de secret → skip vérification (avec warning)

  if (!header || typeof header !== "string") return false;

  // Parser le header "t=1234567890,s=abcdef..."
  const parts = header.split(",").reduce((acc, item) => {
    const [k, v] = item.split("=");
    if (k === "t") acc.timestamp = parseInt(v, 10);
    if (k === "s") acc.signature = v;
    return acc;
  }, { timestamp: -1, signature: null });

  if (parts.timestamp === -1 || !parts.signature) return false;

  // Tolérance : 10 minutes (600s) pour absorber les retards Render free tier
  const age = Math.floor(Date.now() / 1000) - parts.timestamp;
  if (age > 600) {
    logger.warn("Webhook FedaPay timestamp expiré", { age, timestamp: parts.timestamp });
    return false;
  }

  const payload = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody);
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${parts.timestamp}.${payload}`, "utf8")
    .digest("hex");

  try {
    return crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(parts.signature, "hex"));
  } catch {
    return false;
  }
}

// Alerte l'admin quand un paiement ne peut pas être rattaché sans deviner.
// WhatsApp d'abord, e-mail en repli : la session WhatsApp tombe, et une alerte
// perdue sur un paiement encaissé est exactement ce qu'il ne faut pas rater.
async function alerterAdmin(sujet, lignes) {
  const message = lignes.join("\n");
  let envoye = false;
  const vendorPhone = process.env.VENDOR_WHATSAPP_NUMBER;
  if (vendorPhone) {
    envoye = await whatsapp.sendMessage(vendorPhone, message).catch(() => false);
  }
  if (!envoye) {
    await emailSvc.sendAdminAlert({ sujet, message }).catch((err) =>
      logger.error("Alerte paiement non délivrée", { err: err.message }),
    );
  }
}

async function fedapayWebhook(req, res) {
  // ── Répondre 200 IMMÉDIATEMENT ────────────────────────────────────────────
  res.status(200).json({ received: true });

  try {
    const sig = req.headers["x-fedapay-signature"] || "";
    const endpointSecret = process.env.FEDAPAY_WEBHOOK_SECRET || "";

    // ── Parse du body ─────────────────────────────────────────────────────────
    let event;
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}));

    const rawStr = rawBody.toString("utf8");

    try {
      event = JSON.parse(rawStr);
    } catch (parseErr) {
      logger.warn("Body webhook FedaPay invalide — impossible de parser JSON", {
        bodyPreview: rawStr.substring(0, 200),
        err: parseErr.message,
      });
      return;
    }

    // ── Vérification signature ────────────────────────────────────────────────
    const sigResult = verifyFedaPaySignature(rawBody, sig, endpointSecret);

    if (sigResult === false) {
      // Secret configuré mais signature invalide → rejeter
      logger.warn("Signature FedaPay invalide — webhook rejeté", {
        sig: sig.substring(0, 50),
        hasSecret: !!endpointSecret,
      });
      return;
    }

    if (sigResult === null) {
      if (process.env.NODE_ENV === "production") {
        logger.error("FEDAPAY_WEBHOOK_SECRET absent en production — webhook rejeté par sécurité.");
        return;
      }
      // Pas de secret configuré (hors production) → accepter mais avertir
      logger.warn("  FEDAPAY_WEBHOOK_SECRET non configuré — webhook accepté sans vérification de signature. Configurer cette variable sur Render.");
    }

    logger.info("Webhook FedaPay reçu", {
      event: event.name,
      transactionId: event.object?.id || event.entity?.id || event.id,
      amount: event.object?.amount || event.entity?.amount || event.amount,
      sigVerified: sigResult === true,
    });

    if (event.name !== "transaction.approved") {
      logger.info("Événement ignoré (non approuvé)", { event: event.name });
      return;
    }

    // ── Extraction transaction ────────────────────────────────────────────────
    const transaction =
      event.entity || event.object || event.transaction || event.data || {};

    // On ne journalise QUE ce qui sert au diagnostic. L'objet complet contenait
    // le nom, le téléphone et l'e-mail du client, recopiés en clair dans les
    // journaux Render à chaque paiement — conservés et lisibles par quiconque a
    // accès au tableau de bord de l'hébergeur.
    logger.info("Transaction parsée", {
      id: transaction.id,
      statut: transaction.status,
      mode: transaction.mode,
      metadonnees: Object.keys(transaction.custom_metadata || {}),
    });

    const transactionId = String(
      transaction.id || transaction.reference || event.id || "unknown",
    );

    const amount =
      Number(transaction.amount) ||
      Number(transaction.amount_charged) ||
      Number(transaction.gross_amount) ||
      Number(event.amount) ||
      0;

    logger.info("Webhook FedaPay — montant et ID", { transactionId, amount });

    if (!amount || transactionId === "unknown") {
      logger.warn("Montant ou ID invalide dans le webhook — ignoré", {
        transactionId,
        amount,
        eventKeys: Object.keys(event),
        transactionKeys: Object.keys(transaction),
      });
      return;
    }

    // Références depuis custom_metadata (méthode fiable)
    const orderRef = transaction.custom_metadata?.orderRef || null;
    const subOrderId = transaction.custom_metadata?.subOrderId || null;

    // Anti-double traitement. MTECH PAY enregistre d'abord une ligne PENDING
    // afin de rattacher sûrement le webhook et d'éviter tout double envoi.
    const existing = await prisma.payment.findUnique({
      where: { fedapayTxId: transactionId },
    });
    if (existing?.status === "CONFIRMED") {
      logger.info(`Webhook déjà traité : ${transactionId}`);
      return;
    }
    if (existing && (existing.status !== "PENDING" || !existing.orderId || !orderRef)) {
      logger.warn("Webhook ignoré : paiement déjà terminal ou référence non concordante", { transactionId, orderRef });
      return;
    }
    logger.info("Recherche commande", { orderRef, subOrderId, amount });

    // ── Priorité absolue à la commande produit référencée (cas le plus courant :
    // le checkout panier envoie toujours custom_metadata.orderRef) — on ne
    // retombe sur les correspondances par montant que si la référence est
    // absente ou introuvable, pour ne jamais confondre deux commandes payées
    // à quelques minutes d'écart avec un montant proche.
    let order = null;
    if (orderRef) {
      order = await prisma.order.findFirst({
        where: { reference: orderRef, status: "PENDING" },
        include: { items: true, reservation: true },
      });
      if (order) logger.info(`Commande trouvée par référence : ${orderRef}`);
    }
    if (existing && (!order || existing.orderId !== order.id)) {
      logger.warn("Webhook ignoré : la commande ne correspond pas au paiement en attente", { transactionId, orderRef });
      return;
    }

    // ── Sinon, commande abonnement — UNIQUEMENT si elle est désignée ─────────
    //
    // Cette branche retenait auparavant la commande abonnement PENDING dont le
    // montant tombait dans une fenêtre de ±500 F, sans aucune référence. Deux
    // conséquences : deux clients ayant acheté la même formule au même prix
    // étaient départagés par l'ordre de la base, et surtout `POST
    // /api/subscriptions/order` étant public, n'importe qui pouvait déposer une
    // commande PENDING au bon montant pour capter le paiement d'un autre et
    // recevoir ses identifiants. On exige désormais que la transaction désigne
    // explicitement la commande.
    const subOrder =
      !order && subOrderId
        ? await prisma.subscriptionOrder.findFirst({
            where: { id: String(subOrderId), status: "PENDING" },
          })
        : null;

    if (!order && subOrderId && !subOrder) {
      // La transaction se désigne explicitement comme un abonnement (subOrderId
      // fourni) mais aucune commande PENDING ne correspond (annulée, déjà payée,
      // ID invalide...). On s'arrête ici : retomber plus bas sur le repli par
      // montant des commandes produit rattacherait ce paiement à la commande
      // (produit) de quelqu'un d'autre. Une transaction qui se dit abonnement ne
      // doit jamais être rattachée à autre chose.
      logger.warn("subOrderId fourni mais aucune commande abonnement PENDING correspondante", {
        subOrderId,
        transactionId,
      });
      return;
    }

    if (subOrder) {
      logger.info(`Paiement abonnement détecté : ${subOrder.id}`);
      const confirmedPayment = await prisma.payment.create({
        data: {
          fedapayTxId: transactionId,
          amount,
          method: transaction.mode || "MOBILE_MONEY",
          status: "CONFIRMED",
          paidAt: new Date(transaction.approved_at || new Date()),
          rawData: event,
          subOrderId: subOrder.id,
        },
      });
      await enregistrerRecompensesPaiement({
        paymentId: confirmedPayment.id,
        buyerWhatsapp: subOrder.clientWhatsapp,
        buyerName: subOrder.clientName,
        referralCode: subOrder.referralCode,
        saleAmount: subOrder.amount,
        orderRef: subOrder.id,
      });
      const { assignSubscriptionAfterPayment } = require("../subscriptions/subscriptions.controller");
      await assignSubscriptionAfterPayment(subOrder.id, confirmedPayment.paidAt);
      logger.info(` Abonnement ${subOrder.id} traité via webhook`);
      return;
    }

    // ── Réparation — UNIQUEMENT si la transaction la désigne ────────────────────
    //
    // Aucun repli par montant, jamais. La branche abonnements en avait un : elle
    // retenait la commande PENDING dont le montant tombait à ±500 F près, ce qui
    // permettait à quiconque de déposer une commande au bon montant pour capter le
    // paiement d'un autre. On ne rouvre pas ce trou pour les réparations.
    const repairRef = transaction.custom_metadata?.repairRef || null;
    const repair =
      !order && !subOrder && repairRef
        ? await prisma.repairOrder.findFirst({
            where: { reference: String(repairRef), status: "EN_ATTENTE" },
          })
        : null;

    if (!order && !subOrder && repairRef && !repair) {
      // Même règle que pour subOrderId juste au-dessus : la transaction se
      // désigne explicitement comme une réparation (repairRef fourni) mais
      // aucune réparation EN_ATTENTE ne correspond (annulée, avancée à la main,
      // référence invalide...). On s'arrête ici plutôt que de laisser tomber le
      // code plus bas dans le repli par montant des commandes produit, qui
      // confirmerait la commande d'un inconnu — stock décrémenté, abonnements
      // attribués — pour un paiement qui n'est pas le sien.
      logger.warn("repairRef fourni mais aucune réparation EN_ATTENTE correspondante", {
        repairRef, transactionId,
      });
      return;
    }

    if (repair) {
      await prisma.payment.create({
        data: {
          fedapayTxId: transactionId,
          amount,
          method: transaction.mode || "MOBILE_MONEY",
          status: "CONFIRMED",
          paidAt: new Date(transaction.approved_at || new Date()),
          rawData: event,
          repairOrderId: repair.id,
        },
      });
      const { confirmerReparationApresPaiement } = require("../repairs/repairs.controller");
      await confirmerReparationApresPaiement(repair.id);
      logger.info(` Réparation ${repair.reference} confirmée via webhook`);
      return;
    }

    // ── Commande produit non trouvée par référence — fallback par montant le
    // plus proche (commandes sans custom_metadata) ───────────────────────────
    // Ce repli ne sert qu'aux paiements sans métadonnées (anciens widgets). Il
    // refuse maintenant de départager des candidats à égalité de montant.
    if (!order) {
      const candidates = await prisma.order.findMany({
        where: { status: "PENDING", total: { gte: amount - 500, lte: amount + 500 } },
        include: { items: true },
      });
      const choix = choisirParMontant(candidates, amount, (o) => o.total);
      order = choix.candidat;

      if (order) {
        logger.info(`Commande trouvée par montant : ${order.reference}`);
      } else if (choix.raison === "ambigu") {
        logger.error("Paiement non rattaché — plusieurs commandes au même montant", {
          transactionId,
          amount,
          exAequo: choix.exAequo,
        });
        await alerterAdmin(`Paiement ${amount} F non rattaché — commandes indiscernables`, [
          ` *Paiement encaissé, commande non identifiée*`,
          ``,
          `Transaction : ${transactionId}`,
          `Montant : *${amount} FCFA*`,
          ``,
          `${choix.exAequo} commandes en attente ont exactement ce montant.`,
          `Impossible de savoir laquelle a été payée sans deviner.`,
          ``,
          ` Confirmez la bonne commande à la main dans le panel.`,
        ]);
        return;
      }
    }

    if (!order) {
      logger.warn("Aucune commande PENDING trouvée pour ce paiement", {
        transactionId,
        amount,
        orderRef,
      });
      await alerterAdmin(`Paiement ${amount} F sans commande correspondante`, [
        ` *Paiement encaissé, aucune commande en attente*`,
        ``,
        `Transaction : ${transactionId}`,
        `Montant : *${amount} FCFA*`,
        orderRef ? `Référence annoncée : ${orderRef}` : `Aucune référence transmise`,
        ``,
        ` À rapprocher manuellement dans le panel.`,
      ]);
      return;
    }

    const isDeliveryConfirmation = (existing?.purpose || transaction.custom_metadata?.purpose) === "delivery_confirmation";
    const deliveryOrder = order.paymentMode === "delivery";
    const orderHasOnlyPhysicalItems = order.items.length > 0 && order.items.every((item) => !item.productSlug?.startsWith("abonnement-"));
    if (
      (deliveryOrder && (!isDeliveryConfirmation || existing?.purpose !== "delivery_confirmation" || transaction.custom_metadata?.purpose !== "delivery_confirmation" || amount !== 125 || !orderHasOnlyPhysicalItems)) ||
      (isDeliveryConfirmation && !deliveryOrder)
    ) {
      logger.warn("Webhook acompte livraison incohérent — commande laissée en attente", { transactionId, orderRef, amount });
      return;
    }

    const paymentData = {
      amount,
      method: existing?.method || transaction.mode || "MOBILE_MONEY",
      purpose: existing?.purpose || transaction.custom_metadata?.purpose || "full",
      status: "CONFIRMED",
      paidAt: new Date(transaction.approved_at || new Date()),
      rawData: event,
      orderId: order.id,
    };
    let payment;
    if (existing) {
      const claim = await prisma.payment.updateMany({
        where: { fedapayTxId: transactionId, status: "PENDING", orderId: order.id },
        data: paymentData,
      });
      if (claim.count !== 1) {
        logger.info(`Webhook déjà revendiqué : ${transactionId}`);
        return;
      }
      payment = await prisma.payment.findUnique({ where: { fedapayTxId: transactionId } });
    } else {
      payment = await prisma.payment.create({ data: { fedapayTxId: transactionId, ...paymentData } });
    }

    const commandeUniquementAbonnements =
      order.items.length > 0 &&
      order.items.every((item) => item.productSlug?.startsWith("abonnement-"));

    await prisma.order.update({
      where: { id: order.id },
      data: { status: isDeliveryConfirmation ? "CONFIRMED" : "PREPARING", paymentId: payment.id },
    });

    if (order.reservationId && order.reservationPhase) {
      const reservation = await prisma.productReservation.findUnique({ where: { id: order.reservationId } });
      if (reservation) {
        if (order.reservationPhase === "DEPOSIT") {
          const held = await prisma.product.updateMany({
            where: { slug: reservation.productSlug, active: true, stock: { gte: reservation.quantity } },
            data: { stock: { decrement: reservation.quantity } },
          });
          await prisma.productReservation.update({
            where: { id: reservation.id },
            data: { stockHeld: held.count === 1, status: held.count === 1 ? "BALANCE_DUE" : "WAITING_STOCK" },
          });
        } else {
          if (reservation.stockHeld) {
            await prisma.product.updateMany({
              where: { slug: reservation.productSlug },
              data: { salesCount: { increment: reservation.quantity } },
            });
          }
          await prisma.productReservation.update({
            where: { id: reservation.id },
            data: { status: reservation.stockHeld ? "PAID_READY" : "PAID_WAITING_STOCK" },
          });
        }
      }
      if (order.reservationPhase === "DEPOSIT" && reservation) {
        const emailSent = await emailSvc.sendReservationConfirmToClient({ order, reservation });
        logger.info("Confirmation email de réservation traitée", {
          reservationId: reservation.id,
          emailSent,
        });
      }
      logger.info("Paiement de réservation confirmé", { reservationId: order.reservationId, phase: order.reservationPhase, orderRef: order.reference });
      return;
    }

    if (order.couponCode) {
      await prisma.coupon
        .update({
          where: { code: order.couponCode },
          data: { usedCount: { increment: 1 } },
        })
        .catch((err) => logger.warn("Mise à jour coupon échouée", { code: order.couponCode, err: err.message }));
    }

    for (const item of order.items) {
      if (item.productSlug?.startsWith("abonnement-")) continue;
      try {
        // updateMany + condition stock>=quantity : décrémente uniquement s'il
        // reste assez de stock, pour ne jamais passer en négatif si deux
        // commandes du dernier exemplaire sont confirmées presque en même temps.
        const result = await prisma.product.updateMany({
          where: { slug: item.productSlug, stock: { gte: item.quantity } },
          data: { salesCount: { increment: item.quantity }, stock: { decrement: item.quantity } },
        });
        if (result.count === 0) {
          logger.warn("Stock insuffisant au moment de la confirmation — décrément ignoré", {
            slug: item.productSlug,
            quantity: item.quantity,
            orderRef: order.reference,
          });
        }
      } catch (err) {
        logger.warn("Mise à jour stock échouée", { slug: item.productSlug, err: err.message });
      }
    }

    if (isDeliveryConfirmation) {
      const products = order.items.map((item) => `${item.productName}${item.quantity > 1 ? ` × ${item.quantity}` : ""}`).join(", ");
      const message = `Bonjour ${order.guestName}, nous avons reçu votre demande de confirmation pour ${products}. Votre acompte de 125 FCFA est confirmé et sera déduit du solde à payer à la livraison. Un livreur de notre équipe vous contactera pour la suite. Référence : ${order.reference}.`;
      const notifications = await Promise.allSettled([
        whatsapp.sendMessage(order.guestWhatsapp, message),
        whatsapp.sendNewOrderToAdmin({ ...order, items: order.items }),
        emailSvc.sendOrderNotifToAdmin({ order }),
      ]);
      notifications.forEach((result, index) => {
        if (result.status === "rejected") logger.warn(`Notification acompte livraison échouée (${index})`, { err: result.reason?.message });
      });
      logger.info(` Acompte de livraison confirmé pour la commande ${order.reference}`);
      return;
    }

    await upsertClientTracker(order);
    await enregistrerRecompensesPaiement({
      paymentId: payment.id,
      buyerWhatsapp: order.guestWhatsapp,
      buyerName: order.guestName,
      referralCode: order.referralCode,
      saleAmount: Math.max(0, order.subtotal - order.discount),
      orderRef: order.reference,
    });

    logger.info("Envoi notifications WhatsApp + Email", {
      clientWhatsapp: order.guestWhatsapp,
      vendorPhone: process.env.VENDOR_WHATSAPP_NUMBER,
      clientEmail: order.guestEmail,
    });

    const commandeUniquementProduits =
      order.items.length > 0 &&
      order.items.every((item) => !item.productSlug?.startsWith("abonnement-"));
    const notifLabels = ["WA client", "Email client", "WA admin", "Email admin"];
    const notifResults = await Promise.allSettled([
      commandeUniquementProduits ? whatsapp.sendOrderConfirmToClient(order) : null,
      emailSvc.sendOrderConfirmToClient({ order }),
      whatsapp.sendNewOrderToAdmin({ ...order, items: order.items }),
      emailSvc.sendOrderNotifToAdmin({ order }),
    ]);
    notifResults.forEach((r, i) => {
      if (i === 0 && !commandeUniquementProduits) {
        logger.info("Confirmation WhatsApp client ignorée — la commande contient un abonnement");
        return;
      }
      if (r.status === "rejected")
        logger.warn(`Notification échouée : ${notifLabels[i]}`, { err: r.reason?.message });
      else
        logger.info(`Notification envoyée : ${notifLabels[i]}`, { value: r.value });
    });

    for (const item of order.items) {
      const product = await prisma.product
        .findUnique({ where: { slug: item.productSlug } })
        .catch(() => null);
      if (product && product.stock <= 3) {
        await whatsapp.sendLowStockAlert({ productName: product.name, stock: product.stock });
      }
    }

    // ── Items abonnement : attribution credentials (avec gestion cadeau) ────────
    const subscriptionItems = order.items.filter((item) =>
      item.productSlug.startsWith("abonnement-"),
    );
    let informationsAbonnementEnvoyees = true;
    if (subscriptionItems.length > 0) {
      const { assignSubscriptionFromOrderItem } = require("../subscriptions/subscriptions.controller");
      for (const item of subscriptionItems) {
        const planId = item.productSlug.replace("abonnement-", "");
        const envoye = await assignSubscriptionFromOrderItem({
          planId,
          order,
          paidAt: payment.paidAt,
        }).catch((err) => {
          logger.warn("Erreur assignation abonnement item", {
            planId,
            err: err.message,
          });
          return false;
        });
        if (envoye !== true) informationsAbonnementEnvoyees = false;
      }
    }

    if (commandeUniquementAbonnements && subscriptionItems.length > 0) {
      const statut = informationsAbonnementEnvoyees ? "DELIVERED" : "PREPARING";
      const miseAJour = await prisma.order.updateMany({
        where: { id: order.id, status: "PREPARING" },
        data: { status: statut },
      });

      if (statut === "DELIVERED" && miseAJour.count === 1) {
        logger.info("Commande d'abonnement marquée livrée après envoi des informations", {
          orderRef: order.reference,
        });
      } else if (statut === "PREPARING") {
        logger.info("Commande d'abonnement maintenue en préparation — informations non envoyées", {
          orderRef: order.reference,
        });
      }
    }

    logger.info(` Commande ${order.reference} confirmée via webhook`);
  } catch (err) {
    logger.error("Erreur traitement webhook FedaPay", {
      err: err.message,
      stack: err.stack,
    });
  }
}

async function upsertClientTracker(order) {
  try {
    const existing = await prisma.clientTracker.findUnique({
      where: { whatsapp: order.guestWhatsapp },
    });
    const newPoints = (existing?.points || 0) + Math.floor(order.total / 100);
    const tier =
      newPoints >= 15001 ? "gold" : newPoints >= 5001 ? "silver" : "bronze";

    await prisma.clientTracker.upsert({
      where: { whatsapp: order.guestWhatsapp },
      create: {
        whatsapp: order.guestWhatsapp,
        name: order.guestName,
        city: order.city || "",
        totalOrders: 1,
        totalSpent: order.total,
        points: Math.floor(order.total / 100),
        tier,
      },
      update: {
        name: order.guestName,
        totalOrders: { increment: 1 },
        totalSpent: { increment: order.total },
        points: { increment: Math.floor(order.total / 100) },
        tier,
        lastOrderAt: new Date(),
      },
    });
  } catch (err) {
    logger.error("Erreur upsert ClientTracker", { err: err.message });
  }
}

module.exports = { fedapayWebhook, getPaymentMethods, createCheckoutPayment, getCheckoutPaymentStatus };
