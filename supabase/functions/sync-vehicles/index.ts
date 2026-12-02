// Stündlicher Mobile.de-Abgleich. MOBILE.DE IST FÜHREND: das Portal zeigt nur an,
// was auf Mobile.de steht, und überträgt nichts zu Mobile.de.
// Liest alle aktiven Mobile.de-Konten aus platform_accounts über die Search-API
// (Seller-API wird hier nicht aufgerufen), legt neue Inserate als Fahrzeug an,
// übernimmt Preis/Kilometer/Daten und setzt Sichtbarkeit/Verkauft-Status über
// die Vereinigung aller Konten.
import { corsHeaders } from "../_shared/cors.ts";
import {
  applyVisibility, basicAuth, fetchSearchAds, reconcile, SellerAdsResult, serviceClient,
} from "../_shared/mobile-reconcile.ts";

const SEARCH_USER = Deno.env.get("MOBILE_DE_SEARCH_USERNAME") || "";
const SEARCH_PASS = Deno.env.get("MOBILE_DE_SEARCH_PASSWORD") || "";
const LOCK_NAME = "mobile-de-reconcile";

Deno.serve(async (req) => {
  const dryRun = new URL(req.url).searchParams.get("dry") === "1";
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  const supabase = serviceClient();
  const startedAt = new Date();
  const { error: ensureLockError } = await supabase.from("sync_locks").upsert({
    lock_name: LOCK_NAME,
    locked_at: new Date(0).toISOString(),
    locked_until: new Date(0).toISOString(),
  }, { onConflict: "lock_name", ignoreDuplicates: true });
  if (ensureLockError) return json(500, { error: `Reconcile-Lock konnte nicht angelegt werden: ${ensureLockError.message}` });
  const { data: lockRow, error: lockError } = await supabase
    .from("sync_locks")
    .update({ locked_at: startedAt.toISOString(), locked_until: new Date(startedAt.getTime() + 10 * 60_000).toISOString() })
    .eq("lock_name", LOCK_NAME)
    .lte("locked_until", startedAt.toISOString())
    .select("lock_name")
    .maybeSingle();
  if (lockError) return json(500, { error: `Reconcile-Lock fehlgeschlagen: ${lockError.message}` });
  if (!lockRow) return json(200, { ok: true, skipped: true, reason: "Reconcile läuft bereits" });

  const staleBefore = new Date(startedAt.getTime() - 15 * 60_000).toISOString();
  const { error: staleError } = await supabase.from("sync_logs").update({
    status: "aborted", completed_at: startedAt.toISOString(), error_message: "Lauf ohne Abschluss beendet",
  }).eq("status", "running").lt("started_at", staleBefore);
  if (staleError) console.error("Stale reconcile cleanup failed:", staleError.message);

  const { data: logRow, error: logInsertError } = await supabase
    .from("sync_logs")
    .insert({ sync_name: "mobile-de-reconcile", started_at: startedAt.toISOString(), status: "running" })
    .select("id")
    .maybeSingle();
  if (logInsertError) {
    console.error("Failed to create reconcile log:", logInsertError.message);
  }
  const logId = logRow?.id as string | undefined;

  let finalStatus = "failed";
  let finalExtra: Record<string, unknown> = {};
  let finalError: string | undefined;
  const finish = async () => {
    if (!logId) return;
    const completed = new Date();
    const { error } = await supabase.from("sync_logs").update({
      completed_at: completed.toISOString(),
      duration_ms: completed.getTime() - startedAt.getTime(),
      status: finalStatus,
      error_message: finalError ?? null,
      ...finalExtra,
    }).eq("id", logId);
    if (error) console.error(`Failed to finalize sync log ${logId}:`, error.message);
  };

  try {
    if (!SEARCH_USER || !SEARCH_PASS) {
      finalError = "Mobile.de Search-API Zugangsdaten fehlen";
      return json(500, { error: finalError });
    }
    const { data: accRows, error: accError } = await supabase
      .from("platform_accounts")
      .select("account_key, label, seller_id, sort_order, username_secret_name, password_secret_name")
      .eq("platform", "mobile_de")
      .eq("is_active", true)
      .order("sort_order");
    if (accError) throw accError;
    const accounts = ((accRows ?? []) as Array<Record<string, string>>).filter((a) => a.seller_id);
    if (!accounts.length) {
      finalStatus = "skipped";
      finalError = "Keine aktiven Mobile.de-Konten in platform_accounts";
      return json(200, { ok: true, skipped: true, error: finalError });
    }

    // 1) Alle Konten lesen, bevor irgendetwas markiert wird.
    const auth = basicAuth(SEARCH_USER, SEARCH_PASS);
    const fetched: Array<{ account: Record<string, string>; res: SellerAdsResult }> = [];
    for (const account of accounts) {
      let res = await fetchSearchAds(account.seller_id, auth);
      let via = "shared-search+customerId";
      const denied = res.error && /Search-API (401|403|405)\b/.test(res.error);
      if (denied && account.username_secret_name && account.password_secret_name) {
        const u = Deno.env.get(account.username_secret_name);
        const p = Deno.env.get(account.password_secret_name);
        if (u && p) {
          console.log(`Konto ${account.account_key}: gemeinsamer Zugang scheiterte (${res.error}), versuche Konto-Login ohne customerId`);
          const own = await fetchSearchAds(account.seller_id, basicAuth(u, p), { omitCustomerId: true });
          const sid = String(account.seller_id);
          own.ads = own.ads.filter((ad) => {
            const raw = (ad as { raw?: Record<string, unknown> }).raw;
            const ms = raw?.mobileSellerId;
            return ms == null || String(ms) === sid;
          });
          res = own;
          via = "account-search-without-customerId";
        } else {
          console.log(`Konto ${account.account_key}: Konto-Secrets ${account.username_secret_name}/${account.password_secret_name} fehlen`);
        }
      }
      console.log(`Konto ${account.account_key} (${account.seller_id}) via ${via}: ${res.ads.length} Inserate${res.error ? `, Fehler: ${res.error}` : ""}`);
      fetched.push({ account, res });
    }
    const totalAds = fetched.reduce((n, f) => n + f.res.ads.length, 0);
    const pages = fetched.reduce((n, f) => n + f.res.pages, 0);
    const badAccounts = fetched.filter((f) => f.res.error || f.res.ads.length === 0)
      .map((f) => `${f.account.account_key}: ${f.res.error ?? "0 Inserate"}`);

    if (totalAds === 0) {
      finalStatus = "skipped";
      finalError = `Keine Inserate gelesen; ${badAccounts.join("; ")}`;
      finalExtra = { pages_fetched: pages, vehicles_total: 0, stop_reason: "no-ads" };
      return json(200, { ok: true, skipped: true, error: finalError });
    }

    const { count: visibleCount, error: countError } = await supabase
      .from("vehicles").select("id", { count: "exact", head: true })
      .eq("is_test", false).is("archived_at", null).is("mobile_missing_since", null).eq("is_sold", false)
      .or("publish_status.is.null,publish_status.in.(published,out_of_sync)");
    if (countError) throw countError;
    const suspiciouslySmall = (visibleCount ?? 0) > 0 && totalAds < (visibleCount ?? 0) * 0.5;
    const markMissing = badAccounts.length === 0 && !suspiciouslySmall && !dryRun;

    // 2) Je Konto abgleichen (anlegen, Preis/Kilometer/Daten übernehmen).
    const liveVehicleIds = new Set<string>();
    const perAccount: Record<string, unknown> = {};
    let added = 0, updated = 0, issues = 0;
    for (const { account, res } of fetched) {
      if (res.ads.length === 0) continue;
      const isStandard = account.account_key === "standard";
      const result = await reconcile(supabase, res.ads, isStandard ? "search" : "accident", {
        accountKey: account.account_key,
        claimLegacyVehicles: isStandard,
        allowUnpublish: false,
        adoptPrices: !suspiciouslySmall && !dryRun,
        adoptMileage: !suspiciouslySmall && !dryRun,
        adoptDates: !dryRun,
        adoptImages: !suspiciouslySmall && !dryRun,
        createMissing: !dryRun,
        adSource: "search-api",
        accidentAccount: account.account_key === "unfall",
        claimedElsewhere: new Set(liveVehicleIds),
      });
      for (const id of result.liveVehicleIds) liveVehicleIds.add(id);
      added += result.vehiclesAdded;
      updated += result.vehiclesUpdated;
      issues += result.issues;
      const { liveVehicleIds: _ids, ...summary } = result;
      perAccount[account.account_key] = summary;
    }

    // 3) Sichtbarkeit über beide Konten gemeinsam.
    let markedSold = 0;
    if (!dryRun) {
      const vis = await applyVisibility(supabase, liveVehicleIds, { markMissing });
      markedSold = vis.markedSold;
    }
    if (!markMissing) {
      console.log(`Verkauft-/Ausblende-Markierungen übersprungen (${[
        ...badAccounts, suspiciouslySmall ? `nur ${totalAds} von ${visibleCount} erwarteten Inseraten` : null,
        dryRun ? "dry-run" : null,
      ].filter(Boolean).join("; ")})`);
    }

    const warnings = [
      ...badAccounts,
      suspiciouslySmall ? `Nur ${totalAds} von ${visibleCount ?? 0} erwarteten Inseraten; Verkauft-Markierungen übersprungen.` : null,
      badAccounts.length ? "Verkauft-Markierungen übersprungen." : null,
    ].filter(Boolean).join("; ") || undefined;
    finalStatus = warnings ? "success_with_warning" : "success";
    finalError = warnings;
    finalExtra = {
      pages_fetched: pages,
      vehicles_total: totalAds,
      vehicles_added: added,
      vehicles_updated: updated,
      vehicles_marked_sold: markedSold,
      quality_issues_found: issues,
      stop_reason: markMissing ? "complete" : "partial-result-protection",
    };
    return json(200, { ok: true, mode: "mobile-leading", warning: warnings, totalAds, live: liveVehicleIds.size, added, updated, markedSold, perAccount });
  } catch (err) {
    const msg = String((err as Error).message || err);
    console.error("sync-vehicles reconcile fatal:", msg);
    finalStatus = "failed";
    finalError = msg;
    return json(500, { error: msg });
  } finally {
    await finish();
    const { error: releaseError } = await supabase.from("sync_locks").upsert({
      lock_name: LOCK_NAME, locked_at: startedAt.toISOString(), locked_until: new Date(0).toISOString(),
    }, { onConflict: "lock_name" });
    if (releaseError) console.error("Failed to release reconcile lock:", releaseError.message);
  }
});
