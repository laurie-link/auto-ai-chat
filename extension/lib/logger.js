const STORAGE_KEY = "debugLog";
const MAX_ENTRIES = 400;
let pendingWrite = Promise.resolve();

function enqueueLogWrite(write) {
  const next = pendingWrite.then(write);
  pendingWrite = next.catch(() => {});
  return next;
}

/**
 * @param {object} entry
 */
export async function appendLog(entry) {
  return enqueueLogWrite(async () => {
    const data = await chrome.storage.local.get([STORAGE_KEY]);
    const arr = Array.isArray(data[STORAGE_KEY]) ? data[STORAGE_KEY] : [];
    await chrome.storage.local.set({ [STORAGE_KEY]: [...arr, entry].slice(-MAX_ENTRIES) });
  });
}

export async function getLogs() {
  await pendingWrite;
  const data = await chrome.storage.local.get([STORAGE_KEY]);
  return Array.isArray(data[STORAGE_KEY]) ? data[STORAGE_KEY] : [];
}

export async function clearLogs() {
  return enqueueLogWrite(() => chrome.storage.local.set({ [STORAGE_KEY]: [] }));
}
