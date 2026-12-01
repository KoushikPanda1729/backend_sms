import "dotenv/config";
import { createApp } from "./app";
import { startAutoAbsentJob } from "./lib/auto-absent-job";
import { startUsageFlush } from "./lib/usage";
import { restoreWhatsApp } from "./lib/whatsapp";
import { assertConfig } from "./lib/auth-core";
import { ensureRegistry } from "./lib/registry";
import { ensureSuperAdmin } from "./routes/super";

async function main() {
  assertConfig(); // in production: refuse to start with a weak secret, no CORS_ORIGINS or a weak platform-admin password
  await ensureRegistry(); // the shared registry tables (schools, usernames, sessions…); safe on every start
  await ensureSuperAdmin();
  const app = createApp();
  const port = Number(process.env.PORT ?? 4000);
  app.listen(port, () => console.log(`SKM School backend listening on :${port}`));
  startAutoAbsentJob();
  startUsageFlush();
  void restoreWhatsApp().catch((e) => console.error("WhatsApp restore failed", e)); // reconnect each school's linked number
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
