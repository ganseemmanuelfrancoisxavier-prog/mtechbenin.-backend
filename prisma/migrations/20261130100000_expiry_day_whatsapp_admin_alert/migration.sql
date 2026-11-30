ALTER TABLE "SubscriptionOrder"
ADD COLUMN "reminderAdminWhatsappSentAt" TIMESTAMP(3);

-- Les anciens rappels envoyés avant le jour d’expiration ne doivent pas
-- empêcher l'envoi du nouveau rappel le jour même.
UPDATE "SubscriptionOrder"
SET "reminderSentAt" = NULL,
    "reminderWhatsappSentAt" = NULL
WHERE status = 'CONFIRMED'
  AND "expiresAt" > CURRENT_TIMESTAMP;
