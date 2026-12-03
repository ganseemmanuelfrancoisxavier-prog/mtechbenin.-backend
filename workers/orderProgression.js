const prisma = require("../src/services/prisma");
const logger = require("../src/utils/logger");

const DELAI_PREPARATION_MS = 5 * 60 * 1000;
const DELAI_LIVRAISON_MS = 5 * 60 * 60 * 1000;
const INTERVALLE_VERIFICATION_MS = 15 * 1000;
let intervalle = null;

async function avancerCommandesEnLivraison(maintenant = new Date()) {
  const avant = new Date(maintenant.getTime() - DELAI_PREPARATION_MS);
  const resultat = await prisma.order.updateMany({
    where: {
      status: "PREPARING",
      updatedAt: { lte: avant },
      payment: { is: { status: "CONFIRMED" } },
      items: {
        some: {
          productSlug: { not: { startsWith: "abonnement-" } },
        },
      },
    },
    data: { status: "SHIPPED" },
  });

  if (resultat.count > 0) {
    logger.info("Commandes passées automatiquement en livraison", { count: resultat.count });
  }
  return resultat.count;
}

async function livrerCommandesApresDelai(maintenant = new Date()) {
  const avant = new Date(maintenant.getTime() - DELAI_LIVRAISON_MS);
  const resultat = await prisma.order.updateMany({
    where: {
      status: "SHIPPED",
      updatedAt: { lte: avant },
      payment: { is: { status: "CONFIRMED" } },
      items: {
        some: {
          productSlug: { not: { startsWith: "abonnement-" } },
        },
      },
    },
    data: { status: "DELIVERED" },
  });

  if (resultat.count > 0) {
    logger.info("Commandes passées automatiquement au statut livré", { count: resultat.count });
  }
  return resultat.count;
}

async function verifierProgressionCommandes(maintenant = new Date()) {
  const enLivraison = await avancerCommandesEnLivraison(maintenant);
  const livrees = await livrerCommandesApresDelai(maintenant);
  return { enLivraison, livrees };
}

function demarrerProgressionCommandes() {
  if (intervalle) return intervalle;

  const verifier = () => {
    verifierProgressionCommandes().catch((err) =>
      logger.error("Erreur progression automatique des commandes", { err: err.message }),
    );
  };

  verifier();
  intervalle = setInterval(verifier, INTERVALLE_VERIFICATION_MS);
  intervalle.unref?.();
  logger.info("Progression automatique active — préparation 5 min, livraison 5 h");
  return intervalle;
}

module.exports = {
  DELAI_PREPARATION_MS,
  DELAI_LIVRAISON_MS,
  avancerCommandesEnLivraison,
  livrerCommandesApresDelai,
  verifierProgressionCommandes,
  demarrerProgressionCommandes,
};
