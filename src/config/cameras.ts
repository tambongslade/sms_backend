// The school's CCTV cameras, shown by the Camera menu.
//
// go2rtc on the school server reads each Imou camera directly over RTSP (stream names
// camN / camN_hd in go2rtc.yaml must match `streamName`) and nginx hands each viewer's
// stream over to it once /cameras/authorize says yes. The video never passes through
// this backend.
//
// Pan/tilt and renaming are handled by the SCHOOL server's backend only (it is the one
// on the cameras' network): the browser reaches it at /camera-stream/site/, which the
// VPS forwards down the tunnel. Names live in a JSON file next to the school checkout,
// so a rename made online and one made at school land in the same place.

import fs from 'fs';
import path from 'path';

export interface CameraChannel {
    channel: number;
    name: string;
}

// Channel -> camera address on the school LAN. The order is the order of the grid.
// 11 and 12 are DHCP addresses: update here (and in go2rtc.yaml) if they move.
export const CAMERA_HOSTS: Record<number, string> = {
    1: '192.168.88.50', 2: '192.168.88.51', 3: '192.168.88.52', 4: '192.168.88.53',
    5: '192.168.88.54', 6: '192.168.88.55', 7: '192.168.88.56', 8: '192.168.88.57',
    9: '192.168.88.58', 10: '192.168.88.59', 11: '192.168.88.165', 12: '192.168.88.167',
};

const DEFAULT_CAMERAS: CameraChannel[] = Object.keys(CAMERA_HOSTS).map(Number).map(channel => ({
    channel,
    name: `Camera ${channel}`,
}));

/** Static list (default names). Kept for the per-server GET /cameras. */
export const CAMERAS: CameraChannel[] = DEFAULT_CAMERAS;

export const MAX_CAMERA_NAME_LENGTH = 40;

// Outside the git checkout so a deploy never touches it.
const NAMES_FILE = process.env.CAMERA_NAMES_FILE || path.resolve(process.cwd(), '..', 'camera-names.json');

function readNames(): Record<string, string> {
    try {
        const parsed = JSON.parse(fs.readFileSync(NAMES_FILE, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

/** The cameras with any names people have given them. */
export function camerasWithNames(): CameraChannel[] {
    const names = readNames();
    return DEFAULT_CAMERAS.map(c => ({
        channel: c.channel,
        name: typeof names[c.channel] === 'string' && names[c.channel].trim() ? names[c.channel] : c.name,
    }));
}

/** Saves a camera's name; an empty name puts the default back. */
export function renameCamera(channel: number, name: string): CameraChannel[] {
    const names = readNames();
    const clean = name.replace(/\s+/g, ' ').trim().slice(0, MAX_CAMERA_NAME_LENGTH);
    if (clean) names[channel] = clean;
    else delete names[channel];
    const tmp = `${NAMES_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(names, null, 2));
    fs.renameSync(tmp, NAMES_FILE);
    return camerasWithNames();
}

export const streamName = (channel: number, hd = false) => `cam${channel}${hd ? '_hd' : ''}`;
