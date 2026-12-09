/**
 * Escapes all RegExp metacharacters in a user-supplied string so it can be
 * safely used inside `new RegExp(...)` or MongoDB `$regex` queries without
 * triggering ReDoS or wildcard injection.
 *
 * @param {string} str
 * @returns {string}
 */
function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = { escapeRegex };
