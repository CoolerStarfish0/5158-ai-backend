import { randomUUID, timingSafeEqual } from "node:crypto";

const ALLOWED_ORIGIN = "https://coolerstarfish0.github.io";

function validBrandLogo(value) {
    if (value === null) return null;
    if (typeof value !== "string" || value.length > 850000) return undefined;
    return /^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : undefined;
}

function validTunnelUrl(value) {
    if (typeof value !== "string" || value.length > 300) return null;
    let url;
    try { url = new URL(value); } catch { return null; }
    if (url.protocol !== "https:" || url.username || url.password ||
        url.port || url.pathname !== "/" || url.search || url.hash ||
        !/^[a-z0-9-]+\.trycloudflare\.com$/i.test(url.hostname)) return null;
    return url.origin;
}

export default async function handler(req, res) {
    const origin = req.headers.origin;
    if (origin && origin !== ALLOWED_ORIGIN) return res.status(403).json({ error: "Origin not allowed." });
    if (origin) {
        res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
        res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Cache-Control", "no-store");

    if (req.method === "OPTIONS") return res.status(204).end();
    if (![ "GET", "POST" ].includes(req.method)) return res.status(405).json({ error: "Method not allowed." });

    try {
        const authorization = String(req.headers.authorization || "");
        const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
        const mode = String(req.query?.mode || "");
        const syncSecret = process.env.TUNNEL_SYNC_SECRET || "";
        const suppliedSecret = Buffer.from(token);
        const expectedSecret = Buffer.from(syncSecret);
        const secretMatches = !!syncSecret &&
            suppliedSecret.length === expectedSecret.length &&
            timingSafeEqual(suppliedSecret, expectedSecret);
        const trustedWatchdog = secretMatches &&
            ((mode === "launch-poll" && req.method === "GET") ||
             (mode === "launch-ack" && req.method === "POST"));
        const trustedTunnelSync = req.method === "POST" &&
            !mode &&
            secretMatches;

        if (!token && mode !== "branding" && !trustedWatchdog) {
            return res.status(401).json({ error: "Authentication required." });
        }

        const { getApps, initializeApp, cert } = await import("firebase-admin/app");
        const { getAuth } = await import("firebase-admin/auth");
        const { getFirestore, FieldValue } = await import("firebase-admin/firestore");
        let app = getApps().find(item => item.name === "[DEFAULT]");
        if (!app) {
            const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
            if (!raw) return res.status(500).json({ error: "Firebase Admin credentials are not configured." });
            app = initializeApp({ credential: cert(JSON.parse(raw)) });
        }

        const auth = getAuth(app);
        let decoded = null;
        if (token && !trustedTunnelSync && !trustedWatchdog) {
            try { decoded = await auth.verifyIdToken(token); } catch { return res.status(401).json({ error: "Invalid or expired login session." }); }
        }
        const ownerUid = process.env.OWNER_UID;
        const db = getFirestore(app);

        if (mode === "launch-poll") {
            if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed." });
            if (!trustedWatchdog) return res.status(401).json({ error: "Watchdog authentication failed." });
            const launchRef = db.collection("privateConfig").doc("launchCommands");
            const snapshot = await launchRef.get();
            const data = snapshot.exists ? snapshot.data() : {};
            const pending = data?.status === "queued" && typeof data?.requestId === "string";
            return res.status(200).json({
                pending,
                requestId: pending ? data.requestId : null
            });
        }

        if (mode === "launch-ack") {
            if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed." });
            if (!trustedWatchdog) return res.status(401).json({ error: "Watchdog authentication failed." });
            const requestId = String(req.body?.requestId || "");
            if (!requestId || requestId.length > 80) return res.status(400).json({ error: "Invalid launch request ID." });
            const launchRef = db.collection("privateConfig").doc("launchCommands");
            const snapshot = await launchRef.get();
            const data = snapshot.exists ? snapshot.data() : {};
            if (data?.requestId === requestId && data?.status === "queued") {
                await launchRef.set({
                    status: "completed",
                    completedAt: FieldValue.serverTimestamp()
                }, { merge: true });
            }
            return res.status(200).json({ success: true });
        }

        if (mode === "launch-commands") {
            if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed." });
            if (!decoded || !ownerUid || decoded.uid !== ownerUid || decoded.firebase?.sign_in_provider === "anonymous") {
                return res.status(403).json({ error: "Only the Axon owner can launch AI services." });
            }
            const launchRef = db.collection("privateConfig").doc("launchCommands");
            const existing = await launchRef.get();
            const current = existing.exists ? existing.data() : {};
            if (current?.status === "queued" && typeof current.requestId === "string") {
                return res.status(200).json({
                    success: true,
                    queued: true,
                    alreadyQueued: true,
                    requestId: current.requestId
                });
            }
            const requestId = randomUUID();
            await launchRef.set({
                requestId,
                status: "queued",
                requestedAt: FieldValue.serverTimestamp(),
                requestedBy: decoded.uid
            }, { merge: true });
            return res.status(200).json({
                success: true,
                queued: true,
                alreadyQueued: false,
                requestId
            });
        }

        if (mode === "branding") {
            const brandingRef = db.collection("publicConfig").doc("branding");
            if (req.method === "GET") {
                const snapshot = await brandingRef.get();
                const logo = snapshot.exists ? validBrandLogo(snapshot.data()?.logo) : null;
                return res.status(200).json({ logo: typeof logo === "string" ? logo : null });
            }
            if (!decoded || !ownerUid || decoded.uid !== ownerUid || decoded.firebase?.sign_in_provider === "anonymous") {
                return res.status(403).json({ error: "Only the Axon owner can change branding." });
            }
            const logo = validBrandLogo(req.body?.logo);
            if (logo === undefined) return res.status(400).json({ error: "Invalid logo. Upload a PNG, JPG, or WebP image under the size limit." });
            await brandingRef.set({ logo, updatedAt: FieldValue.serverTimestamp(), updatedBy: decoded.uid }, { merge: true });
            return res.status(200).json({ success: true, logo });
        }
        if (!decoded && !trustedTunnelSync) return res.status(401).json({ error: "Authentication required." });
        const rankSnapshot = !decoded || decoded.uid === ownerUid ? null : await db.collection("userRanks").doc(decoded.uid).get();
        const isAllowed = trustedTunnelSync || (decoded.firebase?.sign_in_provider !== "anonymous" && (decoded.uid === ownerUid || String(rankSnapshot?.data()?.rank || "").toUpperCase() === "ADMIN"));
        if (!isAllowed) return res.status(403).json({ error: "Owner or Admin access required." });
        const configRef = db.collection("privateConfig").doc("localAI");
        if (req.method === "GET") {
            const saved = await configRef.get();
            const savedUrl = saved.exists ? validTunnelUrl(saved.data()?.url) : null;
            const fallback = validTunnelUrl(process.env.LOCAL_AI_URL);
            return res.status(200).json({ url: savedUrl || fallback || "", source: savedUrl ? "firestore" : "environment" });
        }
        const url = validTunnelUrl(req.body?.url);
        if (!url) return res.status(400).json({ error: "Provide a valid HTTPS trycloudflare.com tunnel URL." });
        await configRef.set({
            url,
            updatedAt: FieldValue.serverTimestamp(),
            updatedBy: decoded?.uid || "local-tunnel-sync"
        }, { merge: true });

        return res.status(200).json({ success: true, registered: true, url });
    } catch (error) {
        console.error("Tunnel URL registration failed:", error);
        return res.status(500).json({ error: "Could not save the Cloudflare Tunnel URL." });
    }
}
