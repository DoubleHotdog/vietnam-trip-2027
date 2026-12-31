const MAX_BODY_BYTES = 512 * 1024;
const STATE_ROW_ID = "main";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

async function ensureTable(db) {
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS trip_state (id TEXT PRIMARY KEY, data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL)"
  ).run();
}

function mergeById(serverArr, incomingArr) {
  const inc = Array.isArray(incomingArr) ? incomingArr : [];
  const srv = Array.isArray(serverArr) ? serverArr : [];
  const merged = inc.slice();
  const seen = new Set(inc.map(item => item && item.id).filter(Boolean));
  for (const item of srv) {
    if (item && item.id && !seen.has(item.id)) {
      merged.push(item);
      seen.add(item.id);
    }
  }
  return merged;
}

function mergeStates(serverState, incomingState) {
  if (!serverState || typeof serverState !== "object") return incomingState;
  const result = { ...serverState, ...incomingState };
  for (const key of ["hotels", "tickets", "ideas", "packing", "actionTasks"]) {
    if (Array.isArray(serverState[key]) || Array.isArray(incomingState[key])) {
      result[key] = mergeById(serverState[key], incomingState[key]);
    }
  }
  // Keep boarding passes device-private on the shared server
  result.boardingPasses = [];
  return result;
}

function sanitizeIncoming(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (!Array.isArray(raw.travelers) || !Array.isArray(raw.flights)) return null;
  return { ...raw, boardingPasses: [] };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health" && request.method === "GET") {
      return jsonResponse({
        ok: true,
        hasDb: !!env.DB,
        ts: new Date().toISOString()
      });
    }

    if (url.pathname === "/api/state") {
      if (!env.DB) {
        return jsonResponse({ ok: false, error: "DB binding missing" }, 503);
      }

      if (request.method === "GET") {
        try {
          await ensureTable(env.DB);
          const row = await env.DB.prepare(
            "SELECT data, version, updated_at FROM trip_state WHERE id = ?"
          ).bind(STATE_ROW_ID).first();
          if (!row) {
            return jsonResponse({ ok: true, exists: false, version: 0, state: null, updatedAt: null });
          }
          return jsonResponse({
            ok: true,
            exists: true,
            version: Number(row.version) || 1,
            state: JSON.parse(row.data),
            updatedAt: row.updated_at || null
          });
        } catch (err) {
          return jsonResponse({ ok: false, error: "Failed to load shared state" }, 500);
        }
      }

      if (request.method === "PUT") {
        try {
          const contentLen = Number(request.headers.get("content-length") || 0);
          if (contentLen > MAX_BODY_BYTES) {
            return jsonResponse({ ok: false, error: "Payload too large" }, 413);
          }
          const rawText = await request.text();
          if (rawText.length > MAX_BODY_BYTES) {
            return jsonResponse({ ok: false, error: "Payload too large" }, 413);
          }
          let body;
          try {
            body = JSON.parse(rawText);
          } catch (e) {
            return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
          }
          const incoming = sanitizeIncoming(body && body.state);
          if (!incoming) {
            return jsonResponse({ ok: false, error: "State must include travelers and flights arrays" }, 400);
          }

          await ensureTable(env.DB);
          const existing = await env.DB.prepare(
            "SELECT data, version FROM trip_state WHERE id = ?"
          ).bind(STATE_ROW_ID).first();
          const now = new Date().toISOString();

          if (!existing) {
            await env.DB.prepare(
              "INSERT INTO trip_state (id, data, version, updated_at) VALUES (?, ?, ?, ?)"
            ).bind(STATE_ROW_ID, JSON.stringify(incoming), 1, now).run();
            return jsonResponse({ ok: true, version: 1, state: incoming, merged: false, updatedAt: now });
          }

          const existingVersion = Number(existing.version) || 1;
          const baseVersion = typeof body.baseVersion === "number" ? body.baseVersion : 0;
          let merged = false;
          let toSave = incoming;

          if (baseVersion > 0 && baseVersion < existingVersion) {
            try {
              const serverState = JSON.parse(existing.data);
              toSave = mergeStates(serverState, incoming);
              merged = true;
            } catch (e) {
              toSave = incoming;
            }
          }

          const nextVersion = existingVersion + 1;
          await env.DB.prepare(
            "UPDATE trip_state SET data = ?, version = ?, updated_at = ? WHERE id = ?"
          ).bind(JSON.stringify(toSave), nextVersion, now, STATE_ROW_ID).run();

          return jsonResponse({ ok: true, version: nextVersion, state: toSave, merged, updatedAt: now });
        } catch (err) {
          return jsonResponse({ ok: false, error: "Failed to save shared state" }, 500);
        }
      }

      return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not found", { status: 404 });
  }
};
