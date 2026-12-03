const MAX_BODY_BYTES = 5 * 1024 * 1024;

class SupabaseRequestError extends Error {
  constructor(status, message, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function json(statusCode, body) {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function errorText(body, status) {
  try {
    const parsed = JSON.parse(body);
    return {
      message: parsed.message || parsed.msg || parsed.error_description || parsed.error || `Supabase request failed (${status}).`,
      code: typeof parsed.code === "string" ? parsed.code : typeof parsed.error_code === "string" ? parsed.error_code : null,
    };
  } catch {
    return { message: `Supabase request failed (${status}).`, code: null };
  }
}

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
  if (!response.ok) {
    const error = errorText(text, response.status);
    throw new SupabaseRequestError(response.status, error.message, error.code);
  }
  return text ? JSON.parse(text) : null;
}

async function supabaseFetchAll(url, anonKey, token, path) {
  const rows = [];
  const pageSize = 500;
  for (let offset = 0; offset <= 10000; offset += pageSize) {
    const page = await supabaseFetch(url, anonKey, token, `${path}&limit=${pageSize}&offset=${offset}`);
    if (!Array.isArray(page)) throw new Error("Supabase returned an invalid collection.");
    rows.push(...page);
    if (page.length < pageSize) return rows;
    if (offset === 10000) break;
  }
  throw new Error("The agency party list exceeds the supported safe response size.");
}

async function getAgencyRevision(url, anonKey, token, agencyId) {
  const [transactions, parties] = await Promise.all([
    supabaseFetch(
      url,
      anonKey,
      token,
      `/rest/v1/ledger_transactions?select=id,updated_at&agency_id=eq.${agencyId}&order=updated_at.desc,id.desc&limit=1`,
    ),
    supabaseFetch(
      url,
      anonKey,
      token,
      `/rest/v1/agency_parties?select=id,updated_at&agency_id=eq.${agencyId}&order=updated_at.desc,id.desc&limit=1`,
    ),
  ]);
  return JSON.stringify([transactions?.[0] || null, parties?.[0] || null]);
}

export default async function handler(request) {
  if (request.method !== "GET" && request.method !== "POST") {
    return json(405, { error: "Only GET and POST are supported." });
  }

  const url = process.env.SUPABASE_URL || "https://wyclqvllzkquqdewweka.supabase.co";
  const anonKey = process.env.SUPABASE_ANON_KEY || "sb_publishable_9pnycMDb4mp940GTrXQrsg_bEiNxORH";
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!url || !anonKey) return json(503, { error: "Cloud database is not configured." });
  if (!token) return json(401, { error: "Sign in before accessing the ledger." });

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
    if (!Array.isArray(memberships)) {
      throw new Error("Supabase returned an invalid agency membership response.");
    }
    if (memberships.length === 0) {
      return json(403, { error: "No active agency membership was found for this signed-in account. Ask the owner to verify the Auth user ID and agency_members record." });
    }
    if (memberships.length !== 1) {
      return json(403, { error: "Multiple active agency memberships were found. The deployed database may not have the expected unique(user_id) constraint; ask an administrator to review the schema." });
    }

    const membership = memberships[0];
    if (membership.role !== "admin" && membership.role !== "staff") {
      return json(403, { error: "This account has an invalid agency role. Ask an administrator to review its agency_members record." });
    }
    if (request.method === "GET") {
      stage = "read_agency_data";
      if (new URL(request.url).searchParams.get("view") === "audit") {
        if (membership.role !== "admin") return json(403, { error: "Audit history is available only to agency administrators." });
        const audit = await supabaseFetch(
          url,
          anonKey,
          token,
          `/rest/v1/ledger_audit_log?select=id,table_name,record_key,operation,actor_id,before_data,after_data,occurred_at&agency_id=eq.${membership.agency_id}&order=occurred_at.desc&limit=100`,
        );
        return json(200, { audit });
      }
      if (new URL(request.url).searchParams.get("view") === "revision") {
        return json(200, { revision: await getAgencyRevision(url, anonKey, token, membership.agency_id) });
      }
      const requestUrl = new URL(request.url);
      const offset = Number(requestUrl.searchParams.get("offset") || 0);
      const pageSize = Number(requestUrl.searchParams.get("limit") || 500);
      if (!Number.isSafeInteger(offset) || offset < 0 ||
          !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500) {
        return json(400, { error: "Invalid ledger page request." });
      }
      const transactionPath = `/rest/v1/ledger_transactions?select=id,payload,deleted_at,updated_at&agency_id=eq.${membership.agency_id}&deleted_at=is.null&order=created_at.asc,id.asc`;
      const [parties, transactions] = await Promise.all([
        offset === 0
          ? supabaseFetchAll(
              url,
              anonKey,
              token,
              `/rest/v1/agency_parties?select=id,name,deleted_at,updated_at&agency_id=eq.${membership.agency_id}&deleted_at=is.null&order=name.asc`,
            )
          : Promise.resolve([]),
        supabaseFetch(url, anonKey, token, `${transactionPath}&limit=${pageSize}&offset=${offset}`),
      ]);
      if (!Array.isArray(transactions)) throw new Error("Supabase returned an invalid transaction page.");
      const revision = offset === 0
        ? await getAgencyRevision(url, anonKey, token, membership.agency_id)
        : null;
      let backups = [];
      if (membership.role === "admin" && offset === 0) {
        backups = await supabaseFetch(
          url,
          anonKey,
          token,
          `/rest/v1/ledger_backup_snapshots?select=id,backup_date,created_at,transaction_count,party_count&agency_id=eq.${membership.agency_id}&order=backup_date.desc&limit=90`,
        );
      }
      return json(200, {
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
    const text = await request.text();
    if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
      return json(413, { error: "This save is too large. Split the import into smaller batches." });
    }
    let input;
    try {
      input = JSON.parse(text);
    } catch {
      return json(400, { error: "The save request is not valid JSON." });
    }
    if (input?.action === "restore_backup") {
      if (membership.role !== "admin") return json(403, { error: "Only an agency administrator can restore a database snapshot." });
      if (typeof input.backupId !== "string" || !/^[0-9a-f-]{36}$/i.test(input.backupId)) {
        return json(400, { error: "Select a valid recovery snapshot." });
      }
      const result = await supabaseFetch(
        url,
        anonKey,
        token,
        "/rest/v1/rpc/restore_ledger_backup",
        { method: "POST", body: JSON.stringify({ p_backup_id: input.backupId }) },
      );
      return json(200, { restored: true, result });
    }
    if (!input || !Array.isArray(input.records) || !Array.isArray(input.partyNames) ||
        !Array.isArray(input.deletedRecordIds) || !Array.isArray(input.deletedPartyNames)) {
      return json(400, { error: "The save request is missing a required ledger collection." });
    }
    if (input.records.some(row => !row || typeof row.id !== "string" || !row.id.trim())) {
      return json(400, { error: "Every transaction must have a stable record ID." });
    }

    stage = "ledger_save_rpc";
    const result = await supabaseFetch(
      url,
      anonKey,
      token,
      "/rest/v1/rpc/ledger_save",
      {
        method: "POST",
        headers: { prefer: "return=representation" },
        body: JSON.stringify({
          p_records: input.records,
          p_party_names: input.partyNames,
          p_deleted_record_ids: input.deletedRecordIds,
          p_deleted_party_names: input.deletedPartyNames,
          p_expected_versions: input.expectedVersions || {},
        }),
      },
    );
    return json(200, { saved: true, result });
  } catch (error) {
    const status = error instanceof SupabaseRequestError
      ? error.status === 401 ? 401 : error.status === 403 ? 403 : error.status >= 500 ? 502 : 400
      : 500;
    const code = error instanceof SupabaseRequestError ? error.code : null;
    console.error("Authenticated ledger API request failed:", JSON.stringify({
      stage,
      status,
      code,
    }));
    return json(status, {
      error: error.message || "The cloud operation failed.",
      code,
      stage,
    });
  }
}
