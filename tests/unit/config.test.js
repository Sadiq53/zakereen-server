const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const mongoose = require('mongoose');
const validateEnv = require('../../config/validateEnv');
const { resolveRedisConfig } = require('../../config/redis');

require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

test('validateEnv passes with valid environment variables', () => {
    assert.equal(validateEnv({ exitOnError: false }), true);
});

test('validateEnv rejects invalid REDIS_PORT, invalid REDIS_URL protocol, and missing prod Redis', () => {
    const origPort = process.env.REDIS_PORT;
    const origUrl = process.env.REDIS_URL;
    const origHost = process.env.REDIS_HOST;
    const origNodeEnv = process.env.NODE_ENV;
    try {
        process.env.REDIS_PORT = '70000';
        assert.throws(() => validateEnv({ exitOnError: false }), /REDIS_PORT/);

        process.env.REDIS_PORT = '6379';
        process.env.REDIS_URL = 'http://localhost:6379';
        assert.throws(() => validateEnv({ exitOnError: false }), /REDIS_URL protocol/);

        delete process.env.REDIS_URL;
        delete process.env.REDIS_HOST;
        process.env.NODE_ENV = 'production';
        assert.throws(() => validateEnv({ exitOnError: false }), /REDIS_URL/);
    } finally {
        if (origPort === undefined) delete process.env.REDIS_PORT;
        else process.env.REDIS_PORT = origPort;
        if (origUrl === undefined) delete process.env.REDIS_URL;
        else process.env.REDIS_URL = origUrl;
        if (origHost === undefined) delete process.env.REDIS_HOST;
        else process.env.REDIS_HOST = origHost;
        if (origNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = origNodeEnv;
    }
});

test('buildMongoUrl inserts database name BEFORE ?query parameters', () => {
    const origConnect = mongoose.connect;
    const origUser = process.env.MONGODB_USERNAME;
    const origPass = process.env.MONGODB_PASSWORD;
    const origCluster = process.env.MONGODB_CLUSTER;
    const origDb = process.env.MONGODB_DATABASE;
    const origUri = process.env.MONGODB_URI;

    try {
        mongoose.connect = () => Promise.resolve();
        delete process.env.MONGODB_URI;
        process.env.MONGODB_USERNAME = 'db_user';
        process.env.MONGODB_PASSWORD = 'p@ss#word';
        process.env.MONGODB_CLUSTER = 'cluster0.example.mongodb.net/?appName=Cluster0';
        process.env.MONGODB_DATABASE = 'wearezakereen';

        const { buildMongoUrl } = require('../../config/dataBase');
        assert.equal(
            buildMongoUrl(),
            'mongodb+srv://db_user:p%40ss%23word@cluster0.example.mongodb.net/wearezakereen?appName=Cluster0'
        );
        assert.equal(
            buildMongoUrl('wearezakereen_test'),
            'mongodb+srv://db_user:p%40ss%23word@cluster0.example.mongodb.net/wearezakereen_test?appName=Cluster0'
        );
    } finally {
        mongoose.connect = origConnect;
        process.env.MONGODB_USERNAME = origUser;
        process.env.MONGODB_PASSWORD = origPass;
        process.env.MONGODB_CLUSTER = origCluster;
        process.env.MONGODB_DATABASE = origDb;
        if (origUri !== undefined) process.env.MONGODB_URI = origUri;
    }
});

test('resolveRedisConfig applies REDIS_PORT to REDIS_URL and discrete REDIS_HOST', () => {
    const origUrl = process.env.REDIS_URL;
    const origPort = process.env.REDIS_PORT;
    const origHost = process.env.REDIS_HOST;
    const origTls = process.env.REDIS_TLS;
    try {
        process.env.REDIS_URL = 'rediss://user:pass@oregon.render.com:6379';
        process.env.REDIS_PORT = '6380';
        assert.deepEqual(resolveRedisConfig(), {
            url: 'rediss://user:pass@oregon.render.com:6380',
            isTls: true,
        });

        delete process.env.REDIS_URL;
        process.env.REDIS_HOST = 'redis.internal';
        process.env.REDIS_PORT = '6381';
        process.env.REDIS_TLS = 'true';
        assert.deepEqual(resolveRedisConfig(), {
            url: 'rediss://redis.internal:6381',
            isTls: true,
        });
    } finally {
        if (origUrl === undefined) delete process.env.REDIS_URL;
        else process.env.REDIS_URL = origUrl;
        if (origPort === undefined) delete process.env.REDIS_PORT;
        else process.env.REDIS_PORT = origPort;
        if (origHost === undefined) delete process.env.REDIS_HOST;
        else process.env.REDIS_HOST = origHost;
        if (origTls === undefined) delete process.env.REDIS_TLS;
        else process.env.REDIS_TLS = origTls;
    }
});
