function json(statusCode, body) {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export default async function handler() {
  const url = process.env.SUPABASE_URL || "https://wyclqvllzkquqdewweka.supabase.co";
  const anonKey = process.env.SUPABASE_ANON_KEY || "sb_publishable_9pnycMDb4mp940GTrXQrsg_bEiNxORH";
  if (!url || !anonKey) {
    console.error("Supabase configuration is missing from the Netlify environment.");
    return json(503, { error: "Cloud database is not configured. Contact the agency administrator." });
  }
  return json(200, { url, anonKey });
}
