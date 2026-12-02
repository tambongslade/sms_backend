// src/api/v1/services/smsService.ts
//
// Text messages (SMS) through ObitSMS (obitsms.com, the school's account) or the Orange SMS API.
// Settings come from the server's .env, never from the database or the browser.
//
// ObitSMS (used whenever OBIT_SMS_API_KEY is set, unless SMS_PROVIDER=orange):
//   OBIT_SMS_API_KEY          the key_api from the Obit "Espace client"
//   OBIT_SMS_SENDER           sender name shown on the phone (max 11 letters/digits, approved by Obit),
//                             default "obitsms"
//   OBIT_SMS_BASE             only for tests, default https://obitsms.com/api/v2
//   API v2: GET /bulksms?key_api=&sender=&destination=2376XXXXXXXX&message=  (one number per call)
//           GET /solde?key_api=  -> { success, solde }
//   Answer codes: 900 sent, 901 balance too low, 902 invalid number, 903 invalid message.
//
// Orange (SMS_PROVIDER=orange, or when there is no Obit key):
//   ORANGE_SMS_AUTH          the "Authorization" value from the Orange developer portal ("Basic xxxx"),
//                             or ORANGE_SMS_CLIENT_ID + ORANGE_SMS_CLIENT_SECRET
//   ORANGE_SMS_SENDER_NUMBER  country sender number, default 2370000
//   ORANGE_SMS_SENDER_NAME    approved sender name (max 11 characters), optional
//   ORANGE_SMS_COUNTRY        country filter for the balance check, default CMR
// Without credentials nothing is sent and the status endpoint says so.

import axios from 'axios';
import crypto from 'crypto';
import prisma from '../../../config/db';

const BASE = process.env.ORANGE_SMS_BASE || 'https://api.orange.com';   // ORANGE_SMS_BASE only for tests
const GAP_MS = 250;                  // Orange allows 5 messages per second
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
export const MAX_BATCH = 1000;
export const MAX_MESSAGE_CHARS = 640; // four SMS at most

const authHeader = (): string | null => {
    const direct = (process.env.ORANGE_SMS_AUTH || '').trim();
    if (direct) return /^basic /i.test(direct) ? direct : `Basic ${direct}`;
    const id = process.env.ORANGE_SMS_CLIENT_ID, secret = process.env.ORANGE_SMS_CLIENT_SECRET;
    if (id && secret) return `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
    return null;
};
const senderNumber = () => (process.env.ORANGE_SMS_SENDER_NUMBER || '2370000').replace(/\D/g, '');
const senderName = () => (process.env.ORANGE_SMS_SENDER_NAME || '').trim().slice(0, 11);

const obitKey = () => (process.env.OBIT_SMS_API_KEY || '').trim();
const obitBase = () => (process.env.OBIT_SMS_BASE || 'https://obitsms.com/api/v2').replace(/\/+$/, '');
const obitSender = () => (process.env.OBIT_SMS_SENDER || 'obitsms').replace(/[^A-Za-z0-9 ]/g, '').trim().slice(0, 11) || 'obitsms';

export type SmsProvider = 'OBIT' | 'ORANGE';
export const PROVIDER_LABEL: Record<SmsProvider, string> = { OBIT: 'ObitSMS', ORANGE: 'Orange' };

/** The provider this server sends with, or null when none is set up. */
export function activeProvider(): SmsProvider | null {
    const wanted = (process.env.SMS_PROVIDER || '').trim().toUpperCase();
    if (wanted === 'ORANGE') return authHeader() ? 'ORANGE' : null;
    if (wanted === 'OBIT') return obitKey() ? 'OBIT' : null;
    if (obitKey()) return 'OBIT';
    return authHeader() ? 'ORANGE' : null;
}

export const isConfigured = (): boolean => activeProvider() !== null;

/** The account has no SMS left: stop the batch instead of trying every remaining number. */
export class OutOfCreditError extends Error {}

const OBIT_CODES: Record<number, string> = {
    901: 'Not enough SMS credit left on the ObitSMS account (recharge it).',
    902: 'Invalid phone number (refused by ObitSMS).',
    903: 'Invalid or empty message (refused by ObitSMS).',
};
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const readJson = (data: any) => {
    if (typeof data !== 'string') return data;
    try { return JSON.parse(data); } catch { return { message: data.slice(0, 200) }; }
};

/** "6 71 23 45 67", "+237671234567", "00237671234567" -> "237671234567"; null when it is not a Cameroon mobile number. */
export function normalizePhone(raw: unknown): string | null {
    let d = String(raw ?? '').replace(/[^\d+]/g, '');
    if (d.startsWith('+')) d = d.slice(1);
    if (d.startsWith('00')) d = d.slice(2);
    if (d.length === 9 && d.startsWith('6')) d = '237' + d;
    return /^2376\d{8}$/.test(d) ? d : null;
}

// GSM-7 basic set: a message made only of these fits 160 characters per SMS; anything else (accents like é à ç)
// switches the whole message to 70 characters per SMS.
const GSM7 = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM7_EXT = '^{}\\[~]|€';
export function smsSegments(text: string): { segments: number; length: number; unicode: boolean } {
    let len = 0, unicode = false;
    for (const ch of text) {
        if (GSM7.includes(ch)) len += 1;
        else if (GSM7_EXT.includes(ch)) len += 2;
        else { unicode = true; break; }
    }
    if (unicode) {
        const n = [...text].length;
        return { segments: n <= 70 ? 1 : Math.ceil(n / 67), length: n, unicode: true };
    }
    return { segments: len <= 160 ? 1 : Math.ceil(len / 153), length: len, unicode: false };
}

let token: { value: string; exp: number } | null = null;
async function getToken(force = false): Promise<string> {
    if (!force && token && token.exp > Date.now() + 60_000) return token.value;
    const auth = authHeader();
    if (!auth) throw new Error('SMS sending is not set up on this server.');
    const r = await axios.post(`${BASE}/oauth/v3/token`, 'grant_type=client_credentials', {
        headers: { Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        timeout: 15_000,
    });
    token = { value: String(r.data.access_token), exp: Date.now() + Number(r.data.expires_in || 3600) * 1000 };
    return token.value;
}

const describe = (e: any): string => {
    const d = e?.response?.data;
    const msg = d?.requestError?.serviceException?.text || d?.requestError?.policyException?.text || d?.message || d?.description || e?.message || 'unknown error';
    const status = e?.response?.status;
    return (status ? `${status}: ` : '') + String(msg).slice(0, 300);
};

/**
 * One message through ObitSMS. Returns Obit's message id.
 * Retried (1 s, 2 s) only when Obit could not be reached at all, never after a timeout:
 * a timed-out request may already have been sent, and a parent must not get it twice.
 */
async function sendObit(phone: string, text: string): Promise<string> {
    const params = { key_api: obitKey(), sender: obitSender(), destination: phone, message: text };
    let last: any;
    for (let attempt = 0; attempt < 3; attempt++) {
        let r;
        try {
            r = await axios.get(`${obitBase()}/bulksms`, { params, timeout: 20_000, responseType: 'text', transformResponse: (x) => x });
        } catch (e: any) {
            last = e;
            const unreachable = !e?.response && !['ECONNABORTED', 'ETIMEDOUT'].includes(e?.code);
            if ((unreachable || e?.response?.status >= 500) && attempt < 2) { await sleep(1000 * 2 ** attempt); continue; }
            throw new Error(`ObitSMS: ${describe(e)}`);
        }
        const d = readJson(r.data);
        const code = Number(d?.code);
        if (d?.success === true && (code === 900 || !Number.isFinite(code))) return d?.id != null ? String(d.id) : '';
        if (code === 901) throw new OutOfCreditError(OBIT_CODES[901]);
        throw new Error(OBIT_CODES[code] || `ObitSMS: ${String(d?.message || 'message not accepted').slice(0, 200)}`);
    }
    throw new Error(`ObitSMS: ${describe(last)}`);
}

/** Sends one message with the active provider. Returns the provider's message id. */
export async function sendOne(phone: string, text: string): Promise<string> {
    const provider = activeProvider();
    if (!provider) throw new Error('SMS sending is not set up on this server.');
    return provider === 'OBIT' ? sendObit(phone, text) : sendOrange(phone, text);
}

/** Sends one message through Orange. Returns Orange's request id. */
async function sendOrange(phone: string, text: string): Promise<string> {
    const sender = senderNumber();
    const url = `${BASE}/smsmessaging/v1/outbound/${encodeURIComponent('tel:+' + sender)}/requests`;
    const body: any = {
        outboundSMSMessageRequest: {
            address: `tel:+${phone}`,
            senderAddress: `tel:+${sender}`,
            outboundSMSTextMessage: { message: text },
        },
    };
    if (senderName()) body.outboundSMSMessageRequest.senderName = senderName();
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const r = await axios.post(url, body, {
                headers: { Authorization: `Bearer ${await getToken(attempt > 0)}`, 'Content-Type': 'application/json' },
                timeout: 20_000,
            });
            const loc = String(r.headers?.location || '');
            return loc.slice(loc.lastIndexOf('/') + 1) || '';
        } catch (e: any) {
            if (e?.response?.status === 401 && attempt === 0) continue;   // expired token: fetch a new one once
            throw new Error(describe(e));
        }
    }
    throw new Error('SMS could not be sent.');
}

/** SMS left on the account (ObitSMS credit or Orange bundle). */
export async function getBalance(): Promise<{ units: number; expiresAt: string | null }> {
    if (activeProvider() === 'OBIT') {
        const r = await axios.get(`${obitBase()}/solde`, { params: { key_api: obitKey() }, timeout: 15_000, responseType: 'text', transformResponse: (x) => x });
        const d = readJson(r.data);
        const units = Number(d?.solde);
        if (d?.success !== true || !Number.isFinite(units)) throw new Error(`ObitSMS: ${String(d?.message || 'balance not given').slice(0, 200)}`);
        return { units, expiresAt: null };
    }
    const country = process.env.ORANGE_SMS_COUNTRY || 'CMR';
    const r = await axios.get(`${BASE}/sms/admin/v1/contracts`, {
        params: { country },
        headers: { Authorization: `Bearer ${await getToken()}` },
        timeout: 15_000,
    });
    const list: any[] = r.data?.partnerContracts?.contracts || r.data?.contracts || (Array.isArray(r.data) ? r.data : []);
    const active = list.filter((c) => String(c.status || 'ACTIVE').toUpperCase() === 'ACTIVE');
    const units = active.reduce((n, c) => n + Number(c.availableUnits || 0), 0);
    const exp = active.map((c) => c.expirationDate).filter(Boolean).sort()[0] || null;
    return { units, expiresAt: exp };
}

export interface Recipient { phone: string; name?: string; user_id?: number; student_id?: number }

/**
 * Queues one row per distinct, valid phone number and starts sending in the background.
 * A number that already received the same text in the last 10 minutes is skipped (double-click protection).
 */
export async function queueBatch(opts: { recipients: Recipient[]; message: string; purpose?: string; sentBy: number }) {
    const message = opts.message.trim();
    const { segments } = smsSegments(message);
    const seen = new Set<string>();
    const valid: (Recipient & { phone: string })[] = [];
    const invalid: { name?: string; phone: string }[] = [];
    for (const r of opts.recipients) {
        const phone = normalizePhone(r.phone);
        if (!phone) { invalid.push({ name: r.name, phone: String(r.phone ?? '') }); continue; }
        if (seen.has(phone)) continue;
        seen.add(phone);
        valid.push({ ...r, phone });
    }
    const since = new Date(Date.now() - DUPLICATE_WINDOW_MS);
    const recent = await prisma.smsMessage.findMany({
        where: { body: message, created_at: { gte: since }, status: { not: 'FAILED' }, phone: { in: valid.map((v) => v.phone) } },
        select: { phone: true },
    });
    const dup = new Set(recent.map((x) => x.phone));
    const toSend = valid.filter((v) => !dup.has(v.phone));
    const batchId = crypto.randomBytes(6).toString('hex');
    if (toSend.length) {
        await prisma.smsMessage.createMany({
            data: toSend.map((v) => ({
                batch_id: batchId, phone: v.phone, recipient_name: v.name?.slice(0, 120) || null,
                user_id: v.user_id ?? null, student_id: v.student_id ?? null, body: message, segments,
                provider: activeProvider() ?? 'ORANGE',
                purpose: opts.purpose?.slice(0, 40) || null, sent_by: opts.sentBy,
            })),
        });
        setImmediate(() => { runBatch(batchId).catch((e) => console.error('[SMS] batch failed:', e)); });
    }
    return { batchId: toSend.length ? batchId : null, queued: toSend.length, segments, invalid, duplicates: dup.size };
}

const running = new Set<string>();
async function runBatch(batchId: string): Promise<void> {
    if (running.has(batchId)) return;
    running.add(batchId);
    try {
        const rows = await prisma.smsMessage.findMany({ where: { batch_id: batchId, status: 'QUEUED' }, orderBy: { id: 'asc' } });
        let balanceLeft: number | null = null;
        try { balanceLeft = (await getBalance()).units; } catch { /* sending still tried; the provider refuses when empty */ }
        const provider = activeProvider();
        for (const row of rows) {
            if (balanceLeft !== null && balanceLeft < row.segments) {
                await prisma.smsMessage.update({ where: { id: row.id }, data: { status: 'FAILED', error: `Not enough SMS left on the ${provider ? PROVIDER_LABEL[provider] : 'SMS'} account.` } });
                continue;
            }
            try {
                const ref = await sendOne(row.phone, row.body);
                await prisma.smsMessage.update({ where: { id: row.id }, data: { status: 'SENT', provider: provider ?? row.provider, provider_ref: ref || null, sent_at: new Date(), error: null } });
                if (balanceLeft !== null) balanceLeft -= row.segments;
            } catch (e: any) {
                await prisma.smsMessage.update({ where: { id: row.id }, data: { status: 'FAILED', error: String(e?.message || e).slice(0, 300) } });
                if (e instanceof OutOfCreditError) balanceLeft = 0;   // the rest fail at once, "Retry failed" sends them after a recharge
            }
            await new Promise((res) => setTimeout(res, GAP_MS));
        }
    } finally {
        running.delete(batchId);
    }
}

/** Puts FAILED rows of a batch back in the queue and sends them again. */
export async function retryFailed(batchId: string): Promise<number> {
    const r = await prisma.smsMessage.updateMany({ where: { batch_id: batchId, status: 'FAILED' }, data: { status: 'QUEUED', error: null } });
    if (r.count) setImmediate(() => { runBatch(batchId).catch(() => {}); });
    return r.count;
}
