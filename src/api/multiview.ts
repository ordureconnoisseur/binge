// Stash Multiview plugin client.
//
// The queue is SHARED across four clients: this (binge web), the Stash
// Multiview plugin UI + its player, binge-iOS, and multiview-ios. The
// single source of truth is Stash's plugin config
// (configuration.plugins.multiView.queue, a JSON string). localStorage
// is only a fast local cache so the buttons can render synchronously; it
// is always reconciled FROM config. Every change goes to the Multiview
// plugin's backend (3.18 on), which reads the queue, makes the change and
// saves it inside Stash in one request, under its lock, so a concurrent
// change from another client is never clobbered. An older Multiview with
// no backend gets a read-modify-write of config from here instead.
//
// Queue shape: JSON array. Each element is either a scene id (string) or
// a filter slot ({ type: "filter", filter: {...} }). binge only ever
// toggles scene-id strings; filter slots are preserved on write-back.

export const MULTIVIEW_STORAGE_KEY = "stash-multiview-queue";
export const MULTIVIEW_MAX_QUEUE = 16;
export const MULTIVIEW_PLAYER_URL = "/plugin/multiView/assets/index.html";

// Fired on the window after any local-cache change (optimistic flip,
// config reconcile, or poll) so same-tab subscribers refresh. The native
// `storage` event only fires in OTHER tabs, so we need this for the tab
// that made the change + for async reconciliation.
const CHANGE_EVENT = "binge-multiview-queue-changed";

type MultiviewFilterItem = { type: "filter"; filter: Record<string, unknown> };
export type MultiviewQueueItem = string | MultiviewFilterItem;

function readCache(): MultiviewQueueItem[] {
    try {
        const raw = localStorage.getItem(MULTIVIEW_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function writeCache(queue: MultiviewQueueItem[]): void {
    try {
        localStorage.setItem(MULTIVIEW_STORAGE_KEY, JSON.stringify(queue));
    } catch (err) {
        console.warn("[binge] multiview cache write failed", err);
    }
    window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function isInMultiviewQueue(sceneId: string): boolean {
    return readCache().includes(sceneId);
}

export function multiviewQueueCount(): number {
    return readCache().length;
}

// ── Config (source of truth) ────────────────────────────────────────

// Throws rather than returning [] when the queue could not be read.
//
// "Could not read" and "the queue is empty" were the same answer, and
// the caller writes the queue back afterwards. A GraphQL 200 carrying
// an errors array, which is what an auth blip or a plugin-config read
// failure looks like, left j.data undefined and so read as empty: the
// next write then replaced a queue of sixteen with a single entry,
// destroying state shared with the Multiview plugin and both iOS
// clients. An error here has to stay an error.
async function fetchConfigQueue(): Promise<MultiviewQueueItem[]> {
    const r = await fetch("/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Narrowed to the one plugin whose config is read on the
        // next line. This runs on a five-second interval for as long
        // as the tab is visible, and binge tabs stay open for hours -
        // so asking for the WHOLE plugin config here cost 13,308 bytes
        // every five seconds, 9.3 MB an hour, to read one string. It
        // exceeded the entire cold Home load in forty-two minutes, and
        // made Stash re-serialise every plugin's settings 720 times an
        // hour to answer it.
        //
        // Semantics are identical, error paths included. Verified
        // against a live box: the narrowed read returns a byte-identical
        // multiView value, and an id Stash does not know returns {} -
        // still truthy, so the deliberate throw below still fires only
        // when the read genuinely failed, and an absent key still falls
        // through to the "genuinely empty queue" branch rather than
        // being mistaken for one.
        body: JSON.stringify({
            query: '{ configuration { plugins(include: ["multiView"]) } }',
        }),
    });
    if (!r.ok) throw new Error(`multiview queue read failed: ${r.status}`);
    const j = await r.json();
    if (j?.errors?.length) {
        throw new Error("multiview queue read returned errors");
    }
    if (!j?.data?.configuration?.plugins) {
        throw new Error("multiview queue read returned no plugin config");
    }
    const raw = j.data.configuration.plugins.multiView?.queue;
    // A genuinely absent key is a genuinely empty queue; that is the
    // one case where [] is the right answer.
    if (raw == null || raw === "") return [];
    let a: unknown;
    try {
        a = JSON.parse(raw);
    } catch {
        throw new Error("multiview queue is not readable json");
    }
    // Parsing is not the same as understanding. A value of some other
    // shape is just as unreadable as one that would not parse, and the
    // caller writes whatever comes back out of here straight over the
    // stored queue, so reporting it as empty would delete it.
    if (!Array.isArray(a)) {
        throw new Error("multiview queue is not a list");
    }
    return a as MultiviewQueueItem[];
}

async function writeConfigQueue(queue: MultiviewQueueItem[]): Promise<void> {
    await fetch("/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            query: 'mutation($input: Map!) { configurePlugin(plugin_id: "multiView", input: $input) }',
            variables: { input: { queue: JSON.stringify(queue) } },
        }),
    });
}

// In-flight config writes — the poll backs off while > 0 so it can't
// reconcile the cache from a not-yet-committed config and revert an
// optimistic change.
let pendingWrites = 0;

// The Multiview plugin's backend didn't run here (a Multiview older than
// 3.18): don't ask again this session.
let noBackend = false;

// One change to the queue by the Multiview plugin's backend
// (runPluginOperation): Stash reads the queue, makes the change and saves
// it, in one request. Gives the queue it left (the stored one, when the
// change had nothing to do), "failed" when the backend or the request
// failed (nothing was written), or "no-backend" when Stash didn't run it:
// any error that isn't the backend's own, which start "multiView:" (an
// install without it says "empty exec value").
async function changeQueue(
    change: Record<string, unknown>,
): Promise<MultiviewQueueItem[] | "failed" | "no-backend"> {
    if (noBackend) return "no-backend";
    let j: {
        data?: { runPluginOperation?: { queue?: unknown } | null };
        errors?: { message?: unknown }[];
    };
    try {
        const r = await fetch("/graphql", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                query: 'mutation($args: Map) { runPluginOperation(plugin_id: "multiView", args: $args) }',
                variables: { args: { change: JSON.stringify(change) } },
            }),
        });
        if (!r.ok) return "failed";
        j = await r.json();
    } catch {
        return "failed";
    }
    const out = j?.data?.runPluginOperation;
    if (!j?.errors?.length && typeof out?.queue === "string") {
        // The queue comes as JSON text, as stored.
        try {
            const a: unknown = JSON.parse(out.queue);
            return Array.isArray(a) ? (a as MultiviewQueueItem[]) : "failed";
        } catch {
            return "failed";
        }
    }
    const errors = (j?.errors ?? []).map((e) => String(e?.message ?? ""));
    if (!errors.length || errors.some((m) => m.startsWith("multiView:")))
        return "failed";
    noBackend = true;
    return "no-backend";
}

// Apply a set-membership intent (ensure sceneId present when `want`,
// absent otherwise: every tile of it, as the Multiview plugin's Off) to the
// stored queue: by the plugin's backend, which makes it inside Stash under
// its lock, so no client's change is lost. Nothing to do (there already,
// or the wall full) writes nothing; either way the cache takes the queue
// the backend answered with.
async function applyIntent(sceneId: string, want: boolean): Promise<void> {
    pendingWrites++;
    try {
        const q = await changeQueue({ op: "toggleScene", id: sceneId, want });
        if (q === "failed") return; // keep the cache; the poll catches up
        if (q !== "no-backend") {
            writeCache(q);
            return;
        }
        await applyIntentDirect(sceneId, want);
    } finally {
        pendingWrites--;
    }
}

// The same with no backend: read-modify-write of config, with a read-back
// verify and bounded retry. configurePlugin is last-write-wins with no
// compare-and-swap, so a concurrent writer can clobber us between write
// and read-back; we detect that (intent didn't stick) and re-apply
// against the now-current queue. Idempotent set intents converge.
async function applyIntentDirect(
    sceneId: string,
    want: boolean,
): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt++) {
        let items: MultiviewQueueItem[];
        try {
            items = await fetchConfigQueue();
        } catch {
            return;
        }
        const present = items.includes(sceneId);
        if (want === present) {
            writeCache(items);
            return;
        }
        if (want) {
            if (items.length >= MULTIVIEW_MAX_QUEUE) {
                writeCache(items);
                return;
            }
            items.push(sceneId);
        } else {
            const k = items.indexOf(sceneId);
            if (k >= 0) items.splice(k, 1);
        }
        try {
            await writeConfigQueue(items);
        } catch {
            return;
        }
        let after: MultiviewQueueItem[];
        try {
            after = await fetchConfigQueue();
        } catch {
            writeCache(items);
            return;
        }
        if (after.includes(sceneId) === want) {
            writeCache(after);
            return;
        }
        // Clobbered — loop and re-apply against the current queue.
    }
    try {
        writeCache(await fetchConfigQueue());
    } catch {
        /* keep cache */
    }
}

// Reconcile the local cache from the authoritative config.
let syncing = false;
export async function syncMultiviewFromConfig(): Promise<void> {
    if (syncing) return;
    syncing = true;
    try {
        const q = await fetchConfigQueue();
        if (JSON.stringify(q) !== localStorage.getItem(MULTIVIEW_STORAGE_KEY)) {
            writeCache(q);
        }
    } catch {
        /* offline / transient — keep the cache */
    } finally {
        syncing = false;
    }
}

// Toggle scene-id presence. The cache flips optimistically (so the
// button responds instantly and the sync return value is correct), then
// the change is applied to config in the background with verify+retry.
// Returns the new optimistic state; if adding would exceed the cap based
// on the local cache, returns false without modifying.
export function toggleMultiviewQueueScene(sceneId: string): boolean {
    const want = !isInMultiviewQueue(sceneId);
    const queue = readCache();
    if (want) {
        if (queue.length >= MULTIVIEW_MAX_QUEUE) return false;
        queue.push(sceneId);
    } else {
        const idx = queue.indexOf(sceneId);
        if (idx >= 0) queue.splice(idx, 1);
    }
    writeCache(queue);
    void applyIntent(sceneId, want);
    return want;
}

// Subscribe to queue changes (same-tab change event + cross-tab storage
// event). Returns an unsubscribe fn.
export function subscribeMultiviewQueue(cb: () => void): () => void {
    const onChange = () => cb();
    const onStorage = (e: StorageEvent) => {
        if (e.key === MULTIVIEW_STORAGE_KEY) cb();
    };
    window.addEventListener(CHANGE_EVENT, onChange);
    window.addEventListener("storage", onStorage);
    return () => {
        window.removeEventListener(CHANGE_EVENT, onChange);
        window.removeEventListener("storage", onStorage);
    };
}

// Start the config-sync loop (idempotent): seed the cache now, then poll
// while the tab is visible + on becoming visible, so the buttons track
// the live queue as other clients change it.
let syncStarted = false;
export function startMultiviewSync(): void {
    if (syncStarted) return;
    syncStarted = true;
    void syncMultiviewFromConfig();
    setInterval(() => {
        if (document.visibilityState === "visible" && pendingWrites === 0) {
            void syncMultiviewFromConfig();
        }
    }, 5000);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && pendingWrites === 0) {
            void syncMultiviewFromConfig();
        }
    });
}

export function openMultiviewPlayer(): void {
    window.open(MULTIVIEW_PLAYER_URL, "_blank", "noopener,noreferrer");
}
