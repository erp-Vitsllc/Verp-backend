import test from "node:test";
import assert from "node:assert/strict";
import {
    appendEmailSubjectTag,
    resolveEmailSubjectTag,
} from "./setupEmailSubjectTag.js";

const ENV_KEYS = [
    "EMAIL_SUBJECT_TAG",
    "EMAIL_SUBJECT_TAG_MAP",
    "EMAIL_TAG_DOMAIN",
    "FRONTEND_URL",
    "CLIENT_URL",
    "NEXT_PUBLIC_APP_URL",
    "APP_BASE_URL",
    "BACKEND_URL",
    "NODE_ENV",
];

function withEnv(overrides, fn) {
    const previous = {};
    for (const key of ENV_KEYS) {
        previous[key] = process.env[key];
        delete process.env[key];
    }
    Object.assign(process.env, overrides);
    try {
        return fn();
    } finally {
        for (const key of ENV_KEYS) {
            if (previous[key] === undefined) delete process.env[key];
            else process.env[key] = previous[key];
        }
    }
}

test("local site urls tag mail as local", () => {
    withEnv({ FRONTEND_URL: "http://localhost:3000" }, () => {
        assert.equal(resolveEmailSubjectTag(), "local");
        assert.equal(
            appendEmailSubjectTag("Return Asset — 2 assets — Pending Approval"),
            "Return Asset — 2 assets — Pending Approval (local)",
        );
    });
});

test("test.verp.cloud tags mail as verp.test", () => {
    withEnv({ FRONTEND_URL: "https://test.verp.cloud", NODE_ENV: "production" }, () => {
        assert.equal(resolveEmailSubjectTag(), "verp.test");
    });
});

test("live.verp.cloud tags mail as live even when NODE_ENV is production", () => {
    withEnv({ FRONTEND_URL: "https://live.verp.cloud", NODE_ENV: "production" }, () => {
        assert.equal(resolveEmailSubjectTag(), "live");
        assert.equal(
            appendEmailSubjectTag("Return Asset — 2 assets — Pending Approval"),
            "Return Asset — 2 assets — Pending Approval (live)",
        );
    });
});

test("explicit EMAIL_SUBJECT_TAG still wins", () => {
    withEnv({
        EMAIL_SUBJECT_TAG: "VERP.TEST",
        FRONTEND_URL: "https://live.verp.cloud",
        NODE_ENV: "production",
    }, () => {
        assert.equal(resolveEmailSubjectTag(), "VERP.TEST");
    });
});

test("appendEmailSubjectTag does not duplicate an existing tag", () => {
    assert.equal(
        appendEmailSubjectTag("Return Asset — 2 assets — Pending Approval (live)", "live"),
        "Return Asset — 2 assets — Pending Approval (live)",
    );
});
