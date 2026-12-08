// Edge Function "get-photo": liefert ein Foto oder eine Audio-Datei aus Google Drive aus - aber nur, wenn die Person den Chat sehen darf.
// Aufruf: GET ...?id=<Drive-ID> mit dem Zugriffs-Token der Person.
// Regeln wie bei den Chats: Hauptgruppe alle, Jungs/Mädchen nur die jeweilige Gruppe, eigene Gruppen nur deren Mitglieder,
// Einzelchat nur die zwei. Steht die Datei in mehreren Nachrichten (weitergeleitet), reicht eine davon.
// Grundregel: der Admin darf KEINE Chat-Inhalte lesen. Ausnahme bleibt nur eine offene Meldung (message_reports) -
// das war schon vor "Chats lesen" so und ist nötig, damit der Admin gemeldete Fotos prüfen kann.
import { createClient } from 'npm:@supabase/supabase-js@2'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS'
}
const fail = (error: string, status: number) =>
  new Response(JSON.stringify({ error }), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

const AUDIO_MIMES = ['audio/mpeg', 'audio/mp4', 'audio/wav']
const CUSTOM_GROUP = /^grp_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

let tokenCache: { token: string; exp: number } | null = null

async function driveToken(): Promise<string> {
  if (tokenCache && tokenCache.exp > Date.now() + 60_000) return tokenCache.token
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: Deno.env.get('GOOGLE_CLIENT_ID') ?? '',
      client_secret: Deno.env.get('GOOGLE_CLIENT_SECRET') ?? '',
      refresh_token: Deno.env.get('GOOGLE_REFRESH_TOKEN') ?? '',
      grant_type: 'refresh_token'
    })
  })
  const data = await res.json()
  if (!res.ok || !data.access_token) throw new Error('Google-Anmeldung fehlgeschlagen')
  tokenCache = { token: data.access_token, exp: Date.now() + (data.expires_in ?? 3600) * 1000 }
  return data.access_token
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'GET') return fail('Nur GET erlaubt', 405)

  try {
    const id = new URL(req.url).searchParams.get('id') ?? ''
    if (!/^[A-Za-z0-9_-]{10,100}$/.test(id)) return fail('Ungültige ID', 400)

    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)

    const jwt = (req.headers.get('Authorization') ?? '').replace('Bearer ', '')
    const { data: userData, error: userError } = await admin.auth.getUser(jwt)
    if (userError || !userData.user) return fail('Nicht angemeldet', 401)
    const userId = userData.user.id

    const { data: profile } = await admin
      .from('profiles')
      .select('role, gender, is_blocked')
      .eq('id', userId)
      .single()
    if (!profile || profile.is_blocked) return fail('Zugang gesperrt', 403)
    const isAdmin = profile.role === 'admin'

    // Zu welchen Nachrichten gehört die Datei? Eine Datei kann in mehreren Nachrichten stehen (Weiterleiten benutzt dieselbe
    // Datei weiter, ohne neu hochzuladen). Sie darf ausgeliefert werden, wenn die Person EINE dieser Nachrichten sehen darf.
    const filter = `photo_id.eq.${id},photo_thumb_id.eq.${id},audio_id.eq.${id}` // id ist oben auf sichere Zeichen geprüft
    let allowed = false
    let found = false
    let contentType = 'image/jpeg'

    if (isAdmin) {
      // Admin liest grundsätzlich keine Chat-Inhalte: nur ein Foto aus einer offenen Meldung darf er sehen,
      // damit er gemeldete Fotos prüfen kann. Sonst kein Zugriff, egal zu welcher Nachricht die Datei gehört.
      const { data: reportRows } = await admin
        .from('message_reports')
        .select('id')
        .eq('resolved', false)
        .or(`photo_id.eq.${id},photo_thumb_id.eq.${id}`)
        .limit(1)
      if (reportRows && reportRows.length > 0) { found = true; allowed = true }
    } else {
      const { data: groupRows } = await admin.from('messages').select('group_key, audio_id, audio_mime').or(filter).limit(50)
      for (const row of groupRows ?? []) {
        found = true
        if (row.audio_id === id && AUDIO_MIMES.includes(row.audio_mime)) contentType = row.audio_mime
        if (allowed) continue
        const key = row.group_key
        if (key === null || key === profile.gender) {
          allowed = true
        } else if (typeof key === 'string' && CUSTOM_GROUP.test(key)) {
          // Eigene Gruppe: nur wer Mitglied ist
          const { data: member } = await admin
            .from('chat_group_members')
            .select('user_id')
            .eq('group_id', key.slice(4))
            .eq('user_id', userId)
            .maybeSingle()
          if (member) allowed = true
        }
      }

      const { data: dmRows } = await admin
        .from('direct_messages')
        .select('sender_id, recipient_id, audio_id, audio_mime')
        .or(filter)
        .limit(50)
      for (const row of dmRows ?? []) {
        found = true
        if (row.audio_id === id && AUDIO_MIMES.includes(row.audio_mime)) contentType = row.audio_mime
        if (row.sender_id === userId || row.recipient_id === userId) allowed = true
      }
    }

    if (!found) return fail('Datei nicht gefunden', 404)
    if (!allowed) return fail('Kein Zugriff', 403)

    const token = await driveToken()
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` }
    })
    if (!res.ok || !res.body) return fail('Datei nicht in Drive gefunden', res.status === 404 ? 404 : 502)

    return new Response(res.body, {
      headers: {
        ...cors,
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=31536000, immutable'
      }
    })
  } catch (e) {
    console.error('get-photo:', e)
    return fail(e instanceof Error ? e.message : 'Unbekannter Fehler', 500)
  }
})