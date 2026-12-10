ALTER TABLE "Category" ADD COLUMN "subcategories" JSONB;
ALTER TABLE "Product" ADD COLUMN "subcategory" TEXT;
