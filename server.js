// PikTalk Express & Socket.IO Server
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const os = require('os');
const compression = require('compression');
const db = require('./db');

// Load local .env file if it exists (built-in parser to avoid npm dependencies)
try {
    const fs = require('fs');
    if (fs.existsSync('.env')) {
        const env = fs.readFileSync('.env', 'utf8');
        env.split('\n').forEach(line => {
            const parts = line.split('=');
            if (parts.length >= 2) {
                const key = parts[0].trim();
                const val = parts.slice(1).join('=').trim().replace(/^['"]|['"]$/g, '');
                process.env[key] = val;
            }
        });
    }
} catch(e) {}

const app = express();
// Apply express.json() only to non-upload routes — the chunked upload endpoints
// stream raw binary bodies via req.pipe() and must NOT be parsed by body-parser.
app.use((req, res, next) => {
    if (req.path.startsWith('/upload')) return next();
    express.json({ limit: '10mb' })(req, res, next);
});
const server = http.createServer(app);
const io = new Server(server, {
    maxHttpBufferSize: 1e8, // 100 MB limit for large photos
    transports: ['websocket', 'polling'],
    allowUpgrades: true,
    perMessageDeflate: false, // Disables deflate buffer lag for instant sub-10ms delivery
    httpCompression: false,
    pingTimeout: 60000,     // Increased: Render WebSocket proxy can be slow to respond
    pingInterval: 25000,    // Standard interval
    cors: { origin: '*' }
});

const PORT = process.env.PORT || 3000;

// Enable gzip compression for faster load times
app.use(compression());

// Security, CORS, and caching-friendly headers
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Content-Length, Authorization');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Vary', 'Accept-Encoding');
    if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
    }
    next();
});

// Health check endpoint for keep-alive and monitoring
app.get('/ping', (req, res) => {
    res.status(200).json({ status: 'ok', timestamp: new Date() });
});

// ── Disk-based Chunked File Upload System ────────────────────────────────────
// Each file is split into 5 MB chunks by the client and POSTed individually.
// Chunks are streamed to /tmp/piktalk_files on disk — no memory buffering.
// After all chunks arrive, the server concatenates them into the final file.
// This bypasses Render's HTTP proxy body-size limits and the 512 MB RAM cap.
const _fs = require('fs');
const _path = require('path');

const UPLOAD_DIR = _path.join(os.tmpdir(), 'piktalk_files');
try { _fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch(e) {}

const FILE_META = {};        // fileId → { name, type, size, filePath, expires }
const UPLOAD_SESSIONS = {};  // sessionId → { name, type, totalChunks, receivedChunks, expires }
const FILE_TTL = 2 * 60 * 60 * 1000; // 2 hours

function cleanExpiredFiles() {
    const now = Date.now();
    for (const id of Object.keys(FILE_META)) {
        if (FILE_META[id].expires <= now) {
            try { _fs.unlinkSync(FILE_META[id].filePath); } catch(e) {}
            delete FILE_META[id];
        }
    }
}

// 1. Init upload session — client calls this first to get a sessionId
app.post('/upload/init', (req, res) => {
    try {
        const name = decodeURIComponent(req.query.name || 'file');
        const type = decodeURIComponent(req.query.type || 'application/octet-stream');
        const size = parseInt(req.query.size || '0', 10);
        const totalChunks = parseInt(req.query.chunks || '1', 10);
        const sessionId = uuidv4();
        UPLOAD_SESSIONS[sessionId] = { name, type, size, totalChunks, receivedChunks: 0, expires: Date.now() + FILE_TTL };
        setTimeout(() => { delete UPLOAD_SESSIONS[sessionId]; }, FILE_TTL);
        console.log(`[upload] init session=${sessionId} name=${name} chunks=${totalChunks} size=${size}`);
        res.json({ sessionId });
    } catch(e) {
        console.error('[upload] init error:', e);
        res.status(500).json({ error: 'Init failed: ' + e.message });
    }
});

// 2. Receive a chunk — streams directly to disk, no memory buffering
app.post('/upload/chunk', (req, res) => {
    const sessionId = req.query.sessionId;
    const chunkIndex = parseInt(req.query.i || '0', 10);
    const session = UPLOAD_SESSIONS[sessionId];
    if (!session) {
        console.error(`[upload] chunk: session not found: ${sessionId}`);
        return res.status(404).json({ error: 'Session not found' });
    }
    const chunkPath = _path.join(UPLOAD_DIR, `${sessionId}_${chunkIndex}`);
    const ws = _fs.createWriteStream(chunkPath);
    req.setTimeout(300000); // 5 min per chunk
    req.pipe(ws);
    ws.on('finish', () => {
        session.receivedChunks++;
        console.log(`[upload] chunk ${chunkIndex}/${session.totalChunks - 1} session=${sessionId}`);
        res.json({ ok: true, received: session.receivedChunks });
    });
    ws.on('error', (e) => {
        console.error('Chunk write error:', e);
        if (!res.headersSent) res.status(500).json({ error: 'Write failed' });
    });
    req.on('error', (e) => {
        console.error('Chunk req error:', e);
        ws.destroy();
    });
});

// 3. Finalize — concatenate chunks into final file on disk
app.post('/upload/finalize', async (req, res) => {
    const sessionId = req.query.sessionId;
    const session = UPLOAD_SESSIONS[sessionId];
    if (!session) return res.status(404).json({ error: 'Session not found' });
    if (session.receivedChunks < session.totalChunks) {
        return res.status(400).json({ error: 'Missing chunks', expected: session.totalChunks, got: session.receivedChunks });
    }
    cleanExpiredFiles();
    const fileId = uuidv4();
    const finalPath = _path.join(UPLOAD_DIR, fileId);
    const ws = _fs.createWriteStream(finalPath);
    try {
        for (let i = 0; i < session.totalChunks; i++) {
            const chunkPath = _path.join(UPLOAD_DIR, `${sessionId}_${i}`);
            await new Promise((resolve, reject) => {
                const rs = _fs.createReadStream(chunkPath);
                rs.on('error', reject);
                rs.on('end', resolve);
                rs.pipe(ws, { end: false });
            });
            try { _fs.unlinkSync(chunkPath); } catch(e) {}
        }
        ws.end();
        await new Promise((resolve, reject) => { ws.on('finish', resolve); ws.on('error', reject); });
        FILE_META[fileId] = { name: session.name, type: session.type, size: session.size, filePath: finalPath, expires: Date.now() + FILE_TTL };
        setTimeout(() => { delete FILE_META[fileId]; try { _fs.unlinkSync(finalPath); } catch(e) {} }, FILE_TTL);
        delete UPLOAD_SESSIONS[sessionId];
        console.log(`[upload] finalized fileId=${fileId} name=${session.name} size=${session.size}`);
        res.json({ fileId, url: `/file/${fileId}`, name: session.name, size: session.size, type: session.type });
    } catch(e) {
        console.error('Finalize error:', e);
        try { ws.destroy(); _fs.unlinkSync(finalPath); } catch(ex) {}
        res.status(500).json({ error: 'Assembly failed: ' + e.message });
    }
});

// 4. Serve file from disk — streams to client
app.get('/file/:id', (req, res) => {
    const meta = FILE_META[req.params.id];
    if (!meta || Date.now() > meta.expires) return res.status(404).json({ error: 'File not found or expired' });
    if (!_fs.existsSync(meta.filePath)) return res.status(404).json({ error: 'File not on disk' });
    const safeName = encodeURIComponent(meta.name).replace(/'/g, '%27');
    res.setHeader('Content-Type', meta.type);
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${safeName}`);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(meta.filePath);
});
// ─────────────────────────────────────────────────────────────────────────────

const https = require('https');

function sendTwilioSMS(accountSid, authToken, from, to, body) {
    return new Promise((resolve, reject) => {
        const postData = new URLSearchParams({ To: to, From: from, Body: body }).toString();
        const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
        const options = {
            hostname: 'api.twilio.com',
            port: 443,
            path: `/2010-04-01/Accounts/${accountSid}/Messages.json`,
            method: 'POST',
            headers: {
                'Authorization': `Basic ${auth}`,
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': Buffer.byteLength(postData)
            }
        };

        const req = https.request(options, (res) => {
            let chunk = '';
            res.on('data', (d) => { chunk += d; });
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(chunk);
                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        resolve(parsed);
                    } else {
                        reject(new Error(parsed.message || 'Twilio request failed'));
                    }
                } catch (e) {
                    reject(e);
                }
            });
        });

        req.on('error', (e) => { reject(e); });
        req.write(postData);
        req.end();
    });
}

// POST endpoint to trigger actual SMS sending
app.post('/api/send-otp', async (req, res) => {
    const { phone, otp } = req.body;
    if (!phone || !otp) {
        return res.status(400).json({ error: 'Missing phone or otp' });
    }

    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const authToken = process.env.TWILIO_AUTH_TOKEN;
    const fromNumber = process.env.TWILIO_FROM_NUMBER;

    if (!accountSid || !authToken || !fromNumber) {
        console.warn('Twilio credentials not configured. Printing OTP to server log:');
        console.log(`[OTP Verification] Code for ${phone}: ${otp}`);
        return res.status(200).json({ 
            success: true, 
            demoMode: true, 
            message: 'OTP printed to server logs (Twilio env variables not configured on Render).' 
        });
    }

    try {
        const bodyText = `Your PikTalk verification code is: ${otp}`;
        const result = await sendTwilioSMS(accountSid, authToken, fromNumber, phone, bodyText);
        return res.status(200).json({ success: true, sid: result.sid });
    } catch (err) {
        console.error('Error calling Twilio API:', err);
        return res.status(500).json({ error: err.message || 'Twilio failed to send SMS' });
    }
});

// POST endpoint to translate text between languages (multilingual support)
app.post('/api/translate', async (req, res) => {
    const { text, targetLang, sourceLang } = req.body;
    if (!text || !targetLang) {
        return res.status(400).json({ error: 'Missing text or targetLang' });
    }

    try {
        const src = (!sourceLang || sourceLang === 'auto') ? 'autodetect' : sourceLang;
        const tgt = targetLang;
        const langPair = `${src}|${tgt}`;
        const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(String(text).substring(0, 1000))}&langpair=${encodeURIComponent(langPair)}`;

        https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } }, (apiRes) => {
            let data = '';
            apiRes.on('data', chunk => data += chunk);
            apiRes.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    if (parsed && parsed.responseData && parsed.responseData.translatedText) {
                        return res.json({
                            success: true,
                            translatedText: parsed.responseData.translatedText,
                            targetLang: tgt,
                            sourceLang: src
                        });
                    }
                    return res.status(500).json({ error: 'Translation response invalid' });
                } catch(e) {
                    return res.status(500).json({ error: e.message });
                }
            });
        }).on('error', (e) => {
            res.status(500).json({ error: e.message });
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Serve static files with robust caching headers
app.use(express.static(path.join(__dirname, 'public'), {
    maxAge: '7d',   // Cache CSS/JS/images for 7 days (versioned via ?v=N)
    etag: true,     // ETags allow 304 Not Modified on repeat visits
    lastModified: true,
    setHeaders: (res, filePath) => {
        // HTML: never cache — always serve the latest version
        if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else {
            // Versioned assets (CSS, JS, images, fonts) — cache immutably for 7 days
            res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
        }
    }
}));

// ══════════════════════════════════════════════════════════════
// CROSS-DEVICE MULTI-POSE FACE REGISTRY (server-side store)
// ══════════════════════════════════════════════════════════════

// Map: faceUserId -> { faceUserId, descriptor: number[], descriptors: number[][], nickname, profilePic, updatedAt }
const faceRegistry = new Map();

const FACE_MATCH_THRESHOLD        = 0.455; // calibrated for ROI-aligned + L2-normalized 128-d descriptors across poses/expressions
const FACE_MARGIN_MATCH_THRESHOLD = 0.478; // extended boundary only when margin over 2nd closest user is clear
const FACE_MARGIN_MIN_GAP         = 0.09;  // minimum gap to 2nd closest person for margin match
const FACE_MAX_EXEMPLARS          = 10;    // max distinct pose/expression/camera exemplars per user
const FACE_EXEMPLAR_COHESION_MAX  = 0.50;  // reject corrupted outliers unrelated to anchor pose
const FACE_EXEMPLAR_DUP_DIST      = 0.11;  // skip near-identical exemplars so gallery stays diverse
const FACE_NAMED_DEDUP_DIST       = 0.28;  // auto-merge two named entries only when clearly identical person

// L2-normalize a 128-dim descriptor array; returns null if invalid
function normalizeDescriptor(desc) {
    if (!Array.isArray(desc) || desc.length !== 128) return null;
    let normSq = 0;
    const out = new Array(128);
    for (let i = 0; i < 128; i++) {
        const v = Number(desc[i]);
        if (!Number.isFinite(v)) return null;
        out[i] = v;
        normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (norm <= 1e-8) return null;
    for (let i = 0; i < 128; i++) out[i] /= norm;
    return out;
}

// Euclidean distance between two equal-length number arrays
function euclidDist(a, b) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
        const d = a[i] - b[i];
        sum += d * d;
    }
    return Math.sqrt(sum);
}

// Compute L2-normalized centroid across a gallery of descriptors
function computeCentroidDescriptor(samples) {
    if (!samples || samples.length === 0) return null;
    if (samples.length === 1) return normalizeDescriptor(samples[0]);
    const sum = new Array(128).fill(0);
    let count = 0;
    for (const s of samples) {
        const n = normalizeDescriptor(s);
        if (!n) continue;
        for (let i = 0; i < 128; i++) sum[i] += n[i];
        count++;
    }
    if (count === 0) return null;
    for (let i = 0; i < 128; i++) sum[i] /= count;
    return normalizeDescriptor(sum);
}

// Merge existing and incoming pose exemplars, keeping anchor + up to FACE_MAX_EXEMPLARS diverse poses
function mergeExemplarGalleries(existingList, incomingList) {
    const gallery = [];
    const addIfValid = (raw) => {
        const vec = normalizeDescriptor(raw);
        if (!vec) return;
        if (gallery.length === 0) {
            gallery.push(vec);
            return;
        }
        // Reject extreme outlier relative to anchor
        if (euclidDist(gallery[0], vec) >= FACE_EXEMPLAR_COHESION_MAX) return;
        // Skip near-duplicates to preserve pose/angle/expression diversity
        const tooClose = gallery.some(e => euclidDist(e, vec) < FACE_EXEMPLAR_DUP_DIST);
        if (tooClose) return;
        if (gallery.length >= FACE_MAX_EXEMPLARS) {
            // Keep anchor at index 0, rotate oldest non-anchor pose
            gallery.splice(1, 1);
        }
        gallery.push(vec);
    };

    if (Array.isArray(existingList)) existingList.forEach(addIfValid);
    if (Array.isArray(incomingList)) incomingList.forEach(addIfValid);
    return gallery;
}

// Score how closely a user's multi-pose gallery matches one or more scan query descriptors
function scoreEntryAgainstQueries(entry, queryDescs) {
    const gallery = [];
    if (Array.isArray(entry.descriptors)) {
        for (const d of entry.descriptors) {
            const n = normalizeDescriptor(d);
            if (n) gallery.push(n);
        }
    }
    const centroid = normalizeDescriptor(entry.descriptor);
    if (gallery.length === 0 && centroid) gallery.push(centroid);
    if (gallery.length === 0) return Infinity;

    let bestQueryScore = Infinity;
    for (const q of queryDescs) {
        let min1 = Infinity;
        let min2 = Infinity;
        for (const ex of gallery) {
            const d = euclidDist(ex, q);
            if (d < min1) {
                min2 = min1;
                min1 = d;
            } else if (d < min2) {
                min2 = d;
            }
        }
        const cDist = centroid ? euclidDist(centroid, q) : min1;
        let score = min1;
        if (gallery.length >= 2 && Number.isFinite(min2)) {
            const support = Math.min((min1 + min2) / 2, cDist);
            score = min1 * 0.72 + support * 0.28;
        }
        if (score < bestQueryScore) bestQueryScore = score;
    }
    return bestQueryScore;
}

// Load faces from database on startup with safe deduplication
async function initFaceRegistry() {
    try {
        const saved = await db.getFaces();
        for (const f of saved) {
            const normMain = normalizeDescriptor(f.descriptor);
            const gallery = mergeExemplarGalleries(f.descriptors, normMain ? [normMain] : []);
            const centroid = computeCentroidDescriptor(gallery) || normMain;
            if (!centroid) continue;

            let duplicateId = null;
            for (const [existingId, entry] of faceRegistry.entries()) {
                if (entry.descriptor && euclidDist(entry.descriptor, centroid) < FACE_NAMED_DEDUP_DIST) {
                    duplicateId = existingId;
                    break;
                }
            }

            if (duplicateId) {
                console.log(`👤 Merging duplicate face in database: ${f.faceUserId} into ${duplicateId}`);
                const existing = faceRegistry.get(duplicateId);
                if (!existing.nickname && f.nickname) existing.nickname = f.nickname;
                if (!existing.profilePic && f.profilePic) existing.profilePic = f.profilePic;
                existing.descriptors = mergeExemplarGalleries(existing.descriptors, gallery);
                existing.descriptor = computeCentroidDescriptor(existing.descriptors) || existing.descriptor;
                try { await db.deleteFace(f.faceUserId); } catch(e) {}
            } else {
                faceRegistry.set(f.faceUserId, {
                    faceUserId: f.faceUserId,
                    descriptor: centroid,
                    descriptors: gallery,
                    nickname: f.nickname || '',
                    profilePic: f.profilePic || null,
                    updatedAt: Date.now()
                });
            }
        }
        console.log(`👤 Loaded ${faceRegistry.size} faces from database.`);
    } catch (e) {
        console.error("Failed to initialize face registry from database:", e);
    }
}
initFaceRegistry();

// POST /api/face/register  — save or update a multi-pose face profile
app.post('/api/face/register', async (req, res) => {
    const { faceUserId, descriptor, descriptors, nickname, profilePic } = req.body || {};
    const normMain = normalizeDescriptor(descriptor);
    const incomingRaw = Array.isArray(descriptors) ? descriptors.slice(0, FACE_MAX_EXEMPLARS) : [];
    if (!faceUserId || (!normMain && incomingRaw.length === 0)) {
        return res.status(400).json({ error: 'Invalid payload' });
    }

    const incomingGallery = mergeExemplarGalleries(incomingRaw, normMain ? [normMain] : []);
    if (incomingGallery.length === 0) {
        return res.status(400).json({ error: 'Invalid descriptor array' });
    }
    const checkVec = computeCentroidDescriptor(incomingGallery) || incomingGallery[0];

    const existingSelf = faceRegistry.get(faceUserId);
    let mergedDescriptors = mergeExemplarGalleries(existingSelf ? existingSelf.descriptors : [], incomingGallery);
    let finalNickname = (typeof nickname === 'string' && nickname.trim()) ? nickname.trim() : (existingSelf ? existingSelf.nickname : '');
    let finalPic = profilePic || (existingSelf ? existingSelf.profilePic : null);

    // Deduplicate only clearly identical entries or unnamed ghost records from aborted scans
    for (const [existingId, entry] of faceRegistry.entries()) {
        if (existingId === faceUserId || !entry.descriptor) continue;
        const dist = scoreEntryAgainstQueries(entry, [checkVec]);
        const isUnnamedGhost = !entry.nickname || !entry.nickname.trim();
        const mergeLimit = isUnnamedGhost ? 0.40 : FACE_NAMED_DEDUP_DIST;
        if (dist < mergeLimit) {
            console.log(`👤 Merging duplicate face on server: removing ${existingId} ("${entry.nickname}") into ${faceUserId} ("${finalNickname}") [dist=${dist.toFixed(3)}]`);
            mergedDescriptors = mergeExemplarGalleries(mergedDescriptors, entry.descriptors || [entry.descriptor]);
            if (!finalNickname && entry.nickname) finalNickname = entry.nickname;
            if (!finalPic && entry.profilePic) finalPic = entry.profilePic;
            faceRegistry.delete(existingId);
            try { await db.deleteFace(existingId); } catch(e) {}
        }
    }

    const finalCentroid = computeCentroidDescriptor(mergedDescriptors) || checkVec;
    faceRegistry.set(faceUserId, {
        faceUserId,
        descriptor: finalCentroid,
        descriptors: mergedDescriptors,
        nickname: finalNickname || '',
        profilePic: finalPic || null,
        updatedAt: Date.now()
    });
    try {
        await db.saveFace(faceUserId, finalCentroid, finalNickname || '', finalPic || null, mergedDescriptors);
    } catch (e) {
        console.error("Failed to save face profile to database:", e);
    }
    res.json({ ok: true, exemplarCount: mergedDescriptors.length, descriptors: mergedDescriptors, descriptor: finalCentroid });
});

// POST /api/face/match  — find nearest registered face across multi-pose gallery
app.post('/api/face/match', (req, res) => {
    const { descriptor, descriptors } = req.body || {};
    const queryDescs = [];
    const normMain = normalizeDescriptor(descriptor);
    if (normMain) queryDescs.push(normMain);
    if (Array.isArray(descriptors)) {
        for (const d of descriptors.slice(0, 5)) {
            const n = normalizeDescriptor(d);
            if (n) queryDescs.push(n);
        }
    }
    if (queryDescs.length === 0) {
        return res.status(400).json({ error: 'Invalid descriptor' });
    }

    let best = null;
    let bestDist = Infinity;
    let secondBestDist = Infinity;
    let candidateCount = 0;

    for (const entry of faceRegistry.values()) {
        // Only match profiles that have a valid descriptor and a non-empty registered nickname
        if (!entry.descriptor || !entry.nickname || !entry.nickname.trim()) continue;
        candidateCount++;
        const d = scoreEntryAgainstQueries(entry, queryDescs);
        if (d < bestDist) {
            secondBestDist = bestDist;
            bestDist = d;
            best = entry;
        } else if (d < secondBestDist) {
            secondBestDist = d;
        }
    }

    const clearMargin = (candidateCount >= 2 && (secondBestDist - bestDist) >= FACE_MARGIN_MIN_GAP);
    const accepted = best && (
        bestDist < FACE_MATCH_THRESHOLD ||
        (clearMargin && bestDist < FACE_MARGIN_MATCH_THRESHOLD)
    );

    if (accepted) {
        res.json({
            matched: true,
            faceUserId: best.faceUserId,
            nickname: best.nickname,
            profilePic: best.profilePic,
            distance: bestDist,
            descriptor: best.descriptor,
            descriptors: best.descriptors || [best.descriptor]
        });
    } else {
        res.json({ matched: false, bestDistance: Number.isFinite(bestDist) ? bestDist : null });
    }
});

// POST /api/face/delete  — remove registered face credentials if requested by user
app.post('/api/face/delete', async (req, res) => {
    const { faceUserId } = req.body || {};
    if (!faceUserId) return res.status(400).json({ error: 'Missing faceUserId' });
    faceRegistry.delete(faceUserId);
    try { await db.deleteFace(faceUserId); } catch(e) {}
    res.json({ ok: true });
});

// Route for homepage
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Route for chat rooms - serve the same index.html
app.get('/chat/:roomID', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Store users and their rooms
const users = {};
const rooms = {}; // roomID -> { adminSocketId }
// In-memory message buffer — last 50 messages per room (all types)
const roomMessages = {};
const ROOM_MSG_LIMIT = 50;
let networkIP = '0.0.0.0';

function updateNetworkIP() {
    const interfaces = os.networkInterfaces();
    let preferredIP = null;
    
    for (const devName in interfaces) {
        const iface = interfaces[devName];
        for (let i = 0; i < iface.length; i++) {
            const alias = iface[i];
            if (alias.family === 'IPv4' && alias.address !== '127.0.0.1' && !alias.internal) {
                // Prioritize common local network ranges
                if (alias.address.startsWith('192.168.') || 
                    alias.address.startsWith('10.') || 
                    alias.address.startsWith('172.')) {
                    networkIP = alias.address;
                    return networkIP;
                }
                preferredIP = alias.address;
            }
        }
    }
    networkIP = preferredIP || '0.0.0.0';
    return networkIP;
}

// Initial IP detection
updateNetworkIP();

function sendRoomUsers(roomID) {
    const roomUsers = Object.entries(users)
        .filter(([id, u]) => u.roomID === roomID)
        .map(([id, u]) => ({
            id: id,
            nickname: u.nickname,
            profilePic: u.profilePic,
            isAdmin: rooms[roomID] && rooms[roomID].adminSocketId === id
        }));
    io.to(roomID).emit('room-users', roomUsers);
}

io.on('connection', (socket) => {
    console.log('A user connected:', socket.id);
    
    // Send network IP to help with link sharing
    socket.emit('ip-info', { ip: networkIP, port: PORT });

    socket.on('join-room', async ({ roomID, nickname, profilePic, userId, password }) => {
        const cleanRoomID = String(roomID).trim();
        
        // If room already exists, check password
        if (rooms[cleanRoomID] && rooms[cleanRoomID].password) {
            if (rooms[cleanRoomID].password !== password) {
                socket.emit('join-failed', { reason: 'invalid-password' });
                return;
            }
        }

        socket.join(cleanRoomID);
        users[socket.id] = { roomID: cleanRoomID, nickname, profilePic, userId: userId || null };
        console.log(`${nickname} joined room: ${cleanRoomID}`);

        // Designate admin if room has no admin yet
        if (!rooms[cleanRoomID]) {
            rooms[cleanRoomID] = { 
                adminSocketId: socket.id, 
                password: password || null,
                adminUserId: userId || null,
                adminNickname: nickname || null
            };
            await db.saveRoom(cleanRoomID, socket.id, password || null, userId || null, nickname || null);
            console.log(`Admin designated for room ${cleanRoomID}: ${nickname} (${socket.id}) with password set: ${!!password}`);
        } else if (!rooms[cleanRoomID].adminSocketId) {
            rooms[cleanRoomID].adminSocketId = socket.id;
            rooms[cleanRoomID].adminUserId = userId || null;
            rooms[cleanRoomID].adminNickname = nickname || null;
            await db.saveRoom(cleanRoomID, socket.id, rooms[cleanRoomID].password || null, userId || null, nickname || null);
            console.log(`Admin designated for room ${cleanRoomID}: ${nickname} (${socket.id})`);
        }

        // Save profile with roomId and admin status now that we know the admin
        if (userId) {
            const isAdmin = rooms[cleanRoomID] && rooms[cleanRoomID].adminSocketId === socket.id;
            await db.saveProfile(userId, nickname, profilePic, cleanRoomID, isAdmin);
        }

        // Notify others in the room
        socket.to(cleanRoomID).emit('system-message', {
            message: `${nickname} has joined the chat`
        });

        // Send updated users list to all users in the room
        sendRoomUsers(cleanRoomID);

        // Send buffered message history to the joining/reconnecting user
        if (roomMessages[cleanRoomID] && roomMessages[cleanRoomID].length > 0) {
            socket.emit('room-history', { messages: roomMessages[cleanRoomID] });
        } else {
            // In-memory buffer is empty (server restarted) — load from DB
            try {
                const dbMsgs = await db.getMessages(cleanRoomID, 50);
                if (dbMsgs && dbMsgs.length > 0) {
                    // Warm the in-memory buffer too
                    roomMessages[cleanRoomID] = dbMsgs.slice(-ROOM_MSG_LIMIT);
                    socket.emit('room-history', { messages: dbMsgs });
                }
            } catch(e) {
                console.error('[db] getMessages error:', e);
            }
        }

        // Tell the admin directly that they are the admin (with password)
        if (rooms[cleanRoomID] && rooms[cleanRoomID].adminSocketId === socket.id) {
            socket.emit('you-are-admin', { password: rooms[cleanRoomID].password || null });
        }
    });

    socket.on('request-room-users', ({ roomID }) => {
        const targetRoomID = String(roomID || (users[socket.id] && users[socket.id].roomID) || '').trim();
        if (targetRoomID) {
            sendRoomUsers(targetRoomID);
        }
    });

    socket.on('check-room-id-available', ({ roomID }) => {
        const cleanRoomID = String(roomID).trim();
        const exists = rooms[cleanRoomID] !== undefined;
        socket.emit('room-id-available-checked', { roomID: cleanRoomID, available: !exists });
    });

    socket.on('check-room', ({ roomID }) => {
        const cleanRoomID = String(roomID).trim();
        const room = rooms[cleanRoomID];
        if (room) {
            const hasPassword = !!room.password;
            socket.emit('room-checked', { roomID: cleanRoomID, exists: true, hasPassword });
        } else {
            socket.emit('room-checked', { roomID: cleanRoomID, exists: false });
        }
    });

    socket.on('verify-password', ({ roomID, password }) => {
        const cleanRoomID = String(roomID).trim();
        const room = rooms[cleanRoomID];
        if (room) {
            const hasPassword = !!room.password;
            if (!hasPassword) {
                socket.emit('password-verified', { roomID: cleanRoomID, success: true });
            } else {
                const success = room.password === password;
                socket.emit('password-verified', { roomID: cleanRoomID, success });
            }
        } else {
            socket.emit('password-verified', { roomID: cleanRoomID, success: false, reason: 'room-not-found' });
        }
    });

    socket.on('get-profile', async ({ userId }) => {
        if (!userId) return;
        const profile = await db.getProfile(userId);
        socket.emit('profile-data', profile || null);
    });

    socket.on('save-profile', async ({ userId, nickname, profilePic, roomId, isAdmin }) => {
        if (!userId || !nickname) return;
        const saved = await db.saveProfile(userId, nickname, profilePic, roomId || null, isAdmin !== undefined ? isAdmin : null);
        socket.emit('profile-saved', saved);
    });

    socket.on('send-message', async (data) => {
        const user = users[socket.id];
        const roomID = (data && data.roomID) || (user && user.roomID);
        if (roomID) {
            const cleanRoomID = String(roomID).trim();
            socket.join(cleanRoomID);
            const effectiveMsgId = (data && (data.msgId || data.messageId)) ? (data.msgId || data.messageId) : uuidv4();
            const messageData = {
                msgId: effectiveMsgId,
                messageId: effectiveMsgId,
                id: socket.id,
                senderId: socket.id,
                nickname: (data && data.nickname) || (user && user.nickname) || 'Anonymous',
                message: data.message || '',
                image: data.image || null,
                file: data.file || null,
                poll: data.poll || null,
                location: data.location || null,
                audio: data.audio || null,
                audioDuration: data.audioDuration || null,
                profilePic: (data && data.profilePic) || (user && user.profilePic) || null,
                replyTo: data.replyTo || null,
                time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                timestamp: (data && data.timestamp) || Date.now()
            };
            io.to(cleanRoomID).emit('receive-message', messageData);
            // Store a lightweight copy in room buffer (strip base64 blobs so history payloads stay small)
            if (!roomMessages[cleanRoomID]) roomMessages[cleanRoomID] = [];
            const historyEntry = Object.assign({}, messageData);
            // Keep file/image metadata but remove the raw base64 data to prevent huge payloads
            if (historyEntry.file && historyEntry.file.data) {
                historyEntry.file = { name: historyEntry.file.name, size: historyEntry.file.size, type: historyEntry.file.type, url: historyEntry.file.url || null };
            }
            if (historyEntry.image && typeof historyEntry.image === 'string' && historyEntry.image.length > 500) {
                historyEntry.image = null; // images are re-sent in real-time; skip from history
            }
            if (historyEntry.audio && historyEntry.audio.data) {
                historyEntry.audio = { duration: historyEntry.audio.duration || null, data: null };
            }
            roomMessages[cleanRoomID].push(historyEntry);
            if (roomMessages[cleanRoomID].length > ROOM_MSG_LIMIT) roomMessages[cleanRoomID].shift();

            // Persist to database (non-blocking, best-effort)
            db.saveMessage(cleanRoomID, historyEntry).catch(e => console.error('[db] saveMessage error:', e));
        }
    });

    // Real-time Poll Voting
    socket.on('vote-poll', ({ msgId, optionIndex, roomID }) => {
        const user = users[socket.id];
        const rID = (user && user.roomID) || roomID;
        if (rID && msgId && optionIndex !== undefined) {
            const cleanRoomID = String(rID).trim();
            io.to(cleanRoomID).emit('poll-voted', {
                msgId,
                optionIndex,
                userId: socket.id,
                nickname: (user && user.nickname) || 'Anonymous'
            });
        }
    });

    // Real-time emoji reactions — relay to room members
    socket.on('toggle-reaction', ({ msgId, emoji, previousEmoji, action }) => {
        const user = users[socket.id];
        if (user && msgId && emoji && user.roomID) {
            const cleanRoomID = String(user.roomID).trim();
            socket.to(cleanRoomID).emit('reaction-toggled', {
                msgId,
                emoji,
                socketId: socket.id,
                nickname: user.nickname,
                profilePic: user.profilePic || null,
                previousEmoji: previousEmoji || null,
                action: action || 'toggle'
            });
        }
    });

    socket.on('typing', (data) => {
        const user = users[socket.id];
        const roomID = (data && data.roomID) || (user && user.roomID);
        const nickname = (user && user.nickname) || (data && data.nickname) || 'Someone';
        const profilePic = (user && user.profilePic) || (data && data.profilePic) || null;
        if (roomID) {
            const cleanRoomID = String(roomID).trim();
            socket.to(cleanRoomID).emit('user-typing', { nickname, profilePic });
        }
    });

    socket.on('stop-typing', (data) => {
        const user = users[socket.id];
        const roomID = (data && data.roomID) || (user && user.roomID);
        if (roomID) {
            const cleanRoomID = String(roomID).trim();
            socket.to(cleanRoomID).emit('user-stop-typing');
        }
    });

    socket.on('voice-recording-start', (data) => {
        const user = users[socket.id];
        const roomID = (data && data.roomID) || (user && user.roomID);
        const nickname = (data && data.nickname) || (user && user.nickname) || 'Someone';
        const profilePic = (user && user.profilePic) || (data && data.profilePic) || null;
        if (roomID) {
            const cleanRoomID = String(roomID).trim();
            socket.to(cleanRoomID).emit('user-voice-recording', { nickname, profilePic });
        }
    });

    socket.on('voice-recording-stop', (data) => {
        const user = users[socket.id];
        const roomID = (data && data.roomID) || (user && user.roomID);
        if (roomID) {
            const cleanRoomID = String(roomID).trim();
            socket.to(cleanRoomID).emit('user-voice-stop-recording');
        }
    });

    socket.on('kick-user', ({ targetSocketId }) => {
        const user = users[socket.id];
        if (user) {
            const roomID = user.roomID;
            // Verify if the sender is actually the admin of the room
            if (rooms[roomID] && rooms[roomID].adminSocketId === socket.id) {
                const targetUser = users[targetSocketId];
                if (targetUser && targetUser.roomID === roomID) {
                    console.log(`Admin ${user.nickname} removed ${targetUser.nickname} from room ${roomID}`);
                    
                    // Notify the room
                    io.to(roomID).emit('system-message', {
                        message: `${targetUser.nickname} was removed from the chat by the admin`
                    });

                    // Emit kicked event to the target user
                    io.to(targetSocketId).emit('kicked');

                    // Force target socket to leave the socket.io room
                    const targetSocket = io.sockets.sockets.get(targetSocketId);
                    if (targetSocket) {
                        targetSocket.leave(roomID);
                    }

                    // Remove target user from our users registry
                    delete users[targetSocketId];

                    // Broadcast the updated users list
                    sendRoomUsers(roomID);
                }
            }
        }
    });

    socket.on('disconnect', async () => {
        const user = users[socket.id];
        if (user) {
            console.log(`${user.nickname} left room: ${user.roomID}`);
            const roomID = user.roomID;
            
            // Notify others in the room
            io.to(roomID).emit('system-message', {
                message: `${user.nickname} has left the chat`
            });
            
            delete users[socket.id];

            // If the disconnected user was the admin, transfer the admin role!
            if (rooms[roomID] && rooms[roomID].adminSocketId === socket.id) {
                const remainingSockets = Object.keys(users).filter(id => users[id].roomID === roomID);
                if (remainingSockets.length > 0) {
                    rooms[roomID].adminSocketId = remainingSockets[0];
                    const nextAdmin = users[remainingSockets[0]];
                    rooms[roomID].adminUserId = nextAdmin.userId || null;
                    rooms[roomID].adminNickname = nextAdmin.nickname || null;
                    await db.saveRoom(roomID, remainingSockets[0], rooms[roomID].password || null, nextAdmin.userId || null, nextAdmin.nickname || null);
                    console.log(`Admin transferred for room ${roomID} to: ${nextAdmin.nickname}`);
                    
                    io.to(roomID).emit('system-message', {
                        message: `${nextAdmin.nickname} is now the room admin`
                    });

                    // Tell the new admin directly
                    io.to(remainingSockets[0]).emit('you-are-admin', { password: rooms[roomID].password || null });
                } else {
                    rooms[roomID].adminSocketId = null;
                    await db.saveRoom(roomID, null, rooms[roomID].password || null, rooms[roomID].adminUserId || null, rooms[roomID].adminNickname || null);
                }
            }

            sendRoomUsers(roomID);
        }
    });
});

async function initializeRooms() {
    try {
        const dbRooms = await db.getRooms();
        if (dbRooms && Array.isArray(dbRooms)) {
            dbRooms.forEach(room => {
                rooms[room.roomID] = {
                    adminSocketId: null, // Reset socket ID on start/restart
                    password: room.password || null,
                    adminUserId: room.adminUserId || null,
                    adminNickname: room.adminNickname || null
                };
            });
            console.log(`📂 Loaded ${dbRooms.length} rooms from database.`);
        }
    } catch (err) {
        console.error("Error initializing rooms from database:", err.message);
    }
}

server.listen(PORT, '0.0.0.0', async () => {
    await initializeRooms();
    console.log(`\n🚀 PikTalk is running!`);
    console.log(`🏠 Local: http://localhost:${PORT}`);
    console.log(`📱 Network: http://${networkIP}:${PORT}\n`);
    
    // Set up self-ping keep-alive to prevent Render free-tier from sleeping
    const pingUrl = process.env.RENDER_EXTERNAL_URL || 'https://piktalk.onrender.com';
    if (pingUrl) {
        console.log(`[Keep-Alive] Initializing self-ping interval for: ${pingUrl}/ping`);
        
        // Initial ping after 30 seconds
        setTimeout(() => {
            sendKeepAlivePing(pingUrl);
        }, 30000);
        
        // Periodic ping every 5 minutes (Render sleep threshold is 15 minutes)
        setInterval(() => {
            sendKeepAlivePing(pingUrl);
        }, 5 * 60 * 1000);
    }
});

function sendKeepAlivePing(url) {
    const pingEndpoint = `${url.replace(/\/$/, '')}/ping`;
    const client = pingEndpoint.startsWith('https') ? require('https') : require('http');
    
    client.get(pingEndpoint, (res) => {
        console.log(`[Keep-Alive] Self-ping status: ${res.statusCode} (${pingEndpoint})`);
    }).on('error', (err) => {
        console.error(`[Keep-Alive] Self-ping failed for ${pingEndpoint}:`, err.message);
    });
}
