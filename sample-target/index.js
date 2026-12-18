import { existsSync, readFileSync } from "node:fs";

if (!existsSync(".env")) {
  console.error("Missing .env. Copy .env.example to .env and set DEMO_NAME.");
  process.exit(2);
}
const env = Object.fromEntries(readFileSync(".env", "utf8").split(/\r?\n/).filter(Boolean).map((line) => line.split("=")));
console.log(`Hello, ${env.DEMO_NAME || "Ghost"}!`);
