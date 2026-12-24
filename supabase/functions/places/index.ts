// Supabase Edge Function `places` (AGE-47). See lib.ts for the routes and the terms rationale.
// Deploy: supabase functions deploy places   (the gateway verifies the JWT)
// Secret: supabase secrets set GOOGLE_MAPS_API_KEY=...   (never in apps/web)
// Optional: PLACES_ALLOWED_ORIGINS="https://a.example,https://b.example" (localhost:5173 always allowed)
import { createHandler } from "./lib.ts";

const need = (k: string) => {
  const v = Deno.env.get(k);
  if (!v) throw new Error(`places: missing ${k}`);
  return v;
};

Deno.serve(
  createHandler({
    googleKey: Deno.env.get("GOOGLE_MAPS_API_KEY") ?? "",
    supabaseUrl: need("SUPABASE_URL"),
    supabaseAnonKey: need("SUPABASE_ANON_KEY"),
    allowedOrigins: Deno.env.get("PLACES_ALLOWED_ORIGINS") ?? "",
  }),
);
