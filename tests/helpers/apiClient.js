/**
 * Tiny fetch-based API client for tests (no extra dependencies).
 * Every call returns { status, body } — body parsed as JSON when possible.
 */
function makeClient(baseUrl) {
    async function request(method, path, { token, body, headers = {} } = {}) {
        const opts = { method, headers: { ...headers } };
        if (token) opts.headers.Authorization = `Bearer ${token}`;
        if (body !== undefined) {
            opts.headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        }
        const res = await fetch(`${baseUrl}${path}`, opts);
        const text = await res.text();
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch (_) { parsed = text; }
        return { status: res.status, body: parsed };
    }

    return {
        get: (path, opts) => request('GET', path, opts),
        post: (path, body, opts = {}) => request('POST', path, { ...opts, body }),
        put: (path, body, opts = {}) => request('PUT', path, { ...opts, body }),
        patch: (path, body, opts = {}) => request('PATCH', path, { ...opts, body }),
        del: (path, opts) => request('DELETE', path, opts),
    };
}

module.exports = { makeClient };
