// Camera menu (CAMERA_ROLES in cameraController). See cameraController for how streams are authorised.
import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware';
import * as camera from '../controllers/cameraController';

const router = Router();

// Called by nginx (auth_request), not by the browser: it carries a stream ticket, not a login token.
router.get('/authorize', camera.authorizeStream);

// School-side (ticket in X-Camera-Ticket, reached via /camera-stream/site/): names, rename, pan/tilt.
router.get('/site/list', camera.siteList);
router.post('/site/rename', camera.siteRename);
router.post('/site/ptz', camera.sitePtz);

router.get('/', authenticate, camera.listCameras);
router.get('/stream-ticket', authenticate, camera.getStreamTicket);

export default router;
