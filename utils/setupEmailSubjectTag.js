import nodemailer from "nodemailer";
import { resolveFrontendBaseUrl } from "./resolveFrontendBaseUrl.js";

const PATCH_FLAG = "__verpEmailSubjectTagPatched";

const hostnameFromValue = (raw = "") => {
    const value = String(raw || "").trim();
    if (!value) return "";
    try {
        const url = value.includes("://") ? new URL(value) : new URL(`https://${value}`);
        return String(url.hostname || "").toLowerCase();
    } catch {
        return value.split("/")[0].split(":")[0].trim().toLowerCase();
    }
};

const isPrivateOrLocalHost = (host = "") => {
    const hostname = String(host || "").trim().toLowerCase();
    if (!hostname) return true;
    if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") return true;
    if (hostname.endsWith(".local")) return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
    if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
    return false;
};

const getCurrentDomain = () => {
    const explicit = hostnameFromValue(process.env.EMAIL_TAG_DOMAIN);
    if (explicit) return explicit;

    const resolvedHost = hostnameFromValue(resolveFrontendBaseUrl());
    if (resolvedHost && !isPrivateOrLocalHost(resolvedHost)) return resolvedHost;

    const envHosts = [
        process.env.FRONTEND_URL,
        process.env.CLIENT_URL,
        process.env.NEXT_PUBLIC_APP_URL,
        process.env.APP_BASE_URL,
        process.env.BACKEND_URL,
    ];
    for (const candidate of envHosts) {
        const host = hostnameFromValue(candidate);
        if (host) return host;
    }

    return resolvedHost || "";
};

const parseDomainTagMap = () => {
    const raw = (process.env.EMAIL_SUBJECT_TAG_MAP || "").trim();
    if (!raw) return {};

    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return {};
        }

        return Object.entries(parsed).reduce((acc, [domain, tag]) => {
            const domainKey = hostnameFromValue(domain) || String(domain || "").trim().toLowerCase();
            const tagText = String(tag || "").trim();
            if (domainKey && tagText) {
                acc[domainKey] = tagText;
            }
            return acc;
        }, {});
    } catch (error) {
        console.warn("[email-tag] Invalid EMAIL_SUBJECT_TAG_MAP JSON. Ignoring map.");
        return {};
    }
};

const tagFromHost = (host = "") => {
    const hostname = String(host || "").trim().toLowerCase();
    if (!hostname || isPrivateOrLocalHost(hostname)) return "local";
    if (
        hostname === "verp.test" ||
        hostname.endsWith(".verp.test") ||
        hostname.includes("test.verp") ||
        hostname.includes("testverp")
    ) {
        return "verp.test";
    }
    if (hostname.includes("live.verp") || hostname.includes("liveverp")) {
        return "live";
    }
    return "";
};

export const resolveEmailSubjectTag = () => {
    const explicitTag = (process.env.EMAIL_SUBJECT_TAG || "").trim();
    if (explicitTag) return explicitTag;

    const domain = getCurrentDomain();
    const domainTagMap = parseDomainTagMap();
    if (domain && domainTagMap[domain]) {
        return domainTagMap[domain];
    }

    const hostTag = tagFromHost(domain);
    if (hostTag) return hostTag;

    return process.env.NODE_ENV === "production" ? "live" : "local";
};

export const appendEmailSubjectTag = (subject, tag = resolveEmailSubjectTag()) => {
    const normalizedTag = String(tag || "").trim();
    const normalizedSubject = String(subject || "").trim();
    if (!normalizedTag) return normalizedSubject;

    const marker = `(${normalizedTag})`;
    if (!normalizedSubject) return marker;
    if (normalizedSubject.includes(marker)) return normalizedSubject;
    return `${normalizedSubject} ${marker}`;
};

export const setupEmailSubjectTag = () => {
    if (nodemailer[PATCH_FLAG]) {
        return;
    }

    const originalCreateTransport = nodemailer.createTransport.bind(nodemailer);
    nodemailer.createTransport = (...args) => {
        const transporter = originalCreateTransport(...args);
        const originalSendMail = transporter.sendMail.bind(transporter);

        transporter.sendMail = (mailOptions = {}, ...rest) => {
            const tag = resolveEmailSubjectTag();
            const emailUser = (process.env.EMAIL_USER || "").trim();

            const nextMailOptions = {
                ...mailOptions,
                subject: appendEmailSubjectTag(mailOptions?.subject, tag),
            };

            // Handle dynamic "from" name if provided
            if (mailOptions.fromName) {
                const name = String(mailOptions.fromName).trim();
                if (name) {
                    nextMailOptions.from = `"${name} via VeRP" <${emailUser}>`;
                }
            } else if (!mailOptions.from) {
                // Default if 'from' is missing
                nextMailOptions.from = `"VeRP Notifications" <${emailUser}>`;
            }

            return originalSendMail(nextMailOptions, ...rest);
        };

        return transporter;
    };

    nodemailer[PATCH_FLAG] = true;

    const activeTag = resolveEmailSubjectTag();
    console.log(`[email-tag] Subject tag enabled: (${activeTag})`);
};
