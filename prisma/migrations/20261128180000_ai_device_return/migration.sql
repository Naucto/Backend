-- Where the approval page sends the browser once the person answered.
ALTER TABLE "AiDeviceCode" ADD COLUMN "returnUrl" TEXT;
