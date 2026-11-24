import { dbPath, migrate, openDb } from "@/lib/db";
for (const kind of ["personal", "demo"] as const) {
  const db = openDb(dbPath(kind));
  const ran = migrate(db);
  console.log(`${kind}: ${dbPath(kind)} — ${ran.length ? `applied ${ran.join(", ")}` : "up to date"}`);
}
