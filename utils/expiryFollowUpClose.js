import { expiryDayKey } from "./sourceTaskCompletionRules.js";
import { documentTaskLabel } from "./taskDuplicateKey.js";

/** Document names with a not-renew request still waiting. */
export function pendingNotRenewDocumentLabels(requests = []) {
    const labels = new Set();
    for (const row of requests || []) {
        if (String(row?.status || "pending").trim().toLowerCase() !== "pending") continue;
        const label = documentTaskLabel(row?.label);
        if (label) labels.add(label);
    }
    return labels;
}

export function documentHeldForNotRenew(label, heldLabels) {
    const key = documentTaskLabel(label);
    return Boolean(key && heldLabels?.has(key));
}

/** Drop expiry follow-ups the employee or company already asked not to renew. */
export function docsStillNeedingExpiryTask(docs = [], requests = []) {
    const held = pendingNotRenewDocumentLabels(requests);
    return (docs || []).filter((doc) => !documentHeldForNotRenew(doc?.label, held));
}

/**
 * Renewing a document changes its expiry day.
 * That follow-up closes. The same day keeps the same task.
 * A missing day is not treated as a renew.
 */
export function expiryFollowUpDateChanged(previousText, nextText) {
    const previous = expiryDayKey(previousText);
    const next = expiryDayKey(nextText);
    return Boolean(previous && next && previous !== next);
}

/** A detached expiry task closes once renew or not-renew has finished the follow-up. */
export function detachedExpiryShouldClose({ followUpStatus = "", heldForNotRenew = false } = {}) {
    if (heldForNotRenew) return true;
    return followUpStatus === "Completed" || followUpStatus === "Closed";
}
