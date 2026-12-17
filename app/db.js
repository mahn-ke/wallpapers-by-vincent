// SQLite store for break rules, URL presets and admin sessions.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { normalizeRule } from './utils/schedule.js';

const SESSION_COOKIE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const sessionId = (cookie) => createHash('sha256').update(cookie).digest('hex');

function ruleFromRow(row) {
  return {
    id: row.id,
    label: row.label,
    kind: row.kind,
    weekdays: row.weekdays === null ? null : JSON.parse(row.weekdays),
    startDate: row.start_date,
    endDate: row.end_date,
    mode: row.mode,
    effectiveDate: row.effective_date,
    createdAt: row.created_at,
    createdBy: row.created_by
  };
}

export function openStore(file, { now = Date.now } = {}) {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS break_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('weekly', 'range')),
      weekdays TEXT,
      start_date TEXT NOT NULL,
      end_date TEXT,
      mode TEXT NOT NULL CHECK (mode IN ('retroactive', 'forward')),
      effective_date TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS url_presets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      query TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      name TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);

  const statements = {
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    listRules: db.prepare('SELECT * FROM break_rules ORDER BY effective_date, id'),
    getRule: db.prepare('SELECT * FROM break_rules WHERE id = ?'),
    insertRule: db.prepare(`INSERT INTO break_rules (label, kind, weekdays, start_date, end_date, mode, effective_date, created_at, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    setRuleEnd: db.prepare('UPDATE break_rules SET end_date = ? WHERE id = ?'),
    deleteRule: db.prepare('DELETE FROM break_rules WHERE id = ?'),
    listPresets: db.prepare('SELECT * FROM url_presets ORDER BY id'),
    insertPreset: db.prepare('INSERT INTO url_presets (label, query) VALUES (?, ?)'),
    insertSession: db.prepare('INSERT INTO sessions (id, subject, name, expires_at) VALUES (?, ?, ?, ?)'),
    getSession: db.prepare('SELECT subject, name, expires_at FROM sessions WHERE id = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE id = ?'),
    pruneSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?')
  };

  const store = {
    db,

    listRules() {
      return statements.listRules.all().map(ruleFromRow);
    },

    getRule(id) {
      const row = statements.getRule.get(id);
      return row ? ruleFromRow(row) : null;
    },

    addRule(rule, createdBy) {
      const normalized = normalizeRule(rule);
      const result = statements.insertRule.run(
        normalized.label,
        normalized.kind,
        normalized.weekdays === null ? null : JSON.stringify(normalized.weekdays),
        rule.startDate,
        rule.endDate || null,
        normalized.mode,
        rule.effectiveDate,
        now(),
        createdBy
      );
      return store.getRule(Number(result.lastInsertRowid));
    },

    setRuleEnd(id, endDate) {
      const rule = store.getRule(id);
      if (!rule) return null;
      normalizeRule({ ...rule, endDate });
      statements.setRuleEnd.run(endDate, id);
      return store.getRule(id);
    },

    deleteRule(id) {
      statements.deleteRule.run(id);
    },

    listPresets() {
      return statements.listPresets.all().map(({ id, label, query }) => ({ id, label, query }));
    },

    // One-time import of the former env configuration; later starts keep the
    // database as the admins left it.
    seedOnce({ rules, presets }) {
      if (statements.getMeta.get('seeded')) return false;
      db.exec('BEGIN');
      try {
        for (const rule of rules) store.addRule(rule, 'seed');
        for (const { label, query } of presets) statements.insertPreset.run(label, query);
        statements.setMeta.run('seeded', new Date(now()).toISOString());
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return true;
    },

    createSession({ subject, name }, ttlMs) {
      const cookie = randomBytes(32).toString('base64url');
      statements.insertSession.run(sessionId(cookie), subject, name, now() + ttlMs);
      return cookie;
    },

    getSession(cookie) {
      if (typeof cookie !== 'string' || !SESSION_COOKIE_PATTERN.test(cookie)) return null;
      const id = sessionId(cookie);
      const row = statements.getSession.get(id);
      if (!row) return null;
      if (row.expires_at <= now()) {
        statements.deleteSession.run(id);
        return null;
      }
      return { subject: row.subject, name: row.name };
    },

    deleteSession(cookie) {
      if (typeof cookie === 'string' && SESSION_COOKIE_PATTERN.test(cookie)) statements.deleteSession.run(sessionId(cookie));
    },

    pruneSessions() {
      statements.pruneSessions.run(now());
    },

    close() {
      db.close();
    }
  };
  return store;
}
