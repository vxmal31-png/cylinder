const DEFAULT_URL = "https://wyclqvllzkquqdewweka.supabase.co";
const DEFAULT_ANON_KEY = "sb_publishable_9pnycMDb4mp940GTrXQrsg_bEiNxORH";

async function supabaseFetch(url, anonKey, token, path, init = {}) {
  const response = await fetch(`${url}${path}`, {
    ...init,
    headers: {
      apikey: anonKey,
      authorization: `Bearer ${token}`,
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers || {}),
    },
  });
  const text = await response.text();
  let body = null;
  if (text) {
    try { body = JSON.parse(text); }
    catch { body = text; }
  }
  if (!response.ok) {
    const message = body?.message || body?.msg || body?.error_description || body?.error || `Supabase request failed (${response.status}).`;
    const error = new Error(message);
    error.status = response.status;
    error.code = typeof body?.code === "string" ? body.code : typeof body?.error_code === "string" ? body.error_code : null;
    throw error;
  }
  return body;
}

async function supabaseFetchAll(url, anonKey, token, path) {
  const rows = [];
  for (let offset = 0; offset <= 10000; offset += 500) {
    const page = await supabaseFetch(url, anonKey, token, `${path}&limit=500&offset=${offset}`);
    if (!Array.isArray(page)) throw new Error("Supabase returned an invalid collection.");
    rows.push(...page);
    if (page.length < 500) return rows;
  }
  throw new Error("The agency party list exceeds the supported safe response size.");
}

async function agencyRevision(url, anonKey, token, agencyId) {
  const [transactions, parties] = await Promise.all([
    supabaseFetch(url, anonKey, token, `/rest/v1/ledger_transactions?select=id,updated_at&agency_id=eq.${agencyId}&order=updated_at.desc,id.desc&limit=1`),
    supabaseFetch(url, anonKey, token, `/rest/v1/agency_parties?select=id,updated_at&agency_id=eq.${agencyId}&order=updated_at.desc,id.desc&limit=1`),
  ]);
  return JSON.stringify([transactions?.[0] || null, parties?.[0] || null]);
}

module.exports = async function handler(request, response) {
  const send = (status, body) => {
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.setHeader("cache-control", "no-store");
    return response.status(status).json(body);
  };

  if (request.method !== "GET" && request.method !== "POST") {
    return send(405, { error: "Only GET and POST are supported." });
  }

  const url = process.env.SUPABASE_URL || DEFAULT_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY || DEFAULT_ANON_KEY;
  const authorization = request.headers.authorization || request.headers.Authorization || "";
  const token = authorization.replace(/^Bearer\s+/i, "");
  if (!token) return send(401, { error: "Sign in before accessing the ledger." });

  let stage = "verify_auth";
  try {
    const user = await supabaseFetch(url, anonKey, token, "/auth/v1/user");
    stage = "check_agency_membership";
    const memberships = await supabaseFetch(
      url,
      anonKey,
      token,
      `/rest/v1/agency_members?select=agency_id,role&user_id=eq.${encodeURIComponent(user.id)}&active=eq.true&limit=2`,
    );
    if (!Array.isArray(memberships) || memberships.length === 0) {
      return send(403, { error: "No active agency membership was found for this signed-in account. Ask the owner to verify the Auth user ID and agency_members record." });
    }
    if (memberships.length !== 1) {
      return send(403, { error: "Multiple active agency memberships were found. Ask an administrator to review the agency membership schema." });
    }

    const membership = memberships[0];
    if (membership.role !== "admin" && membership.role !== "staff") {
      return send(403, { error: "This account has an invalid agency role. Ask an administrator to review its agency_members record." });
    }

    if (request.method === "GET") {
      stage = "read_agency_data";
      const view = request.query.view;
      if (view === "audit") {
        if (membership.role !== "admin") return send(403, { error: "Audit history is available only to agency administrators." });
        const audit = await supabaseFetch(
          url,
          anonKey,
          token,
          `/rest/v1/ledger_audit_log?select=id,table_name,record_key,operation,actor_id,before_data,after_data,occurred_at&agency_id=eq.${membership.agency_id}&order=occurred_at.desc&limit=100`,
        );
        return send(200, { audit });
      }
      if (view === "revision") {
        return send(200, { revision: await agencyRevision(url, anonKey, token, membership.agency_id) });
      }

      const offset = Number(request.query.offset || 0);
      const pageSize = Number(request.query.limit || 500);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500) {
        return send(400, { error: "Invalid ledger page request." });
      }
      const transactionPath = `/rest/v1/ledger_transactions?select=id,payload,deleted_at,updated_at&agency_id=eq.${membership.agency_id}&deleted_at=is.null&order=created_at.asc,id.asc`;
      let parties = [];
      let transactions;
      try {
        parties = offset === 0
          ? await supabaseFetchAll(url, anonKey, token, `/rest/v1/agency_parties?select=id,name,deleted_at,updated_at&agency_id=eq.${membership.agency_id}&deleted_at=is.null&order=name.asc`)
          : [];
      } catch (error) {
        console.error("Optional party read failed:", error.message);
      }
      transactions = await supabaseFetch(url, anonKey, token, `${transactionPath}&limit=${pageSize}&offset=${offset}`);
      if (!Array.isArray(transactions)) throw new Error("Supabase returned an invalid transaction page.");
      let revision = null;
      if (offset === 0) {
        try {
          revision = await agencyRevision(url, anonKey, token, membership.agency_id);
        } catch (error) {
          console.error("Optional revision read failed:", error.message);
        }
      }
      let backups = [];
      if (membership.role === "admin" && offset === 0) {
        try {
          backups = await supabaseFetch(
            url,
            anonKey,
            token,
            `/rest/v1/ledger_backup_snapshots?select=id,backup_date,created_at,transaction_count,party_count&agency_id=eq.${membership.agency_id}&order=backup_date.desc&limit=90`,
          );
        } catch (error) {
          console.error("Optional backup read failed:", error.message);
          backups = [];
        }
      }
      return send(200, {
        records: transactions.map(row => ({ ...row.payload, id: row.id, _updatedAt: row.updated_at })),
        parties: parties.map(row => row.name),
        role: membership.role,
        backups,
        revision,
        hasMore: transactions.length === pageSize,
        nextOffset: offset + transactions.length,
      });
    }

    stage = "read_save_request";
    const input = request.body;
    if (!input || typeof input !== "object") return send(400, { error: "The save request is not valid JSON." });
    if (input.action === "restore_backup") {
      if (membership.role !== "admin") return send(403, { error: "Only an agency administrator can restore a database snapshot." });
      if (typeof input.backupId !== "string" || !/^[0-9a-f-]{36}$/i.test(input.backupId)) {
        return send(400, { error: "Select a valid recovery snapshot." });
      }
      const result = await supabaseFetch(url, anonKey, token, "/rest/v1/rpc/restore_ledger_backup", {
        method: "POST",
        body: JSON.stringify({ p_backup_id: input.backupId }),
      });
      return send(200, { restored: true, result });
    }
    if (!Array.isArray(input.records) || !Array.isArray(input.partyNames) ||
        !Array.isArray(input.deletedRecordIds) || !Array.isArray(input.deletedPartyNames)) {
      return send(400, { error: "The save request is missing a required ledger collection." });
    }
    if (input.records.some(row => !row || typeof row.id !== "string" || !row.id.trim())) {
      return send(400, { error: "Every transaction must have a stable record ID." });
    }

    stage = "ledger_save_rpc";
    const result = await supabaseFetch(url, anonKey, token, "/rest/v1/rpc/ledger_save", {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: JSON.stringify({
        p_records: input.records,
        p_party_names: input.partyNames,
        p_deleted_record_ids: input.deletedRecordIds,
        p_deleted_party_names: input.deletedPartyNames,
        p_expected_versions: input.expectedVersions || {},
      }),
    });
    return send(200, { saved: true, result });
  } catch (error) {
    const status = error.status === 401 ? 401 : error.status === 403 ? 403 : error.status >= 500 ? 502 : error.status ? 400 : 500;
    return send(status, { error: error.message || "The cloud operation failed.", code: error.code || null, stage });
  }
};
