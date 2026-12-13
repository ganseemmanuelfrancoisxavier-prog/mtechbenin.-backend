// Test du webhook FedaPay — ferme le trou Critique C1 de la relecture finale
// (2026-09-07) : un `repairRef` fourni mais qui ne correspond à AUCUNE
// réparation `EN_ATTENTE` retombait sur le repli par montant des commandes
// PRODUIT, et pouvait donc confirmer la commande d'un inconnu — stock
// décrémenté, abonnements attribués — pour un paiement qui n'était pas le
// sien.
//
// Même motif que `src/modules/repairs/resolution.test.js` et
// `workers/otpRouting.resolve.test.js` : `fedapayWebhook` lit la base, on la
// teste avec un `prisma` (et les services `whatsapp`/`email` qu'il notifie)
// bouchonnés, injectés dans le cache de modules AVANT de charger
// `./payments.controller`. Un vrai accès base ou réseau rendrait ce test
// inexécutable en intégration continue — or c'est précisément celui qui garde
// la porte fermée sur l'incident décrit ci-dessus.
const test = require("node:test");
const assert = require("node:assert");

const prismaPath = require.resolve("../../services/prisma");
const whatsappPath = require.resolve("../../services/whatsapp");
const emailPath = require.resolve("../../services/email");

// Compteurs d'appels : c'est sur EUX que porte l'assertion. Peu importe
// comment le contrôleur y arrive, s'il touche à l'une de ces méthodes, c'est
// qu'il a quitté la branche réparation pour retomber sur le chemin produit.
const appels = {
  orderFindMany: 0,
  paymentCreate: 0,
  orderUpdate: 0,
};
let commandeCheckout = null;
let transactionCreee = null;

// Commande produit PENDING innocente, dont le total tombe pile dans la
// fenêtre ±500 F du paiement de réparation. C'est elle que l'ancien code
// confirmait à la place du client qui avait réellement payé.
const COMMANDE_INNOCENTE = {
  id: "order-innocent",
  reference: "ORD-INNOCENT",
  status: "PENDING",
  total: 45000,
  couponCode: null,
  items: [],
  guestWhatsapp: "+22990000000",
  guestName: "Client Innocent",
  guestEmail: "innocent@example.com",
  city: "Cotonou",
};

require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: {
    payment: {
      // Anti-double-traitement : jamais déjà vu.
      findUnique: async () => null,
      create: async ({ data }) => {
        appels.paymentCreate += 1;
        return { id: "payment-fake", ...data };
      },
      update: async ({ data }) => ({ id: "payment-fake", ...data }),
    },
    order: {
      // `orderRef` n'est jamais fourni dans ce test (repairRef seul est
      // envoyé) : cette méthode ne doit être appelée par AUCUN chemin qui
      // designe explicitement une réparation.
      findFirst: async () => null,
      findUnique: async () => commandeCheckout,
      findMany: async () => {
        appels.orderFindMany += 1;
        // Le repli par montant : s'il est atteint, il retrouve la commande
        // innocente, à égalité de montant avec le paiement de réparation.
        return [COMMANDE_INNOCENTE];
      },
      update: async ({ data }) => {
        appels.orderUpdate += 1;
        return { ...COMMANDE_INNOCENTE, ...data };
      },
    },
    subscriptionOrder: {
      findFirst: async () => null,
    },
    repairOrder: {
      // AUCUNE réparation EN_ATTENTE ne correspond à la référence envoyée —
      // c'est exactement le cas du constat C1.
      findFirst: async () => null,
    },
    coupon: { update: async () => ({}) },
    product: { updateMany: async () => ({ count: 0 }), findUnique: async () => null },
    clientTracker: { findUnique: async () => null, upsert: async () => ({}) },
  },
};

// `whatsapp`/`email` : n'importe quelle méthode appelée résout sans rien
// faire. Ce test ne porte pas sur les notifications, seulement sur la
// commande touchée — mais si le code (pré-correctif) va jusqu'à notifier,
// il ne faut ni réseau ni exception pour autant.
function stubService(path) {
  require.cache[path] = {
    id: path,
    filename: path,
    loaded: true,
    exports: new Proxy({}, { get: () => async () => undefined }),
  };
}
stubService(whatsappPath);
stubService(emailPath);

const fedapayPath = require.resolve("fedapay");
require.cache[fedapayPath] = {
  id: fedapayPath,
  filename: fedapayPath,
  loaded: true,
  exports: {
    FedaPay: { setApiKey() {}, setEnvironment() {} },
    Transaction: {
      create: async (data) => {
        transactionCreee = {
          ...data,
          id: "tx-mtech-test",
          status: "pending",
          generateToken: async () => ({ token: "test-token", url: "https://checkout.fedapay.com/test" }),
          sendNowWithToken: async () => {},
        };
        return transactionCreee;
      },
      retrieve: async () => transactionCreee,
    },
  },
};

const { fedapayWebhook, getPaymentMethods, createCheckoutPayment } = require("./payments.controller");

function fakeRes() {
  return {
    status() { return this; },
    json() { return this; },
  };
}

test("MTECH PAY expose les pays et opérateurs mobile money publiés par FedaPay", () => {
  const saved = process.env.FEDAPAY_ENABLED_METHODS;
  delete process.env.FEDAPAY_ENABLED_METHODS;
  const res = {
    body: null,
    json(body) { this.body = body; return this; },
  };
  getPaymentMethods({}, res);
  assert.deepStrictEqual(res.body.countries.map((country) => country.code), ["BJ", "TG", "CI", "NE", "SN"]);
  assert.deepStrictEqual(res.body.methods.map((method) => method.id), ["mtn_open", "moov", "sbin", "moov_tg", "togocel", "mtn_ci", "airtel_ne", "free_sn", "card"]);
  if (saved === undefined) delete process.env.FEDAPAY_ENABLED_METHODS;
  else process.env.FEDAPAY_ENABLED_METHODS = saved;
});

test("MTECH PAY masque les pays sans opérateur activé sur la liste d'autorisation", () => {
  const saved = process.env.FEDAPAY_ENABLED_METHODS;
  process.env.FEDAPAY_ENABLED_METHODS = "moov_tg";
  const res = { body: null, json(body) { this.body = body; return this; } };
  getPaymentMethods({}, res);
  assert.deepStrictEqual(res.body.countries.map((country) => country.code), ["TG"]);
  assert.deepStrictEqual(res.body.methods.map((method) => method.id), ["moov_tg"]);
  if (saved === undefined) delete process.env.FEDAPAY_ENABLED_METHODS;
  else process.env.FEDAPAY_ENABLED_METHODS = saved;
});

test("MTECH PAY démarre le paiement au montant calculé depuis la commande serveur", async () => {
  const saved = {
    secret: process.env.FEDAPAY_SECRET_KEY,
    environment: process.env.FEDAPAY_ENV,
    enabled: process.env.FEDAPAY_ENABLED_METHODS,
    frontend: process.env.FRONTEND_URL,
  };
  process.env.FEDAPAY_SECRET_KEY = "sk_sandbox_test";
  process.env.FEDAPAY_ENV = "sandbox";
  process.env.FEDAPAY_ENABLED_METHODS = "mtn_open";
  process.env.FRONTEND_URL = "https://mtechbenin.example";
  commandeCheckout = {
    id: "order-checkout-test",
    reference: "MTECH-2026-TESTREF1",
    status: "PENDING",
    total: 2700,
    feeAmount: 200,
    guestName: "Client Test",
    guestWhatsapp: "+22997000000",
    guestEmail: "client@example.com",
    payment: null,
  };
  transactionCreee = null;
  const res = {
    code: 200,
    body: null,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await createCheckoutPayment({ body: { orderRef: commandeCheckout.reference, method: "mtn_open", country: "BJ", phone: "61234567", amount: 1 } }, res);
  assert.strictEqual(res.code, 202);
  assert.strictEqual(transactionCreee.amount, 2500);
  assert.strictEqual(transactionCreee.customer.phone_number.number, "61234567");
  assert.strictEqual(transactionCreee.customer.phone_number.country, "BJ");
  assert.strictEqual(transactionCreee.custom_metadata.orderRef, commandeCheckout.reference);
  assert.strictEqual(new URL(transactionCreee.callback_url).pathname, "/paiement");
  for (const [key, value] of Object.entries(saved)) {
    const envKey = { secret: "FEDAPAY_SECRET_KEY", environment: "FEDAPAY_ENV", enabled: "FEDAPAY_ENABLED_METHODS", frontend: "FRONTEND_URL" }[key];
    if (value === undefined) delete process.env[envKey];
    else process.env[envKey] = value;
  }
  commandeCheckout = null;
  transactionCreee = null;
});

test("webhook FedaPay : un repairRef introuvable ne confirme aucune commande produit", async () => {
  appels.orderFindMany = 0;
  appels.paymentCreate = 0;
  appels.orderUpdate = 0;
  const event = {
    name: "transaction.approved",
    entity: {
      id: "tx-fake-1",
      status: "approved",
      amount: 45000,
      mode: "mobile_money",
      approved_at: new Date().toISOString(),
      custom_metadata: { repairRef: "REP-INTROUVABLE" },
    },
  };

  const req = {
    headers: {},
    body: Buffer.from(JSON.stringify(event)),
  };

  await fedapayWebhook(req, fakeRes());

  assert.strictEqual(
    appels.orderFindMany, 0,
    "un repairRef qui ne correspond à aucune réparation EN_ATTENTE ne doit JAMAIS déclencher le repli par montant des commandes produit",
  );
  assert.strictEqual(
    appels.paymentCreate, 0,
    "aucun paiement ne doit être créé et rattaché à une commande que la transaction ne désignait pas",
  );
  assert.strictEqual(
    appels.orderUpdate, 0,
    "la commande innocente ne doit jamais passer CONFIRMED pour un paiement de réparation orphelin",
  );
});
