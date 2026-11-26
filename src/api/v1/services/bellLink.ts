/**
 * School bell link: everything reaches the bell module through the school server, and only the school server gives it commands.
 *
 *   bell module   --http, every second-->  school server   POST /api/v1/bell/device/sync  (state, schedule, acks -> commands)
 *   school server --https, every second--> online server   POST /api/v1/bell/relay/sync   (bell state, acks -> commands)
 *
 * The bell keeps calling the school server whatever its own IP address, so nothing has to reach into the school network.
 * A command given on the online SMS is queued online, collected by the school server, queued again there and collected by
 * the bell. Acknowledgements travel back the same way, so a page on either server can wait for the bell to confirm.
 *
 * The school server runs several PM2 workers, so the queue, the acknowledgements and the last report live in Redis
 * (REDIS_URL). A single process without Redis keeps them in memory.
 *
 * Env: BELL_DEVICE_KEY (shared with the bell's firmware), REMOTE_SYNC_URL + SYNC_API_KEY (already set for the sync),
 *      BELL_RELAY=off to stop the school server from relaying.
 */
import IORedis from 'ioredis';
import axios from 'axios';
import crypto from 'crypto';

export type BellCommandType = 'ring' | 'hold' | 'stop' | 'clock' | 'config' | 'sched';
export type BellCommand = {
    id: number;
    type: BellCommandType;
    seconds?: number;
    params?: Record<string, number>;
    lines?: string[];
    at: number;
};
type NewCommand = Omit<BellCommand, 'id' | 'at'>;
export type BellAck = { ok: boolean; result: string; state: unknown };
// What the bell last reported to the school server. `at` is that server's clock.
export type DeviceReport = { state: unknown; horaires: string; at: number };
// What the school server last passed on to the online server. `ageMs` is how long ago the bell called the school server.
type RelayReport = { device: { state: unknown; horaires: string; ageMs: number } | null; at: number };

// A bell that has not called for this long is offline. Generous: the bell's Wi-Fi drops packets (15% seen at SSIC).
export const ONLINE_MS = 20000;
// Commands older than this are dropped instead of ringing late (the page has already reported a failure by then).
const COMMAND_TTL_MS = 20000;
// The school server stops relaying when no bell has called it for this long (e.g. it is not the school server).
const RELAY_IDLE_MS = 10 * 60 * 1000;
const DEFAULT_DEVICE_KEY = '59bb39c07d96e79e06fe5ad94e533faa';

const K_DEVICE = 'bell:device';
const K_RELAYED = 'bell:relayed';
const K_QUEUE = 'bell:queue';
const K_UPACKS = 'bell:upacks';
const K_SEQ = 'bell:seq';
const ackKey = (id: number) => `bell:ack:${id}`;
const upKey = (id: number) => `bell:up:${id}`;

// ---------- tiny store: Redis, or memory for a single process ----------
// Connected on first use: this module is imported before dotenv has loaded REDIS_URL.
let redisClient: IORedis | null | undefined;
const getRedis = (): IORedis | null => {
    if (redisClient === undefined) {
        redisClient = process.env.REDIS_URL ? new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: 2 }) : null;
        redisClient?.on('error', (e) => console.warn('[BELL] redis:', e.message));
    }
    return redisClient;
};

const memKv = new Map<string, { v: string; exp: number }>();
const memLists = new Map<string, string[]>();
let memSeq = 0;

async function kvGet(k: string): Promise<string | null> {
    const redis = getRedis();
    if (redis) return redis.get(k);
    const e = memKv.get(k);
    if (!e || (e.exp && e.exp < Date.now())) return null;
    return e.v;
}

async function kvSet(k: string, v: string, ttlSeconds: number) {
    const redis = getRedis();
    if (redis) {
        await redis.set(k, v, 'EX', ttlSeconds);
        return;
    }
    memKv.set(k, { v, exp: Date.now() + ttlSeconds * 1000 });
}

async function listPush(k: string, v: string) {
    const redis = getRedis();
    if (redis) {
        await redis.multi().rpush(k, v).expire(k, 3600).exec();
        return;
    }
    memLists.set(k, [...(memLists.get(k) || []), v]);
}

async function listTakeAll(k: string): Promise<string[]> {
    const redis = getRedis();
    if (redis) {
        const r = await redis.multi().lrange(k, 0, -1).del(k).exec();
        return (r?.[0]?.[1] as string[]) || [];
    }
    const l = memLists.get(k) || [];
    memLists.delete(k);
    return l;
}

async function nextId(): Promise<number> {
    const redis = getRedis();
    if (redis) return redis.incr(K_SEQ);
    return ++memSeq;
}

const parse = <T>(s: string | null): T | null => {
    if (!s) return null;
    try {
        return JSON.parse(s) as T;
    } catch {
        return null;
    }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- queue ----------
export async function enqueue(cmd: NewCommand): Promise<BellCommand> {
    const c: BellCommand = { ...cmd, id: await nextId(), at: Date.now() };
    await listPush(K_QUEUE, JSON.stringify(c));
    return c;
}

async function takeCommands(): Promise<BellCommand[]> {
    const now = Date.now();
    return (await listTakeAll(K_QUEUE))
        .map((s) => parse<BellCommand>(s))
        .filter((c): c is BellCommand => !!c && now - c.at < COMMAND_TTL_MS);
}

export async function waitForAck(id: number, timeoutMs: number): Promise<BellAck | null> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        const ack = parse<BellAck>(await kvGet(ackKey(id)));
        if (ack) return ack;
        await sleep(150);
    }
    return null;
}

// ---------- where the bell is, seen from this server ----------
export type BellLink =
    | { via: 'device' | 'relay'; state: unknown; horaires: string; lastSeenSeconds: number }
    | { error: string };

const ago = (ms: number) => {
    const s = Math.round(ms / 1000);
    if (s < 120) return `${s} seconds`;
    if (s < 7200) return `${Math.round(s / 60)} minutes`;
    return `${Math.round(s / 3600)} hours`;
};

export async function currentLink(): Promise<BellLink> {
    const now = Date.now();
    const device = parse<DeviceReport>(await kvGet(K_DEVICE));
    if (device && now - device.at < ONLINE_MS) {
        return { via: 'device', state: device.state, horaires: device.horaires, lastSeenSeconds: Math.round((now - device.at) / 1000) };
    }
    const relayed = parse<RelayReport>(await kvGet(K_RELAYED));
    if (relayed && now - relayed.at < ONLINE_MS) {
        const d = relayed.device;
        if (d && d.ageMs < ONLINE_MS) {
            return { via: 'relay', state: d.state, horaires: d.horaires, lastSeenSeconds: Math.round(d.ageMs / 1000) };
        }
        return {
            error: d
                ? `The school server is online, but the bell has not called it for ${ago(d.ageMs)}. Check the bell is powered and on the SSIC Wi-Fi.`
                : 'The school server is online, but the bell has not called it. Check the bell is powered and on the SSIC Wi-Fi.',
        };
    }
    if (device) {
        return { error: `The bell has not called this server for ${ago(now - device.at)}. Check it is powered and on the SSIC Wi-Fi.` };
    }
    if (relayed) {
        return { error: `The school server has not passed on the bell for ${ago(now - relayed.at)}. Check the school server is on and online.` };
    }
    return {
        error: 'The bell has not called this server yet. It reports to the school server, which passes it on to the online SMS.',
    };
}

// ---------- the bell calls the school server ----------
export const deviceKeyOk = (header: string | string[] | undefined): boolean => {
    const expected = process.env.BELL_DEVICE_KEY || DEFAULT_DEVICE_KEY;
    const given = Buffer.from(String(Array.isArray(header) ? header[0] : header || ''));
    const want = Buffer.from(expected);
    return given.length === want.length && crypto.timingSafeEqual(given, want);
};

type DeviceAck = { id: number; ok: boolean; r?: string };

export async function deviceSync(body: { state?: unknown; horaires?: string; acks?: DeviceAck[] }): Promise<BellCommand[]> {
    const report: DeviceReport = { state: body.state ?? null, horaires: String(body.horaires || ''), at: Date.now() };
    await kvSet(K_DEVICE, JSON.stringify(report), 7 * 24 * 3600);
    for (const a of body.acks || []) {
        if (!Number.isInteger(a?.id)) continue;
        const ack: BellAck = { ok: !!a.ok, result: String(a.r ?? ''), state: report.state };
        await kvSet(ackKey(a.id), JSON.stringify(ack), 120);
        // Relayed from the online server: send the acknowledgement back up as well.
        const upstream = Number(await kvGet(upKey(a.id)));
        if (upstream) await listPush(K_UPACKS, JSON.stringify({ id: upstream, ...ack }));
    }
    return takeCommands();
}

// ---------- the school server calls the online server ----------
type UpAck = BellAck & { id: number };

export async function relaySync(body: { device?: RelayReport['device']; acks?: UpAck[] }): Promise<BellCommand[]> {
    await kvSet(K_RELAYED, JSON.stringify({ device: body.device ?? null, at: Date.now() }), 7 * 24 * 3600);
    for (const a of body.acks || []) {
        if (Number.isInteger(a?.id)) await kvSet(ackKey(a.id), JSON.stringify({ ok: !!a.ok, result: String(a.result ?? ''), state: a.state }), 120);
    }
    return takeCommands();
}

export const syncKeyOk = (header: string | string[] | undefined): boolean => {
    const expected = process.env.SYNC_API_KEY || '';
    const m = String(Array.isArray(header) ? header[0] : header || '').match(/^Bearer\s+(.+)$/i);
    if (!expected || !m) return false;
    const a = Buffer.from(m[1]), b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/** School server (primary worker only): pass the bell's state up to the online server and bring its commands down. */
export function startBellRelay() {
    if (process.env.BELL_RELAY === 'off') return;
    const key = process.env.SYNC_API_KEY || '';
    const remote = process.env.REMOTE_SYNC_URL || '';
    if (!key || !remote) return;
    let url: string;
    try {
        url = `${new URL(remote).origin}/api/v1/bell/relay/sync`;
    } catch {
        console.warn('[BELL-RELAY] not started: REMOTE_SYNC_URL is not a valid address');
        return;
    }

    let failures = 0;
    const tick = async () => {
        let delay = 1000;
        try {
            const device = parse<DeviceReport>(await kvGet(K_DEVICE));
            // No bell calls this server, so it has nothing to pass on.
            if (!device || Date.now() - device.at > RELAY_IDLE_MS) {
                delay = 5000;
                return;
            }
            const acks = (await listTakeAll(K_UPACKS)).map((s) => parse<UpAck>(s)).filter(Boolean);
            const body = JSON.stringify({
                device: { state: device.state, horaires: device.horaires, ageMs: Date.now() - device.at },
                acks,
            });
            const r = await axios.post<string>(url, body, {
                headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'text/plain' },
                timeout: 8000,
                responseType: 'text',
            });
            const commands = parse<{ commands?: BellCommand[] }>(r.data)?.commands || [];
            for (const c of commands) {
                const { type, seconds, params, lines } = c;
                const local = await enqueue({ type, seconds, params, lines });
                await kvSet(upKey(local.id), String(c.id), 120);
            }
            if (failures > 0) console.log('[BELL-RELAY] connected to the online server again');
            failures = 0;
        } catch (e) {
            failures++;
            delay = Math.min(30000, 1000 * 2 ** Math.min(failures, 5));
            if (failures === 1 || failures % 100 === 0) {
                console.warn(`[BELL-RELAY] cannot reach the online server (${(e as Error).message})`);
            }
        } finally {
            setTimeout(tick, delay);
        }
    };
    setTimeout(tick, 3000);
    console.log(`[BELL-RELAY] passing the bell on to ${url}`);
}
