import { createDb } from "./client.js";
import { seedDemo } from "./demo-data.js";

const { db, close } = await createDb(process.env.DATABASE_URL ?? "postgres://cp:cp@localhost:5432/cp");
const { project, people } = await seedDemo(db);
console.log("시드 완료.");
console.log(`프로젝트: ${project.key} (${project.id})`);
people.forEach((u) => console.log(`${u.role}: ${u.name} ${u.id}`));
await close();
