import { randomUUID, timingSafeEqual } from "node:crypto";

const ALLOWED_ORIGIN = "https://coolerstarfish0.github.io";

function sendError(res, status, error) {
    return res.status(status).json({ error });
}

function secretMatches(suppliedValue, expectedValue) {
    const supplied = Buffer.from(String(suppliedValue || ""));
    const expected = Buffer.from(String(expectedValue || ""));
    return expected.length > 0 &&
        supplied.length === expected.length &&
        timingSafeEqual(supplied, expected);
}

async function getFirebaseServices() {
    const { getApps, initializeApp, cert } = await import("firebase-admin/app");
    const { getAuth } = await import("firebase-admin/auth");
    const { getFirestore, FieldValue } = await import("firebase-admin/firestore");

    let app = getApps().find(item => item.name === "[DEFAULT]");
    if (!app) {
        const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
        if (!raw) throw Object.assign(new Error("Firebase Admin credentials are not configured."), { status: 503 });
        app = initializeApp({ credential: cert(JSON.parse(raw)) });
    }

    return {
        auth: getAuth(app),
        db: getFirestore(app),
        FieldValue
    };
}

async function verifyOwner(req, auth) {
    const authorization = String(req.headers.authorization || "");
    if (!authorization.startsWith("Bearer ")) {
        throw Object.assign(new Error("Authentication required."), { status: 401 });
    }

    let decoded;
    try {
        decoded = await auth.verifyIdToken(authorization.slice(7).trim());
    } catch {
        throw Object.assign(new Error("Your login session is invalid or expired. Sign in again."), { status: 401 });
    }

    if (!process.env.OWNER_UID ||
        decoded.uid !== process.env.OWNER_UID ||
        decoded.firebase?.sign_in_provider === "anonymous") {
        throw Object.assign(new Error("Owner access required."), { status: 403 });
    }

    return decoded;
}

function verifyWatchdog(req) {
    const authorization = String(req.headers.authorization || "");
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    if (!secretMatches(token, process.env.TUNNEL_SYNC_SECRET)) {
        throw Object.assign(new Error("Watchdog authentication failed."), { status: 401 });
    }
}

export default async function handler(req, res) {
    const origin = req.headers.origin;
    if (origin && origin !== ALLOWED_ORIGIN) return sendError(res, 403, "Origin not allowed.");

    res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("Vary", "Origin");

    if (req.method === "OPTIONS") return res.status(204).end();
    if (!["GET", "POST"].includes(req.method)) return sendError(res, 405, "Method not allowed.");

    const mode = String(req.query?.mode || "");

    try {
        const { auth, db, FieldValue } = await getFirebaseServices();
        const ref = db.collection("privateConfig").doc("launchCommands");

        if (mode === "poll") {
            if (req.method !== "GET") return sendError(res, 405, "Method not allowed.");
            verifyWatchdog(req);
            const snapshot = await ref.get();
            const data = snapshot.exists ? snapshot.data() : {};
            const pending = data?.status === "queued" && typeof data?.requestId === "string";
            return res.status(200).json({
                pending,
                requestId: pending ? data.requestId : null
            });
        }

        if (mode === "ack") {
            if (req.method !== "POST") return sendError(res, 405, "Method not allowed.");
            verifyWatchdog(req);
            const requestId = String(req.body?.requestId || "");
            if (!requestId || requestId.length > 80) return sendError(res, 400, "Invalid launch request ID.");

            const snapshot = await ref.get();
            if (snapshot.exists && snapshot.data()?.requestId === requestId && snapshot.data()?.status === "queued") {
                await ref.set({
                    status: "completed",
                    completedAt: FieldValue.serverTimestamp()
                }, { merge: true });
            }
            return res.status(200).json({ success: true });
        }

        if (mode || req.method !== "POST") return sendError(res, 405, "Method not allowed.");
        const decoded = await verifyOwner(req, auth);
        const existing = await ref.get();
        const current = existing.exists ? existing.data() : {};

        if (current.status === "queued" && typeof current.requestId === "string") {
            return res.status(200).json({
                success: true,
                queued: true,
                alreadyQueued: true,
                requestId: current.requestId
            });
        }

        const requestId = randomUUID();
        await ref.set({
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
    } catch (error) {
        console.error("Launch commands error:", error);
        return sendError(res, error.status || 500, error.message || "Could not queue AI startup.");
    }
}
