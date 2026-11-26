/**
 * School bell: lets the Super Manager control the ESP8266 bell module ("alarme-ecole") from the SMS.
 *
 * The bell calls the school server every second and only takes commands from it; the online server reaches the bell
 * through the school server (see services/bellLink.ts). The page's API is the same on both servers: each action is
 * queued for the bell and, except for hold/stop, waits for the bell to confirm.
 *
 *   POST /bell/device/sync   the bell itself (X-Bell-Key header)
 *   POST /bell/relay/sync    the school server, on the online server (SYNC_API_KEY)
 *
 * Bell schedule lines are "HH:MM|days|seconds|label", days bit0 = Monday.
 */
import express, { Router, Request, Response } from 'express';
import { Role } from '@prisma/client';
import { authenticate, authorize } from '../middleware/auth.middleware';
import {
    BellCommand,
    currentLink,
    deviceKeyOk,
    deviceSync,
    enqueue,
    relaySync,
    syncKeyOk,
    waitForAck,
} from '../services/bellLink';

const router = Router();

const MAX_BELLS = 40; // the module's own limit
const LABEL_BYTES = 39; // the module keeps 39 bytes of a label
// "Hold to ring": each heartbeat rings for this long, so the bell stops on its own if the release never arrives.
const HOLD_SECONDS = 3;
// How long a page waits for the bell to confirm: one hop on the school server, two from the online server.
const ACK_WAIT_MS = { device: 10000, relay: 15000 };

type Bell = { time: string; days: number[]; seconds: number; label: string };

// Days bitmask (bit0 = Monday ... bit6 = Sunday) <-> [1..7] (1 = Monday)
const daysFromMask = (mask: number) => [1, 2, 3, 4, 5, 6, 7].filter((d) => mask & (1 << (d - 1)));
const maskFromDays = (days: number[]) => days.reduce((m, d) => m | (1 << (d - 1)), 0);

const parseSchedule = (text: string): Bell[] =>
    text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => {
            const [time, days, seconds, ...label] = line.split('|');
            return { time, days: daysFromMask(Number(days)), seconds: Number(seconds), label: label.join('|') };
        });

const truncateBytes = (s: string, max: number) => {
    let out = '';
    for (const ch of s) {
        if (Buffer.byteLength(out + ch) > max) break;
        out += ch;
    }
    return out;
};

// Returns an error message, or null when the list is valid.
const validateBells = (bells: unknown): string | null => {
    if (!Array.isArray(bells)) return 'bells must be a list';
    if (bells.length > MAX_BELLS) return `The module holds at most ${MAX_BELLS} bells`;
    for (const [i, b] of bells.entries()) {
        const n = `Bell ${i + 1}`;
        if (!b || typeof b !== 'object') return `${n} is invalid`;
        const { time, days, seconds, label } = b as Bell;
        const m = /^(\d{2}):(\d{2})$/.exec(String(time));
        if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return `${n}: time must be HH:MM`;
        if (!Array.isArray(days) || days.length === 0 || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7))
            return `${n}: choose at least one day`;
        if (!Number.isInteger(seconds) || seconds < 1 || seconds > 120) return `${n}: duration must be 1 to 120 seconds`;
        if (typeof label !== 'string') return `${n}: label is invalid`;
    }
    return null;
};

const toLine = (b: Bell) =>
    `${b.time}|${maskFromDays(b.days)}|${b.seconds}|${truncateBytes(b.label.replace(/[|\r\n"~]/g, ' ').trim(), LABEL_BYTES)}`;

const guard = [authenticate, authorize([Role.SUPER_MANAGER])];

/**
 * Queues a command for the bell. With `wait`, answers once the bell confirms it (or with an error); without, answers at once.
 * Returns the bell's acknowledgement (its result and its state just after), or null when a response was already sent.
 */
async function send(res: Response, cmd: Omit<BellCommand, 'id' | 'at'>, wait = true): Promise<{ result: string; state: unknown } | null> {
    const link = await currentLink();
    if ('error' in link) {
        res.status(503).json({ success: false, reachable: false, error: link.error });
        return null;
    }
    const queued = await enqueue(cmd);
    if (!wait) {
        res.json({ success: true, data: link.state });
        return null;
    }
    const ack = await waitForAck(queued.id, ACK_WAIT_MS[link.via]);
    if (!ack) {
        res.status(504).json({ success: false, error: 'The bell did not confirm in time. It may have just gone offline: try again.' });
        return null;
    }
    if (!ack.ok) {
        res.status(502).json({ success: false, error: `The bell refused the command: ${ack.result}` });
        return null;
    }
    return { result: ack.result, state: ack.state };
}

const fail = (res: Response, error: unknown) =>
    res.status(500).json({ success: false, error: (error as Error)?.message || 'Bell error' });

// GET /bell - bell state + schedule, as last reported
router.get('/', ...guard, async (_req: Request, res: Response) => {
    try {
        const link = await currentLink();
        if ('error' in link) return res.status(503).json({ success: false, reachable: false, error: link.error });
        res.json({
            success: true,
            data: {
                moduleUrl: link.via === 'device' ? 'school server' : 'through the school server',
                via: link.via,
                lastSeenSeconds: link.lastSeenSeconds,
                serverTime: new Date().toISOString(),
                state: link.state,
                bells: parseSchedule(link.horaires),
            },
        });
    } catch (error) {
        fail(res, error);
    }
});

// PUT /bell/schedule { bells: Bell[] } - replaces the whole schedule (saved on the module)
router.put('/schedule', ...guard, async (req: Request, res: Response) => {
    const bells = req.body?.bells;
    const invalid = validateBells(bells);
    if (invalid) return res.status(400).json({ success: false, error: invalid });
    const sorted = [...(bells as Bell[])].sort((a, b) => a.time.localeCompare(b.time));
    try {
        const ack = await send(res, { type: 'sched', lines: sorted.map(toLine) });
        if (!ack) return;
        const saved = Number(ack.result);
        if (saved !== sorted.length) {
            return res.status(502).json({ success: false, error: `The module kept ${saved} of ${sorted.length} bells` });
        }
        res.json({ success: true, data: { saved } });
    } catch (error) {
        fail(res, error);
    }
});

// PUT /bell/config { enabled?, pin? (0..8 = D0..D8), activeLow? }
router.put('/config', ...guard, async (req: Request, res: Response) => {
    const { enabled, pin, activeLow } = req.body || {};
    const params: Record<string, number> = {};
    if (enabled !== undefined) {
        if (typeof enabled !== 'boolean') return res.status(400).json({ success: false, error: 'enabled must be true or false' });
        params.activees = enabled ? 1 : 0;
    }
    if (pin !== undefined) {
        if (!Number.isInteger(pin) || pin < 0 || pin > 8) return res.status(400).json({ success: false, error: 'pin must be 0 to 8 (D0 to D8)' });
        params.broche = pin;
    }
    if (activeLow !== undefined) {
        if (typeof activeLow !== 'boolean') return res.status(400).json({ success: false, error: 'activeLow must be true or false' });
        params.actifBas = activeLow ? 1 : 0;
    }
    if (Object.keys(params).length === 0) return res.status(400).json({ success: false, error: 'Nothing to change' });
    try {
        const ack = await send(res, { type: 'config', params });
        if (ack) res.json({ success: true, data: ack.state });
    } catch (error) {
        fail(res, error);
    }
});

// POST /bell/clock - sets the module's clock to the school server's time
router.post('/clock', ...guard, async (_req: Request, res: Response) => {
    try {
        const ack = await send(res, { type: 'clock' });
        if (ack) res.json({ success: true, data: ack.state });
    } catch (error) {
        fail(res, error);
    }
});

// POST /bell/ring { seconds? } - rings once for 1..60 s
router.post('/ring', ...guard, async (req: Request, res: Response) => {
    const seconds = req.body?.seconds ?? 5;
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 60) {
        return res.status(400).json({ success: false, error: 'seconds must be 1 to 60' });
    }
    try {
        const ack = await send(res, { type: 'ring', seconds });
        if (ack) res.json({ success: true, data: ack.state });
    } catch (error) {
        fail(res, error);
    }
});

// POST /bell/hold - "hold to ring" heartbeat: the page sends it while the button is held; each one rings HOLD_SECONDS
router.post('/hold', ...guard, async (_req: Request, res: Response) => {
    try {
        await send(res, { type: 'hold', seconds: HOLD_SECONDS }, false);
    } catch (error) {
        fail(res, error);
    }
});

// POST /bell/stop - stops the bell as soon as it collects the command
router.post('/stop', ...guard, async (_req: Request, res: Response) => {
    try {
        await send(res, { type: 'stop' }, false);
    } catch (error) {
        fail(res, error);
    }
});

// ---------- machine endpoints (plain-text JSON bodies, so the key case conversion leaves them alone) ----------
// express.text is missing from this project's Express type shim (types/global.d.ts), but exists at runtime.
const textBody = (express as any).text({ type: '*/*', limit: '32kb' });
const sendText = (res: Response, status: number, body: string, type = 'text/plain; charset=utf-8') => {
    res.setHeader('Content-Type', type);
    res.status(status).send(body);
};
const readJson = (req: Request): any => {
    if (typeof req.body !== 'string') return req.body || {};
    try {
        return JSON.parse(req.body);
    } catch {
        return null;
    }
};

/**
 * POST /bell/device/sync - the bell's call, every second: {state, horaires, acks:[{id, ok, r}]}.
 * Answers in lines the firmware reads easily:
 *   T <epoch seconds>                         this server's clock (the bell sets itself from it)
 *   C <id> ring|hold <seconds> | stop | clock <epoch> | config activees=1&broche=6 | sched <n>, then n schedule lines
 */
router.post('/device/sync', textBody, async (req: Request, res: Response) => {
    if (!deviceKeyOk(req.headers['x-bell-key'])) return sendText(res, 401, 'E unauthorized\n');
    const body = readJson(req);
    if (!body) return sendText(res, 400, 'E bad json\n');
    try {
        const commands = await deviceSync(body);
        const now = Math.floor(Date.now() / 1000);
        const out = [`T ${now}`];
        for (const c of commands) {
            if (c.type === 'ring' || c.type === 'hold') out.push(`C ${c.id} ${c.type} ${c.seconds}`);
            else if (c.type === 'stop') out.push(`C ${c.id} stop`);
            else if (c.type === 'clock') out.push(`C ${c.id} clock ${now}`);
            else if (c.type === 'config') out.push(`C ${c.id} config ${Object.entries(c.params || {}).map(([k, v]) => `${k}=${v}`).join('&')}`);
            else if (c.type === 'sched') out.push(`C ${c.id} sched ${(c.lines || []).length}`, ...(c.lines || []));
        }
        sendText(res, 200, out.join('\n') + '\n');
    } catch (error) {
        sendText(res, 500, `E ${(error as Error).message}\n`);
    }
});

// POST /bell/relay/sync - the school server's call to the online server: {device, acks} -> {commands}
router.post('/relay/sync', textBody, async (req: Request, res: Response) => {
    if (!syncKeyOk(req.headers['authorization'])) return sendText(res, 401, '{"error":"unauthorized"}');
    const body = readJson(req);
    if (!body) return sendText(res, 400, '{"error":"bad json"}');
    try {
        const commands = await relaySync(body);
        sendText(res, 200, JSON.stringify({ commands }));
    } catch (error) {
        sendText(res, 500, JSON.stringify({ error: (error as Error).message }));
    }
});

export default router;
