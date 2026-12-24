// Supabase Edge Function `geocode`. See lib.ts. Deploy: supabase functions deploy geocode
// Optional: GEOCODE_ALLOWED_ORIGINS="https://a.example,https://b.example" (localhost:5173 always allowed)
import { createHandler } from "./lib.ts";

const need = (k: string) => {
  const v = Deno.env.get(k);
  if (!v) throw new Error(`geocode: missing ${k}`);
  return v;
};

Deno.serve(
  createHandler(
    {
      supabaseUrl: need("SUPABASE_URL"),
      supabaseAnonKey: need("SUPABASE_ANON_KEY"),
      serviceRoleKey: need("SUPABASE_SERVICE_ROLE_KEY"),
      allowedOrigins: Deno.env.get("GEOCODE_ALLOWED_ORIGINS") ?? Deno.env.get("PLACES_ALLOWED_ORIGINS") ?? "",
    },
    { fetch, now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
  ),
);
