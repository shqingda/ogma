import { planEvidenceHandlers } from "./plan-evidence.mjs";
import { createStatementCache } from "./statement-cache.mjs";
import { steeringHandlers } from "./pending-steering.mjs";
import { executionHistoryHandlers } from "./execution-history.mjs";
import { childTaskHandlers } from "./child-tasks.mjs";
import { holderGone, leaseHolder } from "./lease-holder.mjs";
import { terminalRecordHandlers } from "./terminal-records.mjs";
import {
  questionDraftHandlers,
  assertDraftRevision,
} from "./question-drafts.mjs";
import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";

export async function openInlineHandlers({ path, readOnly }) {
const db = new DatabaseSync(path, { readOnly });
const prepare = createStatementCache(db);

/**
 * A failed run's error belongs after the last message before it, so history
 * shows it where it happened. Only run.end events are read: the model's
 * context comes from other queries and never sees these lines.
 */
function attachRunErrors(sessionId, items) {
  if (!items.length) return;
  const next = prepare(
    "SELECT MIN(seq) AS seq FROM events WHERE sessionId=? AND type='message' AND seq>?",
  ).get(sessionId, items.at(-1).seq)?.seq;
  const rows = prepare(
    `SELECT seq,substr(CASE WHEN json_type(data,'$.error')='text' THEN json_extract(data,'$.error') ELSE '' END,1,2000) AS error FROM events WHERE sessionId=? AND type='run.end' AND json_extract(data,'$.status')='failed' AND seq>? AND seq<? ORDER BY seq LIMIT 50`,
  ).all(sessionId, items[0].seq, next ?? Number.MAX_SAFE_INTEGER);
  let index = 0;
  for (const row of rows) {
    while (index + 1 < items.length && items[index + 1].seq < row.seq) index++;
    const message = items[index].message;
    const text = row.error || "The run failed";
    message.runError = message.runError ? `${message.runError}\n${text}` : text;
  }
}
// SQLite's built-in lower() only folds ASCII. Match the TUI's Unicode search.
db.function("ogma_lower", { deterministic: true }, (text) =>
  text.toLowerCase(),
);
db.exec("PRAGMA busy_timeout=5000; PRAGMA cache_size=-2000; PRAGMA temp_store=MEMORY;");
if (!readOnly) {
  if (path !== ":memory:") chmodSync(path, 0o600);
  // Changing journal mode can return BUSY without invoking SQLite's busy handler
  // when two first-open connections race. Retry only that bounded initialization.
  const walDeadline = Date.now() + 5000;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      break;
    } catch (error) {
      if (error.errcode !== 5 || Date.now() >= walDeadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  // Serialize schema creation and migration with one durable commit. FULL remains
  // enabled; fresh stores avoid a separate filesystem sync for each DDL statement.
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
CREATE TABLE IF NOT EXISTS pending_questions(id TEXT PRIMARY KEY,sessionId TEXT NOT NULL,scope TEXT NOT NULL,data TEXT NOT NULL,status TEXT NOT NULL,answers TEXT,createdAt INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS pending_question_scope ON pending_questions(sessionId,scope,status);
CREATE TABLE IF NOT EXISTS question_drafts(id TEXT PRIMARY KEY,sessionId TEXT NOT NULL,scope TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS question_draft_session ON question_drafts(sessionId);
CREATE TABLE IF NOT EXISTS pending_prompts(sessionId TEXT NOT NULL,id TEXT PRIMARY KEY,data TEXT NOT NULL,position INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS pending_prompt_order ON pending_prompts(sessionId,position);
CREATE TABLE IF NOT EXISTS pending_steering(sessionId TEXT NOT NULL,id TEXT PRIMARY KEY,data TEXT NOT NULL,position INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS pending_steering_order ON pending_steering(sessionId,position);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,title TEXT NOT NULL,cwd TEXT NOT NULL,createdAt INTEGER NOT NULL,parentId TEXT);
CREATE TABLE IF NOT EXISTS session_models(sessionId TEXT PRIMARY KEY,data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workspace_state(cwd TEXT PRIMARY KEY,sessionId TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS session_drafts(sessionId TEXT PRIMARY KEY,text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS context_checkpoints(sessionId TEXT PRIMARY KEY,seq INTEGER NOT NULL,throughSeq INTEGER NOT NULL,summary TEXT NOT NULL,timestamp INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,sessionId TEXT NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,timestamp INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS session_events ON events(sessionId,seq);
CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY,workspace TEXT,path TEXT,line INTEGER,text TEXT,hash TEXT,vector TEXT,model TEXT);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(id UNINDEXED,text);
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,sessionId TEXT NOT NULL,task TEXT NOT NULL,runAt INTEGER NOT NULL,state TEXT NOT NULL,owner TEXT,leaseUntil INTEGER,error TEXT);
CREATE TABLE IF NOT EXISTS leases(sessionId TEXT PRIMARY KEY,owner TEXT NOT NULL,expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS session_run_events ON events(sessionId,seq) WHERE type IN ('run.start','run.end');
CREATE INDEX IF NOT EXISTS session_run_identity ON events(sessionId,json_extract(data,'$.runId'),type,seq) WHERE type IN ('run.start','run.end');
CREATE INDEX IF NOT EXISTS session_plan_evidence ON events(sessionId,json_extract(data,'$.plan.sessionId'),json_extract(data,'$.plan.planId'),seq) WHERE type IN ('tool.start','tool.end','plugin.start','plugin.end');
CREATE TABLE IF NOT EXISTS rpc_commands(workspace TEXT NOT NULL,scope TEXT NOT NULL,id TEXT NOT NULL,method TEXT NOT NULL,digest TEXT NOT NULL,hostInstanceId TEXT NOT NULL,sessionId TEXT,status TEXT NOT NULL,runId TEXT,operationId TEXT,error TEXT,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL,PRIMARY KEY(workspace,scope,id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY,sessionId TEXT NOT NULL,createdAt INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS child_tasks(id TEXT PRIMARY KEY,parentId TEXT NOT NULL,task TEXT NOT NULL,state TEXT NOT NULL,output TEXT NOT NULL,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS child_task_parent ON child_tasks(parentId,createdAt);
CREATE TABLE IF NOT EXISTS terminal_records(id TEXT PRIMARY KEY,owner TEXT NOT NULL,command TEXT NOT NULL,state TEXT NOT NULL,exitCode INTEGER,output TEXT NOT NULL,processNote TEXT,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS terminal_record_owner ON terminal_records(owner,createdAt);
CREATE TABLE IF NOT EXISTS spend(at INTEGER NOT NULL,sessionId TEXT NOT NULL,provider TEXT NOT NULL,model TEXT NOT NULL,cost REAL NOT NULL,input INTEGER NOT NULL,output INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS spend_at ON spend(at);`);
    db.exec(`CREATE TABLE IF NOT EXISTS shared_hosts(workspace TEXT PRIMARY KEY,instanceId TEXT NOT NULL,pid INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS session_access(workspace TEXT NOT NULL,sessionId TEXT NOT NULL,scope TEXT NOT NULL,role TEXT NOT NULL,PRIMARY KEY(workspace,sessionId,scope)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS client_views(workspace TEXT NOT NULL,scope TEXT NOT NULL,sessionId TEXT NOT NULL,PRIMARY KEY(workspace,scope)) WITHOUT ROWID;`);
    if (
      !prepare("PRAGMA table_info(leases)")
        .all()
        .some((column) => column.name === "epoch")
    )
      db.exec("ALTER TABLE leases ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0");
    if (
      !prepare("PRAGMA table_info(leases)")
        .all()
        .some((column) => column.name === "holder")
    )
      db.exec("ALTER TABLE leases ADD COLUMN holder TEXT");
    if (
      !prepare("PRAGMA table_info(terminal_records)")
        .all()
        .some((column) => column.name === "processNote")
    )
      db.exec("ALTER TABLE terminal_records ADD COLUMN processNote TEXT");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
/** The lease that keeps others out of a session, if any. */
function heldLease(sessionId) {
  const current = prepare(
    "SELECT owner,epoch,expires,holder FROM leases WHERE sessionId=? AND expires>?",
  ).get(sessionId, Date.now());
  return current && !holderGone(current) ? current : undefined;
}
function assertLease(sessionId, lease) {
  const current = prepare(
    "SELECT owner,epoch,expires FROM leases WHERE sessionId=?",
  ).get(sessionId);
  if (lease) {
    if (
      !current ||
      current.owner !== lease.owner ||
      current.epoch !== lease.epoch ||
      current.expires <= Date.now()
    )
      throw Error("Session lease lost; execution no longer owns this session");
  } else if (current && heldLease(sessionId)) {
    throw Error("Session lease required while execution is active");
  }
}
const decode = (r) => ({ ...r, data: JSON.parse(r.data) });
function insertEvent(sessionId, type, data) {
  const timestamp = Date.now();
  const result = prepare(
    "INSERT INTO events(sessionId,type,data,timestamp) VALUES(?,?,?,?)",
  ).run(sessionId, type, JSON.stringify(data), timestamp);
  return {
    sessionId,
    seq: Number(result.lastInsertRowid),
    type,
    data,
    timestamp,
  };
}
function commitUnlessCancelled(cancellation) {
  // Once the worker claims the commit, a later abort cannot revoke it.
  if (
    cancellation &&
    Atomics.compareExchange(new Int32Array(cancellation), 0, 0, 2) === 1
  )
    throw Error("Context publication cancelled");
  db.exec("COMMIT");
}
const sessionQuery =
  "SELECT s.*, m.data AS modelData FROM sessions s LEFT JOIN session_models m ON m.sessionId=s.id";
const decodeSession = (row) => {
  if (!row) return undefined;
  const { modelData, ...session } = row;
  return {
    ...session,
    ...(modelData ? { modelSelection: JSON.parse(modelData) } : {}),
  };
};
function saveModel(sessionId, modelSelection) {
  prepare(
    "INSERT INTO session_models VALUES(?,?) ON CONFLICT(sessionId) DO UPDATE SET data=excluded.data",
  ).run(sessionId, JSON.stringify(modelSelection));
  prepare(
    "INSERT INTO events(sessionId,type,data,timestamp) VALUES(?,?,?,?)",
  ).run(
    sessionId,
    "model.changed",
    JSON.stringify({ selection: modelSelection }),
    Date.now(),
  );
}
function insertSession({
  id = randomUUID(),
  cwd,
  title,
  parentId,
  modelSelection,
}) {
  const session = {
    id,
    title: title || "New session",
    cwd,
    createdAt: Date.now(),
    parentId,
  };
  prepare("INSERT INTO sessions VALUES(?,?,?,?,?)").run(
    session.id,
    session.title,
    cwd,
    session.createdAt,
    parentId ?? null,
  );
  if (modelSelection) saveModel(session.id, modelSelection);
  return { ...session, ...(modelSelection ? { modelSelection } : {}) };
}
function pendingQuestion({ id, sessionId, scope, workspace }) {
  const row = prepare(
    "SELECT data FROM pending_questions WHERE id=? AND sessionId=? AND scope=? AND status='pending'",
  ).get(id, sessionId, scope);
  if (!row) throw Error("Question expired or belongs to another identity");
  if (workspace) {
    if (
      !prepare("SELECT 1 FROM sessions WHERE id=? AND cwd=?").get(
        sessionId,
        workspace,
      )
    )
      throw Error("Session access denied");
    if (!scope.startsWith("local:")) {
      const role = handlers.sessionRole({
        workspace,
        sessionId,
        scope,
      });
      if (role !== "owner" && role !== "control")
        throw Error("Session access denied");
    }
  }
  return JSON.parse(row.data);
}
// Parsed index vectors per workspace and model, so a search does not parse
// every stored JSON vector again. Index writes for a workspace drop its entry.
const vectorCache = new Map();
const INDEX_MAX_CHUNKS = 10000;
function forgetVectors(workspace) {
  for (const key of vectorCache.keys())
    if (key.startsWith(workspace + "\0")) vectorCache.delete(key);
}
function indexVectors(workspace, model) {
  const key = workspace + "\0" + model;
  let rows = vectorCache.get(key);
  if (!rows) {
    rows = prepare(
      "SELECT id,vector FROM chunks WHERE workspace=? AND model=? AND vector IS NOT NULL LIMIT ?",
    )
      .all(workspace, model, INDEX_MAX_CHUNKS)
      .map((row) => {
        const vector = Float64Array.from(JSON.parse(row.vector));
        return { id: row.id, vector, norm: Math.hypot(...vector) };
      });
    if (vectorCache.size >= 4)
      vectorCache.delete(vectorCache.keys().next().value);
    vectorCache.set(key, rows);
  }
  return rows;
}
// Only cross complete assistant batches. Recompute under the writer lock
// before committing, so a caller cannot split or hide an outstanding call.
function rollingBoundaries(sessionId, from, previous) {
  if (
    !Number.isSafeInteger(from) ||
    from <= 0 ||
    prepare(
      "SELECT json_extract(data,'$.message.role') AS role FROM events WHERE sessionId=? AND seq=? AND type='message'",
    ).get(sessionId, from)?.role !== "user"
  )
    throw Error("Invalid pinned instruction boundary");
  const pending = new Set();
  const ends = [];
  for (const row of prepare(`
  SELECT seq,json_extract(data,'$.message.role') AS role,
    json_extract(data,'$.message.toolCalls') AS calls,
    json_extract(data,'$.message.callId') AS id
  FROM events WHERE sessionId=? AND type='message' AND seq>? ORDER BY seq
`).iterate(sessionId, Math.max(from, previous))) {
    if (row.role === "tool") {
      if (!pending.delete(row.id)) return [];
      if (!pending.size) ends.push(row.seq);
    } else {
      if (pending.size || (row.calls && row.role !== "assistant")) return [];
      for (const call of JSON.parse(row.calls ?? "[]")) {
        if (!call.id || pending.has(call.id)) return [];
        pending.add(call.id);
      }
    }
  }
  return pending.size ? [] : ends;
}

function checkpointAnchor(sessionId, seq) {
  return prepare(
    "SELECT json_extract(data,'$.pinnedFrom') AS anchor FROM events WHERE sessionId=? AND seq=?",
  ).get(sessionId, seq)?.anchor ?? undefined;
}

const handlers = {
  ...steeringHandlers(db, prepare, assertLease),
  ...executionHistoryHandlers(db, prepare),
  ...planEvidenceHandlers(prepare),
  ...childTaskHandlers(prepare),
  ...terminalRecordHandlers(prepare),
  ...questionDraftHandlers(db, prepare, pendingQuestion),
  recordSpend({ at, sessionId, provider, model, cost, input, output }) {
    prepare(
      "INSERT INTO spend(at,sessionId,provider,model,cost,input,output) VALUES(?,?,?,?,?,?,?)",
    ).run(at, sessionId, provider, model, cost, input, output);
  },
  spendSince({ since }) {
    const row = prepare(
      "SELECT COALESCE(SUM(cost),0) AS cost,COALESCE(SUM(input),0) AS input,COALESCE(SUM(output),0) AS output FROM spend WHERE at>=?",
    ).get(since);
    return { cost: row.cost, input: row.input, output: row.output };
  },
  claimHost({ workspace, instanceId }) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const previous = prepare(
        "SELECT * FROM shared_hosts WHERE workspace=?",
      ).get(workspace);
      if (previous) {
        let alive = true;
        try {
          process.kill(previous.pid, 0);
        } catch (e) {
          if (e.code === "ESRCH") alive = false;
        }
        if (alive) {
          db.exec("COMMIT");
          return (
            previous.pid === process.pid && previous.instanceId === instanceId
          );
        }
      }
      prepare(
        "INSERT INTO shared_hosts VALUES(?,?,?) ON CONFLICT(workspace) DO UPDATE SET instanceId=excluded.instanceId,pid=excluded.pid",
      ).run(workspace, instanceId, process.pid);
      db.exec("COMMIT");
      return true;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  },
  releaseHost({ workspace, instanceId }) {
    prepare(
      "DELETE FROM shared_hosts WHERE workspace=? AND instanceId=? AND pid=?",
    ).run(workspace, instanceId, process.pid);
  },
  setSessionAccess({ workspace, sessionId, scope, role }) {
    if (
      !prepare("SELECT 1 FROM sessions WHERE id=? AND cwd=?").get(
        sessionId,
        workspace,
      )
    )
      throw Error("Session is outside this workspace");
    prepare(
      "INSERT INTO session_access VALUES(?,?,?,?) ON CONFLICT(workspace,sessionId,scope) DO UPDATE SET role=excluded.role",
    ).run(workspace, sessionId, scope, role ?? "off");
  },
  sessionRole({ workspace, sessionId, scope }) {
    if (
      !prepare("SELECT 1 FROM sessions WHERE id=? AND cwd=?").get(
        sessionId,
        workspace,
      )
    )
      return null;
    const row = prepare(
      "SELECT role FROM session_access WHERE workspace=? AND sessionId=? AND scope=?",
    ).get(workspace, sessionId, scope);
    return row
      ? ["owner", "view", "control"].includes(row.role)
        ? row.role
        : null
      : null;
  },
  attachView({
    workspace,
    scope,
    sessionId,
    local,
    expectedSessionId,
    cancellation,
  }) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const role = handlers.sessionRole({
        workspace,
        sessionId,
        scope,
      });
      if (!local && !role) throw Error("Session access denied");
      if (
        expectedSessionId !== undefined &&
        handlers.clientView({ workspace, scope }) !== expectedSessionId
      ) {
        db.exec("COMMIT");
        return "stale";
      }
      handlers.saveClientView({ workspace, scope, sessionId });
      commitUnlessCancelled(cancellation);
      return role;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  },
  saveClientView({ workspace, scope, sessionId }) {
    prepare(
      "INSERT INTO client_views VALUES(?,?,?) ON CONFLICT(workspace,scope) DO UPDATE SET sessionId=excluded.sessionId",
    ).run(workspace, scope, sessionId);
  },
  clientView({ workspace, scope }) {
    return (
      prepare(
        "SELECT sessionId FROM client_views WHERE workspace=? AND scope=?",
      ).get(workspace, scope)?.sessionId ?? null
    );
  },
  revokeScope({ workspace, scope }) {
    db.exec("BEGIN IMMEDIATE");
    try {
      prepare("DELETE FROM session_access WHERE workspace=? AND scope=?").run(
        workspace,
        scope,
      );
      prepare("DELETE FROM client_views WHERE workspace=? AND scope=?").run(
        workspace,
        scope,
      );
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  },
  rememberSession({ id }) {
    const session = handlers.session({ id });
    if (!session) throw Error("Session not found");
    prepare(
      "INSERT INTO workspace_state VALUES(?,?) ON CONFLICT(cwd) DO UPDATE SET sessionId=excluded.sessionId",
    ).run(session.cwd, id);
  },
  lastSession({ cwd }) {
    const row = prepare(
      "SELECT sessionId FROM workspace_state WHERE cwd=?",
    ).get(cwd);
    return row ? handlers.session({ id: row.sessionId }) : undefined;
  },
  renameSession({ id, title }) {
    if (typeof title !== "string" || !title.trim() || title.length > 120)
      throw Error("Session title must contain 1–120 characters");
    if (
      !prepare("UPDATE sessions SET title=? WHERE id=?").run(title.trim(), id)
        .changes
    )
      throw Error("Session not found");
    return handlers.session({ id });
  },
  draft({ id }) {
    return (
      prepare("SELECT text FROM session_drafts WHERE sessionId=?").get(id)
        ?.text ?? ""
    );
  },
  saveDraft({ id, text }) {
    if (typeof text !== "string" || text.length > 100000)
      throw Error("Draft exceeds 100,000 characters");
    if (!prepare("SELECT 1 FROM sessions WHERE id=?").get(id))
      throw Error("Session not found");
    if (text)
      prepare(
        "INSERT INTO session_drafts VALUES(?,?) ON CONFLICT(sessionId) DO UPDATE SET text=excluded.text",
      ).run(id, text);
    else prepare("DELETE FROM session_drafts WHERE sessionId=?").run(id);
  },
  saveQuestion({ question }) {
    const result = prepare(
      "INSERT INTO pending_questions SELECT ?,id,?,?,'pending',NULL,? FROM sessions WHERE id=?",
    ).run(
      question.id,
      question.scope,
      JSON.stringify(question),
      Date.now(),
      question.sessionId,
    );
    if (!result.changes) throw Error("Session not found");
  },
  pendingQuestions({ sessionId, scope }) {
    return prepare(
      "SELECT data FROM pending_questions WHERE sessionId=? AND scope=? AND status='pending' ORDER BY createdAt,id LIMIT 32",
    )
      .all(sessionId, scope)
      .map((row) => JSON.parse(row.data));
  },
  settleQuestion({
    id,
    sessionId,
    scope,
    hostInstanceId,
    answers,
    workspace,
    recover,
    draftRevision,
  }) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const question = pendingQuestion({
        id,
        sessionId,
        scope,
        workspace,
      });
      if (draftRevision !== undefined)
        assertDraftRevision(
          draftRevision,
          prepare(
            "SELECT revision FROM question_drafts WHERE id=? AND sessionId=? AND scope=?",
          ).get(id, sessionId, scope)?.revision ?? 0,
        );
      const recovered =
        question.hostInstanceId !== hostInstanceId || recover === true;
      if (
        answers &&
        (Object.keys(answers).length !== question.questions.length ||
          question.questions.some(
            (q) => typeof answers[q.id] !== "string" || !answers[q.id].trim(),
          ))
      )
        throw Error("Answer every question explicitly");
      // Recovery adds model context only when no execution owns this session.
      // Live responses are audit metadata; their tool result supplies context.
      if (recovered) assertLease(sessionId);
      const timestamp = Date.now();
      prepare("UPDATE pending_questions SET status=?,answers=? WHERE id=?").run(
        answers ? "answered" : "cancelled",
        answers ? JSON.stringify(answers) : null,
        id,
      );
      prepare(
        "DELETE FROM question_drafts WHERE id=? AND sessionId=? AND scope=?",
      ).run(id, sessionId, scope);
      prepare(
        "INSERT INTO events(sessionId,type,data,timestamp) VALUES(?,?,?,?)",
      ).run(
        sessionId,
        "question.response",
        JSON.stringify({ question, answers, cancelled: !answers, recovered }),
        timestamp,
      );
      if (recovered && answers) {
        const text =
          "Answers to questions recovered after execution interruption. No previous operation was resumed.\n\n" +
          question.questions
            .map((q) => q.question + "\n" + answers[q.id])
            .join("\n\n");
        prepare(
          "INSERT INTO events(sessionId,type,data,timestamp) VALUES(?,?,?,?)",
        ).run(
          sessionId,
          "message",
          JSON.stringify({ message: { role: "user", text, timestamp } }),
          timestamp,
        );
      }
      db.exec("COMMIT");
      return { recovered };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
  pendingPrompts({ sessionId }) {
    return prepare(
      "SELECT data FROM pending_prompts WHERE sessionId=? ORDER BY position,id",
    )
      .all(sessionId)
      .map((row) => JSON.parse(row.data));
  },
  insertPendingPrompt({ sessionId, item }) {
    if (!prepare("SELECT 1 FROM sessions WHERE id=?").get(sessionId))
      throw Error("Session not found");
    prepare(
      "INSERT INTO pending_prompts SELECT ?,?,?,COALESCE(MAX(position),0)+1 FROM pending_prompts WHERE sessionId=?",
    ).run(sessionId, item.id, JSON.stringify(item), sessionId);
  },
  updatePendingPrompt({ sessionId, id, text }) {
    const result = prepare(
      "UPDATE pending_prompts SET data=json_set(data,'$.text',?) WHERE sessionId=? AND id=?",
    ).run(text, sessionId, id);
    if (!result.changes)
      throw Error("Message is no longer queued; refresh the list.");
  },
  prioritizePendingPrompt({ sessionId, id }) {
    const result = prepare(
      "UPDATE pending_prompts SET position=(SELECT COALESCE(MIN(position),0)-1 FROM pending_prompts WHERE sessionId=?) WHERE sessionId=? AND id=?",
    ).run(sessionId, sessionId, id);
    if (!result.changes)
      throw Error("Message is no longer queued; refresh the list.");
  },
  takePendingPrompt({ sessionId, id }) {
    return !!prepare(
      "DELETE FROM pending_prompts WHERE sessionId=? AND id=?",
    ).run(sessionId, id).changes;
  },
  deleteSession({ id }) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!prepare("SELECT 1 FROM sessions WHERE id=?").get(id))
        throw Error("Session not found");
      if (
        heldLease(id) ||
        prepare(
          "SELECT 1 FROM jobs WHERE sessionId=? AND state='running' AND leaseUntil>?",
        ).get(id, Date.now())
      )
        throw Error("Stop the active run before deleting this session");
      for (const table of [
        "events",
        "session_models",
        "commands",
        "leases",
        "jobs",
        "context_checkpoints",
        "pending_prompts",
        "pending_steering",
        "pending_questions",
        "question_drafts",
        "session_access",
        "client_views",
      ])
        prepare(`DELETE FROM ${table} WHERE sessionId=?`).run(id);
      prepare("DELETE FROM child_tasks WHERE id=? OR parentId=?").run(id, id);
      prepare("DELETE FROM terminal_records WHERE owner=?").run(id);
      prepare("UPDATE sessions SET parentId=NULL WHERE parentId=?").run(id);
      for (const table of ["session_drafts", "workspace_state"])
        prepare(`DELETE FROM ${table} WHERE sessionId=?`).run(id);
      prepare("DELETE FROM sessions WHERE id=?").run(id);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  },
  createSession(args) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const session = insertSession(args);
      db.exec("COMMIT");
      return session;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
  setSessionModel({ sessionId, modelSelection }) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!prepare("SELECT 1 FROM sessions WHERE id=?").get(sessionId))
        throw Error("Session not found");
      if (heldLease(sessionId))
        throw Error("Stop the active run before changing its model settings");
      saveModel(sessionId, modelSelection);
      const session = handlers.session({ id: sessionId });
      db.exec("COMMIT");
      return session;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
  sessions({ offset = 0, limit = 100, cwd, query = "", scope } = {}) {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1
    )
      throw Error("Invalid session pagination");
    if (typeof query !== "string" || query.length > 512)
      throw Error("Session search must be at most 512 characters");
    const where = [],
      args = [];
    if (cwd !== undefined) {
      where.push("s.cwd=?");
      args.push(cwd);
    }
    const text = query.trim().toLowerCase();
    if (scope !== undefined) {
      where.push(
        "EXISTS(SELECT 1 FROM session_access a WHERE a.workspace=s.cwd AND a.sessionId=s.id AND a.scope=? AND a.role IN ('owner','view','control'))",
      );
      args.push(scope);
    }
    if (text) {
      where.push("(instr(ogma_lower(s.title),?)>0 OR instr(lower(s.id),?)>0)");
      args.push(text, text, text);
    }
    return prepare(
      sessionQuery +
        (where.length ? " WHERE " + where.join(" AND ") : "") +
        " ORDER BY " +
        (text ? "(s.id=? COLLATE NOCASE) DESC, " : "") +
        "s.createdAt DESC, s.rowid DESC LIMIT ? OFFSET ?",
    )
      .all(...args, Math.min(limit, 100), offset)
      .map(decodeSession);
  },
  /** User messages, newest first, as places a branch can start from. */
  userPrompts({ sessionId, limit = 200 }) {
    return prepare(
      "SELECT seq,substr(json_extract(data,'$.message.text'),1,500) AS text,json_extract(data,'$.message.timestamp') AS timestamp FROM events WHERE sessionId=? AND type='message' AND json_extract(data,'$.message.role')='user' ORDER BY seq DESC LIMIT ?",
    )
      .all(sessionId, Math.max(1, Math.min(Number(limit) || 200, 500)))
      .map((row) => ({
        seq: row.seq,
        text: String(row.text ?? ""),
        timestamp: row.timestamp ?? undefined,
      }));
  },
  deriveSession({
    id,
    childId,
    summary,
    publication,
    cancellation,
    beforeSeq,
    cwd,
  }) {
    if (
      beforeSeq !== undefined &&
      (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1)
    )
      throw Error("Invalid branch point");
    if (
      childId !== undefined &&
      (typeof childId !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
          childId,
        ))
    )
      throw Error("Invalid derived session ID");
    if (
      summary !== undefined &&
      (typeof summary !== "string" ||
        !summary.trim() ||
        Buffer.byteLength(summary) > 65536)
    )
      throw Error("Invalid continuation summary");
    if (
      publication &&
      (!publication.lease ||
        !childId ||
        summary === undefined ||
        typeof publication.runEnd?.runId !== "string" ||
        publication.runEnd.operation !== "compact" ||
        publication.runEnd.status !== "completed")
    )
      throw Error("Invalid continuation publication");
    db.exec("BEGIN IMMEDIATE");
    try {
      if (publication) assertLease(id, publication.lease);
      const source = handlers.session({ id });
      if (!source) throw Error("Session not found");
      const target = insertSession({
        id: childId,
        cwd: cwd ?? source.cwd,
        title: `${summary === undefined ? "Branch" : "Continuation"}: ${source.title}`,
        parentId: id,
        modelSelection: source.modelSelection,
      });
      // A branch copies the messages before its point; a summary of the rest
      // follows them, or stands alone when it covers the whole session.
      if (summary === undefined || beforeSeq !== undefined)
        prepare(
          "INSERT INTO events(sessionId,type,data,timestamp) SELECT ?,type,data,timestamp FROM events WHERE sessionId=? AND type='message' AND seq<? ORDER BY seq",
        ).run(target.id, id, beforeSeq ?? Number.MAX_SAFE_INTEGER);
      if (summary !== undefined) {
        const timestamp = Date.now();
        const append = prepare(
          "INSERT INTO events(sessionId,type,data,timestamp) VALUES(?,?,?,?)",
        );
        append.run(
          target.id,
          "message",
          JSON.stringify({
            message: {
              role: "user",
              text:
                beforeSeq === undefined
                  ? `Continuation summary from session ${id}:\n${summary}`
                  : `Summary of what followed in session ${id}, in place of those messages. Files keep the changes made there:\n${summary}`,
              timestamp,
            },
          }),
          timestamp,
        );
        append.run(
          target.id,
          "context.compacted",
          JSON.stringify({
            source: id,
            ...(beforeSeq === undefined ? {} : { fromSeq: beforeSeq }),
          }),
          timestamp,
        );
      }
      const event =
        publication &&
        insertEvent(id, "run.end", {
          ...publication.runEnd,
          continuationId: target.id,
        });
      commitUnlessCancelled(cancellation);
      return publication ? { session: target, event } : target;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
  session({ id }) {
    return decodeSession(prepare(sessionQuery + " WHERE s.id=?").get(id));
  },
  latestSeq({ sessionId }) {
    return prepare(
      "SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE sessionId=?",
    ).get(sessionId).seq;
  },
  searchMessages({
    sessionId,
    query,
    before = Number.MAX_SAFE_INTEGER,
    limit = 20,
  }) {
    if (
      typeof query !== "string" ||
      !query.trim() ||
      query.length > 256 ||
      !Number.isSafeInteger(before) ||
      before < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50
    )
      throw Error("Invalid message search");
    // Literal substring matching: %, _ and regex syntax are ordinary text.
    // Search the complete body in SQLite; only bounded excerpts cross the worker boundary.
    const needle = query.toLowerCase();
    const rows =
      prepare(`SELECT seq, json_extract(data,'$.message.role') AS role,
      json_extract(data,'$.message.text') AS body
      FROM events WHERE sessionId=? AND type='message' AND seq<?
      AND json_type(data,'$.message.text')='text' AND instr(ogma_lower(body),?)>0
      ORDER BY seq DESC LIMIT ?`).iterate(sessionId, before, needle, limit + 1);
    const items = [];
    for (const { seq, role, body } of rows) {
      if (items.length === limit)
        return { items, nextBefore: items.at(-1).seq };
      const folded = body.toLowerCase();
      let matchOffset = folded.indexOf(needle);
      if (folded.length !== body.length) {
        // A folded match may start inside a character's expansion (İ → i + ◌̇).
        let remaining = matchOffset;
        matchOffset = 0;
        for (const character of body) {
          remaining -= character.toLowerCase().length;
          if (remaining < 0) break;
          matchOffset += character.length;
        }
      }
      // A Unicode character occupies up to two UTF-16 units. Slice only the nearby text.
      const lead = [...body.slice(Math.max(0, matchOffset - 160), matchOffset)]
        .slice(-80)
        .join("");
      const start = matchOffset - lead.length;
      const snippet = [...body.slice(start, start + 480)]
        .slice(0, 240)
        .join("");
      items.push({ seq, role, snippet, matchOffset });
    }
    return { items, nextBefore: null };
  },
  messagePage({ sessionId, before, after, limit = 20, bounded = false }) {
    const ascending = after !== undefined;
    const rows = prepare(
      `SELECT seq,json_array_length(data,'$.message.files') AS fileCount,json_remove(data,'$.message.files') AS data FROM events WHERE sessionId=? AND type='message' AND seq ${ascending ? ">" : "<"} ? ORDER BY seq ${ascending ? "ASC" : "DESC"} LIMIT ?`,
    ).iterate(
      sessionId,
      ascending ? after : (before ?? Number.MAX_SAFE_INTEGER),
      Math.min(limit, 100),
    );
    const items = [];
    let bytes = 0;
    for (const r of rows) {
      const { providerData, images, ...original } = JSON.parse(r.data).message;
      const message = bounded
        ? {
            role: original.role,
            timestamp: original.timestamp,
            text: original.text.slice(0, 20000),
            textLength: original.text.length,
            ...(original.thinking
              ? {
                  thinking: original.thinking.slice(0, 4000),
                  thinkingLength: original.thinking.length,
                }
              : {}),
            ...(original.name ? { name: original.name.slice(0, 256) } : {}),
            ...(original.callId ? { callId: original.callId } : {}),
            ...(original.isError ? { isError: true } : {}),
            ...(original.toolCalls?.length
              ? {
                  toolCalls: original.toolCalls.slice(0, 32).map((call) => ({
                    id: call.id.slice(0, 128),
                    name: call.name.slice(0, 256),
                    arguments: {},
                  })),
                  toolCallsTruncated: true,
                }
              : {}),
          }
        : original;
      const size = Buffer.byteLength(JSON.stringify(message));
      if (items.length && bytes + size > 450000) break;
      items.push({
        seq: r.seq,
        message: {
          ...message,
          ...(images?.length ? { imageCount: images.length } : {}),
          ...(r.fileCount ? { fileCount: r.fileCount } : {}),
        },
      });
      bytes += size;
    }
    if (!ascending) items.reverse();
    attachRunErrors(sessionId, items);
    const hasOlder =
      items.length > 0 &&
      !!prepare(
        "SELECT 1 FROM events WHERE sessionId=? AND type='message' AND seq<? LIMIT 1",
      ).get(sessionId, items[0].seq);
    const hasNewer =
      items.length > 0 &&
      !!prepare(
        "SELECT 1 FROM events WHERE sessionId=? AND type='message' AND seq>? LIMIT 1",
      ).get(sessionId, items.at(-1).seq);
    return { items, hasOlder, hasNewer };
  },
  toolArtifactPage({ sessionId, after, through, limit = 100 }) {
    if (
      ![after, through, limit].every(Number.isSafeInteger) ||
      after < 0 ||
      through < after ||
      limit < 1
    )
      throw Error("Invalid tool artifact range");
    limit = Math.min(limit, 100);
    // Project only known references, never the potentially large/private result.
    const rows = prepare(`SELECT seq,
      substr(CASE WHEN json_type(data,'$.name')='text' THEN json_extract(data,'$.name') ELSE '' END,1,256) AS name,
      substr(CASE WHEN json_type(data,'$.callId')='text' THEN json_extract(data,'$.callId') ELSE '' END,1,128) AS callId,
      json_type(data,'$.result.data.artifact') AS artifactType,
      CASE WHEN json_type(data,'$.result.data.artifact')='text'
        AND length(CAST(json_extract(data,'$.result.data.artifact') AS BLOB)) BETWEEN 1 AND 16384
        AND instr(json_extract(data,'$.result.data.artifact'),char(0))=0
        AND length(json_extract(data,'$.result.data.artifact'))<=4096
        THEN json_extract(data,'$.result.data.artifact') END AS artifact,
      json_type(data,'$.result.data.process.artifact') AS processType,
      CASE WHEN json_type(data,'$.result.data.process.artifact')='text'
        AND length(CAST(json_extract(data,'$.result.data.process.artifact') AS BLOB)) BETWEEN 1 AND 16384
        AND instr(json_extract(data,'$.result.data.process.artifact'),char(0))=0
        AND length(json_extract(data,'$.result.data.process.artifact'))<=4096
        THEN json_extract(data,'$.result.data.process.artifact') END AS processArtifact
      FROM events WHERE sessionId=? AND type='tool.end' AND seq>? AND seq<=? ORDER BY seq LIMIT ?`).all(
      sessionId,
      after,
      through,
      limit + 1,
    );
    const scanned = rows.slice(0, limit);
    return {
      items: scanned.flatMap((row) => {
        const references = [];
        for (const [type, path] of [
          [row.artifactType, row.artifact],
          [row.processType, row.processArtifact],
        ])
          if (type !== null)
            references.push(path === null ? { invalid: true } : { path });
        return references.length
          ? [{ seq: row.seq, name: row.name, callId: row.callId, references }]
          : [];
      }),
      after: scanned.at(-1)?.seq ?? after,
      hasMore: rows.length > limit,
    };
  },
  messageContent({ sessionId, seq, field, offset, limit, image }) {
    const row = prepare(
      "SELECT type,data FROM events WHERE sessionId=? AND seq=?",
    ).get(sessionId, seq);
    if (!row) throw Error("Content not found in this session");
    const event = JSON.parse(row.data);
    if (field === "artifact") {
      if (row.type !== "tool.end") throw Error("Not a tool result");
      return {
        data:
          event.result?.data?.artifact ??
          event.result?.data?.process?.artifact ??
          "",
        encoding: "host-artifact-reference",
        total: 0,
        nextOffset: null,
      };
    }
    if (row.type !== "message") throw Error("Not a message");
    const message = event.message;
    const value =
      field === "image"
        ? message.images?.[image]?.data
        : field === "file"
          ? message.files?.[image]?.data
          : field === "toolCalls"
            ? JSON.stringify(message.toolCalls ?? [])
            : message[field];
    if (typeof value !== "string") throw Error("Message content not found");
    const end = Math.min(value.length, offset + limit);
    return {
      data: value.slice(offset, end),
      total: value.length,
      nextOffset: end < value.length ? end : null,
      encoding: field === "image" || field === "file" ? "base64" : "utf16",
      ...(field === "image"
        ? { mimeType: message.images[image].mimeType }
        : field === "file"
          ? {
              name: message.files[image].name,
              mimeType: message.files[image].mimeType,
              sha256: message.files[image].sha256,
            }
          : {}),
    };
  },
  append({ sessionId, type, data, lease }) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Ownership validation and insertion share the writer transaction, so a
      // successor cannot take over between the check and the event commit.
      assertLease(sessionId, lease);
      const event = insertEvent(sessionId, type, data);
      if (type === "message" && data.message?.role === "user")
        prepare(
          "UPDATE sessions SET title=? WHERE id=? AND title='New session'",
        ).run(data.message.text.slice(0, 80), sessionId);
      db.exec("COMMIT");
      return event;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
  events({ sessionId, after = 0, limit = 200 }) {
    return prepare(
      "SELECT * FROM events WHERE sessionId=? AND seq>? ORDER BY seq LIMIT ?",
    )
      .all(sessionId, after, Math.min(limit, 1000))
      .map(decode);
  },
  messages({ sessionId, limit = 200 }) {
    const rows = prepare(
      "SELECT data FROM events WHERE sessionId=? AND type='message' ORDER BY seq DESC LIMIT ?",
    ).iterate(sessionId, Math.min(limit, 1000));
    const result = [];
    let bytes = 0;
    for (const row of rows) {
      const size = Buffer.byteLength(row.data);
      if (result.length && bytes + size > 8 * 1024 * 1024) break;
      result.push(JSON.parse(row.data).message);
      bytes += size;
    }
    return result.reverse();
  },
  contextSourcePage({ sessionId, after, through, limit = 40 }) {
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(through) ||
      through < after ||
      !Number.isSafeInteger(limit) ||
      limit < 1
    )
      throw Error("Invalid context source range");
    const rows = prepare(
      "SELECT seq,json_remove(data,'$.message.files') AS data FROM events WHERE sessionId=? AND type='message' AND seq>? AND seq<=? ORDER BY seq LIMIT ?",
    ).iterate(sessionId, after, through, Math.min(limit, 100));
    const items = [];
    let bytes = 0;
    for (const row of rows) {
      const { providerData, images, ...content } = JSON.parse(row.data).message;
      const message = {
        ...content,
        ...(images?.length
          ? {
              images: images.map((image) => ({
                mimeType: image.mimeType,
                data: "",
              })),
            }
          : {}),
      };
      const size = Buffer.byteLength(JSON.stringify(message));
      if (items.length && bytes + size > 450000) break;
      items.push({ seq: row.seq, message });
      bytes += size;
    }
    return items;
  },
  commitContextCheckpoint({
    sessionId,
    throughSeq,
    summary,
    expectedCheckpointSeq,
    expectedLastMessageSeq,
    pinnedFrom,
    shrinkOnly,
    lease,
    cancellation,
  }) {
    if (
      !lease ||
      typeof summary !== "string" ||
      !summary.trim() ||
      Buffer.byteLength(summary) > 65536 ||
      ![throughSeq, expectedCheckpointSeq, expectedLastMessageSeq].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      )
    )
      throw Error("Invalid context checkpoint");
    db.exec("BEGIN IMMEDIATE");
    try {
      const cancelled = cancellation ? new Int32Array(cancellation) : undefined;
      if (cancelled && Atomics.load(cancelled, 0) === 1)
        throw Error("Context checkpoint cancelled");
      assertLease(sessionId, lease);
      const previous = prepare(
        "SELECT seq,throughSeq,summary FROM context_checkpoints WHERE sessionId=?",
      ).get(sessionId);
      const latest = prepare(
        "SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE sessionId=? AND type='message'",
      ).get(sessionId).seq;
      if (
        (previous?.seq ?? 0) !== expectedCheckpointSeq ||
        latest !== expectedLastMessageSeq
      )
        throw Error("Context source or checkpoint changed before commit");
      if (shrinkOnly) {
        if (
          !previous ||
          previous.throughSeq !== throughSeq ||
          Buffer.byteLength(summary) >= Buffer.byteLength(previous.summary) ||
          pinnedFrom !== checkpointAnchor(sessionId, previous.seq)
        )
          throw Error(
            "Shorter summary must preserve the checkpoint boundary and instructions",
          );
      } else {
        if (
          throughSeq <= (previous?.throughSeq ?? 0) ||
          (pinnedFrom ? throughSeq > latest : throughSeq >= latest) ||
          !prepare(
            "SELECT 1 FROM events WHERE sessionId=? AND type='message' AND seq>? AND seq<=? LIMIT 1",
          ).get(sessionId, previous?.throughSeq ?? 0, throughSeq)
        )
          throw Error("Checkpoint must advance over completed source messages");
        const next = prepare(
          "SELECT data FROM events WHERE sessionId=? AND type='message' AND seq>? ORDER BY seq LIMIT 1",
        ).get(sessionId, throughSeq);
        if (pinnedFrom !== undefined) {
          if (
            !rollingBoundaries(
              sessionId,
              pinnedFrom,
              previous?.throughSeq ?? 0,
            ).includes(throughSeq)
          )
            throw Error("Checkpoint must end after a completed tool batch");
        } else if (!next || JSON.parse(next.data).message.role !== "user")
          throw Error("Checkpoint must end at a user-turn boundary");
      }
      const timestamp = Date.now();
      const data = {
        source: sessionId,
        throughSeq,
        previousCheckpointSeq: expectedCheckpointSeq,
        pinnedFrom,
        summary,
      };
      const event = prepare(
        "INSERT INTO events(sessionId,type,data,timestamp) VALUES(?,?,?,?)",
      ).run(sessionId, "context.checkpoint", JSON.stringify(data), timestamp);
      const seq = Number(event.lastInsertRowid);
      prepare(
        "INSERT INTO context_checkpoints VALUES(?,?,?,?,?) ON CONFLICT(sessionId) DO UPDATE SET seq=excluded.seq,throughSeq=excluded.throughSeq,summary=excluded.summary,timestamp=excluded.timestamp",
      ).run(sessionId, seq, throughSeq, summary, timestamp);
      commitUnlessCancelled(cancellation);
      return { seq, throughSeq, summary, timestamp };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
  contextCheckpoint({ sessionId }) {
    return (
      prepare(
        "SELECT seq,throughSeq,summary,timestamp FROM context_checkpoints WHERE sessionId=?",
      ).get(sessionId) ?? null
    );
  },
  contextHistory({
    sessionId,
    after = 0,
    rollingFrom,
    includeLatest,
    active,
  }) {
    if (!Number.isSafeInteger(after) || after < 0)
      throw Error("Invalid context cursor");
    const checkpoint = handlers.contextCheckpoint({ sessionId }) ?? undefined;
    const previous = checkpoint?.throughSeq ?? 0;
    const rollingThrough =
      rollingFrom === undefined
        ? undefined
        : rollingBoundaries(sessionId, rollingFrom, previous).at(
            includeLatest ? -1 : -2,
          );
    const boundary = rollingThrough ?? Math.max(after, previous);
    // The audit event holds only a cursor. Recover exact user messages
    // (including images and steering) from the immutable source on restart.
    const pinnedFrom = rollingThrough
      ? rollingFrom
      : !after && checkpoint
        ? checkpointAnchor(sessionId, checkpoint.seq)
        : undefined;
    const rows = prepare(
      "SELECT seq,json_remove(data,'$.message.files') AS data FROM events WHERE sessionId=? AND type='message' AND seq>? ORDER BY seq DESC",
    ).iterate(sessionId, boundary);
    const messages = [];
    let bytes = 0,
      truncated = false,
      lastMessageSeq = rollingThrough ?? previous;
    for (const row of rows) {
      if (!messages.length) lastMessageSeq = row.seq;
      const size = Buffer.byteLength(row.data);
      if (bytes + size > 8 * 1024 * 1024) {
        truncated = true;
        break;
      }
      messages.push(JSON.parse(row.data).message);
      bytes += size;
    }
    messages.reverse();
    if (!truncated) {
      if (pinnedFrom) {
        const pins = [];
        for (const row of prepare(
          "SELECT json_remove(data,'$.message.files') AS data FROM events WHERE sessionId=? AND type='message' AND seq BETWEEN ? AND ? AND json_extract(data,'$.message.role')='user' ORDER BY seq",
        ).iterate(sessionId, pinnedFrom, boundary)) {
          bytes += Buffer.byteLength(row.data);
          if (bytes > 8 * 1024 * 1024)
            throw Error("Pinned instructions exceed the history capacity");
          pins.push(JSON.parse(row.data).message);
        }
        messages.unshift(...pins);
      }
      return {
        messages,
        omitted: 0,
        checkpoint,
        lastMessageSeq,
        rollingThrough,
        pinnedFrom,
      };
    }
    const firstUser = messages.findIndex(
      (message) => message.role === "user",
    );
    if (firstUser < 0 && !active && !rollingFrom)
      throw Error(
        "Current turn exceeds the history capacity. Start a branch or compact the session.",
      );
    messages.splice(0, firstUser < 0 ? messages.length : firstUser);
    const total = prepare(
      "SELECT COUNT(*) AS count FROM events WHERE sessionId=? AND type='message' AND seq>?",
    ).get(sessionId, boundary).count;
    return {
      messages,
      omitted: total - messages.length,
      checkpoint,
      lastMessageSeq,
    };
  },
  indexReplace({ workspace, path, chunks }) {
    forgetVectors(workspace);
    db.exec("BEGIN IMMEDIATE");
    try {
      const old = prepare(
        "SELECT id FROM chunks WHERE workspace=? AND path=?",
      ).all(workspace, path);
      for (const row of old)
        prepare("DELETE FROM chunks_fts WHERE id=?").run(row.id);
      prepare("DELETE FROM chunks WHERE workspace=? AND path=?").run(
        workspace,
        path,
      );
      for (const c of chunks) {
        prepare("INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?)").run(
          c.id,
          workspace,
          path,
          c.line,
          c.text,
          c.hash,
          c.vector ? JSON.stringify(c.vector) : null,
          c.model ?? null,
        );
        prepare("INSERT INTO chunks_fts(id,text) VALUES(?,?)").run(
          c.id,
          c.text,
        );
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  },
  indexFiles({ workspace }) {
    return prepare(
      "SELECT path,hash FROM chunks WHERE workspace=? GROUP BY path,hash",
    ).all(workspace);
  },
  indexPrune({ workspace, paths }) {
    forgetVectors(workspace);
    const keep = new Set(paths);
    for (const row of prepare(
      "SELECT id,path FROM chunks WHERE workspace=?",
    ).all(workspace)) {
      if (!keep.has(row.path)) {
        prepare("DELETE FROM chunks WHERE id=?").run(row.id);
        prepare("DELETE FROM chunks_fts WHERE id=?").run(row.id);
      }
    }
  },
  indexSearch({ workspace, query, vector, model }) {
    const words = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
    if (!words.length) return [];
    const expression = words
      .slice(0, 20)
      .map((w) => '"' + w + '"')
      .join(" OR ");
    const lexical = prepare(
      "SELECT c.* FROM chunks_fts f JOIN chunks c ON c.id=f.id WHERE chunks_fts MATCH ? AND c.workspace=? ORDER BY rank LIMIT 24",
    ).all(expression, workspace);
    const scores = new Map(
      lexical.map((c, i) => [c.id, { chunk: c, score: 1 / (60 + i) }]),
    );
    if (vector) {
      const norm = Math.hypot(...vector);
      const ranked = indexVectors(workspace, model)
        .map((row) => {
          let dot = 0;
          if (row.vector.length === vector.length && norm)
            for (let i = 0; i < vector.length; i++)
              dot += vector[i] * row.vector[i];
          return {
            id: row.id,
            score:
              row.vector.length === vector.length && norm
                ? dot / (norm * row.norm || 1)
                : -1,
          };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, 24)
        .map(({ id }) => ({
          chunk: prepare("SELECT * FROM chunks WHERE id=?").get(id),
        }))
        .filter(({ chunk }) => chunk);
      ranked.forEach(({ chunk }, i) => {
        const existing = scores.get(chunk.id);
        scores.set(chunk.id, {
          chunk,
          score: (existing?.score ?? 0) + 1 / (60 + i),
        });
      });
    }
    return [...scores.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map(({ chunk }) => ({ ...chunk, vector: undefined }));
  },
  putJob(job) {
    prepare(
      "INSERT INTO jobs(id,sessionId,task,runAt,state) VALUES(?,?,?,?,?)",
    ).run(job.id, job.sessionId, job.task, job.runAt, job.state);
  },
  jobs() {
    return prepare("SELECT * FROM jobs ORDER BY runAt DESC LIMIT 200").all();
  },
  claimJob({ owner, cwd }) {
    const now = Date.now();
    prepare(
      "UPDATE jobs SET state='interrupted',error='Execution lease expired; inspect before retrying' WHERE state='running' AND leaseUntil<?",
    ).run(now);
    return prepare(
      "UPDATE jobs SET state='running',owner=?,leaseUntil=? WHERE id=(SELECT jobs.id FROM jobs JOIN sessions ON sessions.id=jobs.sessionId WHERE jobs.state='queued' AND jobs.runAt<=? AND (? IS NULL OR sessions.cwd=?) ORDER BY jobs.runAt LIMIT 1) RETURNING *",
    ).get(owner, now + 30000, now, cwd ?? null, cwd ?? null);
  },
  finishJob({ id, owner, state, error }) {
    prepare("UPDATE jobs SET state=?,error=? WHERE id=? AND owner=?").run(
      state,
      error ?? null,
      id,
      owner,
    );
  },
  renewJob({ id, owner }) {
    return (
      prepare(
        "UPDATE jobs SET leaseUntil=? WHERE id=? AND owner=? AND state='running'",
      ).run(Date.now() + 30000, id, owner).changes > 0
    );
  },
  acquireLease({ sessionId, owner }) {
    // Processes are looked up before taking the writer lock.
    const holder = leaseHolder(owner);
    const blocking = prepare(
      "SELECT owner,epoch,holder FROM leases WHERE sessionId=? AND expires>?",
    ).get(sessionId, Date.now());
    const gone = blocking && holderGone(blocking);
    db.exec("BEGIN IMMEDIATE");
    try {
      let lease;
      // Ends only the lease that was looked at, never a successor's.
      if (gone)
        prepare(
          "UPDATE leases SET expires=0 WHERE sessionId=? AND owner=? AND epoch=?",
        ).run(sessionId, blocking.owner, blocking.epoch);
      if (prepare("SELECT 1 FROM sessions WHERE id=?").get(sessionId)) {
        const now = Date.now();
        lease = prepare(
          "INSERT INTO leases(sessionId,owner,expires,epoch,holder) VALUES(?,?,?,1,?) ON CONFLICT(sessionId) DO UPDATE SET owner=excluded.owner,expires=excluded.expires,epoch=leases.epoch+1,holder=excluded.holder WHERE leases.expires<=? AND leases.owner<>? RETURNING owner,epoch",
        ).get(sessionId, owner, now + 30000, holder, now, owner);
        // Repeated acquisition is idempotent while live; renewal is separate.
        lease ??= prepare(
          "SELECT owner,epoch FROM leases WHERE sessionId=? AND owner=? AND expires>?",
        ).get(sessionId, owner, now);
      }
      db.exec("COMMIT");
      return lease;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
  renewLease({ sessionId, lease }) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Read time after waiting for the writer lock; a blocked renewal must not
      // resurrect a lease that expired while the connection was waiting.
      const now = Date.now();
      const renewed =
        prepare(
          "UPDATE leases SET expires=? WHERE sessionId=? AND owner=? AND epoch=? AND expires>?",
        ).run(now + 30000, sessionId, lease.owner, lease.epoch, now).changes >
        0;
      db.exec("COMMIT");
      return renewed;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
  assertLease({ sessionId, lease }) {
    assertLease(sessionId, lease);
  },
  releaseLease({ sessionId, lease }) {
    // Retain the epoch even after release, otherwise an old token can become valid.
    prepare(
      "UPDATE leases SET expires=0 WHERE sessionId=? AND owner=? AND epoch=?",
    ).run(sessionId, lease.owner, lease.epoch);
  },
  recentRunEvents({ sessionId }) {
    return prepare(
      "SELECT * FROM events WHERE sessionId=? AND type IN ('run.start','run.end') ORDER BY seq DESC LIMIT 200",
    )
      .all(sessionId)
      .map(decode);
  },
  latestRunEvent({ sessionId }) {
    const row = prepare(
      "SELECT * FROM events WHERE sessionId=? AND type IN ('run.start','run.end') ORDER BY seq DESC LIMIT 1",
    ).get(sessionId);
    return row && decode(row);
  },
  commandReceipt({ workspace, scope, id, hostInstanceId }) {
    const row = prepare(
      "SELECT * FROM rpc_commands WHERE workspace=? AND scope=? AND id=?",
    ).get(workspace, scope, id);
    if (row) {
      const { workspace: _, ...receipt } = row;
      if (
        receipt.status === "accepted" &&
        receipt.hostInstanceId !== hostInstanceId
      )
        receipt.status = "unknown";
      for (const key of ["runId", "operationId", "error"])
        if (receipt[key] === null) delete receipt[key];
      return receipt;
    }
    // Legacy IDs were global and had no scope or digest. Suppress execution
    // without exposing the original scope's session or claiming equivalence.
    const legacy = prepare(
      "SELECT c.createdAt FROM commands c JOIN sessions s ON s.id=c.sessionId WHERE c.id=? AND s.cwd=?",
    ).get(id, workspace);
    return legacy
      ? {
          id,
          scope,
          method: "prompt",
          digest: null,
          hostInstanceId: null,
          sessionId: null,
          status: "unknown",
          createdAt: legacy.createdAt,
          updatedAt: legacy.createdAt,
        }
      : null;
  },
  acceptCommand(args) {
    const {
      workspace,
      scope,
      id,
      method,
      digest,
      hostInstanceId,
      sessionId,
      operationId,
    } = args;
    if (!/^[a-f0-9]{64}$/.test(digest)) throw Error("Invalid command digest");
    db.exec("BEGIN IMMEDIATE");
    try {
      const receipt = handlers.commandReceipt(args);
      if (receipt) {
        if (
          receipt.digest !== null &&
          (receipt.digest !== digest || receipt.method !== method)
        )
          throw Error("Command ID payload conflict");
        db.exec("COMMIT");
        return { inserted: false, receipt };
      }
      if (
        prepare("SELECT count(*) AS n FROM rpc_commands WHERE workspace=?").get(
          workspace,
        ).n >= 100000
      )
        throw Error("Command receipt capacity exceeded; existing IDs retained");
      const now = Date.now();
      prepare(
        "INSERT INTO rpc_commands(workspace,scope,id,method,digest,hostInstanceId,sessionId,status,operationId,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,'accepted',?,?,?)",
      ).run(
        workspace,
        scope,
        id,
        method,
        digest,
        hostInstanceId,
        sessionId,
        operationId ?? null,
        now,
        now,
      );
      const inserted = handlers.commandReceipt(args);
      db.exec("COMMIT");
      return { inserted: true, receipt: inserted };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
  finishCommand({
    workspace,
    scope,
    id,
    hostInstanceId,
    status,
    sessionId,
    runId,
    operationId,
    error,
  }) {
    if (status !== "completed" && status !== "failed")
      throw Error("Invalid command completion");
    if (
      error !== undefined &&
      (typeof error !== "string" || error.length > 4096)
    )
      throw Error("Command error capacity exceeded");
    const changed = prepare(
      "UPDATE rpc_commands SET status=?,sessionId=coalesce(?,sessionId),runId=coalesce(?,runId),operationId=coalesce(?,operationId),error=?,updatedAt=? WHERE workspace=? AND scope=? AND id=? AND hostInstanceId=? AND status='accepted'",
    ).run(
      status,
      sessionId ?? null,
      runId ?? null,
      operationId ?? null,
      error ?? null,
      Date.now(),
      workspace,
      scope,
      id,
      hostInstanceId,
    ).changes;
    if (!changed)
      throw Error("Command receipt ownership lost or already settled");
  },
  close() {
    db.close();
  },
};
return handlers;
}

// 消息格式见 worker-messages.ts。新增操作时，那里的 StorageMethod 也要加上。
if (parentPort && workerData) {
  const handlers = await openInlineHandlers(workerData);
  parentPort.on("message", ({ id, method, args }) => {
    try {
      if (!Object.hasOwn(handlers, method))
        throw Error("Unknown storage operation");
      const result = handlers[method](args);
      parentPort.postMessage({ id, result });
    } catch (error) {
      parentPort.postMessage({ id, error: String(error) });
    }
  });
  if (workerData.readOnly) parentPort.postMessage({ ready: true });
}
