import test from "node:test";
import assert from "node:assert/strict";
import {
    detachedExpiryShouldClose,
    docsStillNeedingExpiryTask,
    documentHeldForNotRenew,
    expiryFollowUpDateChanged,
    pendingNotRenewDocumentLabels,
} from "./expiryFollowUpClose.js";

test("a pending not-renew holds that document and leaves the others", () => {
    const held = pendingNotRenewDocumentLabels([
        { status: "pending", label: "Emirates ID" },
        { status: "rejected", label: "Passport" },
    ]);
    assert.equal(documentHeldForNotRenew("Emirates ID", held), true);
    assert.equal(documentHeldForNotRenew("Expiry follow-up required: Emirates ID (Exp: 20/12/2026)", held), true);
    assert.equal(documentHeldForNotRenew("Passport", held), false);
    assert.deepEqual(
        docsStillNeedingExpiryTask(
            [{ label: "Emirates ID" }, { label: "Passport" }],
            [{ status: "pending", label: "Emirates ID" }],
        ).map((doc) => doc.label),
        ["Passport"],
    );
});

test("a new expiry day closes the old follow-up instead of renaming it", () => {
    const current = "Expiry follow-up required: Emirates ID (Exp: 20/12/2026)";
    assert.equal(
        expiryFollowUpDateChanged(current, "Expiry follow-up required: Emirates ID (Exp: 20/12/2027)"),
        true,
    );
    assert.equal(
        expiryFollowUpDateChanged(current, "Expiry follow-up required: Emirates ID (Exp: 20/12/2026)"),
        false,
    );
    assert.equal(expiryFollowUpDateChanged(current, "Expiry follow-up required: Emirates ID"), false);
});

test("renew and not-renew close a detached expiry task", () => {
    assert.equal(detachedExpiryShouldClose({ followUpStatus: "Pending" }), false);
    assert.equal(detachedExpiryShouldClose({ followUpStatus: "Completed" }), true);
    assert.equal(detachedExpiryShouldClose({ followUpStatus: "Closed" }), true);
    assert.equal(detachedExpiryShouldClose({ followUpStatus: "Pending", heldForNotRenew: true }), true);
});
