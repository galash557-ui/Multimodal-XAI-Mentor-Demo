const PROTOCOL = "multimodal-xai-storage-v1";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const CODE = /^[a-f0-9]{64}$/;
const INTERACTION_DELAY = 8000;
const RETRY_LIMIT = 60000;
const LOGS = ["pages", "practice_trials", "trials", "questionnaires", "interactions"];

export const validRunCode = value => CODE.test(value);

export async function loadStorageConfiguration() {
  const response = await fetch("./storage-config.json", { cache: "no-store" });
  if (response.status === 404) return { mode: "local" };
  if (!response.ok) throw new Error("Storage configuration is unavailable");
  const config = await response.json();
  if (config.mode === "local") return { mode: "local" };
  const endpoint = new URL(config.endpoint, location.href);
  const mock = config.mode === "mock" && location.hostname === "127.0.0.1" &&
    endpoint.origin === location.origin && endpoint.pathname === "/_test/storage";
  const drive = config.mode === "drive" && endpoint.origin === "https://script.google.com" &&
    /^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(endpoint.pathname);
  if (!(mock || drive) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !UUID.test(config.runId) || config.runType !== "synthetic") {
    throw new Error("The storage configuration is invalid");
  }
  return { mode: config.mode, endpoint: endpoint.href, runId: config.runId, runType: config.runType };
}

class StorageReplyError extends Error {
  constructor(code, retryable = false) {
    super(code);
    this.retryable = retryable;
  }
}

export async function storageRequest(config, code, participantId, op, batch, transport = fetch) {
  const response = await transport(config.endpoint, {
    method: "POST",
    mode: "cors",
    credentials: "omit",
    redirect: "follow",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
    body: JSON.stringify({ protocol: PROTOCOL, op, runId: config.runId, participantId, code,
      ...(batch && { batch }) }),
    signal: AbortSignal.timeout(35000)
  });
  if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") ||
      (config.mode === "drive" && (response.type !== "cors" ||
        new URL(response.url).origin !== "https://script.googleusercontent.com"))) {
    throw new Error("The storage response could not be read");
  }
  const reply = await response.json();
  if (reply.protocol !== PROTOCOL || typeof reply.ok !== "boolean") throw new Error("Invalid storage response");
  if (!reply.ok) throw new StorageReplyError(reply.code, reply.retryable === true);
  if (reply.runId !== config.runId || reply.storage !== config.mode) throw new Error("Mismatched storage response");
  return reply;
}

function matchesSnapshot(snapshot, config, participantId, scheduleVersion) {
  return snapshot?.run_id === config.runId && snapshot.run_type === config.runType &&
    snapshot.participant_id === participantId && snapshot.schedule_version === scheduleVersion &&
    typeof snapshot.progress?.completed === "boolean" &&
    LOGS.every(key => Array.isArray(snapshot.logs?.[key]));
}

async function codeHash(code) {
  const bytes = new TextEncoder().encode(code);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

function recovered(reply, now, verifier) {
  return {
    ...reply.snapshot,
    saved_at: now,
    remote: { revision: 0, acknowledged: 0, seq: reply.seq, lastId: reply.batchId, pending: null, verifier }
  };
}

export function createStorageSession({
  config, code, participantId, scheduleVersion, storageKey, local = localStorage,
  locks = navigator.locks, request = storageRequest, makeId = () => crypto.randomUUID(),
  report = () => {}, setTimer = setTimeout, cancelTimer = clearTimeout
}) {
  const sync = config.mode !== "local";
  const key = sync ? storageKey + ":" + config.runType + ":" + config.runId + ":" + config.endpoint : storageKey;
  const load = () => JSON.parse(local.getItem(key));
  const persist = record => local.setItem(key, JSON.stringify(record));
  let timer, active = false, retry = 1000, blocked = false, closed = false, unlock, verifier;

  const call = (op, batch) => request(config, code, participantId, op, batch);

  async function connect() {
    if (!sync) return load();
    if (!locks) throw new Error("Remote mode needs Web Locks in this browser");
    verifier = await codeHash(code);
    const acquired = await new Promise((resolve, reject) => {
      locks.request(key, { ifAvailable: true }, async lock => {
        if (!lock) {
          resolve(false);
          return;
        }
        const release = new Promise(done => { unlock = done; });
        resolve(true);
        await release;
      }).catch(reject);
    });
    if (!acquired) throw new Error("The run is open in another tab");
    const existing = load();
    let remote;
    try {
      remote = await call("open");
    } catch (error) {
      if (existing?.remote?.verifier !== verifier ||
          (error instanceof StorageReplyError && !error.retryable)) throw error;
      return existing;
    }
    if (!Number.isInteger(remote.seq) || remote.seq < 0 ||
        (remote.seq === 0 ? remote.snapshot !== null || remote.batchId !== null :
          !UUID.test(remote.batchId) || !matchesSnapshot(remote.snapshot, config, participantId, scheduleVersion))) {
      throw new Error("Invalid server checkpoint");
    }
    if (!existing) {
      if (remote.seq === 0) return null;
      const record = recovered(remote, Date.now(), verifier);
      persist(record);
      return record;
    }
    const meta = existing.remote;
    const sameCheckpoint = remote.seq === meta.seq && remote.batchId === meta.lastId;
    const pendingCommitted = meta.pending && remote.seq === meta.pending.seq && remote.batchId === meta.pending.id &&
      JSON.stringify(remote.snapshot) === JSON.stringify(meta.pending.snapshot);
    if (sameCheckpoint || pendingCommitted) {
      const record = { ...existing, remote: { ...meta, verifier } };
      if (meta.verifier !== verifier) persist(record);
      return record;
    }
    if (remote.seq > meta.seq && meta.revision === meta.acknowledged && !meta.pending) {
      const record = recovered(remote, Date.now(), verifier);
      persist(record);
      return record;
    }
    throw new Error("The local and server checkpoints diverged");
  }

  function kick(delay = 0) {
    if (!sync || active || blocked || closed) return;
    cancelTimer(timer);
    timer = setTimer(() => { void sendNext(); }, delay);
  }

  function save(snapshot, checkpoint) {
    if (closed) throw new Error("This run is closed in this tab");
    const record = { ...snapshot, saved_at: Date.now() };
    if (sync) {
      const previous = load()?.remote ?? { revision: 0, acknowledged: 0, seq: 0, lastId: null, pending: null, verifier };
      record.remote = { ...previous, revision: previous.revision + 1 };
    }
    persist(record);
    if (sync) {
      if (blocked) report("blocked");
      else {
        report("pending");
        // Repeated interaction events must not postpone an existing batch or a retry.
        if ((checkpoint && retry === 1000) || timer === undefined) kick(checkpoint ? 0 : INTERACTION_DELAY);
      }
    }
  }

  async function sendNext() {
    timer = undefined;
    if (closed || active || blocked) return;
    active = true;
    let nextDelay;
    try {
      const record = load();
      if (!record || record.remote.acknowledged === record.remote.revision) {
        report(record?.remote.seq ? "synced" : "pending");
        return;
      }
      const { saved_at, remote, ...snapshot } = record;
      const pending = remote.pending ?? {
        id: makeId(), seq: remote.seq + 1, revision: remote.revision, snapshot
      };
      if (!remote.pending) persist({ ...record, remote: { ...remote, pending } });
      const { revision, ...batch } = pending;
      const receipt = await call("append", batch);
      if (closed) return;
      const latest = load();
      if (receipt.batchId !== pending.id || receipt.seq !== pending.seq ||
          receipt.completed !== pending.snapshot.progress.completed ||
          typeof receipt.duplicate !== "boolean" || !Number.isFinite(Date.parse(receipt.storedAt)) ||
          latest?.remote.pending?.id !== pending.id) {
        throw new Error("Unverified receipt");
      }
      const meta = latest.remote;
      persist({ ...latest, remote: { ...meta, pending: null, acknowledged: revision,
        seq: pending.seq, lastId: pending.id } });
      retry = 1000;
      nextDelay = meta.revision === revision ? undefined : 0;
      report(nextDelay === undefined ? "synced" : "pending");
    } catch (error) {
      if (closed) return;
      blocked = error instanceof StorageReplyError && !error.retryable;
      report(blocked ? "blocked" : "pending");
      nextDelay = blocked ? undefined : retry;
      retry = Math.min(RETRY_LIMIT, retry * 2);
    } finally {
      active = false;
      if (nextDelay !== undefined) kick(nextDelay);
    }
  }

  return {
    connect, save, kick,
    close() {
      closed = true;
      cancelTimer(timer);
      unlock?.();
    }
  };
}
