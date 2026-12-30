import { createApp } from "./app.mjs";
import { loadConfig } from "./config.mjs";

process.umask(0o077);

let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error(`시작하지 않습니다. ${error.message}`);
  process.exit(1);
}

const app = createApp(config);
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => app.close());
const port = await app.listen();
console.log(`${new Date().toISOString()} listening ${port} ${config.bots.map(({ name }) => name).join(",")}`);
