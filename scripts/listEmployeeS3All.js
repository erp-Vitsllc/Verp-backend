import dotenv from "dotenv";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import s3Client from "../config/s3Client.js";
import { getS3ReadBucketNames } from "../config/storageConfig.js";

dotenv.config();

const employeeIds = process.argv.slice(2);
const buckets = getS3ReadBucketNames();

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
                bucket,
                key: obj.Key,
                lastModified: obj.LastModified,
                size: obj.Size,
            });
        }
        token = out.IsTruncated ? out.NextContinuationToken : undefined;
    } while (token);
    return keys;
};

for (const employeeId of employeeIds) {
    const files = [];
    for (const bucket of buckets) {
        files.push(...(await listPrefix(bucket, `employee-documents/${employeeId}/`)));
    }
    files.sort((a, b) => new Date(a.lastModified) - new Date(b.lastModified));
    console.log(JSON.stringify({ employeeId, count: files.length, files }, null, 2));
}
