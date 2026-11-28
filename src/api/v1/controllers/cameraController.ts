// Camera menu: live CCTV for the school's leadership (CAMERA_ROLES).
//
// A browser cannot send an Authorization header when it opens a WebSocket, so the page
// first asks for a stream ticket (a JWT valid for 2 minutes, good only for camera streams)
// and puts it in the stream URL. nginx calls `authorize` for every stream it is asked to
// open and only connects the viewer to go2rtc when this answers 204.
//
// The ticket is checked when a stream opens; a stream already playing keeps going after
// the ticket expires, the page simply gets a fresh ticket for the next one.

import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../../../config/db';
import { CAMERAS, CAMERA_HOSTS, camerasWithNames, renameCamera, MAX_CAMERA_NAME_LENGTH } from '../../../config/cameras';
import { ptzMove, ptzConfigured } from '../../../utils/onvifPtz';

const JWT_SECRET = process.env.JWT_SECRET || 'your_jwt_secret';
const TICKET_PURPOSE = 'camera-stream';
const TICKET_TTL_SECONDS = 120;
const STREAM_PATTERN = /^cam(\d{1,2})(_hd)?$/;

// Who may watch. Checked here rather than with authorize(): authorize() lets every
// MANAGER through anything, and this list must stay exactly what the school chose.
export const CAMERA_ROLES = [
    'SUPER_MANAGER', 'MANAGER', 'PRINCIPAL', 'VICE_PRINCIPAL',
    'DEAN_OF_DISCIPLINE', 'DEAN_OF_STUDIES', 'DISCIPLINE_COORDINATOR',
    'SENIOR_DISCIPLINE_MASTER', 'DISCIPLINE_MASTER',
];

// Who may rename cameras (everyone in CAMERA_ROLES may pan/tilt).
export const CAMERA_RENAME_ROLES = ['SUPER_MANAGER', 'DISCIPLINE_COORDINATOR'];

const mayWatch = (roles: unknown) => Array.isArray(roles) && roles.some(r => CAMERA_ROLES.includes(r));
const mayRename = (roles: string[]) => roles.some(r => CAMERA_RENAME_ROLES.includes(r));

/**
 * The roles of the active account a stream ticket belongs to, read fresh from the
 * database (a ticket must not outlive a removed role or a disabled account); null when
 * the ticket is missing, expired, forged, or the account is not active.
 */
async function ticketRoles(ticket: string): Promise<string[] | null> {
    if (!ticket) return null;
    try {
        const payload = jwt.verify(ticket, JWT_SECRET) as { id?: number; purpose?: string };
        if (payload.purpose !== TICKET_PURPOSE || !payload.id) return null;
        const user = await prisma.user.findUnique({
            where: { id: payload.id },
            select: { status: true, user_roles: { select: { role: true } } },
        });
        if (!user || user.status !== 'ACTIVE') return null;
        return user.user_roles.map(r => r.role as string);
    } catch {
        return null;
    }
}

/** GET /cameras: the channels to show. */
export const listCameras = (req: Request, res: Response) => {
    if (!mayWatch((req as any).user?.role)) {
        return res.status(403).json({ success: false, error: "You don't have permission to perform this action." });
    }
    res.json({ success: true, data: CAMERAS });
};

/** GET /cameras/stream-ticket: a short-lived ticket to open camera streams. */
export const getStreamTicket = (req: Request, res: Response) => {
    const user = (req as any).user;
    if (!mayWatch(user?.role)) {
        return res.status(403).json({ success: false, error: "You don't have permission to perform this action." });
    }
    const ticket = jwt.sign({ id: user.id, purpose: TICKET_PURPOSE }, JWT_SECRET, { expiresIn: TICKET_TTL_SECONDS });
    res.json({ success: true, data: { ticket, expiresIn: TICKET_TTL_SECONDS } });
};

/**
 * GET /cameras/authorize: nginx auth_request target, never called by the browser.
 * nginx passes the stream URL the viewer asked for in X-Original-URI. 204 = let it through.
 */
export const authorizeStream = async (req: Request, res: Response) => {
    try {
        const original = new URL(String(req.headers['x-original-uri'] || ''), 'http://local');
        const src = original.searchParams.get('src') || '';
        const ticket = original.searchParams.get('ticket') || '';

        const match = STREAM_PATTERN.exec(src);
        if (!match || !CAMERAS.some(c => c.channel === Number(match[1]))) return res.status(403).end();
        const roles = await ticketRoles(ticket);
        if (!roles) return res.status(401).end();
        if (!mayWatch(roles)) return res.status(403).end();

        return res.status(204).end();
    } catch {
        return res.status(401).end();
    }
};

// ---- School-side endpoints ------------------------------------------------------------
// Reached by the browser at /camera-stream/site/* (nginx at school; the VPS forwards the
// same path down the tunnel), so they only work on the school server, the one on the
// cameras' network. They carry the stream ticket in X-Camera-Ticket, not a login token:
// online viewers are signed in to the VPS, whose login tokens this server does not know.

const siteRoles = async (req: Request, res: Response): Promise<string[] | null> => {
    const roles = await ticketRoles(String(req.headers['x-camera-ticket'] || ''));
    if (!roles) { res.status(401).json({ success: false, error: 'Camera session expired. Reload the page.' }); return null; }
    if (!mayWatch(roles)) { res.status(403).json({ success: false, error: "You don't have permission to perform this action." }); return null; }
    return roles;
};

const channelOf = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isInteger(n) && CAMERA_HOSTS[n] ? n : null;
};

/** GET /cameras/site/list: the cameras with their current names, and what this viewer may do. */
export const siteList = async (req: Request, res: Response) => {
    const roles = await siteRoles(req, res);
    if (!roles) return;
    res.json({ success: true, data: { cameras: camerasWithNames(), canRename: mayRename(roles), canMove: ptzConfigured() } });
};

/** POST /cameras/site/rename { channel, name }: empty name restores the default. */
export const siteRename = async (req: Request, res: Response) => {
    const roles = await siteRoles(req, res);
    if (!roles) return;
    if (!mayRename(roles)) return res.status(403).json({ success: false, error: 'Only the Super Manager and the Discipline Coordinator can rename cameras.' });
    const channel = channelOf(req.body?.channel);
    const name = typeof req.body?.name === 'string' ? req.body.name : null;
    if (!channel || name === null) return res.status(400).json({ success: false, error: 'channel and name are required.' });
    if (name.trim().length > MAX_CAMERA_NAME_LENGTH) return res.status(400).json({ success: false, error: `A camera name can be at most ${MAX_CAMERA_NAME_LENGTH} characters.` });
    try {
        res.json({ success: true, data: renameCamera(channel, name) });
    } catch (e) {
        console.error('[cameras] rename failed:', e);
        res.status(500).json({ success: false, error: 'Could not save the name.' });
    }
};

/** POST /cameras/site/ptz { channel, x, y }: pan/tilt at speed x, y (-1..1); 0, 0 stops. */
export const sitePtz = async (req: Request, res: Response) => {
    const roles = await siteRoles(req, res);
    if (!roles) return;
    const channel = channelOf(req.body?.channel);
    if (!channel) return res.status(400).json({ success: false, error: 'Unknown camera.' });
    if (!ptzConfigured()) return res.status(503).json({ success: false, error: 'Camera control is not set up on this server.' });
    try {
        await ptzMove(CAMERA_HOSTS[channel], Number(req.body?.x) || 0, Number(req.body?.y) || 0);
        res.json({ success: true });
    } catch (e) {
        res.status(502).json({ success: false, error: `Camera did not respond (${(e as Error).message}).` });
    }
};
