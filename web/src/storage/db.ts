import type { CustomPanelRecord, PriorDbRecord, RunRecord } from "../types";

const DB_NAME = "twain-pwa-db";
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("runs")) {
        const s = db.createObjectStore("runs", { keyPath: "id" });
        s.createIndex("createdAt", "createdAt");
      }
      if (!db.objectStoreNames.contains("priors")) {
        const s = db.createObjectStore("priors", { keyPath: "id" });
        s.createIndex("contentHash", "contentHash", { unique: false });
      }
      if (!db.objectStoreNames.contains("customPanels")) {
        db.createObjectStore("customPanels", { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
  });
  return dbPromise;
}

function txDone<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

export async function listRuns(): Promise<RunRecord[]> {
  const db = await openDb();
  const tx = db.transaction("runs", "readonly");
  const all = await txDone<RunRecord[]>(tx.objectStore("runs").getAll());
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export async function saveRun(run: RunRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("runs", "readwrite");
  await txDone(tx.objectStore("runs").put(run));
}

export async function deleteRunRecord(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("runs", "readwrite");
  await txDone(tx.objectStore("runs").delete(id));
}

export async function listPriors(): Promise<PriorDbRecord[]> {
  const db = await openDb();
  const tx = db.transaction("priors", "readonly");
  const all = await txDone<PriorDbRecord[]>(tx.objectStore("priors").getAll());
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export async function savePriorRecord(prior: PriorDbRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("priors", "readwrite");
  await txDone(tx.objectStore("priors").put(prior));
}

export async function deletePriorRecord(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("priors", "readwrite");
  await txDone(tx.objectStore("priors").delete(id));
}

export async function listCustomPanels(): Promise<CustomPanelRecord[]> {
  const db = await openDb();
  const tx = db.transaction("customPanels", "readonly");
  const all = await txDone<CustomPanelRecord[]>(tx.objectStore("customPanels").getAll());
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export async function saveCustomPanelRecord(panel: CustomPanelRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("customPanels", "readwrite");
  await txDone(tx.objectStore("customPanels").put(panel));
}

export async function deleteCustomPanelRecord(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("customPanels", "readwrite");
  await txDone(tx.objectStore("customPanels").delete(id));
}

export async function clearAllTwainDb(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(["runs", "priors", "customPanels"], "readwrite");
  await Promise.all([
    txDone(tx.objectStore("runs").clear()),
    txDone(tx.objectStore("priors").clear()),
    txDone(tx.objectStore("customPanels").clear()),
  ]);
}
