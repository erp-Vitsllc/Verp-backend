import test from "node:test";
import assert from "node:assert/strict";
import { displayRequesterName } from "./getTaskManagerNotifications.js";

test("fine and vehicle service requester is the person who created it", () => {
    const map = new Map([
        ["fine1", "Raseel Muhammad"],
        ["asset1:service1", "Sajid Ali"],
    ]);
    assert.equal(displayRequesterName("Mohammed Ramees", {
        requestType: "Fine",
        requestId: "fine1",
    }, map), "Raseel Muhammad");
    assert.equal(displayRequesterName("Admin Officer", {
        requestType: "Vehicle Service Request",
        requestId: "asset1",
        extra3: JSON.stringify({ serviceRecordId: "service1" }),
    }, map), "Sajid Ali");
    assert.equal(displayRequesterName("Sara", {
        requestType: "Loan",
        requestId: "loan1",
    }, map), "Sara");
});
