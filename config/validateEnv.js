/**
 * Boot-time environment variable validation.
 * Fails fast with a descriptive error if any required variable is missing.
 * Must be called AFTER dotenv.config() and BEFORE any other initialization.
 */
function validateEnv(options = {}) {
    const { exitOnError = true } = options;

    const required = process.env.MONGODB_URI
        ? ['JWT_SECRET', 'MONGODB_URI', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'S3_BUCKET_NAME', 'AWS_REGION']
        : [
            'JWT_SECRET',
            'MONGODB_USERNAME',
            'MONGODB_PASSWORD',
            'MONGODB_CLUSTER',
            'MONGODB_DATABASE',
            'AWS_ACCESS_KEY_ID',
            'AWS_SECRET_ACCESS_KEY',
            'S3_BUCKET_NAME',
            'AWS_REGION',
        ];

    const missing = required.filter((key) => !process.env[key] || process.env[key].trim() === '');
    const invalid = [];

    // Redis validation: require REDIS_URL or REDIS_HOST in production; validate REDIS_PORT if provided
    const hasRedisUrl = Boolean(process.env.REDIS_URL && process.env.REDIS_URL.trim() !== '');
    const hasRedisHost = Boolean(process.env.REDIS_HOST && process.env.REDIS_HOST.trim() !== '');

    if (process.env.NODE_ENV === 'production' && !hasRedisUrl && !hasRedisHost) {
        missing.push('REDIS_URL (or REDIS_HOST)');
    }

    if (process.env.REDIS_PORT && process.env.REDIS_PORT.trim() !== '') {
        const portNum = Number(process.env.REDIS_PORT);
        if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
            invalid.push(`REDIS_PORT must be an integer between 1 and 65535 (got "${process.env.REDIS_PORT}")`);
        }
    }

    if (hasRedisUrl) {
        try {
            const parsed = new URL(process.env.REDIS_URL.trim());
            if (!['redis:', 'rediss:'].includes(parsed.protocol)) {
                invalid.push(`REDIS_URL protocol must be redis: or rediss: (got "${parsed.protocol}")`);
            }
        } catch (_) {
            invalid.push('REDIS_URL is not a valid URL');
        }
    }

    if (missing.length > 0 || invalid.length > 0) {
        const messages = [
            ...missing.map((k) => `Missing required variable: ${k}`),
            ...invalid,
        ];
        console.error('\n╔══════════════════════════════════════════════════════════╗');
        console.error('║  FATAL: Environment configuration validation failed      ║');
        console.error('╠══════════════════════════════════════════════════════════╣');
        messages.forEach((msg) => {
            console.error(`║  ✗ ${msg.slice(0, 52).padEnd(52)}║`);
        });
        console.error('╚══════════════════════════════════════════════════════════╝\n');

        if (exitOnError) {
            process.exit(1);
        }
        throw new Error(`Invalid environment configuration: ${messages.join('; ')}`);
    }

    if (process.env.JWT_SECRET.length < 32) {
        console.warn('⚠️  WARNING: JWT_SECRET is shorter than 32 characters. Use a strong, random secret in production.');
    }

    return true;
}

module.exports = validateEnv;
