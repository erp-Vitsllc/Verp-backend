/**
 * Restore previous employee card files that never landed in Old Documents.
 *
 * Dry run (default):
 *   node scripts/restoreMissingEmployeeOldDocuments.js
 *   node scripts/restoreMissingEmployeeOldDocuments.js --employee VEGA-HR-00036
 *
 * Write the missing Old Documents rows:
 *   node scripts/restoreMissingEmployeeOldDocuments.js --apply
 *   node scripts/restoreMissingEmployeeOldDocuments.js --employee VEGA-HR-00036 --apply
 */
import dotenv from "dotenv";
import mongoose from "mongoose";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import s3Client from "../config/s3Client.js";
import { getS3ReadBucketNames } from "../config/storageConfig.js";
import { normalizeS3Key } from "../utils/s3Upload.js";

dotenv.config();

const APPLY = process.argv.includes("--apply");
const employeeFlagIndex = process.argv.indexOf("--employee");
const ONLY_EMPLOYEE =
    employeeFlagIndex >= 0 ? String(process.argv[employeeFlagIndex + 1] || "").trim() : "";

const JUNK_NAME =
    /asset[-_ ]?handover|cash[-_ ]?advance|assetlist|screenshot|asset[-_ ]?loss|vehicle-handover|tableofbenefits/i;

const CARD_FOLDERS = [
    { folder: "passport", type: "Passport", previousType: "Previous Passport", livePath: "passport" },
    { folder: "emirates-id", type: "Emirates ID", previousType: "Previous Emirates ID", livePath: "emirates" },
    { folder: "labour-card", type: "Labour Card", previousType: "Previous Labour Card", livePath: "labour" },
    { folder: "labour-contract", type: "Labour Contract", previousType: "Previous Labour Contract", livePath: "labourContract" },
    { folder: "medical-insurance", type: "Medical Insurance", previousType: "Previous Medical Insurance", livePath: "medical" },
    { folder: "driving-license", type: "Driving License", previousType: "Previous Driving License", livePath: "driving" },
    { folder: "visa/employment", type: "Employment Visa", previousType: "Previous Employment Visa", livePath: "visaEmployment" },
    { folder: "visa/visit", type: "Visit Visa", previousType: "Previous Visit Visa", livePath: "visaVisit" },
    { folder: "visa/spouse", type: "Spouse Visa", previousType: "Previous Spouse Visa", livePath: "visaSpouse" },
    { folder: "bank", type: "Previous Bank Details", previousType: "Previous Bank Details", livePath: "bank" },
];

const fileNameFromKey = (key) => {
    const base = String(key || "").split("/").pop() || "Document";
    return base.replace(/^[0-9a-f-]{36}-/i, "") || base;
};

const collectKeys = (value, into) => {
    if (!value) return;
    if (typeof value === "string") {
        const key = normalizeS3Key(value);
        if (key) into.add(key);
        return;
    }
    if (Array.isArray(value)) {
        value.forEach((item) => collectKeys(item, into));
        return;
    }
    if (typeof value === "object") {
        if (value.url) collectKeys(value.url, into);
        if (value.publicId) collectKeys(value.publicId, into);
        for (const nested of Object.values(value)) {
            if (nested && typeof nested === "object") collectKeys(nested, into);
        }
    }
};

const liveDocumentKey = (document) =>
    normalizeS3Key(document?.publicId) || normalizeS3Key(document?.url) || "";

const listPrefix = async (bucket, prefix) => {
    const keys = [];
    let token;
    do {
        const out = await s3Client.send(
            new ListObjectsV2Command({
                Bucket: bucket,
                Prefix: prefix,
                ContinuationToken: token,
            }),
        );
        for (const obj of out.Contents || []) {
            keys.push({
                key: obj.Key,
                lastModified: obj.LastModified ? new Date(obj.LastModified) : null,
                size: obj.Size || 0,
            });
        }
        token = out.IsTruncated ? out.NextContinuationToken : undefined;
    } while (token);
    return keys;
};

const folderOf = (key, employeeId) => {
    const prefix = `employee-documents/${employeeId}/`;
    if (!key.startsWith(prefix)) return "";
    const rest = key.slice(prefix.length);
    const parts = rest.split("/");
    if (parts[0] === "visa") return `visa/${parts[1] || ""}`;
    return parts[0] || "";
};

await mongoose.connect(process.env.MONGO_URI, { family: 4 });
const db = mongoose.connection.db;

const employeeQuery = ONLY_EMPLOYEE ? { employeeId: ONLY_EMPLOYEE } : {};
const employees = await db
    .collection("employeebasics")
    .find(employeeQuery)
    .project({ employeeId: 1, firstName: 1, lastName: 1, oldDocuments: 1 })
    .toArray();

if (!employees.length) {
    console.error(ONLY_EMPLOYEE ? `Employee ${ONLY_EMPLOYEE} was not found.` : "No employees found.");
    process.exit(1);
}

const employeeIds = employees.map((row) => row.employeeId);
const [passports, visas, emirates, labour, medical, driving, banks] = await Promise.all([
    db.collection("employeepassports").find({ employeeId: { $in: employeeIds } }).toArray(),
    db.collection("employeevisas").find({ employeeId: { $in: employeeIds } }).toArray(),
    db.collection("employeeemiratesids").find({ employeeId: { $in: employeeIds } }).toArray(),
    db.collection("employeelabourcards").find({ employeeId: { $in: employeeIds } }).toArray(),
    db.collection("employeemedicalinsurances").find({ employeeId: { $in: employeeIds } }).toArray(),
    db.collection("employeedrivinglicenses").find({ employeeId: { $in: employeeIds } }).toArray(),
    db.collection("employeebanks").find({ employeeId: { $in: employeeIds } }).toArray(),
]);

const byId = (rows) => new Map(rows.map((row) => [row.employeeId, row]));
const passportById = byId(passports);
const visaById = byId(visas);
const emiratesById = byId(emirates);
const labourById = byId(labour);
const medicalById = byId(medical);
const drivingById = byId(driving);
const bankById = byId(banks);

const liveCardsFor = (employeeId) => {
    const visa = visaById.get(employeeId) || {};
    const labourRow = labourById.get(employeeId)?.labourCard || null;
    return {
        passport: passportById.get(employeeId) || null,
        emirates: emiratesById.get(employeeId)?.emiratesId || null,
        labour: labourRow,
        labourContract: labourRow?.labourContractAttachment
            ? { document: labourRow.labourContractAttachment, lastUpdated: labourRow.lastUpdated }
            : null,
        medical: medicalById.get(employeeId)?.medicalInsurance || null,
        driving: drivingById.get(employeeId)?.drivingLicenceDetails || null,
        visaEmployment: visa.employment || null,
        visaVisit: visa.visit || null,
        visaSpouse: visa.spouse || null,
        bank: bankById.get(employeeId)
            ? {
                  document: bankById.get(employeeId).bankAttachment,
                  lastUpdated: bankById.get(employeeId).updatedAt || null,
                  bankName: bankById.get(employeeId).bankName || "",
                  accountNumber: bankById.get(employeeId).accountNumber || "",
              }
            : null,
    };
};

const buckets = getS3ReadBucketNames();
const planned = [];

for (const employee of employees) {
    const employeeId = employee.employeeId;
    const liveCards = liveCardsFor(employeeId);
    const oldKeys = new Set();
    (employee.oldDocuments || []).forEach((row) => collectKeys(row, oldKeys));

    const liveKeys = new Set();
    Object.values(liveCards).forEach((card) => collectKeys(card, liveKeys));

    const filesByKey = new Map();
    for (const bucket of buckets) {
        const listed = await listPrefix(bucket, `employee-documents/${employeeId}/`);
        for (const file of listed) {
            if (!filesByKey.has(file.key)) filesByKey.set(file.key, file);
        }
    }

    for (const card of CARD_FOLDERS) {
        const live = liveCards[card.livePath];
        const liveKey = liveDocumentKey(live?.document) || liveDocumentKey(live);
        const liveUpdated = live?.lastUpdated ? new Date(live.lastUpdated) : null;
        const liveFile = liveKey ? filesByKey.get(liveKey) : null;
        const cutoff = liveUpdated || liveFile?.lastModified || null;

        const candidates = [...filesByKey.values()]
            .filter((file) => folderOf(file.key, employeeId) === card.folder)
            .filter((file) => !JUNK_NAME.test(file.key))
            .filter((file) => file.key !== liveKey)
            .filter((file) => !liveKeys.has(file.key))
            .filter((file) => !oldKeys.has(file.key))
            .sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified));

        let chosen = null;
        let archiveReason = "Replaced";
        let type = card.type;

        if (liveKey) {
            chosen =
                candidates.find((file) => !cutoff || !file.lastModified || file.lastModified <= cutoff) ||
                null;
        } else if (candidates.length) {
            chosen = candidates[0];
            archiveReason = "Not Renewed";
            type = card.previousType;
        }

        if (!chosen) continue;

        planned.push({
            employeeId,
            name: `${employee.firstName || ""} ${employee.lastName || ""}`.trim(),
            folder: card.folder,
            type,
            archiveReason,
            key: chosen.key,
            lastModified: chosen.lastModified,
            liveKey: liveKey || null,
        });
    }
}

console.log(
    JSON.stringify(
        {
            mode: APPLY ? "apply" : "dry-run",
            employee: ONLY_EMPLOYEE || "all",
            restoreCount: planned.length,
            rows: planned,
        },
        null,
        2,
    ),
);

if (APPLY && planned.length) {
    for (const row of planned) {
        await db.collection("employeebasics").updateOne(
            { employeeId: row.employeeId },
            {
                $push: {
                    oldDocuments: {
                        type: row.type,
                        documentName: fileNameFromKey(row.key),
                        description:
                            row.archiveReason === "Not Renewed"
                                ? `Restored previous ${row.type.replace(/^Previous\s+/i, "")}`
                                : `Restored previous ${row.type}`,
                        issueDate: null,
                        expiryDate: null,
                        createdAt: new Date(),
                        archivedAt: row.lastModified || new Date(),
                        archiveReason: row.archiveReason,
                        document: {
                            name: fileNameFromKey(row.key),
                            url: row.key,
                            publicId: row.key,
                            mimeType: "application/pdf",
                        },
                    },
                },
            },
        );
    }
    console.log(`Restored ${planned.length} Old Documents row(s).`);
} else if (!APPLY) {
    console.log("Dry run only. Re-run with --apply to write these rows.");
}

await mongoose.disconnect();
