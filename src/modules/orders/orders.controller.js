const prisma = require("../../services/prisma");
const logger = require("../../utils/logger");
const { upsertClient } = require("../clients/clients.controller");
const { incrementUsed } = require("../coupons/coupons.controller");
const { computeUnitPrice } = require("../products/pricing");
const { periodesAutorisees } = require("../subscriptions/duree");
const { generateOrderRef } = require("../../utils/generateRef");

// Le prix payé ne doit jamais dépendre de ce que le client envoie : on ne
// fait confiance qu'aux quantités/choix (produit, formule, coupon, ville) et
// on recalcule subtotal/discount/feeAmount/total côté serveur. Les frais
// de livraison ne sont pas demandés ni ajoutés au checkout.
async function buildValidatedItems(items) {
  const validated = [];
  for (const item of items || []) {
    const quantity = Number(item.quantity);
    if (!item.productSlug || !Number.isInteger(quantity) || quantity <= 0) {
      throw new OrderValidationError(`Article invalide : ${item.productSlug || "?"}`);
    }

    let unitPrice;
    if (item.productSlug.startsWith("abonnement-")) {
      const planId = item.productSlug.replace("abonnement-", "");
      const plan = await prisma.subscriptionPlan.findUnique({ where: { id: planId } });
      if (!plan) throw new OrderValidationError(`Formule introuvable : ${item.productSlug}`);

      // Le prix affiché = plan.price × multiplicateur de durée (1 à 12 mois),
      // choisi côté client mais jamais transmis tel quel : on le retrouve en
      // divisant le prix envoyé par le prix de base, et on vérifie que ça tombe
      // juste sur un multiplicateur entier plausible.
      //
      // Le plafond vient de la formule : une formule à vie n'en autorise qu'UN.
      // Le panier est construit côté navigateur, où le sélecteur de durée est
      // simplement masqué pour ces formules — un panier fabriqué à la main
      // ferait sinon payer deux fois le même accès définitif.
      const claimedUnitPrice = Number(item.unitPrice);
      const multiplier = Math.round(claimedUnitPrice / plan.price);
      if (
        !Number.isInteger(multiplier) ||
        multiplier < 1 ||
        multiplier > periodesAutorisees(plan) ||
        multiplier * plan.price !== claimedUnitPrice
      ) {
        throw new OrderValidationError(`Prix invalide pour ${item.productSlug}`);
      }
      unitPrice = claimedUnitPrice;
    } else {
      const product = await prisma.product.findUnique({
        where: { slug: item.productSlug },
        include: {
          variantTypes: {
            orderBy: { sortOrder: "asc" },
            include: { options: { orderBy: { sortOrder: "asc" } } },
          },
        },
      });
      if (!product || !product.active) {
        throw new OrderValidationError(`Produit introuvable : ${item.productSlug}`);
      }
      if (product.stock < quantity) {
        throw new OrderValidationError(`Stock insuffisant pour ${product.name}`);
      }

      // Le prix vient du serveur, jamais du navigateur : sans ce recalcul, un
      // client pourrait choisir « 256 Go » et payer le tarif du 64 Go.
      const calcul = computeUnitPrice({
        basePrice: product.price,
        variantTypes: product.variantTypes,
        selected: item.variants,
      });
      if (!calcul.ok) {
        throw new OrderValidationError(`${product.name} — ${calcul.erreur}`);
      }

      // Le prix annoncé par le navigateur ne sert qu'à détecter un désaccord
      // avec le serveur (ex : prix modifié côté admin pendant que la page
      // était restée ouverte) — jamais à fixer le montant facturé, qui reste
      // `calcul.unitPrice`. Une valeur absente ou non numérique est une
      // donnée manquante, pas une égalité fortuite qu'on laisserait passer.
      const prixAnnonce = Number(item.unitPrice);
      if (!Number.isFinite(prixAnnonce)) {
        // Journalisé : un panier sans prix annoncé exploitable (champ absent,
        // NaN) est soit un bug côté client, soit un désaccord entre les deux
        // copies du calcul de prix — un refus muet masquerait une chute de
        // ventes silencieuse.
        logger.warn("Commande refusée — prix annoncé manquant", {
          productSlug: product.slug,
          prixAnnonce: item.unitPrice,
          prixRecalcule: calcul.unitPrice,
        });
        throw new OrderValidationError(`Prix manquant pour ${product.name}`);
      }
      if (prixAnnonce !== calcul.unitPrice) {
        logger.warn("Commande refusée — prix annoncé divergent", {
          productSlug: product.slug,
          prixAnnonce,
          prixRecalcule: calcul.unitPrice,
        });
        throw new OrderValidationError(
          `Le prix de ${product.name} a changé, veuillez rafraîchir la page`
        );
      }

      unitPrice = calcul.unitPrice;
    }

    validated.push({
      productSlug: item.productSlug,
      productName: item.productName,
      quantity,
      unitPrice,
      totalPrice: unitPrice * quantity,
      variants: Array.isArray(item.variants) && item.variants.length ? item.variants : [],
    });
  }
  return validated;
}

class OrderValidationError extends Error {}

async function computeValidatedCoupon(couponCode, subtotal) {
  if (!couponCode) return { code: null, discount: 0 };
  const coupon = await prisma.coupon.findUnique({
    where: { code: String(couponCode).toUpperCase().trim() },
  });
  const now = new Date();
  const valid =
    coupon &&
    coupon.active &&
    (!coupon.expiresAt || new Date(coupon.expiresAt) >= now) &&
    (!coupon.maxUses || coupon.usedCount < coupon.maxUses) &&
    subtotal >= coupon.minOrder;
  if (!valid) return { code: null, discount: 0 };

  const discount =
    coupon.type === "PERCENTAGE"
      ? Math.round((subtotal * coupon.value) / 100)
      : Math.min(coupon.value, subtotal);
  return { code: coupon.code, discount };
}

async function computeFeeRate() {
  const setting = await prisma.setting.findUnique({ where: { key: "paymentFeePercent" } });
  const percent = parseFloat(setting?.value);
  return (Number.isFinite(percent) ? percent : 0) / 100;
}

async function findEligibleRenewal(reference) {
  const ref = String(reference || "").trim().toUpperCase();
  if (!ref) return { eligible: false, order: null };

  const order = await prisma.order.findUnique({
    where: { reference: ref },
    include: { payment: true, items: { select: { productSlug: true } } },
  });
  const paid = order && (
    order.payment?.status === "CONFIRMED" ||
    ["CONFIRMED", "PREPARING", "SHIPPED", "DELIVERED"].includes(order.status)
  );
  const subscriptionOnly = order?.items?.length > 0 &&
    order.items.every((item) => item.productSlug.startsWith("abonnement-"));
  if (!order || !paid || !subscriptionOnly) return { eligible: false, order };

  const subscriptions = await prisma.subscriptionOrder.findMany({
    where: { sourceOrderRef: ref, status: "CONFIRMED" },
    select: { expiresAt: true, plan: { select: { aVie: true } } },
  });
  const now = Date.now();
  const eligible = subscriptions.some((sub) => {
    if (sub.plan?.aVie) return true;
    if (!sub.expiresAt) return false;
    return now - new Date(sub.expiresAt).getTime() <= 10 * 86400000;
  });
  return { eligible, order, reference: ref };
}

async function createOrder(req, res) {
  try {
    const {
      guestName,
      guestWhatsapp,
      guestEmail,
      city,
      instructions,
      isGift,
      giftName,
      giftWhatsapp,
      couponCode,
      referralCode,
      renewalReference,
      paymentMode: requestedPaymentMode,
      items,
    } = req.body;

    // `reference` n'est plus lue depuis le corps de la requête : elle était
    // fabriquée par le navigateur (`Math.random()` sur 5 chiffres) et le
    // serveur l'enregistrait telle quelle. Elle est désormais tirée ici, d'une
    // source cryptographique — voir utils/generateRef.js.
    const renewal = renewalReference ? await findEligibleRenewal(renewalReference) : null;
    if (renewalReference && !renewal?.eligible) {
      return res.status(400).json({ error: "Cette commande n’est pas éligible au réabonnement." });
    }
    const customerName = renewal?.order?.guestName || guestName;
    const customerWhatsapp = renewal?.order?.guestWhatsapp || guestWhatsapp;
    if (!customerName || !customerWhatsapp || !items?.length) {
      return res.status(400).json({ error: "Données manquantes" });
    }
    if (!guestEmail || !String(guestEmail).includes("@")) {
      return res.status(400).json({ error: "Email valide requis" });
    }

    let validatedReferralCode = null;
    const requestedReferralCode = String(referralCode || "").trim().toUpperCase();
    if (requestedReferralCode) {
      const referrer = await prisma.clientTracker.findUnique({
        where: { referralCode: requestedReferralCode },
        select: { whatsapp: true },
      });
      if (!referrer) return res.status(400).json({ error: "Code de parrainage invalide." });
      const digits = (value) => String(value || "").replace(/\\D/g, "");
      if (digits(referrer.whatsapp).slice(-8) === digits(guestWhatsapp).slice(-8)) {
        return res.status(400).json({ error: "Vous ne pouvez pas utiliser votre propre code." });
      }
      validatedReferralCode = requestedReferralCode;
    }

    let validatedItems;
    try {
      validatedItems = await buildValidatedItems(items);
    } catch (err) {
      if (err instanceof OrderValidationError) {
        return res.status(400).json({ error: err.message });
      }
      throw err;
    }

    const paymentMode = requestedPaymentMode === "delivery" ? "delivery" : "full";
    const onlyPhysicalProducts = validatedItems.length > 0 && validatedItems.every((item) => !item.productSlug.startsWith("abonnement-"));
    if (paymentMode === "delivery" && !onlyPhysicalProducts) {
      return res.status(400).json({ error: "Le paiement à la livraison est réservé aux produits physiques." });
    }

    const subtotal = validatedItems.reduce((sum, i) => sum + i.totalPrice, 0);
    const { code: validatedCouponCode, discount: couponDiscount } = await computeValidatedCoupon(couponCode, subtotal);
    let renewalDiscount = 0;
    if (renewalReference) {
      if (validatedItems.some((item) => !item.productSlug.startsWith("abonnement-"))) {
        return res.status(400).json({ error: "Le réabonnement ne concerne que les abonnements." });
      }
      renewalDiscount = Math.round((subtotal * 10) / 100);
    }
    const discount = couponDiscount + renewalDiscount;
    const deliveryFee = 0;
    const afterCoupon = subtotal - discount;
    const baseTotal = afterCoupon + deliveryFee;
    const feeRate = await computeFeeRate();
    const feeAmount = Math.ceil(baseTotal * feeRate);
    const total = baseTotal + feeAmount;
    if (paymentMode === "delivery" && total <= 125) {
      return res.status(400).json({ error: "Le montant de la commande doit dépasser 125 FCFA pour le paiement à la livraison." });
    }

    const order = await prisma.order.create({
      data: {
        reference: generateOrderRef(),
        guestName: customerName,
        guestWhatsapp: customerWhatsapp,
        guestEmail: guestEmail || null,
        city: city || null,
        neighborhood: null,
        instructions: instructions || null,
        deliverySlot: null,
        deliveryLat: null,
        deliveryLng: null,
        isGift: isGift || false,
        giftName: giftName || null,
        giftWhatsapp: giftWhatsapp || null,
        subtotal,
        discount,
        deliveryFee,
        feeAmount,
        total,
        paymentMode,
        couponCode: validatedCouponCode,
        referralCode: validatedReferralCode,
        status: "PENDING",
        items: { create: validatedItems },
      },
      include: { items: true },
    });

    return res.status(201).json({ order });
  } catch (err) {
    logger.error("Erreur createOrder", { err: err.message });
    return res.status(500).json({ error: "Erreur serveur" });
  }
}

async function checkRenewalEligibility(req, res) {
  try {
    const result = await findEligibleRenewal(req.params.ref);
    return res.json({
      eligible: result.eligible,
      customerName: result.eligible ? result.order.guestName : null,
      customerWhatsapp: result.eligible ? result.order.guestWhatsapp : null,
      message: result.eligible
        ? "Votre ancien abonnement est éligible."
        : "Aucun abonnement éligible trouvé. Vous pouvez effectuer une nouvelle commande.",
    });
  } catch (err) {
    logger.error("Erreur vérification réabonnement", { err: err.message });
    return res.status(500).json({ error: "Vérification impossible pour le moment." });
  }
}

async function getOrderByRef(req, res) {
  try {
    const commande = await prisma.order.findUnique({
      where: { reference: req.params.ref },
      // La référence peut être partagée : les champs internes au calcul du
      // statut (slug des articles et date de paiement) ne sont jamais renvoyés.
      select: {
        reference: true,
        status: true,
        createdAt: true,
        total: true,
        city: true,
        neighborhood: true,
        guestName: true,
        paymentMode: true,
        payment: { select: { status: true, paidAt: true, purpose: true } },
        items: {
          select: {
            productSlug: true,
            productName: true,
            quantity: true,
            unitPrice: true,
          },
        },
      },
    });
    if (!commande) return res.status(404).json({ error: "Commande introuvable" });

    const statutsPayes = ["CONFIRMED", "PREPARING", "SHIPPED", "DELIVERED"];
    const estPayee =
      commande.payment?.status === "CONFIRMED" ||
      statutsPayes.includes(commande.status);
    const datePaiement = commande.payment?.paidAt || commande.createdAt;
    const acompteLivraisonConfirme = commande.payment?.purpose === "delivery_confirmation";
    const estAbonnementUniquement =
      commande.items.length > 0 &&
      commande.items.every((item) => item.productSlug?.startsWith("abonnement-"));
    const delaiLivraisonMs = estAbonnementUniquement
      ? 10 * 60 * 1000
      : 10 * 60 * 60 * 1000;
    const tempsEcouleMs = Date.now() - new Date(datePaiement).getTime();
    const statut =
      commande.status === "CANCELLED" ||
      commande.status === "DELIVERED" ||
      !estPayee ||
      !Number.isFinite(tempsEcouleMs)
        ? commande.status
        : acompteLivraisonConfirme
        ? commande.status
        : tempsEcouleMs >= delaiLivraisonMs
          ? "DELIVERED"
          : tempsEcouleMs >= 5 * 60 * 1000
            ? "SHIPPED"
            : commande.status;

    // Préserve la réponse publique actuelle : aucune date ou information de
    // paiement, téléphone, e-mail, note ou coordonnée n'est exposé.
    const order = {
      reference: commande.reference,
      status: statut,
      createdAt: commande.createdAt,
      total: commande.total,
      city: commande.city,
      neighborhood: commande.neighborhood,
      guestName: commande.guestName,
      paymentMode: commande.paymentMode || "full",
      items: commande.items.map(({ productName, quantity, unitPrice }) => ({
        productName,
        quantity,
        unitPrice,
      })),
    };
    return res.json({ order });
  } catch (err) {
    logger.error("Erreur getOrderByRef", { err: err.message });
    return res.status(500).json({ error: "Erreur serveur" });
  }
}

async function getAllOrders(req, res) {
  try {
    const { status, search } = req.query;
    const page = Math.max(1, Number(req.query.page) || 1);
    // Plafond de sécurité : il borne ce qu'un appelant peut demander, quelle que
    // soit la valeur envoyée. Le panel admin charge la liste en une fois — il
    // doit donc rester au-dessus du nombre réel de commandes, sinon les plus
    // anciennes disparaissent de l'écran sans aucune erreur.
    const limit = Math.min(250, Math.max(1, Number(req.query.limit) || 20));

    // Les commandes provisoires et annulées restent nécessaires au flux de
    // paiement ou à l'historique interne, mais ne sont plus listées dans le
    // panneau des commandes traitées.
    const where = { status: { notIn: ["PENDING", "CANCELLED"] } };
    if (status && !["PENDING", "CANCELLED"].includes(status.toUpperCase())) {
      where.status = status.toUpperCase();
    }
    if (search)
      where.OR = [
        { reference: { contains: search, mode: "insensitive" } },
        { guestName: { contains: search, mode: "insensitive" } },
        { guestWhatsapp: { contains: search } },
      ];

    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include: {
          items: true,
          payment: { select: { fedapayTxId: true, amount: true, method: true, status: true, paidAt: true } },
        },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.order.count({ where }),
    ]);

    return res.json({ orders, total, page, limit });
  } catch (err) {
    logger.error("Erreur getAllOrders", { err: err.message });
    return res.status(500).json({ error: "Erreur serveur" });
  }
}

const VALID_STATUSES = ["CONFIRMED", "PREPARING", "SHIPPED", "DELIVERED"];

async function updateStatus(req, res) {
  try {
    const { status } = req.body;
    if (!status) return res.status(400).json({ error: "Statut requis" });
    const normalized = status.toUpperCase();
    if (!VALID_STATUSES.includes(normalized)) {
      return res.status(400).json({ error: `Statut invalide. Valeurs acceptées : ${VALID_STATUSES.join(", ")}` });
    }

    const order = await prisma.order.update({
      where: { reference: req.params.ref },
      data: { status: normalized },
      include: { items: true },
    });

    // Si livrée → upsert client CRM
    if (normalized === "DELIVERED") {
      await upsertClient(
        order.guestWhatsapp,
        order.guestName,
        order.city,
        order.total,
      );
    }

    return res.json({ order });
  } catch (err) {
    logger.error("Erreur updateStatus", { err: err.message });
    return res.status(500).json({ error: "Erreur serveur" });
  }
}

async function deleteOrder(req, res) {
  const reference = String(req.params.ref || "").trim().toUpperCase();
  if (!reference) return res.status(400).json({ error: "Référence de commande requise" });

  try {
    const order = await prisma.order.findUnique({
      where: { reference },
      select: { id: true },
    });
    if (!order) return res.status(404).json({ error: "Commande introuvable" });

    // Les commandes de test peuvent aussi avoir un paiement et des articles liés.
    // Supprimer l'ensemble dans une transaction évite une commande orpheline.
    await prisma.$transaction(async (tx) => {
      await tx.payment.deleteMany({ where: { orderId: order.id } });
      await tx.orderItem.deleteMany({ where: { orderId: order.id } });
      await tx.order.delete({ where: { id: order.id } });
    });

    return res.json({ success: true, reference });
  } catch (err) {
    logger.error("Erreur deleteOrder", { err: err.message, reference });
    return res.status(500).json({ error: "Suppression impossible" });
  }
}

module.exports = { createOrder, checkRenewalEligibility, getOrderByRef, getAllOrders, updateStatus, deleteOrder };
