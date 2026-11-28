// Pan/tilt for the school's Imou cameras over ONVIF (port 80, /onvif/ptz_service).
//
// The cameras only offer continuous moves (no zoom, no presets): the page sends a
// direction while a button is held and repeats it, and every move carries a short
// timeout so a camera stops by itself if the "stop" never arrives (closed tab, lost
// connection).

import crypto from 'crypto';
import http from 'http';

const USER = process.env.CAMERA_ONVIF_USER || 'admin';
const PASSWORD = process.env.CAMERA_ONVIF_PASSWORD || '';
const PROFILE = 'Profile000';
const MOVE_TIMEOUT = 'PT2S';

function securityHeader(): string {
    const nonce = crypto.randomBytes(16);
    const created = new Date().toISOString();
    const digest = crypto.createHash('sha1')
        .update(Buffer.concat([nonce, Buffer.from(created), Buffer.from(PASSWORD)]))
        .digest('base64');
    return '<s:Header><Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">'
        + `<UsernameToken><Username>${USER}</Username>`
        + `<Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password>`
        + `<Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</Nonce>`
        + `<Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</Created>`
        + '</UsernameToken></Security></s:Header>';
}

function soap(host: string, body: string): Promise<void> {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">${securityHeader()}<s:Body>${body}</s:Body></s:Envelope>`;
    return new Promise((resolve, reject) => {
        const req = http.request({
            host, port: 80, path: '/onvif/ptz_service', method: 'POST', timeout: 4000,
            headers: { 'Content-Type': 'application/soap+xml; charset=utf-8', 'Content-Length': Buffer.byteLength(xml) },
        }, res => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => {
                if (res.statusCode === 200 && !/<s:Fault>/.test(data)) resolve();
                else reject(new Error(`camera answered ${res.statusCode}: ${(data.match(/<s:Text[^>]*>([^<]+)/) || [])[1] || ''}`));
            });
        });
        req.on('timeout', () => req.destroy(new Error('camera did not answer')));
        req.on('error', reject);
        req.end(xml);
    });
}

const clamp = (v: number) => Math.max(-1, Math.min(1, Number.isFinite(v) ? v : 0));

/** Moves at speed (x = pan, y = tilt, each -1..1); 0,0 stops. */
export function ptzMove(host: string, x: number, y: number): Promise<void> {
    const px = clamp(x), py = clamp(y);
    if (px === 0 && py === 0) {
        return soap(host, `<Stop xmlns="http://www.onvif.org/ver20/ptz/wsdl"><ProfileToken>${PROFILE}</ProfileToken><PanTilt>true</PanTilt><Zoom>false</Zoom></Stop>`);
    }
    return soap(host, '<ContinuousMove xmlns="http://www.onvif.org/ver20/ptz/wsdl">'
        + `<ProfileToken>${PROFILE}</ProfileToken>`
        + `<Velocity><PanTilt x="${px.toFixed(2)}" y="${py.toFixed(2)}" xmlns="http://www.onvif.org/ver10/schema"/></Velocity>`
        + `<Timeout>${MOVE_TIMEOUT}</Timeout></ContinuousMove>`);
}

export const ptzConfigured = () => PASSWORD !== '';
