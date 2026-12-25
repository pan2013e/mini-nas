import fs from "node:fs";
import { credential, persist } from "./state.mjs";
const file = "data/root.json";
if (!fs.existsSync(file)) {
  const password = fs.readFileSync("secrets/access.txt", "utf8").trim();
  persist(file, { ...(await credential(password)), initial: true });
}
