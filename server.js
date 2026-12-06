const express = require('express');
const cors = require('cors');
const QRCode = require('qrcode');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
let makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion, fetchLatestWaWebVersion, Browsers;

async function loadBaileys() {
    if (!makeWASocket) {
        const baileys = await import('@whiskeysockets/baileys');
        makeWASocket = baileys.default || baileys.makeWASocket;
        DisconnectReason = baileys.DisconnectReason;
        useMultiFileAuthState = baileys.useMultiFileAuthState;
        fetchLatestBaileysVersion = baileys.fetchLatestBaileysVersion;
        fetchLatestWaWebVersion = baileys.fetchLatestWaWebVersion;
        Browsers = baileys.Browsers;
    }
}

function isWsReady(sock) {
    if (!sock || !sock.ws) return false;
    return Boolean(sock.ws.isOpen || sock.ws.readyState === 1 || sock.ws.socket?.readyState === 1);
}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '10mb' }));

const ROOT_AUTH_FOLDER = path.join(__dirname, 'auth_info');
if (!fs.existsSync(ROOT_AUTH_FOLDER)) {
    fs.mkdirSync(ROOT_AUTH_FOLDER, { recursive: true });
}

// Multi-session map: sessionId -> sessionData
const sessions = new Map();

function sanitizeSessionId(rawId) {
    if (!rawId || typeof rawId !== 'string') return 'default';
    const cleaned = rawId.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
    return cleaned.length > 0 ? cleaned : 'default';
}

function getSessionIdFromReq(req) {
    const fromQuery = req.query?.session;
    const fromHeader = req.headers['x-session-id'];
    const fromBody = req.body?.session;
    return sanitizeSessionId(fromQuery || fromHeader || fromBody || 'default');
}

async function getOrCreateSession(sessionId) {
    const id = sanitizeSessionId(sessionId);
    if (sessions.has(id)) {
        return sessions.get(id);
    }

    const sessionAuthPath = path.join(ROOT_AUTH_FOLDER, id);
    if (!fs.existsSync(sessionAuthPath)) {
        fs.mkdirSync(sessionAuthPath, { recursive: true });
    }

    const session = {
        id,
        authFolder: sessionAuthPath,
        sock: null,
        connectionState: 'CONNECTING', // 'DISCONNECTED' | 'SCAN_QR' | 'CONNECTING' | 'CONNECTED'
        currentQR: null,
        connectedUser: null,
        pairingCode: null,
        contacts: new Map(), // phone -> { id, name, phone }
        reconnectAttempts: 0,
        lastDisconnectCode: null,
        wasLoggedOut: false,
        isStarting: false
    };

    sessions.set(id, session);
    await initSocket(session);
    return session;
}

async function initSocket(session) {
    if (session.isStarting) return;
    session.isStarting = true;

    try {
        await loadBaileys();
        const { state, saveCreds } = await useMultiFileAuthState(session.authFolder);
        let version;
        try {
            const waVer = fetchLatestWaWebVersion ? await fetchLatestWaWebVersion() : null;
            if (waVer && waVer.isLatest && Array.isArray(waVer.version)) {
                version = waVer.version;
            }
        } catch (_) {}
        if (!version) {
            const baileysVer = await fetchLatestBaileysVersion();
            version = baileysVer.version;
        }
        console.log(`[Session ${session.id}] Initializing WhatsApp socket with WA version: ${version?.join('.')}`);

        session.connectionState = 'CONNECTING';

        if (session.sock) {
            try {
                session.sock.ev.removeAllListeners();
                session.sock.end();
            } catch (_) {}
        }

        const sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            browser: Browsers ? Browsers.ubuntu('Chrome') : ['Ubuntu', 'Chrome', '22.04.4'],
            keepAliveIntervalMs: 25000,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            emitOwnEvents: false,
            markOnlineOnConnect: false,
            syncFullHistory: false
        });

        session.sock = sock;
        session.isStarting = false;

        sock.ev.on('creds.update', async () => {
            try {
                await saveCreds();
            } catch (err) {
                console.error(`[Session ${session.id}] Save creds error:`, err);
            }
        });

        // WhatsApp Contacts & Chats Sync
        sock.ev.on('messaging-history.set', ({ contacts, chats }) => {
            if (contacts && Array.isArray(contacts)) {
                for (const c of contacts) {
                    if (c.id && !c.id.includes('@g.us')) {
                        const phone = c.id.split('@')[0];
                        const name = c.name || c.notify || c.verifiedName || phone;
                        session.contacts.set(phone, { id: phone, name, phone });
                    }
                }
            }
        });

        sock.ev.on('contacts.upsert', (newContacts) => {
            if (Array.isArray(newContacts)) {
                for (const c of newContacts) {
                    if (c.id && !c.id.includes('@g.us')) {
                        const phone = c.id.split('@')[0];
                        const name = c.name || c.notify || c.verifiedName || phone;
                        session.contacts.set(phone, { id: phone, name, phone });
                    }
                }
            }
        });

        sock.ev.on('contacts.update', (updates) => {
            if (Array.isArray(updates)) {
                for (const c of updates) {
                    if (c.id && !c.id.includes('@g.us')) {
                        const phone = c.id.split('@')[0];
                        const existing = session.contacts.get(phone) || { id: phone, phone };
                        existing.name = c.name || c.notify || c.verifiedName || existing.name || phone;
                        session.contacts.set(phone, existing);
                    }
                }
            }
        });

        sock.ev.on('chats.upsert', (newChats) => {
            if (Array.isArray(newChats)) {
                for (const ch of newChats) {
                    if (ch.id && !ch.id.includes('@g.us')) {
                        const phone = ch.id.split('@')[0];
                        if (!session.contacts.has(phone)) {
                            const name = ch.name || phone;
                            session.contacts.set(phone, { id: phone, name, phone });
                        }
                    }
                }
            }
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                session.connectionState = 'SCAN_QR';
                session.currentQR = await QRCode.toDataURL(qr);
                console.log(`[Session ${session.id}] QR Code generated.`);
            }

            if (connection === 'open') {
                session.connectionState = 'CONNECTED';
                session.currentQR = null;
                session.pairingCode = null;
                session.reconnectAttempts = 0;
                session.lastDisconnectCode = null;
                session.wasLoggedOut = false;
                const jid = sock.user?.id || '';
                session.connectedUser = jid.split(':')[0] || jid.split('@')[0];
                console.log(`\n========================================`);
                console.log(`[Session ${session.id}] WhatsApp Connected!`);
                console.log(`[Session ${session.id}] Number: +${session.connectedUser}`);
                console.log(`========================================\n`);
            }

            if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                session.lastDisconnectCode = statusCode || null;
                const isRestartRequired = statusCode === 515;
                const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
                const isReplaced = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;
                const isRegistered = !!session.sock?.authState?.creds?.registered;
                const shouldReconnect = !isLoggedOut && (isRestartRequired || !!session.connectedUser || isRegistered);

                console.log(`[Session ${session.id}] Connection closed (status: ${statusCode}), restartRequired: ${isRestartRequired}, replaced: ${isReplaced}, reconnect: ${shouldReconnect}`);

                if (shouldReconnect) {
                    session.reconnectAttempts++;
                    session.connectionState = 'CONNECTING';
                    const delay = isRestartRequired
                        ? 1500
                        : isReplaced
                            ? 10000
                            : Math.min(session.reconnectAttempts * 2500, 15000);
                    setTimeout(() => initSocket(session), delay);
                } else {
                    session.connectionState = 'DISCONNECTED';
                    session.connectedUser = null;
                    session.currentQR = null;
                    session.pairingCode = null;
                    if (isLoggedOut) {
                        session.wasLoggedOut = true;
                        console.log(`[Session ${session.id}] Logged out from WhatsApp phone. Clearing auth folder.`);
                        try {
                            fs.rmSync(session.authFolder, { recursive: true, force: true });
                        } catch (_) {}
                    } else {
                        console.log(`[Session ${session.id}] Session idle. Stopped reconnect loop.`);
                    }
                }
            }
        });
    } catch (err) {
        session.isStarting = false;
        console.error(`[Session ${session.id}] Error starting socket:`, err);
    }
}

// ---------------------- REST APIs ----------------------

app.get('/health', (req, res) => {
    res.json({ ok: true, uptime: Math.round(process.uptime()) });
});

// 1. Connection status - Strictly isolated per device session!
app.get('/api/status', async (req, res) => {
    const sessionId = getSessionIdFromReq(req);
    const session = await getOrCreateSession(sessionId);

    res.json({
        sessionId: session.id,
        status: session.connectionState,
        connected: session.connectionState === 'CONNECTED',
        registered: Boolean(session.sock?.authState?.creds?.registered),
        wasLoggedOut: Boolean(session.wasLoggedOut),
        phone: session.connectedUser,
        qr: session.currentQR,
        pairingCode: session.pairingCode
    });
});

// 1.1 Backup encrypted/JSON auth_info so Android phone permanently keeps the WhatsApp link even if Render sleeps/restarts!
app.get('/api/session/backup', (req, res) => {
    try {
        const sessionId = getSessionIdFromReq(req);
        const session = sessions.get(sessionId);
        const authPath = session?.authFolder || path.join(ROOT_AUTH_FOLDER, sessionId);
        const credsPath = path.join(authPath, 'creds.json');
        if (!fs.existsSync(credsPath)) {
            return res.status(404).json({ success: false, error: 'No registered session found to backup' });
        }
        const credsContent = fs.readFileSync(credsPath, 'utf8');
        const credsJson = JSON.parse(credsContent);
        if (!credsJson.registered) {
            return res.status(400).json({ success: false, error: 'Session is not registered yet' });
        }

        const files = {};
        for (const entry of fs.readdirSync(authPath)) {
            const fullPath = path.join(authPath, entry);
            if (fs.statSync(fullPath).isFile()) {
                files[entry] = fs.readFileSync(fullPath, 'utf8');
            }
        }
        return res.json({
            success: true,
            sessionId,
            phone: session?.connectedUser || null,
            files
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// 1.2 Restore auth_info from Android phone backup automatically after Render cold-start/restart!
app.post('/api/session/restore', async (req, res) => {
    try {
        const sessionId = getSessionIdFromReq(req);
        const { files } = req.body || {};
        if (!files || typeof files !== 'object' || !files['creds.json']) {
            return res.status(400).json({ success: false, error: 'Valid backup files with creds.json required' });
        }

        const sessionAuthPath = path.join(ROOT_AUTH_FOLDER, sessionId);
        let session = sessions.get(sessionId);
        if (session && session.connectionState === 'CONNECTED') {
            return res.json({
                success: true,
                connected: true,
                status: 'CONNECTED',
                phone: session.connectedUser,
                sessionId
            });
        }

        if (session?.sock) {
            try {
                session.sock.ev.removeAllListeners();
                session.sock.end();
            } catch (_) {}
        }

        if (!fs.existsSync(sessionAuthPath)) {
            fs.mkdirSync(sessionAuthPath, { recursive: true });
        }

        for (const [rawName, content] of Object.entries(files)) {
            const safeName = path.basename(rawName);
            if (safeName && typeof content === 'string') {
                fs.writeFileSync(path.join(sessionAuthPath, safeName), content, 'utf8');
            }
        }

        if (!session) {
            session = {
                id: sessionId,
                authFolder: sessionAuthPath,
                sock: null,
                connectionState: 'CONNECTING',
                currentQR: null,
                connectedUser: null,
                pairingCode: null,
                contacts: new Map(),
                reconnectAttempts: 0,
                lastDisconnectCode: null,
                wasLoggedOut: false,
                isStarting: false
            };
            sessions.set(sessionId, session);
        } else {
            session.wasLoggedOut = false;
            session.reconnectAttempts = 0;
            session.isStarting = false;
        }

        console.log(`[Session ${sessionId}] Restored ${Object.keys(files).length} auth file(s) from device backup. Reconnecting...`);
        await initSocket(session);

        let waited = 0;
        while (session.connectionState === 'CONNECTING' && waited < 24) {
            await new Promise(r => setTimeout(r, 500));
            waited++;
        }

        return res.json({
            success: true,
            connected: session.connectionState === 'CONNECTED',
            status: session.connectionState,
            phone: session.connectedUser,
            sessionId
        });
    } catch (err) {
        console.error('[Session Restore Error]:', err);
        return res.status(500).json({ success: false, error: err.message });
    }
});

// 2. Request 8-Digit Pairing Code (No QR / Desktop required!)
app.post('/api/pairing-code', async (req, res) => {
    try {
        const sessionId = getSessionIdFromReq(req);
        const { phone } = req.body;

        if (!phone) {
            return res.status(400).json({ success: false, error: 'Phone number is required' });
        }

        let cleanDigits = phone.replace(/[^0-9]/g, '');
        if (cleanDigits.length === 10) {
            cleanDigits = '91' + cleanDigits;
        }

        const session = await getOrCreateSession(sessionId);
        session.wasLoggedOut = false;

        if (session.connectionState === 'CONNECTED') {
            return res.json({
                success: true,
                alreadyConnected: true,
                phone: session.connectedUser,
                message: 'WhatsApp is already connected for this session!'
            });
        }

        // If socket is dead, closed, or disconnected, re-initialize fresh live socket
        const wsOpen = isWsReady(session.sock);
        if (!wsOpen || session.connectionState === 'DISCONNECTED') {
            console.log(`[Session ${session.id}] Socket is disconnected/closed. Re-initializing fresh socket for pairing code...`);
            if (!session.sock?.authState?.creds?.registered) {
                try {
                    fs.rmSync(session.authFolder, { recursive: true, force: true });
                    fs.mkdirSync(session.authFolder, { recursive: true });
                } catch (_) {}
            }
            session.isStarting = false;
            await initSocket(session);
        }

        // Wait until WebSocket is ready and handshake has started (max ~12s)
        let waitAttempts = 0;
        while ((!isWsReady(session.sock) || session.connectionState === 'CONNECTING') && waitAttempts < 24) {
            if (isWsReady(session.sock) && session.connectionState === 'SCAN_QR') break;
            if (session.connectionState === 'CONNECTED') break;
            await new Promise(r => setTimeout(r, 500));
            waitAttempts++;
        }

        if (session.connectionState === 'CONNECTED') {
            return res.json({
                success: true,
                alreadyConnected: true,
                phone: session.connectedUser,
                message: 'WhatsApp is already connected for this session!'
            });
        }

        if (!isWsReady(session.sock)) {
            // One more forced reset and restart if still not connected
            try {
                fs.rmSync(session.authFolder, { recursive: true, force: true });
                fs.mkdirSync(session.authFolder, { recursive: true });
            } catch (_) {}
            session.isStarting = false;
            await initSocket(session);
            let retryWait = 0;
            while ((!isWsReady(session.sock) || session.connectionState === 'CONNECTING') && retryWait < 24) {
                if (isWsReady(session.sock) && session.connectionState === 'SCAN_QR') break;
                await new Promise(r => setTimeout(r, 500));
                retryWait++;
            }
        }

        if (!session.sock || !isWsReady(session.sock)) {
            return res.status(503).json({ success: false, error: 'WhatsApp socket is still connecting, please tap again in 3 seconds.' });
        }

        if (!session.sock.authState.creds.registered) {
            let rawCode;
            try {
                rawCode = await session.sock.requestPairingCode(cleanDigits);
            } catch (firstErr) {
                console.warn(`[Session ${session.id}] First requestPairingCode attempt failed (${firstErr.message}), resetting auth and retrying...`);
                try {
                    fs.rmSync(session.authFolder, { recursive: true, force: true });
                    fs.mkdirSync(session.authFolder, { recursive: true });
                } catch (_) {}
                session.isStarting = false;
                await initSocket(session);
                let retryWait = 0;
                while ((!isWsReady(session.sock) || session.connectionState === 'CONNECTING') && retryWait < 24) {
                    if (isWsReady(session.sock) && session.connectionState === 'SCAN_QR') break;
                    await new Promise(r => setTimeout(r, 500));
                    retryWait++;
                }
                rawCode = await session.sock.requestPairingCode(cleanDigits);
            }

            // Format code nicely (e.g. ABCD-1234)
            const formattedCode = rawCode?.match(/.{1,4}/g)?.join('-') || rawCode;
            session.pairingCode = formattedCode;

            console.log(`[Session ${session.id}] Generated pairing code for +${cleanDigits}: ${formattedCode}`);

            return res.json({
                success: true,
                code: formattedCode,
                pairingCode: formattedCode,
                rawCode: rawCode,
                phone: cleanDigits,
                sessionId: session.id
            });
        } else {
            return res.json({
                success: true,
                alreadyConnected: true,
                phone: session.connectedUser
            });
        }
    } catch (err) {
        console.error('[Pairing Code Error]:', err);
        return res.status(500).json({
            success: false,
            error: err.message || 'Failed to request pairing code'
        });
    }
});

// 3. Send WhatsApp message - Strictly from this device's own session!
app.post('/api/send', async (req, res) => {
    try {
        const sessionId = getSessionIdFromReq(req);
        const { phone, message } = req.body;

        if (!phone || !message) {
            return res.status(400).json({ success: false, error: 'Both phone and message are required' });
        }

        const session = await getOrCreateSession(sessionId);

        // If session has saved creds on disk but went DISCONNECTED, wake socket up
        if (session.connectionState === 'DISCONNECTED' && fs.existsSync(path.join(session.authFolder, 'creds.json'))) {
            session.isStarting = false;
            await initSocket(session);
        }

        // Cold-start handling: If this device's session is currently CONNECTING (e.g. Render waking from sleep), wait up to 20 seconds
        let waitSeconds = 0;
        while (session.connectionState === 'CONNECTING' && waitSeconds < 20) {
            console.log(`[Send Delay] [${session.id}] Waiting for WhatsApp connection to establish (attempt ${waitSeconds + 1}/20)...`);
            await new Promise(r => setTimeout(r, 1000));
            waitSeconds++;
        }

        if (session.connectionState !== 'CONNECTED' || !session.sock) {
            return res.status(503).json({
                success: false,
                error: `WhatsApp session [${session.id}] is not connected (${session.connectionState}). Please link WhatsApp.`,
                status: session.connectionState
            });
        }

        let cleanDigits = phone.replace(/[^0-9]/g, '');
        if (cleanDigits.length === 10) {
            cleanDigits = '91' + cleanDigits;
        }

        const jid = `${cleanDigits}@s.whatsapp.net`;
        const sent = await session.sock.sendMessage(jid, { text: message });

        console.log(`[Session ${session.id}] Message sent to +${cleanDigits} from +${session.connectedUser} at ${new Date().toLocaleTimeString()}`);

        return res.json({
            success: true,
            messageId: sent.key.id,
            fromPhone: session.connectedUser,
            timestamp: sent.messageTimestamp
        });
    } catch (err) {
        console.error('[Send Error]:', err);
        return res.status(500).json({
            success: false,
            error: err.message || 'Failed to send WhatsApp message'
        });
    }
});

// 4. Disconnect / Logout session (Supports disconnecting by sessionId, by phone number, or all!)
app.post('/api/disconnect', async (req, res) => {
    try {
        const sessionId = getSessionIdFromReq(req);
        const { all, phone } = req.body || {};

        let sessionsToDisconnect = [];

        if (all) {
            sessionsToDisconnect = Array.from(sessions.values());
        } else if (phone) {
            const clean = phone.replace(/[^0-9]/g, '');
            for (const s of sessions.values()) {
                if (s.connectedUser && (s.connectedUser === clean || s.connectedUser.endsWith(clean))) {
                    sessionsToDisconnect.push(s);
                }
            }
        } else {
            const s = sessions.get(sessionId);
            if (s) {
                sessionsToDisconnect.push(s);
            } else {
                for (const act of sessions.values()) {
                    if (act.connectionState === 'CONNECTED') {
                        sessionsToDisconnect.push(act);
                    }
                }
            }
        }

        let count = 0;
        for (const session of sessionsToDisconnect) {
            console.log(`[Disconnect] Disconnecting session [${session.id}] (phone: +${session.connectedUser})...`);
            try {
                if (session.sock) {
                    session.sock.ev.removeAllListeners();
                    await session.sock.logout();
                }
            } catch (_) {}
            try {
                fs.rmSync(session.authFolder, { recursive: true, force: true });
            } catch (_) {}
            session.connectedUser = null;
            session.connectionState = 'DISCONNECTED';
            session.currentQR = null;
            session.pairingCode = null;
            sessions.delete(session.id);
            count++;
            setTimeout(() => getOrCreateSession(session.id), 1000);
        }

        res.json({ success: true, message: `Disconnected ${count} session(s) successfully` });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 4.1 List active sessions
app.get('/api/sessions', (req, res) => {
    const list = [];
    for (const [id, s] of sessions.entries()) {
        list.push({
            id: s.id,
            status: s.connectionState,
            connected: s.connectionState === 'CONNECTED',
            phone: s.connectedUser
        });
    }
    res.json({ success: true, sessions: list });
});

// 5. In-App Auto-Update endpoint
app.get('/api/app-version', (req, res) => {
    try {
        const versionFile = path.join(__dirname, 'version.json');
        if (fs.existsSync(versionFile)) {
            const data = JSON.parse(fs.readFileSync(versionFile, 'utf8'));
            return res.json(data);
        }
    } catch (_) {}
    res.json({
        latestVersionCode: 5,
        latestVersionName: '1.4',
        apkUrl: 'https://github.com/bharattrivedi75-hub/whatsapp-gateway/raw/main/PulseSend.apk',
        changelog: '૧. About Us અને Developer (RBT SOFTTECH - Mr. Bharat) માહિતી ઉમેરી\n૨. ઓટોમેટિક GitHub અપડેટ નોટિફિકેશન સિસ્ટમ\n૩. મલ્ટી-ડિવાઇસ WhatsApp પેરિંગ કોડ ફિક્સ',
        forceUpdate: false
    });
});

// 6. Play Store Style Download Landing Page
app.get('/download', (req, res) => {
    res.sendFile(path.join(__dirname, 'playstore.html'));
});

// 7. Direct APK Download Endpoint
app.get('/download/apk', (req, res) => {
    const localApk = path.join(__dirname, 'PulseSend.apk');
    const localUpdatedApk = path.join(__dirname, 'PulseSend-Updated.apk');
    if (fs.existsSync(localApk)) {
        return res.download(localApk, 'PulseSend.apk');
    }
    if (fs.existsSync(localUpdatedApk)) {
        return res.download(localUpdatedApk, 'PulseSend.apk');
    }
    res.redirect('https://github.com/bharattrivedi75-hub/whatsapp-gateway/raw/main/PulseSend.apk');
});

// ---------------------- 8. PulseSend Web & Cloud Scheduler ----------------------
const DATA_FILE = path.join(__dirname, 'server_data.json');

function loadWebData() {
    try {
        if (fs.existsSync(DATA_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
            if (!parsed.contacts) parsed.contacts = [];
            return parsed;
        }
    } catch (_) {}
    return {
        schedules: [],
        contacts: [],
        templates: [
            { id: 't1', title: '🌅 Good Morning (શુભ સવાર)', body: 'શુભ સવાર! તમારો આજનો દિવસ ખૂબ જ આનંદમય અને સફળ રહે તેવી હાર્દિક શુભકામનાઓ! 🌸' },
            { id: 't2', title: '🙏 Festival Wishes (શુભેચ્છાઓ)', body: 'તમને અને તમારા સમગ્ર પરિવારને આજના પાવન પર્વની હાર્દિક શુભેચ્છાઓ! ઈશ્વર સદાય સુખ-શાંતિ આપે. 🪔✨' },
            { id: 't3', title: '🎂 Birthday Wishes (જન્મદિવસ)', body: 'જન્મદિવસની ખૂબ ખૂબ હાર્દિક શુભકામનાઓ! 🎂🎉 ભગવાન તમને દીર્ઘાયુ અને ઉત્તમ સ્વાસ્થ્ય પ્રદાન કરે!' },
            { id: 't4', title: '💳 Payment Reminder (પેમેન્ટ યાદી)', body: 'નમસ્તે, આપનું બાકી પેમેન્ટ ચૂકવવા માટે વિનંતી છે. આપની અનુકૂળતા મુજબ જલ્દી ચૂકવણી કરવા નમ્ર વિનંતી. આભાર!' }
        ],
        logs: []
    };
}

function saveWebData(data) {
    try {
        fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
    } catch (err) {
        console.error('Failed to save server_data.json:', err);
    }
}

// Background Cloud Scheduler - runs every 10 seconds
setInterval(async () => {
    const data = loadWebData();
    const now = new Date();
    let hasChanges = false;

    for (const schedule of data.schedules) {
        if (schedule.status === 'PENDING' && new Date(schedule.scheduledAt) <= now) {
            console.log(`[Cloud Scheduler] Due schedule ${schedule.id} to ${schedule.phone}`);
            const session = sessions.get(schedule.session || 'default');
            if (session && session.connectionState === 'CONNECTED' && session.sock) {
                try {
                    let cleanDigits = schedule.phone.replace(/[^0-9]/g, '');
                    if (cleanDigits.length === 10) cleanDigits = '91' + cleanDigits;
                    const jid = `${cleanDigits}@s.whatsapp.net`;
                    await session.sock.sendMessage(jid, { text: schedule.message });
                    schedule.status = 'SENT';
                    schedule.sentAt = new Date().toISOString();
                    data.logs.unshift({
                        id: 'log_' + Date.now(),
                        session: schedule.session,
                        phone: schedule.phone,
                        message: schedule.message,
                        status: 'SENT',
                        timestamp: new Date().toISOString()
                    });
                    hasChanges = true;
                    console.log(`[Cloud Scheduler] Sent successfully to ${schedule.phone}`);
                } catch (err) {
                    console.error(`[Cloud Scheduler] Error sending ${schedule.id}:`, err);
                    schedule.status = 'FAILED';
                    schedule.error = err.message;
                    data.logs.unshift({
                        id: 'log_' + Date.now(),
                        session: schedule.session,
                        phone: schedule.phone,
                        message: schedule.message,
                        status: 'FAILED',
                        error: err.message,
                        timestamp: new Date().toISOString()
                    });
                    hasChanges = true;
                }
            } else {
                console.log(`[Cloud Scheduler] Session [${schedule.session || 'default'}] not connected yet. Will retry next tick.`);
            }
        }
    }

    if (hasChanges) {
        data.logs = data.logs.slice(0, 300);
        saveWebData(data);
    }
}, 10000);

// Web Data APIs
app.get('/api/web/data', (req, res) => {
    const sessionId = getSessionIdFromReq(req);
    const data = loadWebData();
    const filteredSchedules = data.schedules.filter(s => (s.session || 'default') === sessionId);
    res.json({
        schedules: filteredSchedules,
        templates: data.templates,
        logs: data.logs.filter(l => (l.session || 'default') === sessionId)
    });
});

app.post('/api/web/schedule', (req, res) => {
    try {
        const { session, phone, message, scheduledAt } = req.body;
        if (!phone || !message || !scheduledAt) {
            return res.status(400).json({ success: false, error: 'Phone, message, and scheduledAt are required' });
        }
        const data = loadWebData();
        const newSched = {
            id: 'sched_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
            session: sanitizeSessionId(session || 'default'),
            phone: phone.trim(),
            message: message.trim(),
            scheduledAt,
            status: 'PENDING',
            createdAt: new Date().toISOString()
        };
        data.schedules.push(newSched);
        saveWebData(data);
        res.json({ success: true, schedule: newSched });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/web/schedule/:id', (req, res) => {
    const data = loadWebData();
    const beforeCount = data.schedules.length;
    data.schedules = data.schedules.filter(s => s.id !== req.params.id);
    if (data.schedules.length !== beforeCount) {
        saveWebData(data);
        return res.json({ success: true, message: 'Schedule cancelled' });
    }
    res.status(404).json({ success: false, error: 'Schedule not found' });
});

app.post('/api/web/template', (req, res) => {
    try {
        const { title, body } = req.body;
        if (!title || !body) return res.status(400).json({ success: false, error: 'Title and body required' });
        const data = loadWebData();
        const newTpl = {
            id: 'tpl_' + Date.now(),
            title: title.trim(),
            body: body.trim()
        };
        data.templates.push(newTpl);
        saveWebData(data);
        res.json({ success: true, template: newTpl });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/web/template/:id', (req, res) => {
    const data = loadWebData();
    data.templates = data.templates.filter(t => t.id !== req.params.id);
    saveWebData(data);
    res.json({ success: true });
});

app.delete('/api/web/logs', (req, res) => {
    const sessionId = getSessionIdFromReq(req);
    const data = loadWebData();
    data.logs = data.logs.filter(l => (l.session || 'default') !== sessionId);
    saveWebData(data);
    res.json({ success: true });
});

// Contacts & Phonebook APIs
app.get('/api/web/contacts', (req, res) => {
    const sessionId = getSessionIdFromReq(req);
    const session = sessions.get(sessionId);
    const data = loadWebData();
    const waContacts = session && session.contacts ? Array.from(session.contacts.values()) : [];
    const savedContacts = (data.contacts || []).filter(c => (c.session || 'default') === sessionId);
    res.json({
        waContacts,
        savedContacts
    });
});

app.post('/api/web/contacts', (req, res) => {
    try {
        const { session, name, phone, group } = req.body;
        if (!name || !phone) return res.status(400).json({ success: false, error: 'Name and Phone required' });
        const data = loadWebData();
        if (!data.contacts) data.contacts = [];
        const newContact = {
            id: 'c_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
            session: sanitizeSessionId(session || 'default'),
            name: name.trim(),
            phone: phone.trim().replace(/[^0-9]/g, ''),
            group: (group || 'General').trim()
        };
        data.contacts.push(newContact);
        saveWebData(data);
        res.json({ success: true, contact: newContact });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/web/contacts/import', (req, res) => {
    try {
        const { session, contactsList, group } = req.body;
        if (!Array.isArray(contactsList)) return res.status(400).json({ success: false, error: 'contactsList array required' });
        const data = loadWebData();
        if (!data.contacts) data.contacts = [];
        let added = 0;
        for (const item of contactsList) {
            const rawPhone = (item.phone || '').trim().replace(/[^0-9]/g, '');
            if (rawPhone.length >= 10) {
                data.contacts.push({
                    id: 'c_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                    session: sanitizeSessionId(session || 'default'),
                    name: (item.name || rawPhone).trim(),
                    phone: rawPhone,
                    group: (group || item.group || 'General').trim()
                });
                added++;
            }
        }
        saveWebData(data);
        res.json({ success: true, count: added });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/web/contacts/:id', (req, res) => {
    const data = loadWebData();
    if (!data.contacts) data.contacts = [];
    data.contacts = data.contacts.filter(c => c.id !== req.params.id);
    saveWebData(data);
    res.json({ success: true });
});

// Serve PulseSend Web Dashboard
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'web.html'));
});

app.get('/web', (req, res) => {
    res.sendFile(path.join(__dirname, 'web.html'));
});

// Dedicated Device Link & QR Landing Page
app.get('/link', (req, res) => {
    res.sendFile(path.join(__dirname, 'link.html'));
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`[WhatsApp Gateway] Server running at http://localhost:${PORT}`);
    // Auto-load all existing sessions from disk
    if (fs.existsSync(ROOT_AUTH_FOLDER)) {
        try {
            const dirs = fs.readdirSync(ROOT_AUTH_FOLDER);
            for (const dir of dirs) {
                const full = path.join(ROOT_AUTH_FOLDER, dir);
                if (fs.statSync(full).isDirectory()) {
                    console.log(`[WhatsApp Gateway] Auto-loading session: ${dir}`);
                    getOrCreateSession(dir);
                }
            }
        } catch (e) {
            console.error('Error auto-loading sessions:', e);
        }
    }
    // initialize default session
    getOrCreateSession('default');

    // Keep-alive self-ping every 4 minutes to prevent Render Free Tier from sleeping
    const PING_URL = process.env.RENDER_EXTERNAL_URL || 'https://whatsapp-gateway-qgmd.onrender.com';
    setInterval(() => {
        try {
            fetch(`${PING_URL}/health`)
                .then(r => r.json())
                .then(data => console.log(`[Keep-Alive] Ping success (uptime: ${data.uptime}s)`))
                .catch(err => console.log(`[Keep-Alive] Ping error: ${err.message}`));
        } catch (_) {}
    }, 4 * 60 * 1000);
});
