import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SavedDashboard } from "../dashboard/api.ts";
import { dashboardTitle } from "../dashboard/check.ts";
import { findViewer } from "../hr/viewers.ts";

type Row = { id: string; ui: string; owner_id: string; shared: 0 | 1; updated_at: string };

function asDashboard(row: Row): SavedDashboard {
  const owner = findViewer(row.owner_id)!;
  return {
    id: row.id, ui: row.ui, title: dashboardTitle(row.ui),
    owner: { id: owner.id, name: owner.name },
    shared: row.shared === 1, updatedAt: row.updated_at,
  };
}

export function openDashboardStore(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS dashboard (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      ui TEXT NOT NULL,
      shared INTEGER NOT NULL DEFAULT 0 CHECK (shared IN (0, 1)),
      updated_at TEXT NOT NULL
    ) STRICT;
  `);
  const list = db.prepare("SELECT * FROM dashboard WHERE owner_id = ? OR shared = 1 ORDER BY updated_at DESC, id");
  const create = db.prepare("INSERT INTO dashboard (id, owner_id, ui, updated_at) VALUES (?, ?, ?, ?) RETURNING *");
  const update = db.prepare("UPDATE dashboard SET ui = ?, updated_at = ? WHERE id = ? AND owner_id = ? RETURNING *");
  const share = db.prepare("UPDATE dashboard SET shared = ?, updated_at = ? WHERE id = ? AND owner_id = ? RETURNING *");

  return {
    list(ownerId: string) {
      return (list.all(ownerId) as Row[]).map(asDashboard);
    },
    save(ownerId: string, ui: string, id?: string) {
      const now = new Date().toISOString();
      const row = (id === undefined ? create.get(randomUUID(), ownerId, ui, now)
        : update.get(ui, now, id, ownerId)) as Row | undefined;
      return row && asDashboard(row);
    },
    share(ownerId: string, id: string, shared: boolean) {
      const row = share.get(Number(shared), new Date().toISOString(), id, ownerId) as Row | undefined;
      return row && asDashboard(row);
    },
    close: () => db.close(),
  };
}

const processStore = globalThis as typeof globalThis & { pebbleDashboardStore?: ReturnType<typeof openDashboardStore> };
export function dashboardStore() {
  return processStore.pebbleDashboardStore ??= openDashboardStore(resolve(".data", "dashboards.sqlite"));
}
