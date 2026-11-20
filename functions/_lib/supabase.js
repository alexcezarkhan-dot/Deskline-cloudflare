// Supabase's dashboard shows the REST endpoint (`…/rest/v1/`) as "the URL",
// but every caller here appends `/rest/v1/...` itself. Accept either form so
// a pasted REST URL can't produce `/rest/v1/rest/v1/...` (PostgREST PGRST125).
export function supabaseBase () {
  return (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
}
