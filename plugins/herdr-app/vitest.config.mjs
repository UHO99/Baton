import { fileURLToPath } from "node:url";
export default { resolve: { alias: { herdr: fileURLToPath(new URL("./test/herdr-fake.mjs", import.meta.url)) } } };
