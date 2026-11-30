import "dotenv/config";
import { createApp } from "./app";
import { startAutoAbsentJob } from "./lib/auto-absent-job";
import { restoreWhatsApp } from "./lib/whatsapp";

const app = createApp();
const port = Number(process.env.PORT ?? 4000);
app.listen(port, () => console.log(`SKM School backend listening on :${port}`));
startAutoAbsentJob();
restoreWhatsApp(); // reconnect the linked WhatsApp number, if any
