// supabase/functions/sync-ical/index.ts
//
// Synchronisation iCal sécurisée pour CleanSync.
//
// Principes métier :
// - Un logement ne peut être synchronisé que par son propriétaire.
// - Une réservation manuelle n'est jamais modifiée.
// - Une réservation iCal existante peut actualiser voyageur, checkin et checkout.
// - Les heures opérationnelles et les statuts SMS ne sont jamais modifiés.
// - Une réservation absente du flux n'est jamais supprimée.
// - STATUS:CANCELLED est signalé, sans suppression ni changement de statut SMS.
// - Aucun SMS n'est envoyé par cette fonction.
//
// Configuration facultative (Supabase Edge Function Secrets) :
// ALLOWED_ORIGINS=http://localhost:8001,https://spicyone37.github.io
//
// Les deux origines ci-dessus sont utilisées par défaut si ALLOWED_ORIGINS
// n'est pas défini. Ajouter les domaines de production lorsqu'ils existeront.

import { createClient } from 'jsr:@supabase/supabase-js@2';

const MAX_REQUEST_BYTES = 8 * 1024;
const MAX_ICAL_BYTES = 2 * 1024 * 1024;
const MAX_EVENTS_PER_FEED = 5_000;
const FETCH_TIMEOUT_MS = 15_000;

const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:8001',
  'https://spicyone37.github.io',
];

type Platform = 'Airbnb' | 'Booking';

type ICalEvent = {
  uid: string;
  summary: string;
  start: string;
  end: string;
  cancelled: boolean;
};

type ParseResult = {
  events: ICalEvent[];
  warnings: string[];
  skipped: number;
};

type SyncCounts = {
  imported: number;
  updated: number;
  unchanged: number;
  skipped: number;
  failed: number;
  cancelled: number;
};

type FeedResult = {
  platform: Platform;
  ok: boolean;
  warnings: string[];
};

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

function getAllowedOrigins(): Set<string> {
  const configured = Deno.env.get('ALLOWED_ORIGINS');

  const values = configured
    ? configured.split(',').map((value) => value.trim()).filter(Boolean)
    : DEFAULT_ALLOWED_ORIGINS;

  return new Set(values);
}

function corsHeaders(origin: string | null): Headers {
  const headers = new Headers({
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers':
      'authorization, x-client-info, apikey, content-type',
    'Vary': 'Origin',
  });

  // Les appels serveur-à-serveur sans Origin restent possibles.
  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin);
  }

  return headers;
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  headers: Headers,
): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
  responseHeaders.set('Cache-Control', 'no-store');

  return new Response(JSON.stringify(body), {
    status,
    headers: responseHeaders,
  });
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(value);
}

async function readRequestBody(req: Request): Promise<unknown> {
  const contentType = req.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('application/json')) {
    throw new HttpError(415, 'Le contenu doit être au format JSON.');
  }

  const declaredLength = Number(req.headers.get('content-length') || 0);
  if (declaredLength > MAX_REQUEST_BYTES) {
    throw new HttpError(413, 'Requête trop volumineuse.');
  }

  if (!req.body) {
    throw new HttpError(400, 'Corps de requête manquant.');
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;

      if (total > MAX_REQUEST_BYTES) {
        await reader.cancel();
        throw new HttpError(413, 'Requête trop volumineuse.');
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HttpError(400, 'JSON invalide.');
  }
}

function isAllowedFeedHost(hostname: string, platform: Platform): boolean {
  const host = hostname.toLowerCase();

  // Airbnb : seuls les domaines Airbnb et leurs sous-domaines sont admis.
  if (platform === 'Airbnb') {
    return (
      host === 'airbnb.com' ||
      host.endsWith('.airbnb.com')
    );
  }

  // Booking : seuls booking.com et ses sous-domaines sont admis.
  return host === 'booking.com' || host.endsWith('.booking.com');
}

function validateFeedUrl(rawUrl: string, platform: Platform): URL {
  let url: URL;

  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('URL iCal invalide.');
  }

  if (url.protocol !== 'https:') {
    throw new Error('Le flux iCal doit utiliser HTTPS.');
  }

  if (url.username || url.password) {
    throw new Error('Les identifiants intégrés dans une URL sont interdits.');
  }

  if (url.port && url.port !== '443') {
    throw new Error('Port réseau non autorisé pour le flux iCal.');
  }

  if (
    url.hostname.startsWith('[') ||
    /^[0-9.]+$/.test(url.hostname) ||
    url.hostname.includes(':')
  ) {
    throw new Error('Adresse IP interdite pour le flux iCal.');
  }

  if (!isAllowedFeedHost(url.hostname, platform)) {
    throw new Error(`Domaine non autorisé pour le flux ${platform}.`);
  }

  return url;
}

async function fetchIcalText(
  rawUrl: string,
  platform: Platform,
): Promise<string> {
  const url = validateFeedUrl(rawUrl, platform);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        'Accept': 'text/calendar, text/plain;q=0.9, */*;q=0.1',
      },
      signal: controller.signal,
      redirect: 'error',
    });

    if (!response.ok) {
      throw new Error(`Le fournisseur a répondu HTTP ${response.status}.`);
    }

    const declaredLength = Number(response.headers.get('content-length') || 0);
    if (declaredLength > MAX_ICAL_BYTES) {
      throw new Error('Flux iCal trop volumineux (limite de 2 Mo).');
    }

    if (!response.body) {
      throw new Error('Réponse iCal vide.');
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        total += value.byteLength;
        if (total > MAX_ICAL_BYTES) {
          await reader.cancel();
          throw new Error('Flux iCal trop volumineux (limite de 2 Mo).');
        }

        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const bytes = new Uint8Array(total);
    let offset = 0;

    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('Délai dépassé lors du téléchargement du flux iCal.');
    }

    // Les erreurs natives de fetch peuvent contenir l'URL complète,
    // notamment les URL signées des calendriers. Ne jamais les renvoyer.
    const safeMessages = new Set([
      'Le flux iCal doit utiliser HTTPS.',
      'Les identifiants intégrés dans une URL sont interdits.',
      'Port réseau non autorisé pour le flux iCal.',
      'Adresse IP interdite pour le flux iCal.',
      `Domaine non autorisé pour le flux ${platform}.`,
      'URL iCal invalide.',
      'Le fournisseur a répondu HTTP 400.',
      'Le fournisseur a répondu HTTP 401.',
      'Le fournisseur a répondu HTTP 403.',
      'Le fournisseur a répondu HTTP 404.',
      'Le fournisseur a répondu HTTP 429.',
      'Le fournisseur a répondu HTTP 500.',
      'Le fournisseur a répondu HTTP 502.',
      'Le fournisseur a répondu HTTP 503.',
      'Le fournisseur a répondu HTTP 504.',
      'Flux iCal trop volumineux (limite de 2 Mo).',
      'Réponse iCal vide.',
    ]);

    if (error instanceof Error && safeMessages.has(error.message)) {
      throw error;
    }

    throw new Error('Impossible de télécharger le flux iCal (réseau ou réponse du fournisseur).');
  } finally {
    clearTimeout(timeout);
  }
}

function unfoldIcalLines(text: string): string[] {
  const normalized = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  const physicalLines = normalized.split('\n');
  const logicalLines: string[] = [];

  for (const line of physicalLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && logicalLines.length) {
      logicalLines[logicalLines.length - 1] += line.slice(1);
    } else {
      logicalLines.push(line);
    }
  }

  return logicalLines;
}

function splitPropertyLine(line: string): { name: string; value: string } | null {
  let quoted = false;
  let colonIndex = -1;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];

    if (char === '"') quoted = !quoted;
    if (char === ':' && !quoted) {
      colonIndex = i;
      break;
    }
  }

  if (colonIndex <= 0) return null;

  const left = line.slice(0, colonIndex);
  const name = left.split(';', 1)[0].toUpperCase();

  return {
    name,
    value: line.slice(colonIndex + 1),
  };
}

function unescapeIcalText(value: string): string {
  return value
    .replace(/\\[nN]/g, ' ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseIcalDate(value: string): string | null {
  // CleanSync stocke des dates civiles, sans conversion de fuseau horaire.
  // Formats acceptés : YYYYMMDD, YYYYMMDDTHHMMSS, YYYYMMDDTHHMMSSZ.
  const match =
    /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(
      value.trim(),
    );

  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  // Si une heure est fournie, elle doit être valide.
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);

    if (
      hour > 23 ||
      minute > 59 ||
      second > 59
    ) {
      return null;
    }
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return `${match[1]}-${match[2]}-${match[3]}`;
}
function parseIcal(text: string): ParseResult {
  const lines = unfoldIcalLines(text);
  const events: ICalEvent[] = [];
  const warnings: string[] = [];
  let skipped = 0;

  const calendarStarts: number[] = [];
  const calendarEnds: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim().toUpperCase();
    if (line === 'BEGIN:VCALENDAR') calendarStarts.push(i);
    if (line === 'END:VCALENDAR') calendarEnds.push(i);
  }

  if (
    calendarStarts.length !== 1 ||
    calendarEnds.length !== 1 ||
    calendarStarts[0] >= calendarEnds[0]
  ) {
    throw new Error(
      'Flux iCal refusé : structure VCALENDAR absente, multiple ou incomplète.',
    );
  }

  const calendarStart = calendarStarts[0];
  const calendarEnd = calendarEnds[0];

  for (let i = 0; i < lines.length; i++) {
    if (
      (i < calendarStart || i > calendarEnd) &&
      lines[i].trim() !== ''
    ) {
      throw new Error(
        'Flux iCal refusé : contenu inattendu hors de VCALENDAR.',
      );
    }
  }

  const rawEvents: Map<string, string>[] = [];
  let insideEvent = false;
  let properties: Map<string, string> | null = null;

  for (let i = calendarStart + 1; i < calendarEnd; i++) {
    const upper = lines[i].trim().toUpperCase();

    if (upper === 'BEGIN:VEVENT') {
      if (insideEvent) {
        throw new Error('Flux iCal refusé : événement imbriqué.');
      }

      if (rawEvents.length >= MAX_EVENTS_PER_FEED) {
        throw new Error(
          `Flux iCal refusé : plus de ${MAX_EVENTS_PER_FEED} événements.`,
        );
      }

      insideEvent = true;
      properties = new Map();
      continue;
    }

    if (upper === 'END:VEVENT') {
      if (!insideEvent || !properties) {
        throw new Error('Flux iCal refusé : fin d’événement inattendue.');
      }

      rawEvents.push(properties);
      insideEvent = false;
      properties = null;
      continue;
    }

    if (!insideEvent || !properties) continue;

    const property = splitPropertyLine(lines[i]);
    if (!property) continue;

    properties.set(property.name, property.value);
  }

  if (insideEvent) {
    throw new Error(
      'Flux iCal refusé : événement incomplet en fin de calendrier.',
    );
  }

  const eventsByUid = new Map<string, Map<string, string>[]>();

  for (const eventProperties of rawEvents) {
    const uid = eventProperties.get('UID')?.trim() || '';

    if (!uid) {
      skipped++;
      warnings.push('Événement ignoré : UID absent.');
      continue;
    }

    const group = eventsByUid.get(uid) || [];
    group.push(eventProperties);
    eventsByUid.set(uid, group);
  }

  for (const [uid, group] of eventsByUid) {
    const hasRecurrence = group.some(
      (eventProperties) =>
        eventProperties.has('RRULE') ||
        eventProperties.has('RECURRENCE-ID'),
    );

    if (hasRecurrence) {
      skipped += group.length;
      warnings.push(
        `Série ${uid.slice(0, 80)} ignorée : récurrence non prise en charge.`,
      );
      continue;
    }

    if (group.length > 1) {
      throw new Error(
        `Flux iCal refusé : UID dupliqué (${uid.slice(0, 80)}).`,
      );
    }

    const eventProperties = group[0];
    const summary = unescapeIcalText(
      eventProperties.get('SUMMARY') || '',
    );
    const startRaw = eventProperties.get('DTSTART') || '';
    const endRaw = eventProperties.get('DTEND') || '';
    const status = (
      eventProperties.get('STATUS') || ''
    ).trim().toUpperCase();

    const start = parseIcalDate(startRaw);
    const end = parseIcalDate(endRaw);

    if (!start || !end) {
      skipped++;
      warnings.push(
        `Événement ${uid.slice(0, 80)} ignoré : date de début ou de fin invalide.`,
      );
    } else if (end <= start) {
      skipped++;
      warnings.push(
        `Événement ${uid.slice(0, 80)} ignoré : la date de départ doit être postérieure à l’arrivée.`,
      );
    } else {
      events.push({
        uid,
        summary,
        start,
        end,
        cancelled: status === 'CANCELLED',
      });
    }
  }

  return { events, warnings, skipped };
}
function isUniqueViolation(error: { code?: string } | null): boolean {
  return error?.code === '23505';
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return 'Erreur inconnue.';
}

class SkipEventError extends Error {}

async function syncOneEvent(
  supabase: ReturnType<typeof createClient<any>>,
  userId: string,
  logementId: string,
  platform: Platform,
  event: ICalEvent,
  societeId: string | null,
  counts: SyncCounts,
): Promise<void> {
  if (event.cancelled) {
    // Une annulation explicite est comptabilisée, mais ne supprime pas
    // la réservation et ne touche jamais aux statuts SMS.
    counts.cancelled++;
    return;
  }

  // Ne jamais reprendre l'UID d'une réservation manuelle.
  const { data: manualMatch, error: manualError } = await supabase
    .from('reservations')
    .select('id')
    .eq('user_id', userId)
    .eq('uid_ical', event.uid)
    .or('source.is.null,source.neq.ical')
    .maybeSingle();

  if (manualError) {
    throw new Error('Impossible de vérifier un éventuel conflit avec une réservation manuelle.');
  }

  if (manualMatch) {
    throw new SkipEventError(
      `Conflit avec une réservation non iCal (UID ${event.uid.slice(0, 80)}) : aucune modification effectuée.`,
    );
  }

  const findExisting = async () => {
    return await supabase
      .from('reservations')
      .select('id, voyageur, checkin, checkout')
      .eq('user_id', userId)
      .eq('source', 'ical')
      .eq('logement_id', logementId)
      .eq('platform', platform)
      .eq('uid_ical', event.uid)
      .maybeSingle();
  };

  let { data: existing, error: findError } = await findExisting();

  if (findError) {
    throw new Error('Impossible de rechercher la réservation iCal existante.');
  }

  const voyageur = event.summary || `Réservation ${platform}`;

  if (existing) {
    const changed =
      existing.voyageur !== voyageur ||
      existing.checkin !== event.start ||
      existing.checkout !== event.end;

    if (!changed) {
      counts.unchanged++;
      return;
    }

    // Mise à jour strictement limitée aux champs provenant du flux.
    // Ne jamais toucher aux heures, statuts SMS, propriétaire ou identité.
    const { data: updatedRows, error: updateError } = await supabase
      .from('reservations')
      .update({
        voyageur,
        checkin: event.start,
        checkout: event.end,
      })
      .eq('id', existing.id)
      .eq('user_id', userId)
      .eq('source', 'ical')
      .eq('logement_id', logementId)
      .eq('platform', platform)
      .eq('uid_ical', event.uid)
      .select('id');

    if (updateError) {
      throw new Error('Échec de la mise à jour de la réservation iCal.');
    }

    if (!updatedRows || updatedRows.length === 0) {
      throw new Error('La réservation iCal n’a pas pu être actualisée (contrôle de propriété).');
    }

    counts.updated++;
    return;
  }

  const insertPayload = {
    user_id: userId,
    logement_id: logementId,
    societe_id: societeId,
    platform,
    voyageur,
    checkin: event.start,
    checkout: event.end,
    checkin_h: '16:00',
    checkout_h: '11:00',
    uid_ical: event.uid,
    source: 'ical',
    // status_checkin et status_checkout sont volontairement omis :
    // les valeurs par défaut de la base s'appliquent.
  };

  const { error: insertError } = await supabase
    .from('reservations')
    .insert(insertPayload);

  if (!insertError) {
    counts.imported++;
    return;
  }

  if (!isUniqueViolation(insertError)) {
    throw new Error('Échec de la création de la réservation iCal.');
  }

  // Une autre synchronisation a pu insérer le même événement entre le SELECT
  // et l'INSERT. On relit alors la ligne et on actualise uniquement si elle
  // appartient bien à cet utilisateur et à cette identité iCal.
  const retry = await findExisting();

  if (retry.error || !retry.data) {
    throw new Error('Conflit de synchronisation : réservation existante introuvable.');
  }

  const retryChanged =
    retry.data.voyageur !== voyageur ||
    retry.data.checkin !== event.start ||
    retry.data.checkout !== event.end;

  if (!retryChanged) {
    counts.unchanged++;
    return;
  }

  const { data: retryUpdated, error: retryUpdateError } = await supabase
    .from('reservations')
    .update({
      voyageur,
      checkin: event.start,
      checkout: event.end,
    })
    .eq('id', retry.data.id)
    .eq('user_id', userId)
    .eq('source', 'ical')
    .eq('logement_id', logementId)
    .eq('platform', platform)
    .eq('uid_ical', event.uid)
    .select('id');

  if (retryUpdateError || !retryUpdated || retryUpdated.length === 0) {
    throw new Error('Conflit concurrent : mise à jour iCal non effectuée.');
  }

  counts.updated++;
}

Deno.serve(async (req: Request): Promise<Response> => {
  const origin = req.headers.get('origin');
  const allowedOrigins = getAllowedOrigins();

  if (origin && !allowedOrigins.has(origin)) {
    return jsonResponse(
      { error: 'Origine non autorisée.' },
      403,
      corsHeaders(null),
    );
  }

  const headers = corsHeaders(origin);

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  if (req.method !== 'POST') {
    headers.set('Allow', 'POST, OPTIONS');
    return jsonResponse({ error: 'Méthode non autorisée.' }, 405, headers);
  }

  try {
    const authorization = req.headers.get('authorization') || '';
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authorization);

    if (!bearerMatch) {
      throw new HttpError(401, 'Authentification requise.');
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');

    if (!supabaseUrl || !supabaseAnonKey) {
      console.error('Configuration Supabase manquante dans les variables d’environnement.');
      throw new HttpError(500, 'Configuration serveur incomplète.');
    }

    const supabase = createClient<any>(supabaseUrl, supabaseAnonKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
      global: {
        headers: {
          Authorization: `Bearer ${bearerMatch[1]}`,
        },
      },
    });

    const { data: authData, error: authError } = await supabase.auth.getUser();

    if (authError || !authData.user) {
      throw new HttpError(401, 'Session invalide ou expirée.');
    }

    const userId = authData.user.id;
    const body = await readRequestBody(req);

    if (
      typeof body !== 'object' ||
      body === null ||
      !('logement_id' in body) ||
      !isUuid((body as { logement_id: unknown }).logement_id)
    ) {
      throw new HttpError(400, 'Identifiant de logement invalide ou manquant.');
    }

    const logementId = (body as { logement_id: string }).logement_id;

    const { data: logement, error: logementError } = await supabase
      .from('logements')
      .select('id, user_id, societe_id, ical_airbnb, ical_booking')
      .eq('id', logementId)
      .eq('user_id', userId)
      .maybeSingle();

    if (logementError) {
      console.error('Erreur lors de la lecture du logement.');
      throw new HttpError(500, 'Impossible de vérifier le logement.');
    }

    if (!logement) {
      throw new HttpError(404, 'Logement introuvable ou non autorisé.');
    }

    let societeId: string | null = logement.societe_id || null;

    // Défense en profondeur : ne pas rattacher une réservation à une société
    // appartenant à un autre utilisateur. Aucun accès privilégié/service_role.
    if (societeId) {
      const { data: societe, error: societeError } = await supabase
        .from('societes')
        .select('id')
        .eq('id', societeId)
        .eq('user_id', userId)
        .maybeSingle();

      if (societeError) {
        throw new HttpError(500, 'Impossible de vérifier la société du logement.');
      }

      if (!societe) {
        throw new HttpError(409, 'La société associée au logement n’appartient pas à cet utilisateur.');
      }
    }

    const counts: SyncCounts = {
      imported: 0,
      updated: 0,
      unchanged: 0,
      skipped: 0,
      failed: 0,
      cancelled: 0,
    };

    const errors: string[] = [];
    const feedResults: FeedResult[] = [];

    const feeds: Array<[string | null, Platform]> = [
      [logement.ical_airbnb, 'Airbnb'],
      [logement.ical_booking, 'Booking'],
    ];

    const configuredFeeds = feeds.filter(([url]) => Boolean(url)).length;

    if (configuredFeeds === 0) {
      return jsonResponse(
        {
          status: 'skipped',
          message: 'Aucun flux iCal configuré pour ce logement.',
          ...counts,
          errors,
        },
        200,
        headers,
      );
    }

    for (const [rawUrl, platform] of feeds) {
      if (!rawUrl) continue;

      const feedWarnings: string[] = [];

      try {
        const text = await fetchIcalText(rawUrl, platform);
        const parsed = parseIcal(text);
        counts.skipped += parsed.skipped;

        feedWarnings.push(...parsed.warnings);

        if (parsed.warnings.length) {
          errors.push(...parsed.warnings.map((warning) => `${platform} : ${warning}`));
        }

        const seenUids = new Set<string>();

        for (const event of parsed.events) {
          if (seenUids.has(event.uid)) {
            const warning = `${platform} : UID répété dans le flux (${event.uid.slice(0, 80)}), occurrence supplémentaire ignorée.`;
            feedWarnings.push(warning);
            errors.push(warning);
            counts.skipped++;
            continue;
          }

          seenUids.add(event.uid);

          try {
            await syncOneEvent(
              supabase,
              userId,
              logement.id,
              platform,
              event,
              societeId,
              counts,
            );
          } catch (error) {
            const message = `${platform} : ${errorMessage(error)}`;
            feedWarnings.push(message);
            errors.push(message);
            if (error instanceof SkipEventError) {
              counts.skipped++;
            } else {
              counts.failed++;
            }
          }
        }

        feedResults.push({
          platform,
          ok: feedWarnings.length === 0,
          warnings: feedWarnings,
        });
      } catch (error) {
        const message = `${platform} : ${errorMessage(error)}`;
        errors.push(message);
        counts.failed++;

        feedResults.push({
          platform,
          ok: false,
          warnings: [message],
        });
      }
    }

    const successfulFeeds = feedResults.filter((feed) => feed.ok).length;
    const allFeedsSuccessful =
      feedResults.length === configuredFeeds &&
      successfulFeeds === configuredFeeds;

    let status: 'success' | 'partial' | 'failed';

    if (allFeedsSuccessful) {
      status = 'success';

      const { data: lastSyncRows, error: lastSyncError } = await supabase
        .from('logements')
        .update({ last_sync: new Date().toISOString() })
        .eq('id', logement.id)
        .eq('user_id', userId)
        .select('id');

      if (lastSyncError || !lastSyncRows || lastSyncRows.length === 0) {
        status = 'partial';
        errors.push('Synchronisation effectuée, mais la date de dernière synchronisation n’a pas pu être enregistrée.');
      }
    } else if (
      successfulFeeds > 0 ||
      counts.imported + counts.updated + counts.unchanged + counts.cancelled + counts.skipped > 0
    ) {
      status = 'partial';
    } else {
      status = 'failed';
    }

    return jsonResponse(
      {
        status,
        imported: counts.imported,
        updated: counts.updated,
        unchanged: counts.unchanged,
        skipped: counts.skipped,
        failed: counts.failed,
        cancelled: counts.cancelled,
        errors,
        feeds: feedResults.map((feed) => ({
          platform: feed.platform,
          status: feed.ok ? 'success' : 'error',
          warnings: feed.warnings,
        })),
      },
      200,
      headers,
    );
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof HttpError
      ? error.message
      : 'Erreur interne pendant la synchronisation iCal.';

    if (!(error instanceof HttpError)) {
      console.error('Erreur interne sync-ical:', errorMessage(error));
    }

    return jsonResponse({ error: message }, status, headers);
  }
});
