-- CreateTable
CREATE TABLE "DeviceState" (
    "id" TEXT NOT NULL DEFAULT 'main',
    "lastSeen" TIMESTAMP(3),
    "rssi" INTEGER,
    "queued" INTEGER NOT NULL DEFAULT 0,
    "autoAbsentAt" TEXT,
    "lastAutoAbsentOn" TEXT,

    CONSTRAINT "DeviceState_pkey" PRIMARY KEY ("id")
);
