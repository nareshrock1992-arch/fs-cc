import { query } from '../db/pool.js';
import { config } from '../config/index.js';
import { writeAudit } from './auditService.js';
import { withTransaction } from './scheduleService.js';
import { KEEP_DAYS_KEY, DEFAULT_KEEP_DAYS, keepDaysOf, readSetting } from './recordingCleanup.js';
import { applyDateRange, parsePagination } from '../utils/queryHelpers.js';
import { businessToday, shiftDate, toBusinessDateStr } from '../utils/timezone.js';
import {
  validateDefinition, normalizeAnswers, scoreEvaluation, scoreNormalized, questionsOf,
  answerValueOf, editRights, round1, LIMITS,
} from './qmScore.js';

// ─────────────────────────────────────────────────────────────────────────────
// QM1 quality scoring — database side (forms, evaluations, disputes, report).
// Contract: FS-ENGINEERING/feature-briefs/qm1-api-contract.md. Tables: migration 026.
//
// Access (decisions 2–4): admins everything; supervisors only their supervisor_queues
// (the same scope as recordings: out of scope = 404), scoring needs "evaluate_calls",
// nobody scores their own call. The user is read from the database on every request.
// Comments and dispute texts are personnel data: never logged, never copied to audit_log.
// ─────────────────────────────────────────────────────────────────────────────

export class QmError extends Error {
  constructor(status, message, code, details) {
    super(message);
    this.status = status; this.code = code; this.details = details;
  }
}
const notFound = () => new QmError(404, 'Not found');
const noPermission = (msg = 'You are not allowed to do this') => new QmError(403, msg, 'NO_PERMISSION');
const invalid = (details, msg = 'Some fields are not valid') => new QmError(400, msg, 'INVALID', details);

export const EVALUATE_PERMISSION = 'evaluate_calls';
const CALL_ID_RE = /^[A-Za-z0-9._@-]{1,64}$/;
const isId = (v) => /^[1-9][0-9]{0,17}$/.test(String(v ?? ''));
const isIntId = (v) => Number.isInteger(v) && v > 0 && v <= 2147483647;
const num = (v) => (v === null || v === undefined ? null : Number(v));
const iso = (v) => (v ? new Date(v).toISOString() : null);

// ── Who is asking ────────────────────────────────────────────────────────────

/**
 * The signed-in staff user as the database knows them now (role, permissions, queues,
 * the agent ids that count as "your own calls"). null = not an admin/supervisor.
 */
export async function loadStaff(userId, db = query) {
  if (!isIntId(Number(userId))) return null;
  const { rows } = await db(`SELECT id, username, role, permissions, monitor_extension FROM users WHERE id = $1`, [Number(userId)]);
  const u = rows[0];
  if (!u || (u.role !== 'admin' && u.role !== 'supervisor')) return null;
  const isAdmin = u.role === 'admin';
  const perms = Array.isArray(u.permissions) ? u.permissions : [];
  let queues = null;
  if (!isAdmin) {
    const { rows: q } = await db(
      `SELECT q.name FROM supervisor_queues sq JOIN queues q ON q.id = sq.queue_id WHERE sq.user_id = $1`, [u.id]);
    queues = new Set(q.map((r) => r.name));
  }
  const { rows: own } = await db(
    `SELECT lower(agent_id) AS id FROM agents
      WHERE lower(agent_id) = lower($1) OR ($2::text IS NOT NULL AND avaya_extension = $2::text)`,
    [u.username, u.monitor_extension ?? null]);
  const ownIds = new Set([String(u.username).toLowerCase(), ...own.map((r) => r.id)]);
  return {
    id: u.id, username: u.username, role: u.role, isAdmin, permissions: perms, queues, ownIds,
    canEvaluate: isAdmin || perms.includes(EVALUATE_PERMISSION),
    canView: isAdmin || perms.includes(EVALUATE_PERMISSION) || perms.includes('view_reports'),
    canReport: isAdmin || perms.includes('view_reports'),
  };
}

export const inScope = (user, queueName) => Boolean(user && (user.isAdmin || (queueName && user.queues?.has(queueName))));
export const isOwnCall = (user, agentId) => Boolean(user && agentId && user.ownIds?.has(String(agentId).toLowerCase()));
const actorOf = (user) => ({ actor: user.username, actorRole: user.role });
/** Nobody changes the score of their own call: not on create, edit, delete or dispute reply (admins too). */
const refuseOwnCall = (user, agentId) => {
  if (isOwnCall(user, agentId)) throw new QmError(409, 'You cannot change the score of your own call', 'OWN_CALL');
};
/** SQL list of the user's queues ($n::text[]) or null for admins. */
const scopeList = (user) => (user.isAdmin ? null : [...(user.queues || [])]);

/** Answered queue call with an agent? */
export const isAnsweredQueueCall = (c) => Boolean(c && c.agent_id && c.queue_name && (c.disposition === 'answered' || c.agent_answer_time));

/** Why this user cannot start scoring this call (null = may score). */
export function callBlockReason(user, call) {
  if (!isAnsweredQueueCall(call)) return 'not_answered';
  if (!inScope(user, call.queue_name)) return 'not_your_queue';
  if (isOwnCall(user, call.agent_id)) return 'own_call';
  if (!call.end_time) return 'call_in_progress';
  if (!user.canEvaluate) return 'no_permission';
  return null;
}

// ── Forms ────────────────────────────────────────────────────────────────────

const FORM_SELECT = `
  SELECT f.id, f.name, f.description, f.is_default, f.retired_at, f.created_at, f.updated_at,
    (SELECT row_to_json(x) FROM (SELECT v.id, v.version, v.published_at, v.published_by, v.definition
       FROM qm_form_versions v WHERE v.form_id = f.id AND v.published_at IS NOT NULL
      ORDER BY v.version DESC LIMIT 1) x) AS cur,
    (SELECT row_to_json(x) FROM (SELECT v.id, v.version, v.updated_at, v.definition
       FROM qm_form_versions v WHERE v.form_id = f.id AND v.published_at IS NULL) x) AS draft,
    (SELECT COALESCE(json_agg(json_build_object('id', q.id, 'name', q.name) ORDER BY q.name), '[]'::json)
       FROM qm_form_queues fq JOIN queues q ON q.id = fq.queue_id WHERE fq.form_id = f.id) AS queues,
    (SELECT count(*)::int FROM qm_evaluations e WHERE e.form_id = f.id AND e.deleted_at IS NULL AND e.status <> 'draft') AS scored
  FROM qm_forms f`;

function countQuestions(def) {
  const qs = questionsOf(def || {});
  return { questionCount: qs.length, criticalCount: qs.filter((q) => q.critical).length };
}

function formSummary(r) {
  const def = r.cur?.definition || r.draft?.definition;
  return {
    id: r.id, name: r.name, description: r.description ?? null, isDefault: Boolean(r.is_default),
    status: r.retired_at ? 'retired' : (r.cur ? 'published' : 'draft'),
    currentVersion: r.cur ? { id: r.cur.id, version: r.cur.version, publishedAt: iso(r.cur.published_at) } : null,
    draftVersion: r.draft ? { id: r.draft.id, version: r.draft.version, updatedAt: iso(r.draft.updated_at) } : null,
    queues: r.queues || [],
    ...countQuestions(def),
    scoredCount: Number(r.scored ?? 0),
  };
}

export async function listForms(user, db = query) {
  if (!user?.canView) throw noPermission();
  const { rows } = await db(`${FORM_SELECT} ORDER BY (f.retired_at IS NOT NULL), lower(f.name), f.id`);
  const all = rows.map(formSummary);
  return { data: user.isAdmin ? all : all.filter((f) => f.status === 'published') };
}

async function formRow(db, id) {
  if (!isId(id)) return null;
  const { rows } = await db(`${FORM_SELECT} WHERE f.id = $1`, [Number(id)]);
  return rows[0] || null;
}

export async function getForm(user, id, db = query) {
  if (!user?.canView) throw noPermission();
  const r = await formRow(db, id);
  if (!r) throw notFound();
  const s = formSummary(r);
  if (!user.isAdmin && s.status !== 'published') throw notFound();
  const { rows: versions } = await db(
    `SELECT v.id, v.version, v.published_at, v.published_by,
            (SELECT count(*)::int FROM qm_evaluations e WHERE e.form_version_id = v.id AND e.deleted_at IS NULL AND e.status <> 'draft') AS scored
       FROM qm_form_versions v WHERE v.form_id = $1 AND v.published_at IS NOT NULL ORDER BY v.version DESC`, [r.id]);
  return {
    ...s,
    draft: user.isAdmin && r.draft ? { id: r.draft.id, version: r.draft.version, definition: r.draft.definition } : null,
    published: r.cur ? { id: r.cur.id, version: r.cur.version, definition: r.cur.definition,
      publishedAt: iso(r.cur.published_at), publishedBy: r.cur.published_by } : null,
    versions: versions.map((v) => ({ id: v.id, version: v.version, publishedAt: iso(v.published_at),
      publishedBy: v.published_by, scoredCount: Number(v.scored) })),
  };
}

export async function getFormVersion(user, id, version, db = query) {
  if (!user?.canView) throw noPermission();
  if (!isId(id) || !isId(version)) throw notFound();
  const { rows } = await db(
    `SELECT v.id, v.form_id, v.version, v.definition, v.published_at, v.published_by, f.name, f.retired_at
       FROM qm_form_versions v JOIN qm_forms f ON f.id = v.form_id
      WHERE v.form_id = $1 AND v.version = $2`, [Number(id), Number(version)]);
  const v = rows[0];
  if (!v || (!user.isAdmin && !v.published_at)) throw notFound();
  return { formId: v.form_id, versionId: v.id, version: v.version, name: v.name, definition: v.definition,
    publishedAt: iso(v.published_at), publishedBy: v.published_by };
}

function checkFormFields(b, { creating }) {
  const errors = [];
  const out = {};
  if (creating || b.name !== undefined) {
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!name) errors.push({ path: 'name', message: 'Give the form a name' });
    else if (name.length > LIMITS.name) errors.push({ path: 'name', message: `Name: at most ${LIMITS.name} characters` });
    out.name = name;
  }
  if (b.description !== undefined) {
    if (b.description !== null && typeof b.description !== 'string') errors.push({ path: 'description', message: 'Description must be text' });
    else if ((b.description || '').trim().length > LIMITS.description) errors.push({ path: 'description', message: `Description: at most ${LIMITS.description} characters` });
    else out.description = (b.description || '').trim() || null;
  }
  if (b.queueIds !== undefined) {
    if (!Array.isArray(b.queueIds) || b.queueIds.length > 1000 || !b.queueIds.every(isIntId)) {
      errors.push({ path: 'queueIds', message: 'queueIds must be a list of queue ids' });
    } else out.queueIds = [...new Set(b.queueIds)];
  }
  if (b.isDefault !== undefined) {
    if (typeof b.isDefault !== 'boolean') errors.push({ path: 'isDefault', message: 'isDefault must be true or false' });
    else out.isDefault = b.isDefault;
  }
  if (b.definition !== undefined) {
    const v = validateDefinition(b.definition);
    if (v.errors.length) errors.push(...v.errors);
    else out.definition = v.value;
  }
  return { out, errors };
}

// Form-assignment changes (queue links, the default flag) also touch rows of OTHER forms
// (qm_form_queues rows of moved queues, the old default form). Two admins doing this at the
// same time could lock those rows in opposite orders and deadlock. So every transaction that
// may change assignments first takes one transaction-scoped advisory lock, before any row
// lock, and such changes run one after another. A deadlock that still happens maps to 409.
export const QM_FORM_ASSIGN_LOCK = 'qm_form_assignments';
async function lockAssignments(client) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [QM_FORM_ASSIGN_LOCK]);
}
/** Run a form transaction; a Postgres deadlock (40P01) becomes 409 FORMS_BUSY. */
async function formTx(tx, fn) {
  try {
    return await tx(fn);
  } catch (err) {
    if (err?.code === '40P01') throw new QmError(409, 'Someone else changed the forms, try again', 'FORMS_BUSY');
    throw err;
  }
}

async function setQueues(client, formId, queueIds) {
  if (queueIds.length) {
    const { rows } = await client.query(`SELECT id FROM queues WHERE id = ANY($1::int[])`, [queueIds]);
    if (rows.length !== queueIds.length) throw invalid([{ path: 'queueIds', message: 'One or more queues do not exist' }]);
  }
  await client.query(`DELETE FROM qm_form_queues WHERE form_id = $1 OR queue_id = ANY($2::int[])`, [formId, queueIds]);
  if (queueIds.length) {
    await client.query(`INSERT INTO qm_form_queues (queue_id, form_id) SELECT unnest($2::int[]), $1`, [formId, queueIds]);
  }
}

async function setDefault(client, formId, isDefault) {
  if (isDefault) await client.query(`UPDATE qm_forms SET is_default = false WHERE is_default AND id <> $1`, [formId]);
  await client.query(`UPDATE qm_forms SET is_default = $2 WHERE id = $1`, [formId, isDefault]);
}

const requireAdmin = (user) => { if (!user?.isAdmin) throw noPermission('Only admins can change quality forms'); };

export async function createForm(user, body, { tx = withTransaction, audit = writeAudit, db = query } = {}) {
  requireAdmin(user);
  const b = body && typeof body === 'object' ? body : {};
  const { out, errors } = checkFormFields(b, { creating: true });
  if (errors.length) throw invalid(errors);
  const id = await formTx(tx, async (client) => {
    if (out.queueIds || out.isDefault) await lockAssignments(client);
    const { rows } = await client.query(
      `INSERT INTO qm_forms (name, description, created_by, updated_by) VALUES ($1, $2, $3, $3) RETURNING id`,
      [out.name, out.description ?? null, user.username]);
    const fid = rows[0].id;
    await client.query(
      `INSERT INTO qm_form_versions (form_id, version, definition, created_by) VALUES ($1, 1, $2::jsonb, $3)`,
      [fid, JSON.stringify(out.definition || { sections: [] }), user.username]);
    if (out.queueIds) await setQueues(client, fid, out.queueIds);
    if (out.isDefault) await setDefault(client, fid, true);
    return fid;
  });
  await audit({ ...actorOf(user), action: 'QM_FORM_CREATED', entityType: 'qm_form', entityId: id,
    newValue: { name: out.name, queue_ids: out.queueIds || [], is_default: Boolean(out.isDefault) } });
  return getForm(user, id, db);
}

async function lockForm(client, id) {
  if (!isId(id)) throw notFound();
  const { rows } = await client.query(`SELECT * FROM qm_forms WHERE id = $1 FOR UPDATE`, [Number(id)]);
  if (!rows[0]) throw notFound();
  return rows[0];
}

export async function updateForm(user, id, body, { tx = withTransaction, audit = writeAudit, db = query } = {}) {
  requireAdmin(user);
  const b = body && typeof body === 'object' ? body : {};
  const { out, errors } = checkFormFields(b, { creating: false });
  if (errors.length) throw invalid(errors);
  const change = await formTx(tx, async (client) => {
    if (out.queueIds !== undefined || out.isDefault !== undefined) await lockAssignments(client);
    const f = await lockForm(client, id);
    if (f.retired_at) throw new QmError(409, 'This form is retired and cannot be changed', 'BAD_STATUS');
    const oldV = {}; const newV = {};
    const { rows: qBefore } = await client.query(`SELECT queue_id FROM qm_form_queues WHERE form_id = $1 ORDER BY queue_id`, [f.id]);
    if (out.name !== undefined && out.name !== f.name) { oldV.name = f.name; newV.name = out.name; }
    if (out.description !== undefined && out.description !== f.description) { oldV.description_changed = true; newV.description_changed = true; }
    if (out.name !== undefined || out.description !== undefined) {
      await client.query(`UPDATE qm_forms SET name = COALESCE($2, name), description = CASE WHEN $4 THEN $3 ELSE description END, updated_by = $5 WHERE id = $1`,
        [f.id, out.name ?? null, out.description ?? null, out.description !== undefined, user.username]);
    }
    if (out.definition) {
      const { rows: d } = await client.query(`SELECT id, version FROM qm_form_versions WHERE form_id = $1 AND published_at IS NULL FOR UPDATE`, [f.id]);
      if (d[0]) {
        await client.query(`UPDATE qm_form_versions SET definition = $2::jsonb WHERE id = $1 AND published_at IS NULL`, [d[0].id, JSON.stringify(out.definition)]);
        newV.draft_version = d[0].version;
      } else {
        const { rows: m } = await client.query(`SELECT COALESCE(max(version), 0) + 1 AS n FROM qm_form_versions WHERE form_id = $1`, [f.id]);
        await client.query(`INSERT INTO qm_form_versions (form_id, version, definition, created_by) VALUES ($1, $2, $3::jsonb, $4)`,
          [f.id, m[0].n, JSON.stringify(out.definition), user.username]);
        newV.draft_version = m[0].n;
      }
    }
    if (out.queueIds) {
      const before = qBefore.map((r) => r.queue_id);
      const after = [...out.queueIds].sort((a, z) => a - z);
      if (before.join(',') !== after.join(',')) { oldV.queue_ids = before; newV.queue_ids = after; }
      await setQueues(client, f.id, out.queueIds);
    }
    if (out.isDefault !== undefined && out.isDefault !== f.is_default) {
      oldV.is_default = f.is_default; newV.is_default = out.isDefault;
      await setDefault(client, f.id, out.isDefault);
    }
    return { formId: f.id, oldV, newV };
  });
  const material = Object.keys(change.newV).filter((k) => k !== 'draft_version');
  if (material.length) {
    await audit({ ...actorOf(user), action: 'QM_FORM_UPDATED', entityType: 'qm_form', entityId: change.formId,
      oldValue: change.oldV, newValue: change.newV });
  }
  return getForm(user, change.formId, db);
}

export async function publishForm(user, id, { tx = withTransaction, audit = writeAudit, db = query } = {}) {
  requireAdmin(user);
  const r = await tx(async (client) => {
    const f = await lockForm(client, id);
    if (f.retired_at) throw new QmError(409, 'This form is retired', 'BAD_STATUS');
    const { rows: d } = await client.query(
      `SELECT id, version, definition FROM qm_form_versions WHERE form_id = $1 AND published_at IS NULL FOR UPDATE`, [f.id]);
    if (!d[0]) throw new QmError(409, 'There is no draft to publish', 'NO_DRAFT');
    const v = validateDefinition(d[0].definition, { forPublish: true });
    if (v.errors.length) {
      const onlyWeights = !v.weightsOk && v.errors.every((e) => e.path === 'definition.sections' && /weights/i.test(e.message));
      throw new QmError(400, onlyWeights ? 'Section weights must add up to 100 %' : 'The form is not complete yet',
        onlyWeights ? 'WEIGHTS_NOT_100' : 'INVALID', v.errors);
    }
    const { rows: prev } = await client.query(
      `SELECT max(version) AS v FROM qm_form_versions WHERE form_id = $1 AND published_at IS NOT NULL`, [f.id]);
    await client.query(
      `UPDATE qm_form_versions SET definition = $2::jsonb, published_at = now(), published_by = $3 WHERE id = $1 AND published_at IS NULL`,
      [d[0].id, JSON.stringify(v.value), user.username]);
    return { formId: f.id, name: f.name, version: d[0].version, previous: prev[0]?.v ?? null };
  });
  await audit({ ...actorOf(user), action: 'QM_FORM_PUBLISHED', entityType: 'qm_form', entityId: r.formId,
    oldValue: { version: r.previous }, newValue: { name: r.name, version: r.version } });
  return getForm(user, r.formId, db);
}

export async function discardDraft(user, id, { tx = withTransaction, db = query } = {}) {
  requireAdmin(user);
  const formId = await tx(async (client) => {
    const f = await lockForm(client, id);
    const { rows: pub } = await client.query(`SELECT 1 FROM qm_form_versions WHERE form_id = $1 AND published_at IS NOT NULL LIMIT 1`, [f.id]);
    if (!pub[0]) throw new QmError(409, 'This form was never published: delete the form instead', 'BAD_STATUS');
    const { rowCount } = await client.query(`DELETE FROM qm_form_versions WHERE form_id = $1 AND published_at IS NULL`, [f.id]);
    if (!rowCount) throw new QmError(409, 'There is no draft to discard', 'NO_DRAFT');
    return f.id;
  });
  return getForm(user, formId, db);
}

export async function retireForm(user, id, { tx = withTransaction, audit = writeAudit, db = query } = {}) {
  requireAdmin(user);
  const r = await formTx(tx, async (client) => {
    await lockAssignments(client);
    const f = await lockForm(client, id);
    if (f.retired_at) throw new QmError(409, 'This form is already retired', 'BAD_STATUS');
    const { rows: q } = await client.query(`SELECT queue_id FROM qm_form_queues WHERE form_id = $1 ORDER BY queue_id`, [f.id]);
    await client.query(`DELETE FROM qm_form_queues WHERE form_id = $1`, [f.id]);
    await client.query(`DELETE FROM qm_form_versions WHERE form_id = $1 AND published_at IS NULL`, [f.id]);
    await client.query(`UPDATE qm_forms SET retired_at = now(), is_default = false, updated_by = $2 WHERE id = $1`, [f.id, user.username]);
    return { formId: f.id, name: f.name, isDefault: f.is_default, queueIds: q.map((x) => x.queue_id) };
  });
  await audit({ ...actorOf(user), action: 'QM_FORM_RETIRED', entityType: 'qm_form', entityId: r.formId,
    oldValue: { is_default: r.isDefault, queue_ids: r.queueIds }, newValue: { name: r.name, retired: true } });
  return getForm(user, r.formId, db);
}

export async function deleteForm(user, id, { tx = withTransaction, audit = writeAudit } = {}) {
  requireAdmin(user);
  const r = await formTx(tx, async (client) => {
    await lockAssignments(client);
    const f = await lockForm(client, id);
    const { rows } = await client.query(
      `SELECT EXISTS (SELECT 1 FROM qm_form_versions WHERE form_id = $1 AND published_at IS NOT NULL)
           OR EXISTS (SELECT 1 FROM qm_evaluations WHERE form_id = $1) AS used`, [f.id]);
    if (rows[0].used) throw new QmError(409, 'This form was published: retire it instead, so old scores keep their questions', 'FORM_IN_USE');
    await client.query(`DELETE FROM qm_forms WHERE id = $1`, [f.id]);
    return { formId: f.id, name: f.name };
  });
  await audit({ ...actorOf(user), action: 'QM_FORM_DELETED', entityType: 'qm_form', entityId: r.formId, oldValue: { name: r.name } });
}

/** Published, not retired forms (latest version each). */
export async function publishedForms(db = query) {
  const { rows } = await db(
    `SELECT f.id AS form_id, f.name, v.id AS version_id, v.version
       FROM qm_forms f
       JOIN LATERAL (SELECT id, version FROM qm_form_versions WHERE form_id = f.id AND published_at IS NOT NULL
                      ORDER BY version DESC LIMIT 1) v ON true
      WHERE f.retired_at IS NULL ORDER BY lower(f.name), f.id`);
  return rows.map((r) => ({ formId: r.form_id, name: r.name, versionId: r.version_id, version: r.version }));
}

/** The form a queue uses: its own (published, not retired) or the default. */
export async function formForQueue(queueName, db = query) {
  const { rows } = await db(
    `SELECT * FROM (
       SELECT f.id AS form_id, f.name, v.id AS version_id, v.version, v.definition, 'queue' AS source, 1 AS rank
         FROM queues q JOIN qm_form_queues fq ON fq.queue_id = q.id
         JOIN qm_forms f ON f.id = fq.form_id AND f.retired_at IS NULL
         JOIN LATERAL (SELECT id, version, definition FROM qm_form_versions WHERE form_id = f.id AND published_at IS NOT NULL
                        ORDER BY version DESC LIMIT 1) v ON true
        WHERE q.name = $1
       UNION ALL
       SELECT f.id, f.name, v.id, v.version, v.definition, 'default', 2
         FROM qm_forms f
         JOIN LATERAL (SELECT id, version, definition FROM qm_form_versions WHERE form_id = f.id AND published_at IS NOT NULL
                        ORDER BY version DESC LIMIT 1) v ON true
        WHERE f.is_default AND f.retired_at IS NULL) x
     ORDER BY rank LIMIT 1`, [queueName ?? null]);
  const r = rows[0];
  return r ? { formId: r.form_id, name: r.name, versionId: r.version_id, version: r.version, source: r.source, definition: r.definition } : null;
}

async function chosenForm(db, formId) {
  if (!isIntId(formId)) throw invalid([{ path: 'formId', message: 'formId must be a form id' }]);
  const { rows } = await db(
    `SELECT f.id AS form_id, f.name, f.retired_at, v.id AS version_id, v.version, v.definition
       FROM qm_forms f
       LEFT JOIN LATERAL (SELECT id, version, definition FROM qm_form_versions WHERE form_id = f.id AND published_at IS NOT NULL
                           ORDER BY version DESC LIMIT 1) v ON true
      WHERE f.id = $1`, [formId]);
  const r = rows[0];
  if (!r || r.retired_at || !r.version_id) throw new QmError(409, 'Choose a published form', 'FORM_NOT_PUBLISHED');
  return { formId: r.form_id, name: r.name, versionId: r.version_id, version: r.version, definition: r.definition };
}

// ── Calls ────────────────────────────────────────────────────────────────────

async function loadCall(db, callUuid) {
  if (typeof callUuid !== 'string' || !CALL_ID_RE.test(callUuid)) return null;
  const { rows } = await db(
    `SELECT c.call_uuid, c.agent_id, c.queue_name, c.ani, c.cid_name, c.start_time, c.end_time, c.agent_answer_time,
            c.wait_seconds, c.talk_seconds, c.disposition, a.full_name AS agent_name,
            w.disposition_name AS outcome_name, w.notes AS outcome_notes
       FROM calls c
       LEFT JOIN agents a ON a.agent_id = c.agent_id
       LEFT JOIN call_wrapups w ON w.call_uuid = c.call_uuid
      WHERE c.call_uuid = $1`, [callUuid]);
  return rows[0] || null;
}

/** Recording state for a call: available (until when), deleted (cleaned up) or none. */
export async function recordingState(db, callUuid) {
  const { rows } = await db(`SELECT created_at, deleted_at, legal_hold FROM call_recordings WHERE call_uuid = $1`, [callUuid]);
  const r = rows[0];
  if (!r) return { status: 'none', availableUntil: null };
  if (r.deleted_at) return { status: 'deleted', availableUntil: null };
  const days = keepDaysOf((await readSetting(db, KEEP_DAYS_KEY)) ?? DEFAULT_KEEP_DAYS);
  const until = !r.legal_hold && days > 0 ? new Date(new Date(r.created_at).getTime() + days * 86400000).toISOString() : null;
  return { status: 'available', availableUntil: until };
}

const EV_SELECT = `
  SELECT e.*, f.name AS form_name, v.version, v.definition, a.full_name AS agent_name,
         (SELECT max(cv.version) FROM qm_form_versions cv WHERE cv.form_id = e.form_id AND cv.published_at IS NOT NULL) AS current_version,
         EXISTS (SELECT 1 FROM qm_disputes d WHERE d.evaluation_id = e.id AND d.replied_at IS NULL) AS dispute_open
    FROM qm_evaluations e
    JOIN qm_forms f ON f.id = e.form_id
    JOIN qm_form_versions v ON v.id = e.form_version_id
    LEFT JOIN agents a ON a.agent_id = e.agent_id`;

/** `mine` = the current user is the evaluator (the portal uses it to find "my draft"). */
function evSummary(e, userId) {
  return {
    id: Number(e.id), callUuid: e.call_uuid, agentId: e.agent_id, agentName: e.agent_name ?? null, queue: e.queue_name,
    callStartedAt: iso(e.call_started_at), formId: e.form_id, formName: e.form_name, version: e.version,
    evaluatorName: e.evaluator_name, mine: userId != null && Number(e.evaluator_id) === Number(userId),
    status: e.status, score: num(e.score), criticalFail: Boolean(e.critical_fail),
    submittedAt: iso(e.submitted_at), disputeOpen: Boolean(e.dispute_open),
  };
}

/** Which call an evaluation is about, in every QM_EVALUATION_* / QM_DISPUTE_ANSWERED audit payload
 *  (Activity Log: "Submitted evaluation of call 09:58 (SAPAPPS, Vikram N) · 66 %"). No comment texts. */
const callContext = (e) => ({ call_uuid: e.call_uuid, call_started_at: iso(e.call_started_at), agent_id: e.agent_id,
  agent_name: e.agent_name ?? null, queue: e.queue_name });

export async function callForScoring(user, callUuid, db = query) {
  if (!user?.canView) throw noPermission();
  const call = await loadCall(db, callUuid);
  if (!call || !inScope(user, call.queue_name)) throw notFound();
  let reason = callBlockReason(user, call);
  const { rows: evs } = await db(`${EV_SELECT}
     WHERE e.call_uuid = $1 AND e.deleted_at IS NULL AND (e.status <> 'draft' OR e.evaluator_id = $2 OR $3::boolean)
     ORDER BY e.created_at`, [call.call_uuid, user.id, user.isAdmin]);
  const suggested = await formForQueue(call.queue_name, db);
  if (!reason && suggested) {
    const same = evs.find((e) => e.form_id === suggested.formId);
    if (same && same.status !== 'draft') reason = 'already_scored';
    else if (same && same.evaluator_id !== user.id) reason = 'draft_by_other';
  }
  return {
    call: {
      callUuid: call.call_uuid, agentId: call.agent_id, agentName: call.agent_name ?? null, queue: call.queue_name,
      ani: call.ani, callerName: call.cid_name ?? null, startTime: iso(call.start_time), endTime: iso(call.end_time),
      waitSeconds: num(call.wait_seconds), talkSeconds: num(call.talk_seconds),
      outcomeName: call.outcome_name ?? null, outcomeNotes: call.outcome_notes ?? null,
    },
    recording: await recordingState(db, call.call_uuid),
    canEvaluate: reason === null, reason,
    suggestedForm: suggested,
    forms: await publishedForms(db),
    evaluations: evs.map((e) => evSummary(e, user.id)),
  };
}

// ── Evaluations ──────────────────────────────────────────────────────────────

function checkOverall(v, { required }) {
  if (v === undefined || v === null || v === '') {
    return required ? { error: { path: 'overallComment', message: 'Write an overall comment' } } : { value: null };
  }
  if (typeof v !== 'string') return { error: { path: 'overallComment', message: 'overallComment must be text' } };
  const t = v.trim();
  if (!t && required) return { error: { path: 'overallComment', message: 'Write an overall comment' } };
  if (t.length > LIMITS.overallComment) return { error: { path: 'overallComment', message: `Overall comment: at most ${LIMITS.overallComment} characters` } };
  return { value: t || null };
}

function checkReason(v, field = 'reason', max = 500) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = v.trim();
  if (t.length > max) throw invalid([{ path: field, message: `${field}: at most ${max} characters` }]);
  return t;
}

const rowsForInsert = (normalized) => normalized.map((a) => ({
  section_id: a.question.sectionId, question_id: a.question.id, question_text: a.question.text,
  question_type: a.question.type, max_points: a.question.maxPoints ?? null, critical: Boolean(a.question.critical),
  value_text: a.answered ? a.valueText : null, value_num: a.answered ? a.valueNum : null,
  fraction: a.fraction === null ? null : Math.round(a.fraction * 1e6) / 1e6,
  comment: a.comment, timestamp_sec: a.timestampSec,
}));

async function replaceAnswers(client, evId, normalized) {
  await client.query(`DELETE FROM qm_answers WHERE evaluation_id = $1`, [evId]);
  if (!normalized.length) return;
  await client.query(
    `INSERT INTO qm_answers (evaluation_id, section_id, question_id, question_text, question_type, max_points, critical,
                             value_text, value_num, fraction, comment, timestamp_sec)
     SELECT $1, x.section_id, x.question_id, x.question_text, x.question_type, x.max_points, x.critical,
            x.value_text, x.value_num, x.fraction, x.comment, x.timestamp_sec
       FROM jsonb_to_recordset($2::jsonb) AS x(section_id text, question_id text, question_text text, question_type text,
            max_points int, critical boolean, value_text text, value_num numeric, fraction numeric, comment text, timestamp_sec int)`,
    [evId, JSON.stringify(rowsForInsert(normalized))]);
}

/** API answers → normalised; 400 on errors; on submit every question and the overall comment are needed. */
function prepareAnswers(definition, answers, { submit }) {
  const n = normalizeAnswers(definition, answers);
  if (n.errors.length) throw invalid(n.errors);
  if (submit && n.missing.length) throw new QmError(400, 'Answer every question (or N/A) before you submit', 'INCOMPLETE', n.missing);
  return n.value;
}

/** Answers as stored → API answers. */
const storedToApi = (rows) => rows.map((r) => ({ questionId: r.question_id, value: answerValueOf(r),
  comment: r.comment ?? undefined, timestampSec: r.timestamp_sec ?? undefined }));

/** Old → new answer values that changed (for the Activity Log; no comment texts). */
function answerChanges(oldRows, newNorm) {
  const before = new Map(oldRows.map((r) => [r.question_id, { v: answerValueOf(r), text: r.question_text, c: r.comment ?? null }]));
  const out = [];
  for (const a of newNorm) {
    const was = before.get(a.question.id);
    const now = a.answered ? (a.na ? 'na' : (a.valueText ?? a.valueNum)) : null;
    const nowC = a.comment ?? null;
    if (!was || was.v !== now || was.c !== nowC) {
      const ch = { question: a.question.text, old: was ? was.v : null, new: now };
      if ((was?.c ?? null) !== nowC) ch.comment_changed = true;
      out.push(ch);
    }
    before.delete(a.question.id);
  }
  for (const [, was] of before) out.push({ question: was.text, old: was.v, new: null });
  return out;
}

export async function createEvaluation(user, body, { tx = withTransaction, audit = writeAudit, db = query } = {}) {
  if (!user?.canView) throw noPermission();
  const b = body && typeof body === 'object' ? body : {};
  const call = await loadCall(db, b.callUuid);
  if (!call || !inScope(user, call.queue_name)) throw notFound();
  if (!user.canEvaluate) throw noPermission('You need the "Evaluate calls" permission to score calls');
  const block = callBlockReason(user, call);
  if (block === 'own_call') throw new QmError(409, 'You cannot score your own call', 'OWN_CALL');
  if (block) throw new QmError(409, block === 'call_in_progress' ? 'The call has not ended yet' : 'Only answered queue calls with an agent can be scored', 'NOT_SCORABLE');
  if (b.submit !== undefined && typeof b.submit !== 'boolean') throw invalid([{ path: 'submit', message: 'submit must be true or false' }]);
  const submit = b.submit === true;
  const form = b.formId !== undefined && b.formId !== null ? await chosenForm(db, b.formId) : await formForQueue(call.queue_name, db);
  if (!form) throw new QmError(409, 'No quality form is set up for this queue and there is no default form', 'NO_FORM');
  const normalized = prepareAnswers(form.definition, b.answers, { submit });
  const overall = checkOverall(b.overallComment, { required: submit });
  if (overall.error) throw invalid([overall.error]);
  const sc = scoreNormalized(form.definition, normalized);
  let evId;
  try {
    evId = await tx(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO qm_evaluations (call_uuid, agent_id, queue_name, call_started_at, form_id, form_version_id,
                                     evaluator_id, evaluator_name, status, score, raw_score, critical_fail, overall_comment, submitted_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, CASE WHEN $14::boolean THEN now() END)
         RETURNING id`,
        [call.call_uuid, call.agent_id, call.queue_name, call.start_time, form.formId, form.versionId,
          user.id, user.username, submit ? 'submitted' : 'draft', sc.score, sc.rawScore, sc.criticalFail, overall.value, submit]);
      await replaceAnswers(client, rows[0].id, normalized);
      return rows[0].id;
    });
  } catch (err) {
    if (err?.code !== '23505') throw err;
    const { rows } = await db(
      `SELECT id, status, evaluator_id FROM qm_evaluations WHERE call_uuid = $1 AND form_id = $2 AND deleted_at IS NULL`,
      [call.call_uuid, form.formId]);
    const ex = rows[0];
    if (ex && ex.status === 'draft' && ex.evaluator_id !== user.id) {
      throw new QmError(409, 'Someone else is already scoring this call with this form', 'DRAFT_BY_OTHER');
    }
    throw new QmError(409, 'This call is already scored with this form', 'ALREADY_SCORED', ex ? { evaluationId: Number(ex.id) } : undefined);
  }
  if (submit) {
    await audit({ ...actorOf(user), action: 'QM_EVALUATION_SUBMITTED', entityType: 'qm_evaluation', entityId: evId,
      newValue: { ...callContext({ ...call, call_started_at: call.start_time }), form: form.name,
        version: form.version, score: sc.score, critical_fail: sc.criticalFail } });
  }
  return getEvaluation(user, evId, db);
}

/** Visible evaluation row (null = not found / not allowed). */
async function visibleEvaluation(db, user, id, { lock = false, client } = {}) {
  if (!isId(id)) return null;
  const run = client ? (s, p) => client.query(s, p) : db;
  const { rows } = await run(`${EV_SELECT} WHERE e.id = $1 AND e.deleted_at IS NULL${lock ? ' FOR UPDATE OF e' : ''}`, [String(id)]);
  const e = rows[0];
  if (!e || !inScope(user, e.queue_name)) return null;
  if (e.status === 'draft' && !user.isAdmin && Number(e.evaluator_id) !== Number(user.id)) return null;
  return e;
}

function disputeOut(d, { forAgent = false } = {}) {
  if (!d) return null;
  const out = {
    reason: d.reason, createdAt: iso(d.created_at), reply: d.reply ?? null, outcome: d.outcome ?? null,
    repliedAt: iso(d.replied_at), oldScore: num(d.old_score), newScore: num(d.new_score),
  };
  if (!forAgent) out.repliedBy = d.replied_by_name ?? null;
  return out;
}

export async function getEvaluation(user, id, db = query) {
  if (!user?.canView) throw noPermission();
  const e = await visibleEvaluation(db, user, id);
  if (!e) throw notFound();
  const [{ rows: answers }, { rows: disputes }, { rows: history }, recording] = await Promise.all([
    db(`SELECT * FROM qm_answers WHERE evaluation_id = $1`, [e.id]),
    db(`SELECT * FROM qm_disputes WHERE evaluation_id = $1`, [e.id]),
    db(`SELECT created_at, actor, actor_role, action, old_value, new_value FROM audit_log
         WHERE entity_type = 'qm_evaluation' AND entity_id = $1 ORDER BY created_at, id`, [String(e.id)]),
    recordingState(db, e.call_uuid),
  ]);
  const byQ = new Map(answers.map((a) => [a.question_id, a]));
  const apiAnswers = questionsOf(e.definition).map((q) => {
    const a = byQ.get(q.id);
    return { questionId: q.id, sectionId: q.sectionId, questionText: a?.question_text ?? q.text, type: q.type,
      maxPoints: q.maxPoints ?? null, critical: Boolean(q.critical), value: a ? answerValueOf(a) : null,
      comment: a?.comment ?? null, timestampSec: a?.timestamp_sec ?? null };
  });
  const breakdown = scoreEvaluation(e.definition, storedToApi(answers));
  const rights = editRights(e, user);
  const dispute = disputes[0] || null;
  const own = isOwnCall(user, e.agent_id);
  return {
    ...evSummary(e, user.id),
    form: { id: e.form_id, name: e.form_name, versionId: e.form_version_id, version: e.version, currentVersion: e.current_version },
    evaluator: { id: e.evaluator_id, name: e.evaluator_name },
    wouldHaveBeen: e.critical_fail ? num(e.raw_score) : null,
    overallComment: e.overall_comment ?? null,
    createdAt: iso(e.created_at), updatedAt: iso(e.updated_at), acknowledgedAt: iso(e.acknowledged_at), disputedAt: iso(e.disputed_at),
    definition: e.definition,
    answers: apiAnswers,
    breakdown: { score: breakdown.score, criticalFail: breakdown.criticalFail, wouldHaveBeen: breakdown.wouldHaveBeen,
      answered: breakdown.answered, na: breakdown.na, total: breakdown.total, complete: breakdown.complete, sections: breakdown.sections },
    dispute: disputeOut(dispute),
    recording,
    can: {
      edit: !own && rights.allowed && (user.isAdmin || user.canEvaluate),
      editNeedsReason: !own && rights.allowed && rights.needsReason,
      delete: (e.status === 'draft' && Number(e.evaluator_id) === Number(user.id)) || (!own && user.isAdmin),
      reply: Boolean(!own && dispute && !dispute.replied_at && e.status === 'disputed' && (user.isAdmin || user.canEvaluate)),
    },
    history: history.map((h) => ({ at: iso(h.created_at), actor: h.actor, actorRole: h.actor_role, action: h.action,
      oldValue: h.old_value ?? null, newValue: h.new_value ?? null })),
  };
}

export async function updateEvaluation(user, id, body, { tx = withTransaction, audit = writeAudit, db = query } = {}) {
  if (!user?.canView) throw noPermission();
  const b = body && typeof body === 'object' ? body : {};
  if (b.submit !== undefined && typeof b.submit !== 'boolean') throw invalid([{ path: 'submit', message: 'submit must be true or false' }]);
  const reason = checkReason(b.reason);
  const res = await tx(async (client) => {
    const e = await visibleEvaluation(db, user, id, { lock: true, client });
    if (!e) throw notFound();
    if (!user.isAdmin && !user.canEvaluate) throw noPermission('You need the "Evaluate calls" permission to score calls');
    refuseOwnCall(user, e.agent_id);
    const rights = editRights(e, user);
    if (!rights.allowed) {
      if (rights.code === 'DISPUTE_OPEN') {
        throw new QmError(409, 'The agent disputed this evaluation. Answer the dispute; choose "Change the score" there to change it.', 'DISPUTE_OPEN');
      }
      if (rights.code === 'EDIT_LOCKED') {
        throw new QmError(409, 'This evaluation can no longer be changed by you (7 days passed or the agent responded). An admin can change it with a reason.', 'EDIT_LOCKED');
      }
      throw noPermission('Only the evaluator or an admin can change this evaluation');
    }
    if (rights.needsReason && !reason) throw new QmError(400, 'Give a reason for this change', 'REASON_REQUIRED');
    const wasDraft = e.status === 'draft';
    const submitting = wasDraft && b.submit === true;
    const final = !wasDraft || submitting;
    const { rows: oldRows } = await client.query(`SELECT * FROM qm_answers WHERE evaluation_id = $1`, [e.id]);
    const answersIn = b.answers !== undefined ? b.answers : storedToApi(oldRows);
    const normalized = prepareAnswers(e.definition, answersIn, { submit: final });
    const overallIn = b.overallComment !== undefined ? b.overallComment : e.overall_comment;
    const overall = checkOverall(overallIn, { required: final });
    if (overall.error) throw invalid([overall.error]);
    const sc = scoreNormalized(e.definition, normalized);
    await replaceAnswers(client, e.id, normalized);
    await client.query(
      `UPDATE qm_evaluations SET score = $2, raw_score = $3, critical_fail = $4, overall_comment = $5,
              status = CASE WHEN $6 THEN 'submitted' ELSE status END,
              submitted_at = CASE WHEN $6 THEN now() ELSE submitted_at END
        WHERE id = $1`,
      [e.id, sc.score, sc.rawScore, sc.criticalFail, overall.value, submitting]);
    return { e, sc, submitting, wasDraft, changes: answerChanges(oldRows, normalized),
      commentChanged: (e.overall_comment ?? null) !== overall.value };
  });
  const { e, sc } = res;
  if (res.submitting) {
    await audit({ ...actorOf(user), action: 'QM_EVALUATION_SUBMITTED', entityType: 'qm_evaluation', entityId: e.id,
      newValue: { ...callContext(e), form: e.form_name,
        version: e.version, score: sc.score, critical_fail: sc.criticalFail } });
  } else if (!res.wasDraft) {
    await audit({ ...actorOf(user), action: 'QM_EVALUATION_EDITED', entityType: 'qm_evaluation', entityId: e.id,
      oldValue: { score: num(e.score), critical_fail: Boolean(e.critical_fail), answers: res.changes.map((c) => ({ question: c.question, value: c.old })) },
      newValue: { ...callContext(e), score: sc.score, critical_fail: sc.criticalFail, answers: res.changes.map((c) => ({ question: c.question, value: c.new, ...(c.comment_changed ? { comment_changed: true } : {}) })),
        ...(res.commentChanged ? { overall_comment_changed: true } : {}), ...(reason ? { reason } : {}) } });
  }
  return getEvaluation(user, e.id, db);
}

export async function deleteEvaluation(user, id, body, { tx = withTransaction, audit = writeAudit, db = query } = {}) {
  if (!user?.canView) throw noPermission();
  const reason = checkReason(body?.reason);
  const r = await tx(async (client) => {
    const e = await visibleEvaluation(db, user, id, { lock: true, client });
    if (!e) throw notFound();
    const mineDraft = e.status === 'draft' && Number(e.evaluator_id) === Number(user.id);
    if (mineDraft) {
      await client.query(`DELETE FROM qm_evaluations WHERE id = $1 AND status = 'draft'`, [e.id]);
      return { e, hard: true };
    }
    if (!user.isAdmin) throw noPermission('Only an admin can delete an evaluation');
    refuseOwnCall(user, e.agent_id);
    if (!reason) throw new QmError(400, 'Give a reason for deleting this evaluation', 'REASON_REQUIRED');
    await client.query(`UPDATE qm_evaluations SET deleted_at = now(), deleted_by = $2, delete_reason = $3 WHERE id = $1`,
      [e.id, user.username, reason]);
    return { e, hard: false };
  });
  if (!r.hard) {
    await audit({ ...actorOf(user), action: 'QM_EVALUATION_DELETED', entityType: 'qm_evaluation', entityId: r.e.id,
      oldValue: { ...callContext(r.e), status: r.e.status, score: num(r.e.score) },
      newValue: { deleted: true, reason } });
  }
}

const STATUSES = ['draft', 'submitted', 'acknowledged', 'disputed', 'dispute_answered'];

export async function listEvaluations(user, q = {}, db = query) {
  if (!user?.canView) throw noPermission();
  const { page, limit, offset } = parsePagination(q);
  const params = [user.id];
  const conds = [`e.deleted_at IS NULL`, `(e.status <> 'draft' OR e.evaluator_id = $1)`];
  conds.push(...applyDateRange(q, params, 'e.call_started_at'));
  const scope = scopeList(user);
  if (scope) { params.push(scope); conds.push(`e.queue_name = ANY($${params.length}::text[])`); }
  if (q.queue) { params.push(String(q.queue).trim()); conds.push(`e.queue_name = $${params.length}`); }
  if (q.agent) { params.push(String(q.agent).trim()); conds.push(`e.agent_id = $${params.length}`); }
  if (q.formId !== undefined && q.formId !== '') {
    if (!isId(q.formId)) throw invalid([{ path: 'formId', message: 'formId must be a form id' }]);
    params.push(Number(q.formId)); conds.push(`e.form_id = $${params.length}`);
  }
  if (q.status !== undefined && q.status !== '') {
    if (!STATUSES.includes(q.status)) throw invalid([{ path: 'status', message: `status: ${STATUSES.join(', ')}` }]);
    params.push(q.status); conds.push(`e.status = $${params.length}`);
  }
  const where = `WHERE ${conds.join(' AND ')}`;
  const { rows: t } = await db(`SELECT count(*)::int AS total FROM qm_evaluations e ${where}`, params);
  params.push(limit, offset);
  const { rows } = await db(`${EV_SELECT} ${where}
     ORDER BY COALESCE(e.submitted_at, e.created_at) DESC, e.id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  return { data: rows.map((e) => evSummary(e, user.id)), page, limit, total: t[0].total };
}

export async function replyDispute(user, id, body, { tx = withTransaction, audit = writeAudit, db = query } = {}) {
  if (!user?.canView) throw noPermission();
  const b = body && typeof body === 'object' ? body : {};
  const reply = typeof b.reply === 'string' ? b.reply.trim() : '';
  const errors = [];
  if (!reply) errors.push({ path: 'reply', message: 'Write a reply' });
  else if (reply.length > 2000) errors.push({ path: 'reply', message: 'Reply: at most 2000 characters' });
  if (!['score_stays', 'change_score'].includes(b.outcome)) errors.push({ path: 'outcome', message: 'outcome: score_stays or change_score' });
  if (b.outcome === 'change_score' && !Array.isArray(b.answers)) errors.push({ path: 'answers', message: 'Give the changed answers' });
  if (errors.length) throw invalid(errors);
  const r = await tx(async (client) => {
    const e = await visibleEvaluation(db, user, id, { lock: true, client });
    if (!e) throw notFound();
    if (!user.isAdmin && !user.canEvaluate) throw noPermission('Only admins and supervisors with "Evaluate calls" answer disputes');
    refuseOwnCall(user, e.agent_id);
    const { rows: d } = await client.query(`SELECT * FROM qm_disputes WHERE evaluation_id = $1 FOR UPDATE`, [e.id]);
    if (!d[0] || d[0].replied_at || e.status !== 'disputed') throw new QmError(409, 'There is no open dispute on this evaluation', 'BAD_STATUS');
    const oldScore = num(e.score);
    let newScore = oldScore; let changes = [];
    if (b.outcome === 'change_score') {
      const { rows: oldRows } = await client.query(`SELECT * FROM qm_answers WHERE evaluation_id = $1`, [e.id]);
      const normalized = prepareAnswers(e.definition, b.answers, { submit: true });
      const overall = checkOverall(b.overallComment !== undefined ? b.overallComment : e.overall_comment, { required: true });
      if (overall.error) throw invalid([overall.error]);
      const sc = scoreNormalized(e.definition, normalized);
      changes = answerChanges(oldRows, normalized);
      await replaceAnswers(client, e.id, normalized);
      await client.query(`UPDATE qm_evaluations SET score = $2, raw_score = $3, critical_fail = $4, overall_comment = $5 WHERE id = $1`,
        [e.id, sc.score, sc.rawScore, sc.criticalFail, overall.value]);
      newScore = sc.score;
    }
    const outcome = b.outcome === 'change_score' ? 'score_changed' : 'score_stays';
    await client.query(
      `UPDATE qm_disputes SET reply = $2, outcome = $3, replied_by_id = $4, replied_by_name = $5, replied_at = now(),
              old_score = $6, new_score = $7 WHERE evaluation_id = $1`,
      [e.id, reply, outcome, user.id, user.username, oldScore, newScore]);
    await client.query(`UPDATE qm_evaluations SET status = 'dispute_answered' WHERE id = $1`, [e.id]);
    return { e, outcome, oldScore, newScore, changes };
  });
  await audit({ ...actorOf(user), action: 'QM_DISPUTE_ANSWERED', entityType: 'qm_evaluation', entityId: r.e.id,
    oldValue: { status: 'disputed', score: r.oldScore, ...(r.changes.length ? { answers: r.changes.map((c) => ({ question: c.question, value: c.old })) } : {}) },
    newValue: { ...callContext(r.e), status: 'dispute_answered', outcome: r.outcome, score: r.newScore,
      ...(r.changes.length ? { answers: r.changes.map((c) => ({ question: c.question, value: c.new })) } : {}) } });
  return getEvaluation(user, r.e.id, db);
}

// ── Agent Desk (own evaluations only, no drafts, no recordings) ──────────────

const DESK_WHERE = `e.agent_id = $1 AND e.deleted_at IS NULL AND e.status <> 'draft'`;

function deskSummary(e) {
  return {
    id: Number(e.id), callUuid: e.call_uuid, queue: e.queue_name, callStartedAt: iso(e.call_started_at),
    score: num(e.score), criticalFail: Boolean(e.critical_fail), status: e.status, evaluatorName: e.evaluator_name,
    formName: e.form_name, version: e.version, submittedAt: iso(e.submitted_at), isNew: e.status === 'submitted',
  };
}

export async function deskNewCount(agentId, db = query) {
  const { rows } = await db(`SELECT count(*)::int AS n FROM qm_evaluations e WHERE ${DESK_WHERE} AND e.status = 'submitted'`, [agentId]);
  return { count: rows[0].n };
}

export async function deskList(agentId, q = {}, db = query) {
  const { page, limit, offset } = parsePagination(q);
  const [{ rows: t }, { rows }, { rows: avg }, nc] = await Promise.all([
    db(`SELECT count(*)::int AS total FROM qm_evaluations e WHERE ${DESK_WHERE}`, [agentId]),
    db(`${EV_SELECT} WHERE ${DESK_WHERE} ORDER BY e.submitted_at DESC, e.id DESC LIMIT $2 OFFSET $3`, [agentId, limit, offset]),
    db(`SELECT avg(e.score) AS avg, count(*)::int AS n FROM qm_evaluations e
         WHERE ${DESK_WHERE} AND e.submitted_at >= now() - interval '30 days'`, [agentId]),
    deskNewCount(agentId, db),
  ]);
  return { data: rows.map(deskSummary), page, limit, total: t[0].total, newCount: nc.count,
    average30d: { score: round1(avg[0]?.avg), count: Number(avg[0]?.n ?? 0) } };
}

// ITU-T E.164 two-digit country codes; 1 and 7 are one digit, every other code is three digits.
const CC2 = new Set(['20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47', '48', '49',
  '51', '52', '53', '54', '55', '56', '57', '58', '60', '61', '62', '63', '64', '65', '66', '81', '82', '84', '86',
  '90', '91', '92', '93', '94', '95', '98']);

/**
 * Caller number for the Agent Desk, masked on the server (mockup: "+91 98•• ••• 412"):
 * keep the country code (only when the number starts with +), the first 2 and the last 3
 * digits. Short numbers (< 6 digits after the country code) are masked fully. null stays null.
 */
export function maskCallerNumber(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const str = String(raw).trim();
  let digits = str.replace(/\D/g, '');
  if (!digits) return '•••';
  let cc = '';
  if (str.startsWith('+')) {
    const len = digits[0] === '1' || digits[0] === '7' ? 1 : CC2.has(digits.slice(0, 2)) ? 2 : 3;
    cc = `+${digits.slice(0, len)} `;
    digits = digits.slice(len);
  }
  if (digits.length < 6) return `${cc}${'•'.repeat(Math.max(digits.length, 3))}`;
  const hidden = digits.length - 5;
  const first = digits.slice(0, 2) + '•'.repeat(Math.min(2, hidden));
  const middle = hidden > 2 ? ` ${'•'.repeat(hidden - 2)}` : '';
  return `${cc}${first}${middle} ${digits.slice(-3)}`;
}

async function deskRow(run, agentId, id, lock = false) {
  if (!isId(id) || !agentId) return null;
  const { rows } = await run(`${EV_SELECT} WHERE e.id = $2 AND ${DESK_WHERE}${lock ? ' FOR UPDATE OF e' : ''}`, [agentId, String(id)]);
  return rows[0] || null;
}

export async function deskDetail(agentId, id, db = query) {
  const e = await deskRow(db, agentId, id);
  if (!e) throw notFound();
  const [{ rows: answers }, { rows: disputes }, { rows: call }] = await Promise.all([
    db(`SELECT * FROM qm_answers WHERE evaluation_id = $1`, [e.id]),
    db(`SELECT * FROM qm_disputes WHERE evaluation_id = $1`, [e.id]),
    db(`SELECT ani, cid_name FROM calls WHERE call_uuid = $1`, [e.call_uuid]),
  ]);
  const byQ = new Map(answers.map((a) => [a.question_id, a]));
  const breakdown = scoreEvaluation(e.definition, storedToApi(answers));
  const secScore = new Map(breakdown.sections.map((s) => [s.id, s.score]));
  const dispute = disputes[0] || null;
  return {
    ...deskSummary(e),
    ani: maskCallerNumber(call[0]?.ani), callerName: call[0]?.cid_name ?? null,   // masked: the desk never gets the full number
    wouldHaveBeen: e.critical_fail ? num(e.raw_score) : null,
    overallComment: e.overall_comment ?? null,
    acknowledgedAt: iso(e.acknowledged_at), disputedAt: iso(e.disputed_at),
    sections: (e.definition?.sections || []).map((s) => ({
      id: s.id, title: s.title, weight: s.weight, score: secScore.get(s.id) ?? null,
      questions: (s.questions || []).map((q) => {
        const a = byQ.get(q.id);
        return { questionId: q.id, text: a?.question_text ?? q.text, type: q.type, maxPoints: q.maxPoints ?? null,
          critical: Boolean(q.critical), value: a ? answerValueOf(a) : null, comment: a?.comment ?? null, timestampSec: a?.timestamp_sec ?? null };
      }),
    })),
    dispute: disputeOut(dispute, { forAgent: true }),
    canAcknowledge: e.status === 'submitted',
    canDispute: e.status === 'submitted' && !dispute,
  };
}

const agentActor = (agentId) => ({ actor: agentId, actorRole: 'agent' });

export async function deskAcknowledge(agentId, id, { db = query, audit = writeAudit } = {}) {
  if (!isId(id) || !agentId) throw notFound();
  const { rows } = await db(
    `UPDATE qm_evaluations e SET status = 'acknowledged', acknowledged_at = now()
      WHERE e.id = $2 AND ${DESK_WHERE} AND e.status = 'submitted'
      RETURNING e.id, e.score, e.call_uuid, e.call_started_at, e.agent_id, e.queue_name,
                (SELECT a.full_name FROM agents a WHERE a.agent_id = e.agent_id) AS agent_name`, [agentId, String(id)]);
  if (!rows[0]) {
    if (!(await deskRow(db, agentId, id))) throw notFound();
    throw new QmError(409, 'This evaluation was already acknowledged or disputed', 'BAD_STATUS');
  }
  await audit({ ...agentActor(agentId), action: 'QM_EVALUATION_ACKNOWLEDGED', entityType: 'qm_evaluation', entityId: rows[0].id,
    oldValue: { status: 'submitted' }, newValue: { ...callContext(rows[0]), status: 'acknowledged', score: num(rows[0].score) } });
  return deskDetail(agentId, id, db);
}

export async function deskDispute(agentId, id, body, { tx = withTransaction, db = query, audit = writeAudit } = {}) {
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
  if (!reason) throw invalid([{ path: 'reason', message: 'Say why you disagree with this score' }]);
  if (reason.length > 2000) throw invalid([{ path: 'reason', message: 'Reason: at most 2000 characters' }]);
  const e = await tx(async (client) => {
    const row = await deskRow((s, p) => client.query(s, p), agentId, id, true);
    if (!row) throw notFound();
    const { rows: d } = await client.query(`SELECT 1 FROM qm_disputes WHERE evaluation_id = $1`, [row.id]);
    if (d[0]) throw new QmError(409, 'You can dispute an evaluation only once', 'DISPUTE_EXISTS');
    if (row.status !== 'submitted') throw new QmError(409, 'This evaluation can no longer be disputed', 'BAD_STATUS');
    await client.query(`INSERT INTO qm_disputes (evaluation_id, agent_id, reason) VALUES ($1, $2, $3)`, [row.id, agentId, reason]);
    await client.query(`UPDATE qm_evaluations SET status = 'disputed', disputed_at = now() WHERE id = $1`, [row.id]);
    return row;
  });
  await audit({ ...agentActor(agentId), action: 'QM_EVALUATION_DISPUTED', entityType: 'qm_evaluation', entityId: e.id,
    oldValue: { status: 'submitted' }, newValue: { ...callContext(e), status: 'disputed', score: num(e.score) } });
  return deskDetail(agentId, id, db);
}

// ── Quality report ───────────────────────────────────────────────────────────

export const REPORT_DEFAULT_DAYS = 42;
export const LOW_WEEK = 5;
const ANSWERED_SQL = `c.agent_id IS NOT NULL AND c.queue_name IS NOT NULL AND (c.disposition = 'answered' OR c.agent_answer_time IS NOT NULL)`;

/** Monday (YYYY-MM-DD) of the week of a YYYY-MM-DD date. */
export function mondayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  const dow = (t.getUTCDay() + 6) % 7;
  return shiftDate(dateStr, -dow);
}

export async function qualityReport(user, q = {}, db = query, tz = config.businessTimezone) {
  if (!user?.canReport) throw noPermission('You need the "View reports" permission');
  const to = toBusinessDateStr(q.end_date) || businessToday(tz);
  const from = toBusinessDateStr(q.start_date) || shiftDate(to, -(REPORT_DEFAULT_DAYS - 1));
  if (from > to) throw invalid([{ path: 'start_date', message: 'The start date is after the end date' }]);
  const range = { start_date: from, end_date: to };

  const build = (alias, timeCol, { forCalls = false } = {}) => {
    const params = [];
    const conds = forCalls ? [ANSWERED_SQL] : [`${alias}.deleted_at IS NULL`, `${alias}.status <> 'draft'`];
    conds.push(...applyDateRange(range, params, timeCol, tz));
    const scope = scopeList(user);
    if (scope) { params.push(scope); conds.push(`${alias}.queue_name = ANY($${params.length}::text[])`); }
    if (q.queue) { params.push(String(q.queue).trim()); conds.push(`${alias}.queue_name = $${params.length}`); }
    if (q.agent) { params.push(String(q.agent).trim()); conds.push(`${alias}.agent_id = $${params.length}`); }
    if (!forCalls && q.formId !== undefined && q.formId !== '') {
      if (!isId(q.formId)) throw invalid([{ path: 'formId', message: 'formId must be a form id' }]);
      params.push(Number(q.formId)); conds.push(`${alias}.form_id = $${params.length}`);
    }
    return { where: `WHERE ${conds.join(' AND ')}`, params };
  };
  const ev = build('e', 'e.call_started_at');
  const calls = build('c', 'c.start_time', { forCalls: true });
  const tzParam = ev.params.length + 1;

  const [kpi, answered, byAgentEv, byAgentCalls, byQueueEv, byQueueCalls, weeks, weakest] = await Promise.all([
    db(`SELECT count(*)::int AS scored, avg(e.score) AS avg, count(*) FILTER (WHERE e.critical_fail)::int AS cf,
               count(d.id)::int AS disputes, count(d.id) FILTER (WHERE d.replied_at IS NULL)::int AS open
          FROM qm_evaluations e LEFT JOIN qm_disputes d ON d.evaluation_id = e.id ${ev.where}`, ev.params),
    db(`SELECT count(*)::int AS n FROM calls c ${calls.where}`, calls.params),
    db(`SELECT e.agent_id, count(*)::int AS scored, avg(e.score) AS avg, count(*) FILTER (WHERE e.critical_fail)::int AS cf,
               count(d.id)::int AS disputes
          FROM qm_evaluations e LEFT JOIN qm_disputes d ON d.evaluation_id = e.id ${ev.where} GROUP BY e.agent_id`, ev.params),
    db(`SELECT c.agent_id, count(*)::int AS n FROM calls c ${calls.where} GROUP BY c.agent_id`, calls.params),
    db(`SELECT e.queue_name, count(*)::int AS scored, avg(e.score) AS avg, count(*) FILTER (WHERE e.critical_fail)::int AS cf
          FROM qm_evaluations e ${ev.where} GROUP BY e.queue_name`, ev.params),
    db(`SELECT c.queue_name, count(*)::int AS n FROM calls c ${calls.where} GROUP BY c.queue_name`, calls.params),
    db(`SELECT to_char(date_trunc('week', e.call_started_at AT TIME ZONE $${tzParam}), 'YYYY-MM-DD') AS wk,
               count(*)::int AS scored, avg(e.score) AS avg
          FROM qm_evaluations e ${ev.where} GROUP BY 1`, [...ev.params, tz]),
    db(`SELECT a.question_text, e.form_id, f.name AS form_name, count(*)::int AS answered, avg(a.fraction) * 100 AS pct
          FROM qm_answers a JOIN qm_evaluations e ON e.id = a.evaluation_id JOIN qm_forms f ON f.id = e.form_id
          ${ev.where} AND a.fraction IS NOT NULL
         GROUP BY a.question_text, e.form_id, f.name
         ORDER BY pct ASC, answered DESC, a.question_text LIMIT 10`, ev.params),
  ]);

  const k = kpi.rows[0];
  const answeredN = answered.rows[0].n;
  const agentIds = [...new Set([...byAgentEv.rows.map((r) => r.agent_id), ...byAgentCalls.rows.map((r) => r.agent_id)])];
  const { rows: names } = agentIds.length
    ? await db(`SELECT agent_id, full_name FROM agents WHERE agent_id = ANY($1::text[])`, [agentIds]) : { rows: [] };
  const nameOf = new Map(names.map((r) => [r.agent_id, r.full_name]));
  const evA = new Map(byAgentEv.rows.map((r) => [r.agent_id, r]));
  const callA = new Map(byAgentCalls.rows.map((r) => [r.agent_id, r.n]));
  const byAvg = (a, z) => (a.average === null) - (z.average === null) || (a.average ?? 0) - (z.average ?? 0)
    || String(a.agentName ?? a.agentId ?? a.queue).localeCompare(String(z.agentName ?? z.agentId ?? z.queue));
  const byAgent = agentIds.map((id) => {
    const r = evA.get(id);
    return { agentId: id, agentName: nameOf.get(id) ?? null, answered: callA.get(id) ?? 0, scored: r?.scored ?? 0,
      average: r ? round1(r.avg) : null, criticalFails: r?.cf ?? 0, disputes: r?.disputes ?? 0 };
  }).sort(byAvg);
  const evQ = new Map(byQueueEv.rows.map((r) => [r.queue_name, r]));
  const callQ = new Map(byQueueCalls.rows.map((r) => [r.queue_name, r.n]));
  const queues = [...new Set([...evQ.keys(), ...callQ.keys()])];
  const byQueue = queues.map((name) => {
    const r = evQ.get(name);
    return { queue: name, answered: callQ.get(name) ?? 0, scored: r?.scored ?? 0, average: r ? round1(r.avg) : null, criticalFails: r?.cf ?? 0 };
  }).sort(byAvg);
  const wk = new Map(weeks.rows.map((r) => [r.wk, r]));
  const weekList = [];
  for (let w = mondayOf(from); w <= to; w = shiftDate(w, 7)) {
    const r = wk.get(w);
    weekList.push({ weekStart: w, scored: r?.scored ?? 0, average: r ? round1(r.avg) : null, low: (r?.scored ?? 0) < LOW_WEEK });
  }
  return {
    range: { from, to },
    kpis: {
      scored: k.scored, answeredCalls: answeredN, scoredPct: answeredN ? round1((k.scored / answeredN) * 100) : null,
      averageScore: round1(k.avg), criticalFails: k.cf, criticalFailPct: k.scored ? round1((k.cf / k.scored) * 100) : null,
      disputes: k.disputes, disputesOpen: k.open,
    },
    byAgent, byQueue, weeks: weekList,
    weakestQuestions: weakest.rows.map((r) => ({ questionText: r.question_text, formId: r.form_id, formName: r.form_name,
      answered: r.answered, marksPct: round1(r.pct) })),
  };
}

export const REPORT_VIEWS = {
  agents: { key: 'byAgent', columns: ['agentId', 'agentName', 'answered', 'scored', 'average', 'criticalFails', 'disputes'] },
  queues: { key: 'byQueue', columns: ['queue', 'answered', 'scored', 'average', 'criticalFails'] },
  weeks: { key: 'weeks', columns: ['weekStart', 'scored', 'average', 'low'] },
  questions: { key: 'weakestQuestions', columns: ['questionText', 'formName', 'answered', 'marksPct'] },
};

// ── Call History (one extra join in the existing list query; see historyController) ──

/** The `quality` object of one Call History row (row has the qm_* helper columns). */
export function callHistoryQuality(row, { canEvaluate, userId }) {
  const inScopeRow = Boolean(row.qm_in_scope);
  const ev = inScopeRow && row.qm_ev_id ? {
    id: Number(row.qm_ev_id), status: row.qm_ev_status, score: num(row.qm_ev_score), criticalFail: Boolean(row.qm_ev_critical),
    evaluatorName: row.qm_ev_evaluator, mine: Number(row.qm_ev_evaluator_id) === Number(userId),
  } : null;
  let reason = null;
  if (!isAnsweredQueueCall(row)) reason = 'not_answered';
  else if (!inScopeRow) reason = 'not_your_queue';
  else if (row.qm_own_call) reason = 'own_call';
  else if (!row.end_time) reason = 'call_in_progress';
  else if (!canEvaluate) reason = 'no_permission';
  else if (ev && ev.status !== 'draft') reason = 'already_scored';
  else if (ev && !ev.mine) reason = 'draft_by_other';
  // Someone else's draft: say only that it is a draft — no score and no evaluator name.
  return { evaluation: ev && ev.status === 'draft' && !ev.mine ? { ...ev, score: null, evaluatorName: null } : ev, canEvaluate: reason === null, reason };
}
