ALTER TABLE "Order" ADD COLUMN "reservationId" TEXT, ADD COLUMN "reservationPhase" TEXT;
CREATE INDEX "Order_reservationId_reservationPhase_idx" ON "Order"("reservationId", "reservationPhase");
CREATE TABLE "ProductReservation" (
  "id" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "clientWhatsapp" TEXT NOT NULL,
  "productSlug" TEXT NOT NULL,
  "productName" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL,
  "unitPrice" INTEGER NOT NULL,
  "totalPrice" INTEGER NOT NULL,
  "depositAmount" INTEGER NOT NULL,
  "variants" JSONB,
  "status" TEXT NOT NULL DEFAULT 'DEPOSIT_PENDING',
  "stockHeld" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ProductReservation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ProductReservation_reference_key" ON "ProductReservation"("reference");
CREATE INDEX "ProductReservation_clientWhatsapp_createdAt_idx" ON "ProductReservation"("clientWhatsapp", "createdAt");
CREATE INDEX "ProductReservation_productSlug_status_idx" ON "ProductReservation"("productSlug", "status");
ALTER TABLE "Order" ADD CONSTRAINT "Order_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "ProductReservation"("id") ON DELETE SET NULL ON UPDATE CASCADE;