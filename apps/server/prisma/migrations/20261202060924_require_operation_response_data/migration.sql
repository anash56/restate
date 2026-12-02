/*
  Warnings:

  - Made the column `response_data` on table `operations` required. This step will fail if there are existing NULL values in that column.

*/
-- AlterTable
ALTER TABLE "operations" ALTER COLUMN "response_data" SET NOT NULL;
