const path = require('path');
const crypto = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const AppError = require('./AppError');

const AWS_REGION = process.env.AWS_REGION || 'us-east-2';

const s3Client = new S3Client({
    region: AWS_REGION,
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    },
});

const ALLOWED_UPLOAD_MIME_PREFIXES = [
    'image/',
    'video/',
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.',
    'text/plain',
];

function assertAllowedMimeType(mimeType) {
    const normalized = String(mimeType || '').toLowerCase().trim();
    const isAllowed = ALLOWED_UPLOAD_MIME_PREFIXES.some((prefix) => normalized.startsWith(prefix));
    if (!isAllowed) {
        throw new AppError(`Unsupported file MIME type: ${mimeType}`, 400);
    }
    return normalized;
}

function sanitizeFileName(fileName) {
    const base = path.basename(String(fileName || 'file')).replace(/[^a-zA-Z0-9._-]/g, '_');
    return base.slice(0, 120) || 'upload';
}

/**
 * Uploads a buffer to S3 and returns the public URL.
 * @param {Buffer} buffer
 * @param {string} mimetype
 * @param {string} folder
 * @returns {Promise<string>}
 */
async function uploadToS3(buffer, mimetype, folder = 'uploads') {
    const bucketName = process.env.S3_BUCKET_NAME;
    if (!bucketName) {
        throw new Error('S3_BUCKET_NAME is not defined in environment variables');
    }

    const uniqueId = crypto.randomBytes(8).toString('hex');
    const extension = (mimetype.split('/')[1] || 'jpg').replace(/[^a-zA-Z0-9]/g, '');
    const safeFolder = String(folder).replace(/[^a-zA-Z0-9/_-]/g, '');
    const key = `${safeFolder}/${Date.now()}-${uniqueId}.${extension}`;

    const command = new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: buffer,
        ContentType: mimetype,
    });

    await s3Client.send(command);

    return `https://${bucketName}.s3.${AWS_REGION}.amazonaws.com/${key}`;
}

/**
 * Generates a scoped presigned PUT URL for direct client-to-S3 media upload.
 */
async function createPresignedUploadUrl({ fileName, mimeType, folder = 'announcements/global', expiresIn = 300 }) {
    const bucketName = process.env.S3_BUCKET_NAME;
    if (!bucketName) {
        throw new Error('S3_BUCKET_NAME is not defined in environment variables');
    }

    const normalizedMime = assertAllowedMimeType(mimeType);
    const safeName = sanitizeFileName(fileName);
    const safeFolder = String(folder).replace(/[^a-zA-Z0-9/_-]/g, '');
    const uniqueId = crypto.randomBytes(16).toString('hex');
    const s3Key = `${safeFolder}/${uniqueId}-${safeName}`;

    const command = new PutObjectCommand({
        Bucket: bucketName,
        Key: s3Key,
        ContentType: normalizedMime,
    });

    const uploadUrl = await getSignedUrl(s3Client, command, { expiresIn });
    const publicUrl = `https://${bucketName}.s3.${AWS_REGION}.amazonaws.com/${s3Key}`;

    return { uploadUrl, s3Key, publicUrl };
}

module.exports = {
    s3Client,
    uploadToS3,
    createPresignedUploadUrl,
    sanitizeFileName,
    assertAllowedMimeType,
};
