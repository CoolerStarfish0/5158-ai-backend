const ALLOWED_ORIGIN = "https://coolerstarfish0.github.io";
const MAX_LOGO_LENGTH = 850000;

function validLogo(value) {
    if (value === null) return null;
    if (typeof value !== "string" || value.length > MAX_LOGO_LENGTH) return undefined;
    if (!/^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined;
    return value;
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
    res.setHeader("Cache-Control", "no-store, max-age=0");
    if (req.method === "OPTIONS") return res.status(204).end();
    if (!["GET", "POST"].includes(req.method)) return res.status(405).json({ error: "Method not allowed." });

    try {
        const { getApps, initializeApp, cert } = await import("firebase-admin/app");
        const { getAuth } = await import("firebase-admin/auth");
        const { getFirestore, FieldValue } = await import("firebase-admin/firestore");
        let app = getApps().find(item => item.name === "[DEFAULT]");
        if (!app) {
            const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
            if (!raw) return res.status(500).json({ error: "Firebase Admin credentials are not configured." });
            app = initializeApp({ credential: cert(JSON.parse(raw)) });
        }
        const db = getFirestore(app);
        const brandingRef = db.collection("publicConfig").doc("branding");

        if (req.method === "GET") {
            const snapshot = await brandingRef.get();
            const logo = snapshot.exists ? validLogo(snapshot.data()?.logo) : null;
            return res.status(200).json({ logo: typeof logo === "string" ? logo : null });
        }

        const authorization = String(req.headers.authorization || "");
        const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
        if (!token) return res.status(401).json({ error: "Authentication required." });
        const auth = getAuth(app);
        let decoded;
        try { decoded = await auth.verifyIdToken(token); }
        catch { return res.status(401).json({ error: "Invalid or expired login session." }); }
        const ownerUid = process.env.OWNER_UID;
        if (!ownerUid || decoded.uid !== ownerUid || decoded.firebase?.sign_in_provider === "anonymous") {
            return res.status(403).json({ error: "Only the Axon owner can change branding." });
        }
        const logo = validLogo(req.body?.logo);
        if (logo === undefined) return res.status(400).json({ error: "Invalid logo. Upload a PNG, JPG, or WebP image under the size limit." });
        if (logo === null) {
            await brandingRef.set({ logo: null, updatedAt: FieldValue.serverTimestamp(), updatedBy: decoded.uid }, { merge: true });
        } else {
            await brandingRef.set({ logo, updatedAt: FieldValue.serverTimestamp(), updatedBy: decoded.uid }, { merge: true });
        }
        return res.status(200).json({ success: true, logo });
    } catch (error) {
        console.error("Axon branding error:", error);
        return res.status(500).json({ error: "Could not load or save Axon branding." });
    }
}
