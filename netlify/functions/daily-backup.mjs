export const config = { schedule: "0 0 * * *" };

export default async function handler() {
  const url = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) {
    throw new Error("Daily backup is not configured: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Netlify.");
  }

  const response = await fetch(`${url}/rest/v1/rpc/create_daily_ledger_backup`, {
    method: "POST",
    headers: {
      apikey: serviceRoleKey,
      authorization: `Bearer ${serviceRoleKey}`,
      "content-type": "application/json",
    },
    body: "{}",
  });
  if (!response.ok) {
    const message = await response.text();
    console.error("Scheduled Supabase backup failed:", message);
    throw new Error(`Scheduled Supabase backup failed (${response.status}).`);
  }
  console.info("Daily Supabase recovery snapshot completed.");
  return new Response("Backup complete", { status: 200 });
}
