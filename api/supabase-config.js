module.exports = function handler(request, response) {
  const url = process.env.SUPABASE_URL || "https://wyclqvllzkquqdewweka.supabase.co";
  const anonKey = process.env.SUPABASE_ANON_KEY || "sb_publishable_9pnycMDb4mp940GTrXQrsg_bEiNxORH";

  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");

  if (!url || !anonKey) {
    response.status(503).json({ error: "Cloud database is not configured. Contact the agency administrator." });
    return;
  }

  response.status(200).json({ url, anonKey });
};
