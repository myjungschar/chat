// 1. Supabase Client initialisieren
const SUPABASE_URL = 'https://qawjgxikppiumpptchow.supabase.co' // Aus Settings -> API
const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFhd2pneGlrcHBpdW1wcHRjaG93Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTAwMDc0NDYsImV4cCI6MjEwNTU4MzQ0Nn0.CIhHOS2Zznk9pYbWWTrcqO2A-QWbSSGAJC7TY0UQgTs'     // Aus Settings -> API

const supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: {
    persistSession: true,   // Anmeldung bleibt auf jedem Gerät gespeichert
    autoRefreshToken: true  // der Zugangsschlüssel wird im Hintergrund selbst erneuert
  },
  realtime: {
    // Kürzerer Herzschlag: eine tote Verbindung (z. B. nach Standby oder Netzwechsel) fällt schneller auf
    heartbeatIntervalMs: 15000,
    // Bei Verbindungsverlust schnell und immer wieder neu versuchen (0,5 s, 1 s, 2 s, dann alle 3 s)
    reconnectAfterMs: (tries) => [500, 1000, 2000][tries - 1] || 3000
  }
})

// --- Zustand der App ---
let currentUser = null      // Auth-User (id, email)
let currentProfile = null   // Zeile aus "profiles" (display_name, role, is_blocked)
let profileCache = {}       // id -> display_name, für Realtime-Nachrichten und die Chatliste
let chatChannel = null      // Realtime-Channel für die aktuell geöffnete Ansicht
let recoveryMode = false    // true, solange ein "Passwort vergessen"-Link verarbeitet wird
// true, wenn die Seite gerade über einen Einladungs-Link geöffnet wurde (neuer Nutzer, erster Login).
// Muss VOR dem ersten await abgefragt werden, weil Supabase "type=invite" danach aus der Adresszeile entfernt.
let inviteMode = window.location.hash.includes('type=invite')
let groupPreviews = {}      // 'main'/'junge'/'maedchen' -> letzte Nachricht, für die Chatliste
let dmPreviews = {}         // andere Nutzer-ID -> letzte Nachricht, für die Chatliste
let readMarks = {}          // chat_key -> Zeitpunkt der letzten eigenen Lesemarkierung
let unreadCounts = {}        // chat_key -> Anzahl ungelesener Nachrichten, für die Chatliste
// Häkchen/Nachrichten-Info (braucht die Tabelle delivery_marks in Supabase). Erst auf true stellen,
// wenn das SQL dafür ausgeführt wurde - bis dahin ist alles davon ausgeschaltet.
const READ_RECEIPTS_ENABLED = true

let peerMarks = {}          // user_id -> { readAt, deliveredAt } der anderen Teilnehmer im offenen Chat, für die Häkchen
let readLogs = {}           // Admin: user_id -> [{ lastReadAt, seenAt }] (aufsteigend nach seenAt): wann die Person den Chat bis wohin gesehen hat
let peerChannel = null      // Realtime: Lese-/Zustellmarkierungen der anderen im offenen Chat
let inboxChannel = null     // Realtime: neue Nachrichten, solange man eingeloggt ist (für "zugestellt")
let deliveredReported = {}  // chat_key -> ms der neuesten Nachricht, für die "zugestellt" schon gemeldet wurde
let deliveredPending = {}   // chat_key -> { ms, iso }, wartet auf das gebündelte Absenden
let deliveredTimer = null
let pollsMap = {}           // poll_id -> Umfrage samt Stimmen, für den gerade offenen Chat
let pollsChannel = null     // Realtime: neue Umfragen und Stimmen im offenen Chat
let messagesById = {}       // id -> ganze Nachricht, für die Antwort-Zitate
let lastMessageDateKey = null // Tag der zuletzt gezeichneten Nachricht, für die Datums-Trenner
let selectMode = false          // true, solange mehrere Nachrichten zum Löschen ausgewählt werden
let selectedMessageIds = new Set() // IDs (als Text) der gerade ausgewählten Nachrichten
let reactionMap = {}        // message_id -> { up, down, mine }, für den gerade offenen Chat
let profileEmailCache = {}  // user_id -> E-Mail-Adresse (nur Admin), damit sie nicht bei jedem Öffnen neu geladen wird
let profileRequestId = 0    // zählt bei jedem Öffnen/Schließen eines Profils hoch, damit späte Antworten nichts mehr überschreiben
let typingChannel = null    // Realtime (Broadcast): wer im offenen Chat gerade tippt
let typingSubscribed = false
let typingUsers = {}        // user_id -> Timer, der "tippt" nach kurzer Zeit wieder ausblendet
let lastTypingSent = 0      // ms, wann ich zuletzt "ich tippe" gesendet habe

// Welcher Chat ist gerade offen: die Gruppe oder ein Einzelchat mit einer bestimmten Person
let currentRoom = { type: 'group' }

function isAdmin() {
  return currentProfile && currentProfile.role === 'admin'
}

// Gast-Konto: Person, die noch nicht in der Jungschar ist. Sie sieht keine Gruppen und nur die Kontakte, die der Admin freigibt.
function isGuest() {
  return !!currentProfile && !!currentProfile.is_guest && currentProfile.role !== 'admin'
}

// Feste Farbpalette für Avatare (ohne Lila). Der Admin kann jeder Person eine Farbe zuweisen (profiles.color);
// ohne gespeicherte Farbe wird sie aus der ID berechnet, damit jeder Nutzer immer dieselbe Farbe bekommt.
// Die guten Farben von ganz am Anfang, ohne Lila: Blau, Grün, Gelb, Rot, Dunkelblau, Grau und Rosa. Rosa bekommen nur Mädchen.
// Die Reihenfolge ist dieselbe wie früher bei der berechneten Farbe (das Lila ist durch Dunkelblau ersetzt), damit viele
// Personen ihre gewohnte Farbe behalten. Der Admin stellt die Farbe pro Person selbst ein.
const AVATAR_COLORS = ['#5b8def', '#3fb98c', '#ebc12e', '#e2665f', '#4d6fa3', '#7c8aa5', '#d16fa8']
const PINK_COLOR = '#d16fa8'
// Andere, zwischendurch ausprobierte Fassungen (schon in der Datenbank gespeichert) werden als die passende Farbe oben angezeigt
const LEGACY_COLORS = {
  '#6f9be0': '#5b8def', '#52b08d': '#3fb98c', '#e2a33d': '#ebc12e', '#e0c04e': '#ebc12e',
  '#e06a64': '#e2665f', '#dc7570': '#e2665f', '#9d6fe0': '#4d6fa3', '#5a77a3': '#4d6fa3',
  '#5f6b82': '#7c8aa5', '#d377ab': '#d16fa8', '#cc82ad': '#d16fa8'
}

// Rosa darf nur ein Mädchen haben (wer kein Mädchen ist, auch Gruppen, bekommt es nie)
function colorAllowedFor(color, gender) {
  return String(color || '').toLowerCase() !== PINK_COLOR || gender === 'maedchen'
}

// Berechnete Farbe (Rückfall, falls eine Person noch keine gespeicherte Farbe aus der Palette hat) und Farbe eigener Gruppen:
// aus der ID berechnet, also immer dieselbe, aber ohne Muster. Wäre es Rosa für jemanden, der kein Mädchen ist, gilt die
// nächste Farbe in der Liste.
const AVATAR_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/

function computedAvatarColor(id, gender) {
  const text = String(id || '')
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = text.charCodeAt(i) + ((hash << 5) - hash)
  let index = Math.abs(hash) % AVATAR_COLORS.length
  if (!colorAllowedFor(AVATAR_COLORS[index], gender)) index = (index + 1) % AVATAR_COLORS.length
  return AVATAR_COLORS[index]
}

// Die Farbe landet teils direkt in style="..." - deshalb nur ein echter Hex-Wert, nie beliebiger Text aus der Datenbank
function avatarColor(id) {
  return avatarColorOf(id, profileCache[id])
}

// Dieselbe Farbe, aber aus bekannten Profildaten (info: color und gender) statt aus dem Zwischenspeicher
function avatarColorOf(id, info) {
  const gender = info ? info.gender : null
  const stored = info && typeof info.color === 'string' ? (LEGACY_COLORS[info.color.toLowerCase()] || info.color) : null
  // Nur Farben aus der aktuellen Palette zählen (Rosa nur bei Mädchen); sonst gilt die berechnete Farbe
  if (stored && AVATAR_COLOR_PATTERN.test(stored) &&
      AVATAR_COLORS.some(c => c.toLowerCase() === stored.toLowerCase()) &&
      colorAllowedFor(stored, gender)) return stored
  return computedAvatarColor(id, gender)
}

// Initialen für das Profilbild: Anfangsbuchstabe von Vor- UND Nachname ("Levi Betke" -> "LB").
// Bei nur einem Namen bleibt es bei einem Buchstaben. Trenner: Leerzeichen, Punkt, Unterstrich, Bindestrich.
function initialsOf(name) {
  const parts = (name || '?').trim().split(/[\s._-]+/).filter(Boolean)
  if (parts.length === 0) return '?'
  const first = Array.from(parts[0])[0]
  if (parts.length === 1) return first.toUpperCase()
  const last = Array.from(parts[parts.length - 1])[0]
  return (first + last).toUpperCase()
}

// Eigenes Pop-up statt der Browser-Meldung, z. B. zum Bestätigen einer Löschung
let confirmModalCallback = null

function showConfirmModal(text, onConfirm) {
  confirmModalCallback = onConfirm
  document.getElementById('confirm-modal-text').textContent = text
  document.getElementById('confirm-modal').style.display = 'flex'
}

function confirmModalYes() {
  document.getElementById('confirm-modal').style.display = 'none'
  const callback = confirmModalCallback
  confirmModalCallback = null
  if (callback) callback()
}

function confirmModalNo() {
  document.getElementById('confirm-modal').style.display = 'none'
  confirmModalCallback = null
}

// Dunkler/heller Modus. Ohne eigene Auswahl folgt die App dem Modus des Geräts/Browsers (und wechselt mit).
// Wer in der App bewusst etwas anderes wählt als das Gerät, behält diese Wahl (gespeichert im Browser, nur auf diesem Gerät).
const systemThemeQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null

function systemPrefersLight() {
  return !!(systemThemeQuery && systemThemeQuery.matches)
}

function applyThemeClass(isLight) {
  document.body.classList.toggle('light-theme', isLight)
  syncThemeSwitches(!isLight)
  const themeMeta = document.querySelector('meta[name="theme-color"]')
  if (themeMeta) themeMeta.setAttribute('content', isLight ? '#ffffff' : '#0e1621') // Farbe der Browser-Leiste
}

function applyStoredTheme() {
  const stored = localStorage.getItem('theme')
  const isLight = stored === 'light' || stored === 'dark' ? stored === 'light' : systemPrefersLight()
  applyThemeClass(isLight)
}

// Stellt das Gerät um und es gibt keine eigene Auswahl, zieht die App sofort mit
if (systemThemeQuery && systemThemeQuery.addEventListener) {
  systemThemeQuery.addEventListener('change', () => {
    const stored = localStorage.getItem('theme')
    if (stored !== 'light' && stored !== 'dark') applyStoredTheme()
  })
}

function toggleDarkMode() {
  const toggle = document.getElementById('dark-mode-toggle')
  setTheme(toggle.checked)
}

// Der Schalter oben rechts auf dem Login-Bildschirm - derselbe wie in den Einstellungen, nur
// ohne dass man sich dafür erst einloggen und dorthin navigieren muss
function setTheme(wantsDark) {
  // Entspricht die Wahl dem Gerätemodus, wird nichts gespeichert: dann bleibt die App mit dem Gerät synchron
  if (!wantsDark === systemPrefersLight()) localStorage.removeItem('theme')
  else localStorage.setItem('theme', wantsDark ? 'dark' : 'light')
  applyThemeClass(!wantsDark)
}

// Hält beide Schalter (Login-Bildschirm + Einstellungen) auf demselben Stand
function syncThemeSwitches(wantsDark) {
  const settingsToggle = document.getElementById('dark-mode-toggle')
  const loginToggle = document.getElementById('theme-switch-input')
  if (settingsToggle) settingsToggle.checked = wantsDark
  if (loginToggle) loginToggle.checked = wantsDark
}

// "Wer wir sind" zeigt/versteckt die eigene Karte "Über uns" direkt unter der Login-Karte
function toggleAboutInline() {
  const aboutCard = document.getElementById('about-card')
  if (aboutCard) aboutCard.classList.toggle('open')
}

applyStoredTheme()

let pendingEmailLink = null

function showLinkConfirm() {
  const isInvite = pendingEmailLink.type === 'invite' || pendingEmailLink.type === 'invite-token'
  const text = document.getElementById('link-confirm-text')
  const btn = document.getElementById('link-confirm-btn')
  // Einladung: kein Zwischen-Schild, nur kurz "Einen Moment …" - danach geht es direkt zum Passwort-Bildschirm
  document.getElementById('link-confirm-title').textContent = isInvite ? 'Einen Moment …' : 'Neues Passwort'
  text.textContent = 'Tippe auf den Knopf und lege dein neues Passwort fest.'
  text.style.display = isInvite ? 'none' : ''
  btn.style.display = isInvite ? 'none' : ''
  showScreen('link-confirm-bereich')
  if (isInvite) confirmEmailLink()
}

async function confirmEmailLink() {
  if (!pendingEmailLink) { showLogin(); return }
  const btn = document.getElementById('link-confirm-btn')
  btn.disabled = true
  let { tokenHash, type } = pendingEmailLink
  const isInviteLink = type === 'invite' || type === 'invite-token'
  // Muss VOR dem Bestätigen gesetzt sein: die Weiche in init() reagiert auf das Anmelde-Ereignis
  if (isInviteLink) inviteMode = true
  else recoveryMode = true

  // Einladungs-Link ohne Ablaufzeit: der Code wird auf dem Server eingelöst und gibt einen frischen Anmelde-Code zurück
  if (type === 'invite-token') {
    const { data: redeemed, error: redeemError } = await supabaseClient.functions.invoke('redeem-invite', { body: { token: pendingEmailLink.token } })
    if (redeemError || !redeemed || !redeemed.token_hash) {
      const detail = redeemError ? await readFunctionError(redeemError) : ''
      inviteMode = false
      btn.disabled = false
      pendingEmailLink = null
      if (/schon benutzt/i.test(detail)) {
        showLogin()
        showToast('Diese Einladung wurde schon benutzt. Melde dich einfach mit deinem Namen und Passwort an.')
      } else {
        showInviteRequestScreen(true)
      }
      return
    }
    tokenHash = redeemed.token_hash
    type = 'magiclink'
  }

  const { data, error } = await supabaseClient.auth.verifyOtp({ token_hash: tokenHash, type })
  btn.disabled = false
  if (error) {
    inviteMode = false
    recoveryMode = false
    pendingEmailLink = null
    showInviteRequestScreen(true)
    return
  }
  pendingEmailLink = null

  // Normalerweise zeigt die Weiche in init() (Anmelde-Ereignis) jetzt "Passwort setzen". Falls das Ereignis ausbleibt,
  // wird die Seite nach kurzer Zeit selbst gezeigt.
  const verifiedUserId = data && data.user ? data.user.id : null
  setTimeout(() => {
    if (document.getElementById('reset-bereich').style.display !== 'none') return
    if (isInviteLink && verifiedUserId) showInviteSetup(verifiedUserId)
    else if (type === 'recovery') { showPasswordReset(); setTimeout(fillResetUsername, 0) }
  }, 700)
}

// 2. Start: gespeicherte Session prüfen (Auto-Login nach Neuladen),
//    oder erkennen, dass gerade ein "Passwort vergessen"-Link geöffnet wurde
async function init() {
  supabaseClient.auth.onAuthStateChange((event, session) => {
    // Im Callback keine Supabase-Aufrufe mit await (kann die Auth-Library blockieren)
    if (event === 'PASSWORD_RECOVERY') {
      recoveryMode = true
      showPasswordReset()
      setTimeout(fillResetUsername, 0)
    } else if (event === 'SIGNED_IN' && inviteMode) {
      const inviteUserId = session.user.id
      setTimeout(() => showInviteSetup(inviteUserId), 0)
    } else if (event === 'SIGNED_OUT' && !recoveryMode && !inviteMode) {
      setTimeout(showLogin, 0)
    }
  })

  // Neuer Link-Aufbau aus der E-Mail: ...?token_hash=...&type=invite (oder recovery). Der Link wird erst verbraucht,
  // wenn man auf den Knopf tippt - ein Mail-Scanner, der die Adresse nur abruft, kann ihn dadurch nicht mehr aufbrauchen.
  const linkParams = new URLSearchParams(window.location.search)
  const linkTokenHash = linkParams.get('token_hash')
  const linkType = linkParams.get('type')
  const inviteCode = linkParams.get('invite') // Einladungs-Link ohne Ablaufzeit: ...?invite=<Code>
  if (inviteCode && inviteCode.length < 400) {
    pendingEmailLink = { token: inviteCode, type: 'invite-token' }
    history.replaceState(null, '', window.location.pathname)
    showLinkConfirm()
    return
  }
  if (linkTokenHash && (linkType === 'invite' || linkType === 'recovery')) {
    pendingEmailLink = { tokenHash: linkTokenHash, type: linkType }
    history.replaceState(null, '', window.location.pathname) // Adresse bereinigen: beim Neuladen nicht nochmal verwenden
    showLinkConfirm()
    return
  }

  // Abgelaufener oder schon benutzter Link: Supabase hängt den Fehler an die Adresse (#error=...&error_code=otp_expired)
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''))
  const linkError = hashParams.get('error_code') || hashParams.get('error')

  const { data: { session } } = await supabaseClient.auth.getSession()
  if (recoveryMode || inviteMode) return // die Weiche oben zeigt bereits den passenden Bildschirm

  if (linkError) history.replaceState(null, '', window.location.pathname + window.location.search)

  // Einladungs-Link ein zweites Mal angeklickt (verbraucht), die Einladung wurde hier aber nur abgebrochen: weitermachen
  if (linkError && !session && localStorage.getItem(PENDING_INVITE_KEY)) {
    if (!(await resumePendingInvite())) showLogin() // bei Misserfolg zeigt resumePendingInvite() den Hinweis selbst
    return
  }

  if (session) {
    await enterApp(session.user)
  } else if (linkError) {
    showInviteRequestScreen(true) // statt des normalen Logins: gleich anbieten, eine neue Einladung anzufordern
  } else {
    showLogin()
  }

  if (linkError) {
    showToast('Der Link ist abgelaufen oder wurde schon benutzt. Bitte lass dir einen neuen Link schicken.')
  }
}

// ===== Bildschirme: Handy = ein Bildschirm nach dem anderen, PC = zwei Spalten =====
// Am PC (ab 900px Breite) bleibt links immer die Chatliste bzw. Einstellungen sichtbar
// und rechts steht der geöffnete Chat. Login-Bildschirme bleiben immer einspaltig.
const desktopQuery = window.matchMedia('(min-width: 900px)')
const AUTH_SCREENS = ['login-bereich', 'forgot-bereich', 'link-confirm-bereich', 'reset-bereich']
const LEFT_SCREENS = ['list-bereich', 'admin-bereich', 'admin-nav-bereich', 'settings-bereich', 'users-bereich']
// Rechts: Chat oder die Unterseiten der Einstellungen (am Handy sind das eigene volle Seiten)
const RIGHT_SCREENS = ['conversation-bereich', 'email-change-bereich', 'password-change-bereich', 'devices-bereich', 'user-detail-bereich', 'new-user-bereich', 'admin-pane-bereich']

function isSplitView() {
  return document.body.classList.contains('split-view')
}

function isConversationVisible() {
  return document.getElementById('conversation-bereich').style.display !== 'none'
}

function isRightVisible() {
  return RIGHT_SCREENS.some(id => document.getElementById(id).style.display !== 'none')
}

function isListVisible() {
  // Der Admin hat keine Chatliste: seine Startseite ("Home") ist die Verwaltung
  return document.getElementById('list-bereich').style.display !== 'none' || document.getElementById('admin-bereich').style.display !== 'none'
}

function showScreen(id) {
  const split = desktopQuery.matches && !AUTH_SCREENS.includes(id)
  document.body.classList.toggle('split-view', split)
  // Login/Passwort-Bildschirme bleiben immer eine kleine Karte in der Mitte, auch am Handy,
  // und nur dort zeigt sich die kleine Leiste oben rechts (Hell/Dunkel, "Wer sind wir")
  document.body.classList.toggle('auth-screen', AUTH_SCREENS.includes(id))
  // "Wer wir sind" gehört nur zum Login selbst - verlässt man den Bildschirm, ist die Karte wirklich weg,
  // nicht nur unsichtbar im Hintergrund
  if (id !== 'login-bereich') {
    const aboutCard = document.getElementById('about-card')
    if (aboutCard) aboutCard.classList.remove('open')
  }

  // Die Verwaltung des Admins nutzt am PC die ganze Breite (kein Chat rechts)
  document.body.classList.toggle('admin-home', id === 'admin-bereich')
  const placeholderPill = document.querySelector('#chat-placeholder .placeholder-pill')
  if (placeholderPill) placeholderPill.textContent = isAdmin() ? 'Links etwas auswählen, um Details zu sehen' : 'Chat auswählen, um zu schreiben'

  if (split && id !== 'admin-bereich') {
    // Nur die eigene Seite austauschen, die andere bleibt stehen
    AUTH_SCREENS.forEach(s => { document.getElementById(s).style.display = 'none' })
    const side = LEFT_SCREENS.includes(id) ? LEFT_SCREENS : RIGHT_SCREENS
    side.forEach(s => { document.getElementById(s).style.display = 'none' })
  } else {
    hideAllScreens()
  }

  // Immer flex-Spalte (auch am Handy) - das lässt Liste bzw. Nachrichtenverlauf über die volle Höhe scrollen
  document.getElementById(id).style.display = 'flex'
  document.body.classList.toggle('chat-open', isRightVisible())
  syncBackHistory(id)
}

// ===== Zurück-Taste des Handys =====
// Am Handy ist die Chatliste die Startseite. Alles andere (ein Chat, Einstellungen, Unterseiten der Einstellungen) liegt
// "darüber": Sobald man die Liste verlässt, legt die App einen zusätzlichen Eintrag in den Browser-Verlauf. Drückt man die
// Zurück-Taste (oder wischt zurück), verschwindet dieser Eintrag und die App geht denselben Weg wie der Pfeil oben links.
// Auf der Chatliste selbst bleibt die Taste unberührt (dann verlässt man die App wie sonst auch). Am PC gibt es das nicht.
let backSentinel = false // liegt gerade der zusätzliche Verlaufs-Eintrag?
let ignorePops = 0 // so viele popstate-Ereignisse stammen von der App selbst und sind keine Zurück-Taste

function syncBackHistory(id) {
  if (desktopQuery.matches) return
  const adminHome = id === 'admin-bereich' // die Verwaltung ist die Startseite des Admins
  const leavesList = id !== 'list-bereich' && !adminHome && !AUTH_SCREENS.includes(id)
  if (leavesList && !backSentinel) {
    history.pushState({ jungscharBack: true }, '')
    backSentinel = true
  } else if (!leavesList && backSentinel) {
    // Zurück auf der Liste (per Pfeil oben links) oder ausgeloggt: den Eintrag wieder entfernen
    backSentinel = false
    ignorePops++
    history.back()
  }
}

function rearmBackHistory() {
  if (desktopQuery.matches || !currentUser || isListVisible() || backSentinel) return
  history.pushState({ jungscharBack: true }, '')
  backSentinel = true
}

// Schließt das oberste offene Pop-up und meldet true, wenn es eins gab. Pop-ups, die man nicht einfach wegtippen darf
// (z. B. die Pflichtfrage nach dem Geburtsdatum), bleiben offen, schlucken aber die Zurück-Taste.
function closeTopOverlay() {
  // 1) Von der App erzeugte Fenster (Rückmeldung, Admin-Listen, Dateiname, Weiterleiten ...): das zuletzt geöffnete zuerst
  const dynamic = Array.from(document.body.querySelectorAll(':scope > .confirm-overlay'))
  const top = dynamic[dynamic.length - 1]
  if (top) {
    const cancel = top.querySelector('.confirm-cancel')
    if (cancel) cancel.click()
    else top.click() // Tipp neben das Fenster schließt es
    return true
  }

  // 2) Feste Pop-ups aus der index.html: das letzte sichtbare
  const open = Array.from(document.querySelectorAll('.modal-overlay')).filter(el => el.style.display !== 'none' && getComputedStyle(el).display !== 'none')
  const modal = open[open.length - 1]
  if (!modal) return false
  switch (modal.id) {
    case 'birthdate-modal': break // Pflicht: bleibt offen
    case 'confirm-modal': confirmModalNo(); break
    case 'install-modal': dismissInstallPopup(); break
    case 'voice-modal': {
      const cancel = modal.querySelector('#voice-actions .modal-cancel')
      if (cancel) cancel.click()
      break
    }
    default: modal.click() // Tipp neben das Fenster schließt es (bei Geburtstag nur, wenn das Kreuz schon da ist)
  }
  return true
}

window.addEventListener('popstate', () => {
  if (ignorePops > 0) { ignorePops--; return }
  backSentinel = false // den Eintrag hat der Browser gerade selbst entfernt
  if (desktopQuery.matches || !currentUser) return

  // Zuerst zumachen, was gerade "oben drauf" liegt
  if (closeTopOverlay()) { rearmBackHistory(); return }
  if (pdfViewerEl) { closePdfViewer(); rearmBackHistory(); return }
  if (typeof photoViewerEl !== 'undefined' && photoViewerEl) { closePhotoViewer(); rearmBackHistory(); return }
  if (typeof selectMode !== 'undefined' && selectMode) { exitSelectMode(); rearmBackHistory(); return }

  if (isListVisible()) return
  const openId = [...RIGHT_SCREENS, ...LEFT_SCREENS].find(sid => sid !== 'list-bereich' && document.getElementById(sid).style.display !== 'none')
  const backBtn = openId ? document.querySelector('#' + openId + ' .back-btn') : null
  if (backBtn) backBtn.click()
  else showList()
  rearmBackHistory() // geht es nur eine Ebene zurück (z. B. von einer Unterseite zu den Einstellungen), liegt der Eintrag wieder bereit
})

// Fenster wird über/unter die 900px-Grenze gezogen: Ansicht passend neu aufbauen
function onLayoutChange() {
  if (!currentUser) return // Login-Ansichten sind immer einspaltig

  const rightOpen = RIGHT_SCREENS.find(id => document.getElementById(id).style.display !== 'none')
  const leftOpen = LEFT_SCREENS.find(id => document.getElementById(id).style.display !== 'none')

  if (desktopQuery.matches) {
    // Handy -> PC: Liste links dazuholen, falls vorher nur der Chat zu sehen war
    showScreen(leftOpen || 'list-bereich')
    if (!leftOpen) renderChatList()
    if (rightOpen) showScreen(rightOpen)
  } else {
    // PC -> Handy: nur eins von beidem behalten, und zwar den offenen Chat
    showScreen(rightOpen || leftOpen || 'list-bereich')
  }
  markActiveListItem()
}

// Ältere Browser (z. B. Safari vor 14) kennen nur addListener
if (desktopQuery.addEventListener) desktopQuery.addEventListener('change', onLayoutChange)
else if (desktopQuery.addListener) desktopQuery.addListener(onLayoutChange)

function hideAllScreens() {
  document.getElementById('login-bereich').style.display = 'none'
  document.getElementById('forgot-bereich').style.display = 'none'
  document.getElementById('link-confirm-bereich').style.display = 'none'
  document.getElementById('reset-bereich').style.display = 'none'
  document.getElementById('list-bereich').style.display = 'none'
  document.getElementById('admin-bereich').style.display = 'none'
  document.getElementById('admin-nav-bereich').style.display = 'none'
  document.getElementById('admin-pane-bereich').style.display = 'none'
  document.getElementById('settings-bereich').style.display = 'none'
  document.getElementById('email-change-bereich').style.display = 'none'
  document.getElementById('password-change-bereich').style.display = 'none'
  document.getElementById('devices-bereich').style.display = 'none'
  document.getElementById('users-bereich').style.display = 'none'
  document.getElementById('user-detail-bereich').style.display = 'none'
  document.getElementById('new-user-bereich').style.display = 'none'
  document.getElementById('conversation-bereich').style.display = 'none'
  document.body.classList.remove('chat-open')
}

// Login-Ansicht anzeigen und alles Nutzerbezogene aufräumen
function showLogin() {
  saveDraftNow() // noch angemeldet: den angefangenen Text als Entwurf sichern
  draftRoomKey = null
  stopListening()
  stopListListening()
  stopInboxChannel()
  stopPresence()
  clearTimeout(deliveredTimer)
  deliveredTimer = null
  deliveredReported = {}
  deliveredPending = {}
  currentUser = null
  currentProfile = null
  profileCache = {}
  currentRoom = { type: 'group' }
  latestSeenAt = null
  unreadCounts = {}
  peerMarks = {}
  pollsMap = {}
  profileEmailCache = {}
  resetGroupState()
  closeProfileModals()

  const aboutCard = document.getElementById('about-card')
  if (aboutCard) aboutCard.classList.remove('open')
  document.getElementById('username').value = ''
  document.getElementById('password').value = ''
  document.getElementById('invite-request-email').value = ''
  document.getElementById('invite-request-message').value = ''
  setInvitePane(false)
  refreshPasswordToggles()
  updatePendingInviteNotice()
  showScreen('login-bereich')
}

// Trägt den Benutzernamen der gerade angemeldeten Person in das (nur lesbare) Feld ein.
// So kann der Browser beim Speichern des neuen Passworts den richtigen Benutzernamen dazu merken.
async function fillResetUsername(userId) {
  const field = document.getElementById('reset-username')
  field.value = ''
  let id = userId
  if (!id) {
    const { data: { user } } = await supabaseClient.auth.getUser()
    id = user && user.id
  }
  if (!id) return
  const { data: profile } = await supabaseClient.from('profiles').select('display_name, username').eq('id', id).single()
  const loginName = profile && (profile.username || profile.display_name)
  if (loginName) field.value = loginName
}

function showPasswordReset() {
  document.getElementById('reset-heading').textContent = 'Neues Passwort setzen'
  const subtext = document.getElementById('reset-subtext')
  subtext.textContent = 'Bitte vergib ein neues Passwort, bevor es weitergeht.'
  subtext.style.display = ''
  document.getElementById('reset-username-hint').style.display = 'none'
  showScreen('reset-bereich')
}

// Einladungs-Link geöffnet: derselbe Bildschirm wie "Passwort vergessen", nur mit Namen der Person
// und eigenem Hinweistext - und man kommt erst weiter, wenn ein neues Passwort gesetzt wurde.
async function showInviteSetup(userId) {
  const { data: profile } = await supabaseClient
    .from('profiles')
    .select('display_name, username')
    .eq('id', userId)
    .single()

  const name = profile?.display_name
  // Benutzername = alles vor dem @ der E-Mail (so steht er im Profil); begrüßt wird mit dem Vornamen
  const firstName = name ? name.split(/[.\s]+/)[0] : ''
  const greeting = firstName ? firstName.charAt(0).toUpperCase() + firstName.slice(1) : ''
  document.getElementById('reset-username').value = profile?.username || name || ''
  document.getElementById('reset-heading').textContent = greeting ? `Willkommen, ${greeting}!` : 'Willkommen!'
  document.getElementById('reset-subtext').style.display = 'none'
  document.getElementById('reset-username-hint').style.display = ''
  showScreen('reset-bereich')
}

// ===== Einladung abbrechen und später fortsetzen =====
// Der Link aus der Einladungs-Mail ist bei Supabase ein Einmal-Link: schon beim ersten Klick ist er verbraucht.
// Damit man trotzdem abbrechen und es auf demselben Gerät nochmal versuchen kann, merkt sich die App die
// angefangene Einladung. Weitermachen geht dann per "Einladung fortsetzen" auf dem Login-Bildschirm
// oder durch erneutes Klicken auf den Link in der Mail.
const PENDING_INVITE_KEY = 'pendingInviteSession'

// Die Sitzung nur in diesem Browser vergessen, ohne sie bei Supabase zu beenden (signOut() würde sie ungültig machen)
function forgetSessionLocally() {
  Object.keys(localStorage)
    .filter(key => /^sb-.+-auth-token(-code-verifier)?$/.test(key))
    .forEach(key => localStorage.removeItem(key))
}

function updatePendingInviteNotice() {
  const box = document.getElementById('pending-invite')
  if (box) box.style.display = localStorage.getItem(PENDING_INVITE_KEY) ? '' : 'none'
}

// "Abbrechen" auf dem Passwort-setzen-Bildschirm: zurück zum normalen Login, als wäre nichts passiert
async function cancelPasswordSetup() {
  const wasRecovery = recoveryMode
  recoveryMode = false
  inviteMode = false
  history.replaceState(null, '', window.location.pathname + window.location.search)

  if (wasRecovery) {
    // "Passwort vergessen": nichts zu merken, die Sitzung einfach beenden
    await supabaseClient.auth.signOut({ scope: 'local' }) // nur dieses Gerät
    showLogin()
    showToast('Abgebrochen.', 'success')
    return
  }

  // Einladung: Sitzung merken, damit sie sich später fortsetzen lässt
  const { data: { session } } = await supabaseClient.auth.getSession()
  if (session) {
    localStorage.setItem(PENDING_INVITE_KEY, JSON.stringify({
      access_token: session.access_token,
      refresh_token: session.refresh_token
    }))
    forgetSessionLocally()
  }
  showLogin()
  showToast('Abgebrochen. Mit „Einladung fortsetzen“ kannst du später weitermachen.', 'success')
}

// Angefangene Einladung wieder aufnehmen: führt direkt zurück zum Passwort-setzen-Bildschirm
async function resumePendingInvite() {
  const raw = localStorage.getItem(PENDING_INVITE_KEY)
  if (!raw) return false

  inviteMode = true // damit der Auth-Callback den richtigen Bildschirm zeigt
  try {
    const saved = JSON.parse(raw)
    const { data, error } = await supabaseClient.auth.setSession({
      access_token: saved.access_token,
      refresh_token: saved.refresh_token
    })
    if (error || !data.session) throw error || new Error('keine Sitzung')

    localStorage.removeItem(PENDING_INVITE_KEY)
    await showInviteSetup(data.session.user.id)
    return true
  } catch (e) {
    inviteMode = false
    localStorage.removeItem(PENDING_INVITE_KEY)
    updatePendingInviteNotice()
    showToast('Die Einladung ist nicht mehr gültig. Bitte lass dir eine neue Einladung schicken.')
    return false
  }
}

// Chatliste anzeigen (Startbildschirm nach dem Login): lädt Profil + Nutzerliste
async function enterApp(user) {
  // Eingeladene Person, die noch kein eigenes Passwort gesetzt hat: nicht in den Chat - auch nicht nach
  // einem Neuladen der Seite (dann ist der Link aus der Adresszeile schon weg, die Sitzung aber noch da).
  if (user.user_metadata && user.user_metadata.needs_password === true) {
    await showInviteSetup(user.id)
    return
  }

  // Beim Neuladen sofort die Chatliste mit grauen Platzhaltern zeigen, statt erst eine leere Seite, bis Profil und Chats da sind.
  // Schlägt etwas fehl, zeigt showLogin() wieder den Login.
  // Der Admin hat keine Chatliste: wer beim letzten Mal Admin war, sieht gleich die Verwaltung statt der grauen Chat-Platzhalter
  let lastRole = null
  try { lastRole = localStorage.getItem('jcLastRole') } catch (e) { /* egal */ }
  hideAllScreens()
  if (lastRole === 'admin') {
    showScreen('admin-bereich')
  } else {
    showScreen('list-bereich')
    showChatListSkeleton(document.getElementById('chat-list'))
  }

  // Das Profil laden - bei schlechtem Netz bis zu 3 Versuche. Ein Netzwerkfehler darf NIEMALS zum Abmelden
  // führen (früher wurde dabei die Sitzung auf allen Geräten beendet).
  let profile = null
  let error = null
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 1200))
    ;({ data: profile, error } = await supabaseClient
      .from('profiles')
      // '*' statt Spaltenliste: so läuft die App auch, solange die Spalte "birthdate" noch nicht angelegt ist
      .select('*')
      .eq('id', user.id)
      .single())
    if (profile || (error && error.code === 'PGRST116')) break // gefunden, oder es gibt das Profil wirklich nicht
  }

  if (!profile && error && error.code !== 'PGRST116') {
    // Kein Netz oder Serverproblem: angemeldet bleiben, nur diesmal nicht hineinkommen
    showLogin()
    showToast('Keine Verbindung zum Server. Du bist weiter angemeldet - lade die Seite in einem Moment neu.')
    return
  }

  if (!profile) {
    showToast('Dein Profil konnte nicht geladen werden.')
    await supabaseClient.auth.signOut({ scope: 'local' }) // nur dieses Gerät
    showLogin()
    return
  }

  if (profile.is_blocked) {
    showToast('Dein Zugang wurde gesperrt. Bitte wende dich an die Leitung.')
    await supabaseClient.auth.signOut({ scope: 'local' })
    showLogin()
    return
  }

  currentUser = user
  currentProfile = profile
  try { localStorage.setItem('jcLastRole', profile.role === 'admin' ? 'admin' : 'user') } catch (e) { /* egal */ }
  document.body.classList.toggle('is-admin', isAdmin())
  document.body.classList.toggle('is-guest', isGuest())
  startFeedbackListening()

  document.getElementById('user-display-name').innerText =
    profile.display_name || (user.email ? user.email.split('@')[0] : 'Nutzer')

  stopListening()

  await loadProfileCache()
  await loadVipIds()
  if (isAdmin()) {
    // Der Admin hat keine Chatliste und liest nichts mit: er landet direkt in der Verwaltung
    const onHome = ['admin-bereich', 'list-bereich'].some(sid => document.getElementById(sid).style.display !== 'none')
    if (onHome) openAdminHome()
    else updateAdminStats()
  } else {
    // Zuletzt war hier der Admin angemeldet, jetzt ist es ein normales Mitglied: zur Chatliste wechseln
    if (document.getElementById('admin-bereich').style.display !== 'none') showScreen('list-bereich')
    await renderChatList()
    listenForListUpdates()
    startInboxChannel()
  }

  if (isAdmin()) {
    // Der Admin bekommt nie Benachrichtigungen: Push-Abo dieses Geräts kündigen, Zahl auf dem App-Symbol entfernen
    teardownPushSubscription()
    updateAppBadge(0)
  } else {
    initPushForDevice()
  }
  startPresence()
  warmUpEmojiPicker()
  ensureBirthdate() // noch kein Geburtsdatum gespeichert? Dann kommt das Pflicht-Fenster
  consumePendingPushOpen() // die App wurde über den Klick auf eine Benachrichtigung gestartet
  showBirthdayAnnouncement() // heute jemand Geburtstag? Einmal am Tag ein Pop-up
  scheduleInstallPopup() // "Zur Startseite hinzufügen" erst, wenn man angemeldet ist
}

// Letzte Nachricht je Chat laden, für die Vorschau in der Liste
async function loadChatPreviews() {
  // Alles erst lokal aufbauen und am Ende in einem Rutsch übernehmen: Laufen zwei Ladevorgänge
  // gleichzeitig (z. B. zwei Nachrichten kurz hintereinander), würden sich die Zähler sonst doppelt addieren.
  const me = currentUser.id
  const newGroupPreviews = {}
  const newDmPreviews = {}
  const newUnread = {}
  const newMarks = {}
  const newestFromOthers = {} // chat_key -> created_at der neuesten Nachricht von jemand anderem

  const { data: markRows } = await supabaseClient
    .from('read_marks')
    .select('chat_key, last_read_at')
    .eq('user_id', me)

  ;(markRows || []).forEach(m => { newMarks[m.chat_key] = new Date(m.last_read_at) })

  function countIfUnread(key, row) {
    if (isAdmin()) return // Der Admin sieht alle Chats neutral: nirgends ein Ungelesen-Zähler
    if (row.sender_id === me) return
    const lastRead = newMarks[key]
    if (!lastRead || new Date(row.created_at) > lastRead) {
      newUnread[key] = (newUnread[key] || 0) + 1
    }
  }

  // Neu: Die Datenbankfunktion chat_previews liefert je Chat die letzte Nachricht, die Zahl der ungelesenen und die neueste
  // Nachricht von anderen - genau, auch für ruhige Chats. Vorher: nur die letzten 300/400 Nachrichten aller Chats zusammen,
  // da fehlten Vorschau und Zähler, sobald ein anderer Chat viel Betrieb hatte. Gibt es die Funktion noch nicht (SQL nicht
  // ausgeführt) oder schlägt sie fehl, läuft wie bisher die alte Abfrage.
  let usedPreviewRpc = false
  const { data: previewRows, error: previewError } = await supabaseClient.rpc('chat_previews')
  if (!previewError && Array.isArray(previewRows)) {
    usedPreviewRpc = true
    previewRows.forEach(r => {
      const row = {
        text: r.msg_text,
        photo_id: r.has_photo ? true : null,
        audio_id: r.has_audio ? true : null,
        created_at: r.msg_created_at,
        sender_id: r.msg_sender_id
      }
      const key = r.kind === 'dm' ? 'dm:' + r.chat_key : r.chat_key
      if (r.kind === 'dm') {
        row.recipient_id = r.msg_recipient_id
        newDmPreviews[r.chat_key] = row
      } else {
        newGroupPreviews[r.chat_key] = row
      }
      // Der Admin sieht alle Chats neutral: nirgends ein Ungelesen-Zähler
      if (!isAdmin() && Number(r.unread_count) > 0) newUnread[key] = Number(r.unread_count)
      if (r.newest_from_others) newestFromOthers[key] = r.newest_from_others
    })
    await markFilePreviews(newDmPreviews, newGroupPreviews)
  }

  if (!usedPreviewRpc) {
    const { data: groupRows } = await supabaseClient
      .from('messages')
      .select('text, photo_id, audio_id, audio_mime, audio_name, created_at, group_key, sender_id')
      .order('created_at', { ascending: false })
      .limit(300)

    if (groupRows) {
      groupRows.forEach(row => {
        const key = row.group_key || 'main'
        if (!newGroupPreviews[key]) newGroupPreviews[key] = row
        countIfUnread(key, row)
        if (row.sender_id !== me && !newestFromOthers[key]) newestFromOthers[key] = row.created_at
      })
    }

    const { data: dmRows } = await supabaseClient
      .from('direct_messages')
      .select('text, photo_id, audio_id, audio_mime, audio_name, created_at, sender_id, recipient_id')
      .order('created_at', { ascending: false })
      .limit(400)

    if (dmRows) {
      dmRows.forEach(row => {
        const other = row.sender_id === me ? row.recipient_id : row.sender_id
        if (!newDmPreviews[other]) newDmPreviews[other] = row
        // Der Admin sieht alle Einzelchats nur zum Mitlesen - das sind nicht seine eigenen, also kein Zähler
        if (!isAdmin()) countIfUnread('dm:' + other, row)
        if (row.sender_id !== me && row.recipient_id === me && !newestFromOthers['dm:' + other]) {
          newestFromOthers['dm:' + other] = row.created_at
        }
      })
    }
  }

  // Alles, was hier angekommen ist, gilt als zugestellt (die Absender sehen dann die grauen Doppel-Häkchen)
  Object.entries(newestFromOthers).forEach(([key, createdAt]) => queueDelivered(key, createdAt))

  await applyReactionPreviews(newGroupPreviews, newDmPreviews)

  groupPreviews = newGroupPreviews
  dmPreviews = newDmPreviews
  unreadCounts = newUnread
  readMarks = newMarks
  updateAppBadge(Object.entries(unreadCounts).reduce((sum, [key, n]) => sum + (isChatMuted(key) ? 0 : n), 0))
}

// Reaktionen in der Chatliste: Ist die neueste Reaktion eines Chats jünger als seine letzte Nachricht, steht in der Vorschau
// "Max hat mit 👍 reagiert: „Text“" und der Chat rutscht nach oben (wie bei WhatsApp). Reaktionen zählen nicht als ungelesen und
// lösen keine Push-Meldung aus. Braucht die Spalte created_at in message_reactions und dm_reactions; fehlt sie (SQL noch nicht
// ausgeführt), bleibt alles wie vorher. Der Admin sieht fremde Chats nur zum Mitlesen, für ihn gibt es das nicht.
async function applyReactionPreviews(groupMap, dmMap) {
  if (!currentUser || isAdmin()) return
  const me = currentUser.id
  const configs = [
    { reactions: 'message_reactions', messages: 'messages', dm: false, columns: 'id, text, photo_id, audio_id, audio_mime, group_key, sender_id' },
    { reactions: 'dm_reactions', messages: 'direct_messages', dm: true, columns: 'id, text, photo_id, audio_id, audio_mime, sender_id, recipient_id' }
  ]
  for (const cfg of configs) {
    try {
      const { data: reactions, error } = await supabaseClient
        .from(cfg.reactions)
        .select('message_id, user_id, emoji, created_at')
        .order('created_at', { ascending: false })
        .limit(40)
      if (error || !reactions || reactions.length === 0) continue

      const ids = [...new Set(reactions.map(r => r.message_id))]
      const { data: msgs } = await supabaseClient.from(cfg.messages).select(cfg.columns).in('id', ids)
      const byId = {}
      ;(msgs || []).forEach(m => { byId[m.id] = m })

      const done = new Set() // je Chat zählt nur die neueste Reaktion (die Liste ist nach Zeit absteigend sortiert)
      reactions.forEach(r => {
        const msg = byId[r.message_id]
        if (!msg) return // Nachricht ist inzwischen weg
        const mapKey = cfg.dm ? (msg.sender_id === me ? msg.recipient_id : msg.sender_id) : (msg.group_key || 'main')
        const doneKey = (cfg.dm ? 'dm:' : '') + mapKey
        if (done.has(doneKey)) return
        done.add(doneKey)

        const map = cfg.dm ? dmMap : groupMap
        const current = map[mapKey]
        if (current && new Date(r.created_at).getTime() <= new Date(current.created_at).getTime()) return

        map[mapKey] = {
          text: msg.text,
          photo_id: msg.photo_id || null,
          audio_id: msg.audio_id || null,
          audio_mime: msg.audio_mime || null,
          created_at: r.created_at,
          sender_id: current ? current.sender_id : msg.sender_id,
          recipient_id: current ? current.recipient_id : msg.recipient_id,
          reaction: { emoji: r.emoji, user_id: r.user_id }
        }
      })
    } catch (e) {
      console.warn('Reaktions-Vorschau:', e)
    }
  }
}

// ===== Zustellung: "diese Nachricht ist auf dem Gerät des Empfängers angekommen" =====
// Wird gemeldet, sobald die App eine Nachricht bekommt (live) oder beim Laden der Chatliste nachholt.
// Der Admin ist nur Zuschauer und meldet nichts.
function queueDelivered(key, createdAt) {
  if (!READ_RECEIPTS_ENABLED || !currentUser || isAdmin() || !createdAt) return
  const ms = new Date(createdAt).getTime()
  if (ms <= (deliveredReported[key] || 0)) return
  if (deliveredPending[key] && deliveredPending[key].ms >= ms) return

  deliveredPending[key] = { ms: ms, iso: createdAt }
  // Kurz sammeln, damit mehrere Nachrichten hintereinander nur einen Schreibvorgang auslösen
  if (!deliveredTimer) deliveredTimer = setTimeout(flushDelivered, 400)
}

async function flushDelivered() {
  deliveredTimer = null
  const batch = deliveredPending
  deliveredPending = {}
  if (!currentUser) return

  const rows = Object.entries(batch).map(([key, v]) => ({
    user_id: currentUser.id,
    chat_key: key,
    delivered_at: v.iso
  }))
  if (rows.length === 0) return

  const { error } = await supabaseClient.from('delivery_marks').upsert(rows)
  if (error) {
    console.error('Zustellung konnte nicht gemeldet werden:', error)
    return
  }
  rows.forEach(r => { deliveredReported[r.chat_key] = new Date(r.delivered_at).getTime() })
}

// Läuft, solange man eingeloggt ist (egal welcher Bildschirm offen ist) und meldet neue Nachrichten als zugestellt
function startInboxChannel() {
  stopInboxChannel()
  if (!READ_RECEIPTS_ENABLED || !currentUser || isAdmin()) return
  const me = currentUser.id

  inboxChannel = supabaseClient
    .channel('inbox:' + me)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, (payload) => {
      const row = payload.new
      if (row.sender_id === me) return
      queueDelivered(row.group_key || 'main', row.created_at)
    })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'direct_messages' }, (payload) => {
      const row = payload.new
      if (row.recipient_id !== me) return
      queueDelivered('dm:' + row.sender_id, row.created_at)
    })
    .subscribe()
}

function stopInboxChannel() {
  if (inboxChannel) {
    supabaseClient.removeChannel(inboxChannel)
    inboxChannel = null
  }
}

// Kommt die App aus dem Hintergrund zurück (am PC: Tab/Fenster wieder sichtbar), könnte etwas verpasst worden sein
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !currentUser || isAdmin()) return
  if (isListVisible()) renderChatList()
  else if (READ_RECEIPTS_ENABLED) loadChatPreviews() // Zustellung nachholen
  // Ein offener Chat: was inzwischen angekommen ist, gilt jetzt als gelesen
  if (isConversationVisible()) markCurrentRoomRead()
})

// Welchen Schlüssel ein Chat für die Lesemarkierung hat (kein Schlüssel = wird nicht mitgezählt,
// z. B. wenn der Admin sich fremde Einzelchats nur ansieht)
function chatKeyForRoom(room) {
  if (room.type === 'dm') return 'dm:' + room.userId
  if (room.type === 'group') return room.groupKey || 'main'
  return null
}

// Zeitpunkt (Serverzeit) der neuesten Nachricht, die im gerade offenen Chat angezeigt wurde.
// Damit wird die Lesemarkierung gesetzt - nicht mit der Uhr des Handys, die falsch gehen kann.
let latestSeenAt = null

function noteSeenMessage(msg) {
  if (!msg.created_at) return
  if (!latestSeenAt || new Date(msg.created_at) > new Date(latestSeenAt)) {
    latestSeenAt = msg.created_at
  }
}

// Merkt sich, dass der gerade offene Chat bis zur neuesten gesehenen Nachricht gelesen wurde
async function markCurrentRoomRead() {
  const key = chatKeyForRoom(currentRoom)
  if (!key || !latestSeenAt || !currentUser) return

  const { error } = await supabaseClient.from('read_marks').upsert({
    user_id: currentUser.id,
    chat_key: key,
    last_read_at: latestSeenAt
  })
  if (error) console.error('Lesemarkierung konnte nicht gespeichert werden:', error)
}

function truncate(text, max) {
  return text.length > max ? text.slice(0, max) + '…' : text
}

// Kleines durchgestrichenes Glocken-Symbol hinter dem Namen stummgeschalteter Gruppen
const MUTE_ICON_HTML = '<svg class="mute-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="Stummgeschaltet"><path d="M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5"/><path d="M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/><path d="m2 2 20 20"/></svg>'

// Baut den Inhalt eines Listeneintrags: Avatar, Name, Vorschau-Text, Uhrzeit, Ungelesen-Zähler
function chatListItemHTML(avatarHTML, name, preview, unreadCount, muted, birthday, chatKey) {
  const previewText = preview ? truncate(messageSnippet(preview), preview.reaction ? 60 : 34) : 'Noch keine Nachrichten'
  const draftHTML = chatKey ? draftPreviewHTML(readDrafts()[chatKey], chatKey) : ''
  const timeText = preview ? formatChatListTime(preview.created_at) : 'Keine Nachrichten'
  const badge = unreadCount > 0
    ? `<span class="unread-badge">${unreadCount}</span>`
    : ''
  return `
    ${avatarHTML}
    <div class="chat-list-text">
      <div class="chat-list-name">${birthday ? `<span class="chat-list-name-text">${escapeHTML(name)}</span><span class="birthday-pill" title="Heute Geburtstag">🎂 Geburtstag</span>` : escapeHTML(name)}${muted ? MUTE_ICON_HTML : ''}</div>
      <div class="chat-list-preview" data-base="${escapeHTML(previewText)}">${draftHTML || escapeHTML(previewText)}</div>
    </div>
    <div class="chat-list-time-badge">
      <div class="chat-list-time">${timeText}</div>
      ${badge}
    </div>
  `
}

// Welcher Reiter über der Chatliste gerade ausgewählt ist ("alle", "gruppen", "junge", "maedchen")
let activeChatTab = 'alle'

// Chatliste zusammenbauen: Gruppe angeheftet, danach alle anderen Nutzer
let chatListRenderId = 0

// Solange die Chatliste lädt, stehen schon sechs graue Platzhalter-Einträge da: Rahmen, grauer Kreis fürs Profilbild,
// graue Balken für Namen, Datum und Vorschau - in der Form und Höhe der echten Einträge, nichts klickbar.
// Ein sanfter Lichtstreifen läuft darüber (siehe .chat-list-placeholder in style.css), damit man sieht, dass es lädt.
// Die unteren Einträge werden weich ausgeblendet: die ersten fünf sind voll da, der sechste ist nur noch halb zu sehen
// und läuft ohne klare Kante aus.
function showChatListSkeleton(list) {
  list.innerHTML = ''
  const widths = [
    { name: '48%', preview: '74%' },
    { name: '36%', preview: '62%' },
    { name: '56%', preview: '68%' },
    { name: '42%', preview: '78%' },
    { name: '52%', preview: '58%' },
    { name: '34%', preview: '70%' }
  ]
  // Deckkraft an den Kanten zwischen den Einträgen (7 Werte für 6 Einträge): jeder Eintrag blendet von seinem oberen
  // zum unteren Wert aus, der nächste fängt dort an, wo der vorige aufhört - so entsteht ein durchgehender Verlauf
  const fades = [1, 1, 1, 1, 1, 0.7, 0.05]
  widths.forEach((w, i) => {
    const li = document.createElement('li')
    li.className = 'chat-list-item pinned chat-list-placeholder'
    li.style.setProperty('--skel-delay', (i * 0.12) + 's') // jede Zeile ein Stück später: der Streifen wandert nach unten
    li.style.setProperty('--fade-top', fades[i])
    li.style.setProperty('--fade-bottom', fades[i + 1])
    li.setAttribute('aria-hidden', 'true')
    li.innerHTML = '<div class="chat-list-avatar"></div>' +
      '<div class="chat-list-text">' +
        '<div class="chat-list-name"><span class="skel-bar" style="width:' + w.name + '"></span></div>' +
        '<div class="chat-list-preview"><span class="skel-bar" style="width:' + w.preview + '"></span></div>' +
      '</div>' +
      '<div class="chat-list-time-badge"><div class="chat-list-time"><span class="skel-bar" style="width:34px"></span></div></div>'
    list.appendChild(li)
  })
}

async function renderChatList() {
  if (isAdmin()) return // der Admin hat keine Chatliste
  const myRenderId = ++chatListRenderId
  const listForSkeleton = document.getElementById('chat-list')
  if (listForSkeleton && listForSkeleton.children.length === 0) showChatListSkeleton(listForSkeleton)
  await loadMutedChats()
  if (!profilesLoaded) await loadProfileCache() // die Mitglieder-Liste fehlt noch: erneut versuchen, bevor die Liste gezeichnet wird
  await loadChatPreviews()
  // Zwischenzeitlich ausgeloggt oder schon ein neuerer Ladevorgang gestartet? Dann nichts mehr zeichnen
  if (!currentUser || myRenderId !== chatListRenderId) return
  birthdayDayRendered = toISODate(new Date())
  await loadChatGroups()
  if (!currentUser || myRenderId !== chatListRenderId) return
  updateNewGroupButton()

  const list = document.getElementById('chat-list')
  list.innerHTML = ''

  const guestMode = isGuest()
  const groupItem = document.createElement('li')
  groupItem.className = 'chat-list-item pinned' + (isChatMuted('main') ? ' muted' : '')
  groupItem.innerHTML = chatListItemHTML(
    '<div class="chat-list-avatar group-avatar">📌</div>',
    'JungscharChat',
    groupPreviews['main'],
    unreadFor('main'),
    isChatMuted('main'),
    false,
    'main'
  )
  groupItem.dataset.chatKey = 'main'
  groupItem.dataset.tabs = 'alle gruppen'
  groupItem.dataset.name = 'JungscharChat'
  groupItem.addEventListener('click', openGroupChat)
  if (!guestMode) list.appendChild(groupItem)

  if (!guestMode && (isAdmin() || currentProfile.gender === 'junge')) {
    const item = document.createElement('li')
    item.className = 'chat-list-item pinned' + (isChatMuted('junge') ? ' muted' : '')
    item.innerHTML = chatListItemHTML(
      '<div class="chat-list-avatar group-avatar">👦</div>',
      'Jungs',
      groupPreviews['junge'],
      unreadFor('junge'),
      isChatMuted('junge'),
      false,
      'junge'
    )
    item.dataset.chatKey = 'junge'
    item.dataset.tabs = 'alle gruppen' // die Gruppe selbst gehört nur unter "Gruppen", die passenden Einzelchats tragen "junge" schon eigenständig
    item.dataset.name = 'Jungs'
    item.addEventListener('click', () => openGenderGroup('junge', 'Jungs'))
    list.appendChild(item)
  }

  if (!guestMode && (isAdmin() || currentProfile.gender === 'maedchen')) {
    const item = document.createElement('li')
    item.className = 'chat-list-item pinned' + (isChatMuted('maedchen') ? ' muted' : '')
    item.innerHTML = chatListItemHTML(
      '<div class="chat-list-avatar group-avatar">👧</div>',
      'Mädels',
      groupPreviews['maedchen'],
      unreadFor('maedchen'),
      isChatMuted('maedchen'),
      false,
      'maedchen'
    )
    item.dataset.chatKey = 'maedchen'
    item.dataset.tabs = 'alle gruppen' // die Gruppe selbst gehört nur unter "Gruppen", die passenden Einzelchats tragen "maedchen" schon eigenständig
    item.dataset.name = 'Mädels'
    item.addEventListener('click', () => openGenderGroup('maedchen', 'Mädels'))
    list.appendChild(item)
  }

  const others = Object.entries(profileCache)
    .filter(([id, info]) => id !== currentUser.id && info.role !== 'admin' && info.active !== false)
    .sort((a, b) => {
      const timeA = dmPreviews[a[0]] ? new Date(dmPreviews[a[0]].created_at).getTime() : 0
      const timeB = dmPreviews[b[0]] ? new Date(dmPreviews[b[0]].created_at).getTime() : 0
      if (timeA !== timeB) return timeB - timeA
      return (a[1].name || '').localeCompare(b[1].name || '')
    })

  // Einzelchats und eigene Gruppen stehen gemischt, der Chat mit der neuesten Aktivität zuerst
  const normalRows = []

  others.forEach(([id, info]) => {
    const name = info.name
    const item = document.createElement('li')
    item.className = 'chat-list-item' + (isChatMuted('dm:' + id) ? ' muted' : '') + (hasBirthdayToday(id) ? ' birthday-row' : '')
    item.innerHTML = chatListItemHTML(
      `<div class="chat-list-avatar${hasBirthdayToday(id) ? ' birthday' : ''}" data-uid="${id}" style="background:${avatarColor(id)}">${initialsOf(name)}</div>`,
      name || 'Ohne Namen',
      dmPreviews[id],
      unreadFor('dm:' + id),
      isChatMuted('dm:' + id),
      hasBirthdayToday(id),
      'dm:' + id
    )
    item.dataset.chatKey = 'dm:' + id
    item.dataset.tabs = 'alle' + (info.gender ? ' ' + info.gender : '')
    item.dataset.name = name || ''
    item.addEventListener('click', (event) => {
      // Tipp auf die Geburtstags-Pille: das Geburtstags-Fenster noch einmal zeigen
      if (event.target.closest && event.target.closest('.birthday-pill')) {
        showBirthdayAnnouncement(true)
        return
      }
      openDirectChat(id, name)
    })
    normalRows.push({ item, time: dmPreviews[id] ? new Date(dmPreviews[id].created_at).getTime() : 0 })
  })

  if (!guestMode) customGroupRows().forEach(row => normalRows.push(row))
  normalRows.sort((a, b) => b.time - a.time) // stabil: bei gleicher Zeit bleibt die Reihenfolge wie vorher
  normalRows.forEach(row => list.appendChild(row.item))

  if (!profilesLoaded) {
    // Die Mitglieder konnten nicht geladen werden: lieber sagen als eine leere Liste zu zeigen
    const hint = document.createElement('p')
    hint.className = 'chat-empty'
    hint.textContent = 'Die Mitglieder konnten nicht geladen werden. Prüfe dein Internet.'
    const retry = document.createElement('button')
    retry.type = 'button'
    retry.className = 'chat-retry-btn'
    retry.textContent = 'Nochmal versuchen'
    retry.addEventListener('click', async () => {
      retry.disabled = true
      await loadProfileCache()
      renderChatList()
    })
    hint.appendChild(document.createElement('br'))
    hint.appendChild(retry)
    list.appendChild(hint)
  } else if (others.length === 0) {
    const hint = document.createElement('p')
    hint.className = 'chat-empty'
    hint.textContent = guestMode
      ? 'Du kannst noch mit niemandem schreiben. Schlage dem Admin vor, mit wem du schreiben möchtest.'
      : 'Noch keine anderen Mitglieder da.'
    list.appendChild(hint)
  }

  if (guestMode) list.appendChild(buildGuestSuggestEntry())

  applyEmojiImages(list)
  renderChatTabs()
  applyChatTabFilter()
  renderMessageResults() // Nachrichten-Treffer der Suche bleiben beim Neuzeichnen erhalten

  markActiveListItem()
}

// Ungelesen-Zähler für die Liste. Der Chat, der am PC gerade rechts offen ist, zeigt keinen.
function unreadFor(key) {
  if (isAdmin()) return 0
  if (isSplitView() && isConversationVisible() && key === chatKeyForRoom(currentRoom)) return 0
  return unreadCounts[key]
}

// Alle 4 Reiter sind immer für jeden da, egal ob Junge, Mädchen oder Admin - sie sind ja nur ein Filter
// auf das, was ohnehin in der Liste steht, keine eigene Berechtigung.
function renderChatTabs() {
  document.querySelectorAll('.chat-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === activeChatTab)
  })
}

// Chateinträge passend zum gewählten Reiter UND zur Suchleiste ein-/ausblenden
function applyChatTabFilter() {
  const searchEl = document.getElementById('chat-search')
  const query = searchEl ? searchEl.value.trim().toLowerCase() : ''
  let visibleCount = 0

  document.querySelectorAll('#chat-list .chat-list-item').forEach(li => {
    const tabs = (li.dataset.tabs || 'alle').split(' ')
    const matchesTab = tabs.includes(activeChatTab)
    const matchesSearch = !query || (li.dataset.name || '').toLowerCase().includes(query)
    const show = matchesTab && matchesSearch
    li.style.display = show ? '' : 'none'
    if (show) visibleCount++
  })

  const hint = document.querySelector('#chat-list .chat-empty')
  if (hint) hint.style.display = (activeChatTab === 'alle' && !query) ? '' : 'none'

  // Nichts zu sehen: entweder weil der Reiter für die Person nichts hat, oder weil die Suche nichts findet
  let emptyTabHint = document.getElementById('chat-tab-empty-hint')
  if (visibleCount === 0 && !(hint && activeChatTab === 'alle' && !query)) {
    if (!emptyTabHint) {
      emptyTabHint = document.createElement('p')
      emptyTabHint.id = 'chat-tab-empty-hint'
      emptyTabHint.className = 'chat-empty'
      document.getElementById('chat-list').appendChild(emptyTabHint)
    }
    emptyTabHint.textContent = query ? 'Nichts gefunden.' : 'Hier gibt es für dich nichts zu sehen.'
  } else if (emptyTabHint) {
    emptyTabHint.remove()
  }
}

document.querySelectorAll('.chat-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    activeChatTab = btn.dataset.tab
    renderChatTabs()
    applyChatTabFilter()
  })
})

// Am PC den Eintrag des offenen Chats in der Liste hervorheben
function markActiveListItem() {
  const openKey = (isSplitView() && isConversationVisible()) ? chatKeyForRoom(currentRoom) : null
  document.querySelectorAll('#chat-list .chat-list-item').forEach(li => {
    const active = !!openKey && li.dataset.chatKey === openKey
    li.classList.toggle('active', active)
    if (active) {
      const badge = li.querySelector('.unread-badge')
      if (badge) badge.remove()
    }
  })
}

// Nötig, weil die Namen in der Chatliste per innerHTML gesetzt werden
function escapeHTML(str) {
  return str.replace(/[&<>'"]/g,
    tag => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag)
  )
}

// Vor dem Wechsel den bisherigen Chat noch als gelesen markieren (am PC wechselt man direkt von Chat zu Chat)
function switchRoom(room) {
  markCurrentRoomRead()
  saveDraftNow() // Entwurf des bisherigen Chats sichern, bevor das Nachrichtenfeld zum nächsten Chat wechselt
  const leftKey = draftRoomKey
  draftRoomKey = null
  currentRoom = room
  if (leftKey) updateDraftPreview(leftKey) // der verlassene Chat zeigt jetzt seinen Entwurf in der Liste
}

function openGroupChat() {
  switchRoom({ type: 'group', groupKey: null })
  openConversation('JungscharChat')
}

function openGenderGroup(groupKey, title) {
  switchRoom({ type: 'group', groupKey: groupKey })
  openConversation(title)
}

function openDirectChat(userId, name) {
  switchRoom({ type: 'dm', userId: userId, name: name || 'Ohne Namen' })
  openConversation(name || 'Ohne Namen')
}

async function openConversation(title) {
  document.getElementById('conversation-title').textContent = title + (currentRoom && currentRoom.type === 'dm' ? birthdayMark(currentRoom.userId) : '')
  updateConversationTitleTap()
  updateOnlineIndicator()
  showScreen('conversation-bereich')
  cancelEditingMessage()
  clearMessageInput() // das Feld gehört dem neuen Chat; ein früherer Text steht als Entwurf im jeweiligen Chat
  cancelReplyingTo()
  cancelPendingForward()
  draftRoomKey = isAdmin() ? null : chatKeyForRoom(currentRoom)
  if (draftRoomKey) {
    restoreDraftText(draftRoomKey)
    updateDraftPreview(draftRoomKey) // der geöffnete Chat zeigt in der Liste wieder die letzte Nachricht
  }

  // Admins lesen überall mit, schreiben aber nirgends
  document.querySelector('.chat-input-area').style.display = isAdmin() ? 'none' : 'flex'

  latestSeenAt = null
  peerMarks = {}
  markActiveListItem() // am PC: den geöffneten Chat links hervorheben
  loadVipIds() // frische VIP-Liste, muss nicht abgewartet werden
  readLogs = {}
  loadMessagesRetries = 0
  await loadMessages()
  listenForNewMessages()
  startPollListening()
  startPinListening()
  // Liste danach immer auffrischen (nicht nur am PC): sonst bleibt der Ungelesen-Kreis in der Liste stehen,
  // bis man sie das nächste Mal öffnet - vor allem beim direkten Öffnen über eine Benachrichtigung auffällig,
  // weil die Liste dort schon VOR dem Markieren einmal mit dem alten Stand gezeichnet wurde.
  markCurrentRoomRead().then(() => renderChatList())
  loadPeerMarks() // Häkchen (Einzelchat und Gruppe), muss nicht abgewartet werden
  if (desktopQuery.matches && !isAdmin()) placeCaretAtEnd(document.getElementById('message-input')) // Cursor hinter einen gespeicherten Entwurf
}

// Am PC: geöffnete Einstellungs-Unterseiten rechts wieder schließen (ein offener Chat bleibt stehen)
function closeSettingsPanels() {
  RIGHT_SCREENS.filter(id => id !== 'conversation-bereich').forEach(id => {
    document.getElementById(id).style.display = 'none'
  })
  document.body.classList.toggle('chat-open', isRightVisible())
}

// Zurück zur Chatliste (wird vom Zurück-Pfeil im HTML als showList() aufgerufen)
function showList() {
  if (isAdmin()) { openAdminHome(); return } // der Admin hat keine Chatliste, seine Startseite ist die Verwaltung
  // Am Handy verlässt man dabei den Chat; am PC bleibt er rechts einfach offen
  saveDraftNow() // angefangener Text soll gleich als Entwurf in der Liste stehen
  if (!desktopQuery.matches) stopListening()
  showScreen('list-bereich')
  closeSettingsPanels()
  // Erst den Chat als gelesen markieren, dann die Liste laden - sonst zählt sie Nachrichten,
  // die man gerade im offenen Chat gesehen hat, noch als ungelesen
  markCurrentRoomRead().then(() => renderChatList()) // Namen und Vorschauen könnten sich zwischenzeitlich geändert haben
}

// 3. Einloggen
// Der Benutzername wird NICHT mehr im Browser in eine E-Mail übersetzt: das macht die Edge Function "login" auf dem Server.
// So lassen sich Benutzernamen nicht erraten, und bei Fehlern kommt immer dieselbe neutrale Meldung.
async function login() {
  const username = document.getElementById('username').value.trim()
  const password = document.getElementById('password').value

  if (!username || !password) {
    showToast('Bitte Benutzername und Passwort eingeben!')
    return
  }

  const loginBtn = document.getElementById('login-btn')

  // Klassiker unter den Rate-Versuchen: eine kleine, ungefährliche Spitze statt der normalen Meldung.
  // Ändert nichts an der Sicherheit - der Login schlägt trotzdem fehl, es wird dafür nicht einmal die Function aufgerufen.
  if (username.toLowerCase() === 'admin' && password === '123456') {
    openJokeModal()
    return
  }

  loginBtn.disabled = true

  try {
    const { data, error } = await supabaseClient.functions.invoke('login', { body: { username, password } })

    if (error || !data || !data.access_token || !data.refresh_token) {
      let msg = 'Benutzername oder Passwort stimmt nicht.'
      const status = error && error.context && error.context.status
      if (status === 429) msg = 'Zu viele Versuche. Bitte warte ein paar Minuten.'
      else if (!status && error) msg = 'Keine Verbindung. Bitte versuche es gleich noch einmal.'
      showToast(msg)
      return
    }

    const { data: sessionData, error: sessionError } = await supabaseClient.auth.setSession({
      access_token: data.access_token,
      refresh_token: data.refresh_token
    })
    if (sessionError || !sessionData || !sessionData.user) {
      showToast('Benutzername oder Passwort stimmt nicht.')
      return
    }

    await enterApp(sessionData.user)
  } finally {
    loginBtn.disabled = false
  }
}

function showForgotScreen() {
  showScreen('forgot-bereich')
}

// 4. Namen aller Profile einmal laden (für die Chatliste und für Realtime-Nachrichten ohne Join)
// Klappte das Laden der Mitglieder-Liste? Ohne sie bleibt die Chatliste leer (nur Gruppen, keine Personen).
let profilesLoaded = false

async function loadProfileCache() {
  // Bis zu 3 Versuche (schlechtes WLAN, kurzer Aussetzer), statt bei einem Fehler still mit einer leeren Liste weiterzumachen
  for (let attempt = 1; attempt <= 3; attempt++) {
    // '*' statt Spaltenliste: so läuft die App auch dann, wenn die Spalte "active" noch nicht existiert
    const { data, error } = await supabaseClient
      .from('profiles')
      .select('*')

    if (!error && data) {
      profileCache = {}
      data.forEach(p => {
        // active = false: eingeladen, aber Einladung noch nicht angenommen / noch kein Passwort gesetzt
        profileCache[p.id] = { name: p.display_name, role: p.role, blocked: !!p.is_blocked, gender: p.gender, active: p.active !== false, birthdate: p.birthdate || null, color: p.color || null, invitedAt: p.invited_at || null, guest: !!p.is_guest, avatarV: p.avatar_v || null }
      })
      profilesLoaded = true
      if (typeof applyAvatarImages === 'function') setTimeout(() => applyAvatarImages(document.body), 0)
      return true
    }

    console.error('Fehler beim Laden der Profile (Versuch ' + attempt + '):', error)
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 700 * attempt))
  }
  profilesLoaded = false
  return false
}

async function fetchProfileName(userId) {
  const { data } = await supabaseClient
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .single()

  if (data) {
    profileCache[userId] = { name: data.display_name, role: data.role, blocked: !!data.is_blocked, gender: data.gender, birthdate: data.birthdate || null, color: data.color || null, guest: !!data.is_guest, avatarV: data.avatar_v || null }
  }
}

// Ob gerade ein Einzelchat offen ist - entweder der eigene, oder (Admin) der fremd eingesehene
function isDmRoom() {
  return currentRoom.type === 'dm' || currentRoom.type === 'dm-view'
}

// Name der Tabelle, je nachdem ob gerade die Gruppe oder ein Einzelchat offen ist
function currentTable() {
  return isDmRoom() ? 'direct_messages' : 'messages'
}

// Wessen Sicht gerade eingenommen wird: normalerweise man selbst, beim Admin-Einblick
// in einen fremden Einzelchat die Person, auf die der Admin geklickt hat
function perspectiveUserId() {
  return currentRoom.type === 'dm-view' ? currentRoom.userA : currentUser.id
}

// 5. Nachrichten aus der Datenbank laden
// Wird ein anderer Chat geöffnet, zeigt das Fenster sofort graue Platzhalter-Blasen statt des alten Chats
let loadedRoomIdentity = null

function roomIdentity(room) {
  return [room.type, room.groupKey || '', room.userId || '', room.userA || '', room.userB || ''].join('|')
}

// Beim Wechsel in einen anderen Chat wird das Fenster sofort geleert, damit nicht der alte Chat stehen bleibt
function showChatBoxSkeleton() {
  document.getElementById('chat-box').innerHTML = ''
}

// Läuft loadMessages zweimal gleichzeitig (z. B. Chat doppelt geöffnet, Rückkehr in die App), mischten sich die beiden Läufe:
// Linie "neue Nachricht" doppelt, Nachrichten fehlten oder der Chat scrollte an die falsche Stelle. Jetzt zählt jeder Lauf
// mit; ein veralteter Lauf hört nach jedem Warten auf und fasst das Fenster nicht mehr an.
let loadMessagesSeq = 0
let loadMessagesRetries = 0 // Wiederholungen, falls das Laden fehlschlägt (z. B. Netz direkt nach dem Aufwachen noch nicht da)

async function loadMessages() {
  const mySeq = ++loadMessagesSeq
  const isStale = () => mySeq !== loadMessagesSeq
  if (loadedRoomIdentity !== roomIdentity(currentRoom)) showChatBoxSkeleton()
  let query = supabaseClient
    .from(currentTable())
    .select('*, profiles!sender_id(display_name)')
    .order('created_at', { ascending: true })

  if (currentRoom.type === 'dm') {
    const me = currentUser.id
    const other = currentRoom.userId
    query = query.or(
      `and(sender_id.eq.${me},recipient_id.eq.${other}),and(sender_id.eq.${other},recipient_id.eq.${me})`
    )
  } else if (currentRoom.type === 'dm-view') {
    const a = currentRoom.userA
    const b = currentRoom.userB
    query = query.or(
      `and(sender_id.eq.${a},recipient_id.eq.${b}),and(sender_id.eq.${b},recipient_id.eq.${a})`
    )
  } else if (currentRoom.groupKey) {
    query = query.eq('group_key', currentRoom.groupKey)
  } else {
    query = query.is('group_key', null)
  }

  const { data: messages, error } = await query
  if (isStale()) return // inzwischen läuft ein neueres Laden

  if (error) {
    console.error('Fehler beim Laden:', error)
    // Direkt nach dem Aufwachen (z. B. Klick auf eine Benachrichtigung) ist das Netz oft noch nicht da: nicht aufgeben, bis zu 3-mal nochmal versuchen
    if (loadMessagesRetries < 3) {
      loadMessagesRetries++
      setTimeout(() => { if (mySeq === loadMessagesSeq) loadMessages() }, 1500 * loadMessagesRetries)
    } else {
      showToast('Die Nachrichten konnten nicht geladen werden. Öffne den Chat bitte nochmal.')
    }
    return
  }
  loadMessagesRetries = 0

  exitSelectMode()
  const chatBox = document.getElementById('chat-box')
  chatBox.innerHTML = ''
  loadedRoomIdentity = roomIdentity(currentRoom)

  messagesById = {}
  lastMessageDateKey = null
  reactionMap = messages.length ? await loadReactionsFor(messages.map(m => m.id)) : {}
  if (isStale()) return
  const unreadFromId = firstUnreadMessageId(messages)
  closeChatSearch() // Suche gehört zum bisherigen Chat
  suppressMissedCount = true // beim Laden des Verlaufs zählt nichts als "verpasst"
  messages.forEach(msg => renderMessage(msg))
  suppressMissedCount = false
  resetMissedCount()
  await loadPollsForRoom() // fügt sich zeitlich passend zwischen die Nachrichten ein
  if (isStale()) return
  await loadPinForRoom() // angepinnte Nachricht (Leiste oben + Hinweis im Verlauf)
  if (isStale()) return

  if (chatBox.children.length === 0) showEmptyHint()
  applyEmojiImages(chatBox)
  chatBox.scrollTop = chatBox.scrollHeight
  showUnreadDivider(unreadFromId, messages)

  // Kam während des Ladens (Reaktionen, Umfragen, Anpinnung) eine neue Nachricht an, holen wir sie jetzt nach.
  // Nur wenn schon Nachrichten da sind - fetchMissedMessages würde sonst bei leerem Chat wieder loadMessages aufrufen.
  if (!isStale() && Object.keys(messagesById).length > 0) {
    try { await fetchMissedMessages() } catch (e) { console.error('Nachholen nach dem Laden fehlgeschlagen:', e) }
  }
}

// Ab welcher Nachricht ist im Chat noch nichts gelesen? (nur eigene Chats, nicht für den Admin; nur wenn der Chat
// schon einmal geöffnet war - sonst wäre ja alles "neu" und die Linie ganz oben ohne Aussage)
function firstUnreadMessageId(messages) {
  if (!currentUser || isAdmin() || (currentRoom.type !== 'group' && currentRoom.type !== 'dm')) return null
  const key = chatKeyForRoom(currentRoom)
  const lastRead = key ? readMarks[key] : null
  if (!lastRead) return null
  const first = messages.find(m => m.sender_id !== currentUser.id && new Date(m.created_at) > lastRead)
  return first ? first.id : null
}

// Setzt die Linie "N neue Nachrichten" direkt vor die erste ungelesene Nachricht. Der Chat scrollt dann so weit nach unten
// wie möglich, ohne dass die Linie oben aus dem Fenster rutscht: sind die neuen Nachrichten mehr, als hineinpassen, steht die
// Linie ganz oben und man liest von dort nach unten; sind es wenige (z. B. nur eine), geht es ganz nach unten.
function showUnreadDivider(messageId, messages) {
  if (!messageId) return
  const chatBox = document.getElementById('chat-box')
  const row = chatBox.querySelector('[data-id="' + messageId + '"]')
  if (!row) return

  const first = messages.findIndex(m => m.id === messageId)
  const count = messages.slice(first).filter(m => m.sender_id !== currentUser.id).length

  chatBox.querySelectorAll('.unread-divider').forEach(d => d.remove()) // nie zwei Linien im Chat

  const divider = document.createElement('div')
  divider.className = 'unread-divider'
  const label = document.createElement('span')
  label.textContent = count === 1 ? '1 neue Nachricht' : count + ' neue Nachrichten'
  divider.appendChild(label)
  row.before(divider)

  // Die Linie nach oben ins Fenster holen. Reicht der Inhalt darunter dafür nicht aus, begrenzt der Browser das
  // automatisch auf "ganz unten". (Früher kam die Linie nach dem Scrollen dazu und schob die letzte Nachricht aus dem Bild.)
  const placeDivider = () => {
    // Ist der Chat gerade nicht sichtbar (Höhe 0), wären alle Messwerte 0 und er würde ganz nach oben springen - dann ganz nach unten
    if (!chatBox.clientHeight) { chatBox.scrollTop = chatBox.scrollHeight; return }
    const dividerTop = divider.getBoundingClientRect().top - chatBox.getBoundingClientRect().top + chatBox.scrollTop
    chatBox.scrollTop = Math.max(0, dividerTop - 12)
  }
  placeDivider()
  requestAnimationFrame(() => { if (divider.isConnected) placeDivider() }) // nochmal, wenn sich das Layout gesetzt hat
  setTimeout(() => { if (divider.isConnected && chatBox.clientHeight && chatBox.scrollTop === 0) placeDivider() }, 350) // falls der Chat erst beim Einblenden Höhe bekommt
}

// Hat man selbst etwas geschrieben (Text, Foto, Audio, Umfrage, Einladung), ist die Linie "neue Nachrichten" erledigt
function removeUnreadDivider() {
  document.querySelectorAll('#chat-box .unread-divider').forEach(d => d.remove())
}

// ===== Umfragen =====
// Umfragen liegen in einer eigenen Tabelle (nicht bei den Nachrichten) und werden beim Laden
// und live per Realtime dazwischengemischt - einsortiert nach ihrem Erstellungszeitpunkt.

// Unter welchem Schlüssel eine Umfrage in diesem Chat gespeichert wird/wurde
function pollChatKey(room) {
  if (room.type === 'group') return room.groupKey || 'main'
  if (room.type === 'dm') return 'dm:' + [currentUser.id, room.userId].sort().join(':')
  if (room.type === 'dm-view') return 'dm:' + [room.userA, room.userB].sort().join(':')
  return null
}

// Umfragen erstellen/abstimmen darf man in eigenen Chats, aber nicht im rein lesenden Admin-Drilldown
function canUsePolls() {
  return !isAdmin() && (currentRoom.type === 'group' || currentRoom.type === 'dm')
}

async function loadPollsForRoom() {
  pollsMap = {}
  const key = pollChatKey(currentRoom)
  if (!key) return

  const { data: polls, error } = await supabaseClient
    .from('polls')
    .select('*')
    .eq('chat_key', key)
    .order('created_at', { ascending: true })

  if (error) {
    console.error('Umfragen konnten nicht geladen werden:', error)
    return
  }
  if (!polls || polls.length === 0) return

  const { data: votes } = await supabaseClient
    .from('poll_votes')
    .select('poll_id, option_index, user_id')
    .in('poll_id', polls.map(p => p.id))

  polls.forEach(p => { pollsMap[p.id] = { ...p, votesByOption: {} } })
  ;(votes || []).forEach(v => {
    const poll = pollsMap[v.poll_id]
    if (!poll) return
    if (!poll.votesByOption[v.option_index]) poll.votesByOption[v.option_index] = []
    poll.votesByOption[v.option_index].push(v.user_id)
  })

  polls.forEach(p => insertPollRow(pollsMap[p.id]))
}

// Baut die Umfrage-Karte und setzt sie zeitlich richtig zwischen die vorhandenen Nachrichten
function insertPollRow(poll) {
  const chatBox = document.getElementById('chat-box')
  if (chatBox.querySelector(`[data-poll-id="${poll.id}"]`)) return

  const isOwn = poll.created_by === perspectiveUserId()
  const row = document.createElement('div')
  row.className = 'msg-row poll-row ' + (isOwn ? 'own' : 'other')
  row.dataset.pollId = poll.id
  row.dataset.createdAt = poll.created_at
  buildPollCard(row, poll)

  const createdAt = new Date(poll.created_at)
  const sibling = Array.from(chatBox.children).find(el => new Date(el.dataset.createdAt) > createdAt)
  if (sibling) chatBox.insertBefore(row, sibling)
  else chatBox.appendChild(row)

  applyEmojiImages(row)
}

// Der Inhalt einer Umfrage-Karte: Frage, Optionen mit Balken, Fußzeile
function buildPollCard(row, poll) {
  row.innerHTML = ''
  const isOwn = poll.created_by === perspectiveUserId()
  const authorName = (profileCache[poll.created_by] && profileCache[poll.created_by].name) || 'Jemand'
  const totalVoters = new Set(Object.values(poll.votesByOption).flat()).size
  const myVotes = new Set(
    Object.entries(poll.votesByOption)
      .filter(([, ids]) => ids.includes(currentUser.id))
      .map(([idx]) => Number(idx))
  )

  if (!isOwn) {
    const avatar = document.createElement('div')
    avatar.className = 'msg-avatar'
    avatar.style.background = avatarColor(poll.created_by); avatar.dataset.uid = poll.created_by
    avatar.textContent = initialsOf(authorName)
    row.appendChild(avatar)
  }

  const msgElement = document.createElement('div')
  msgElement.className = 'msg poll-msg ' + (isOwn ? 'own' : 'other')

  if (!isOwn && currentRoom.type === 'group') {
    const meta = document.createElement('div')
    meta.className = 'msg-meta'
    const authorEl = document.createElement('span')
    authorEl.className = 'msg-author'
    authorEl.textContent = authorName
    meta.appendChild(authorEl)
    msgElement.appendChild(meta)
  }

  const label = document.createElement('p')
  label.className = 'poll-label'
  label.textContent = 'Umfrage'
  msgElement.appendChild(label)

  const question = document.createElement('p')
  question.className = 'poll-question'
  question.textContent = poll.question
  msgElement.appendChild(question)

  // Führende Option(en) werden dezent hervorgehoben, sobald überhaupt abgestimmt wurde
  const maxCount = Math.max(0, ...poll.options.map((_, idx) => (poll.votesByOption[idx] || []).length))

  poll.options.forEach((optionText, idx) => {
    const count = (poll.votesByOption[idx] || []).length
    const pct = totalVoters > 0 ? Math.round((count / totalVoters) * 100) : 0
    const mine = myVotes.has(idx)
    const leading = totalVoters > 0 && count === maxCount && count > 0

    const opt = document.createElement('button')
    opt.type = 'button'
    opt.className = 'poll-option' + (mine ? ' mine' : '') + (leading ? ' leading' : '')
    opt.disabled = !canUsePolls()

    const fill = document.createElement('div')
    fill.className = 'poll-option-fill'
    fill.style.width = pct + '%'
    opt.appendChild(fill)

    const check = document.createElement('span')
    check.className = 'poll-option-check'
    check.textContent = '✓'
    opt.appendChild(check)

    const optLabel = document.createElement('span')
    optLabel.className = 'poll-option-label'
    optLabel.textContent = optionText
    opt.appendChild(optLabel)

    const stat = document.createElement('span')
    stat.className = 'poll-option-stat'
    stat.textContent = count > 0 ? pct + '% · ' + count : ''
    opt.appendChild(stat)

    opt.addEventListener('click', () => votePoll(poll.id, idx))
    // Rechtsklick (PC) oder langes Tippen (Handy) auf eine Option zeigt, wer sie gewählt hat
    attachPollOptionVoters(opt, optionText, () => poll.votesByOption[idx] || [])

    msgElement.appendChild(opt)
  })

  attachPollMenuTriggers(msgElement, poll)

  const foot = document.createElement('p')
  foot.className = 'poll-foot'
  const parts = []
  parts.push(totalVoters === 0 ? 'Noch keine Stimme' : totalVoters === 1 ? '1 Stimme' : totalVoters + ' Stimmen')
  if (poll.allow_multiple) parts.push('Mehrfachauswahl')
  const foot1 = document.createElement('span')
  foot1.textContent = parts.join(' · ')
  foot.appendChild(foot1)
  if (myVotes.size > 0) {
    const done = document.createElement('span')
    done.className = 'poll-foot-voted'
    done.textContent = '✓ Du hast abgestimmt'
    foot.appendChild(done)
  }
  msgElement.appendChild(foot)

  // Fußzeile wie bei einer normalen Nachricht: Uhrzeit, bei eigenen Umfragen zusätzlich Häkchen
  const footer = document.createElement('div')
  footer.className = 'msg-footer poll-footer'
  const timeEl = document.createElement('span')
  timeEl.className = 'msg-time'
  timeEl.textContent = formatTimeOnly(poll.created_at)
  footer.appendChild(timeEl)

  const canInfo = READ_RECEIPTS_ENABLED && isOwn && !isAdmin() && (currentRoom.type === 'group' || currentRoom.type === 'dm')
  if (canInfo) {
    const ticksEl = document.createElement('button')
    ticksEl.type = 'button'
    ticksEl.className = 'msg-ticks sent'
    ticksEl.addEventListener('click', (e) => {
      e.stopPropagation()
      openMessageInfo(poll.created_at)
    })
    footer.appendChild(ticksEl)
    row.classList.add('has-ticks')
  }
  msgElement.appendChild(footer)

  row.appendChild(msgElement)
  if (canInfo) updateTicks(row)
}

// Rechtsklick (PC) oder langes Tippen (Handy) auf eine Umfrage-Option: zeigt, wer sie gewählt hat
function attachPollOptionVoters(optBtn, optionText, getVoterIds) {
  let longPressFired = false
  let pressTimer = null

  optBtn.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    openPollVotersModal(optionText, getVoterIds())
  })

  optBtn.addEventListener('touchstart', () => {
    longPressFired = false
    pressTimer = setTimeout(() => {
      longPressFired = true
      openPollVotersModal(optionText, getVoterIds())
    }, 450)
  }, { passive: true })

  ;['touchmove', 'touchend', 'touchcancel'].forEach(evt => {
    optBtn.addEventListener(evt, () => clearTimeout(pressTimer))
  })

  // Nach einem langen Tippen soll der Klick (der auf Touch-Geräten danach noch kommt) nicht
  // zusätzlich noch eine Stimme abgeben
  optBtn.addEventListener('click', (e) => {
    if (longPressFired) { e.stopImmediatePropagation(); e.preventDefault(); longPressFired = false }
  }, true)
}

// Rechtsklick/langes Tippen irgendwo auf der Umfrage (außer auf einer einzelnen Option) öffnet
// ein Menü. Antworten, Reagieren und Bearbeiten gibt es bei Umfragen (noch) nicht - dafür bräuchte
// es zusätzliche Spalten/Tabellen in Supabase. Löschen geht schon: eigene Umfrage oder als Admin.
function attachPollMenuTriggers(msgElement, poll) {
  function isExcluded(target) {
    return target.closest('.poll-option')
  }

  msgElement.addEventListener('contextmenu', (e) => {
    if (selectMode) { e.preventDefault(); return }
    if (isExcluded(e.target)) return
    e.preventDefault()
    openPollMenu(msgElement, poll)
  })

  let pressTimer = null
  msgElement.addEventListener('touchstart', (e) => {
    if (selectMode || isExcluded(e.target)) return
    pressTimer = setTimeout(() => {
      pressTimer = null
      openPollMenu(msgElement, poll)
    }, 450)
  }, { passive: true })

  ;['touchmove', 'touchend', 'touchcancel'].forEach(evt => {
    msgElement.addEventListener(evt, () => clearTimeout(pressTimer))
  })
}

function openPollMenu(anchorEl, poll) {
  closeMessageMenu()

  const isOwn = poll.created_by === currentUser.id
  const canDelete = isOwn || isAdmin()
  if (!isOwn && !canDelete) return // (noch) nichts, was man hier tun könnte

  const menu = document.createElement('div')
  menu.className = 'msg-menu'
  menu.addEventListener('click', (e) => e.stopPropagation())

  if (isOwn) {
    const editItem = document.createElement('button')
    editItem.className = 'msg-menu-item'
    editItem.textContent = 'Umfrage bearbeiten'
    editItem.addEventListener('click', () => {
      closeMessageMenu()
      openPollModal(poll)
    })
    menu.appendChild(editItem)
  }

  const delItem = document.createElement('button')
  delItem.className = 'msg-menu-item danger'
  delItem.textContent = 'Umfrage löschen'
  delItem.addEventListener('click', () => {
    closeMessageMenu()
    deletePoll(poll.id)
  })
  menu.appendChild(delItem)

  document.body.appendChild(menu)
  positionFloatingMenu(menu, anchorEl)
  openMenuEl = menu
}

function deletePoll(pollId) {
  showConfirmModal('Diese Umfrage wirklich löschen?', async () => {
    const { data, error } = await supabaseClient
      .from('polls')
      .delete()
      .eq('id', pollId)
      .select()

    if (error) {
      showToast('Löschen fehlgeschlagen: ' + error.message)
    } else if (!data || data.length === 0) {
      showToast('Löschen nicht erlaubt.')
    } else {
      delete pollsMap[pollId]
      const el = document.querySelector(`#chat-box [data-poll-id="${pollId}"]`)
      if (el) el.remove()
      cleanupDateSeparators()
    }
  })
}

function refreshPollCard(pollId) {
  const row = document.querySelector(`#chat-box [data-poll-id="${pollId}"]`)
  const poll = pollsMap[pollId]
  if (row && poll) { buildPollCard(row, poll); applyEmojiImages(row) }
}

async function votePoll(pollId, optionIndex) {
  if (!canUsePolls()) return
  const poll = pollsMap[pollId]
  if (!poll) return

  const me = currentUser.id
  const myCurrent = Object.entries(poll.votesByOption)
    .filter(([, ids]) => ids.includes(me))
    .map(([idx]) => Number(idx))
  const alreadyVoted = myCurrent.includes(optionIndex)

  // Erst die Oberfläche anpassen, damit es sich sofort reagiert anfühlt
  if (!poll.allow_multiple) {
    myCurrent.forEach(idx => {
      poll.votesByOption[idx] = (poll.votesByOption[idx] || []).filter(id => id !== me)
    })
  }
  if (alreadyVoted && (poll.allow_multiple || myCurrent.length === 1)) {
    poll.votesByOption[optionIndex] = (poll.votesByOption[optionIndex] || []).filter(id => id !== me)
  } else {
    if (!poll.votesByOption[optionIndex]) poll.votesByOption[optionIndex] = []
    if (!poll.votesByOption[optionIndex].includes(me)) poll.votesByOption[optionIndex].push(me)
  }
  refreshPollCard(pollId)

  // Dann in der Datenbank nachziehen: bei Einfachauswahl erst die alten Stimmen entfernen
  if (!poll.allow_multiple) {
    await supabaseClient.from('poll_votes').delete().eq('poll_id', pollId).eq('user_id', me)
  }
  if (!(alreadyVoted && (poll.allow_multiple || myCurrent.length === 1))) {
    const { error } = await supabaseClient
      .from('poll_votes')
      .insert([{ poll_id: pollId, user_id: me, option_index: optionIndex }])
    if (error) console.error('Stimme konnte nicht gespeichert werden:', error)
  } else if (poll.allow_multiple) {
    await supabaseClient.from('poll_votes').delete()
      .eq('poll_id', pollId).eq('user_id', me).eq('option_index', optionIndex)
  }
}

function openPollVotersModal(optionText, userIds) {
  document.getElementById('poll-voters-title').textContent = 'Stimmen für „' + optionText + '"'
  const list = document.getElementById('poll-voters-list')
  list.innerHTML = ''

  if (userIds.length === 0) {
    const hint = document.createElement('li')
    hint.className = 'info-empty'
    hint.textContent = 'Noch niemand hat diese Option gewählt.'
    list.appendChild(hint)
  }

  userIds
    .map(id => ({ id, name: (profileCache[id] && profileCache[id].name) || 'Unbekannt' }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .forEach(person => {
      const item = document.createElement('li')
      item.className = 'info-item'
      const avatar = document.createElement('div')
      avatar.className = 'info-avatar'
      avatar.style.background = avatarColor(person.id); avatar.dataset.uid = person.id
      avatar.textContent = initialsOf(person.name)
      const name = document.createElement('span')
      name.textContent = person.name
      item.appendChild(avatar)
      item.appendChild(name)
      list.appendChild(item)
    })

  document.getElementById('poll-voters-modal').style.display = 'flex'
}

function closePollVotersModal() {
  document.getElementById('poll-voters-modal').style.display = 'none'
}

// Neue Umfragen und Stimmen im offenen Chat live mithören
function startPollListening() {
  stopPollListening()
  const key = pollChatKey(currentRoom)
  if (!key) return

  pollsChannel = supabaseClient
    .channel('polls:' + key)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'polls', filter: 'chat_key=eq.' + key },
      (payload) => {
        const poll = { ...payload.new, votesByOption: {} }
        pollsMap[poll.id] = poll
        insertPollRow(poll)
      })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'poll_votes' }, (payload) => {
      const row = payload.new || payload.old
      if (!row || !pollsMap[row.poll_id]) return
      const poll = pollsMap[row.poll_id]
      const idx = row.option_index

      if (payload.eventType === 'DELETE') {
        poll.votesByOption[idx] = (poll.votesByOption[idx] || []).filter(id => id !== row.user_id)
      } else {
        if (!poll.votesByOption[idx]) poll.votesByOption[idx] = []
        if (!poll.votesByOption[idx].includes(row.user_id)) poll.votesByOption[idx].push(row.user_id)
      }
      refreshPollCard(row.poll_id)
    })
    .subscribe()
}

function stopPollListening() {
  if (pollsChannel) {
    supabaseClient.removeChannel(pollsChannel)
    pollsChannel = null
  }
}

// ----- Umfrage erstellen/bearbeiten (Pop-up) -----
let pollOptionCount = 0
let editingPollId = null // null = neue Umfrage, sonst die id der gerade bearbeiteten

function openPollModal(pollToEdit) {
  editingPollId = pollToEdit ? pollToEdit.id : null

  document.getElementById('poll-modal-title').textContent = pollToEdit ? 'Umfrage bearbeiten' : 'Umfrage erstellen'
  document.getElementById('poll-submit-btn').textContent = pollToEdit ? 'Speichern' : 'Erstellen'
  document.getElementById('poll-question').value = pollToEdit ? pollToEdit.question : ''
  document.getElementById('poll-multiple').checked = pollToEdit ? !!pollToEdit.allow_multiple : false
  document.getElementById('poll-error').style.display = 'none'
  document.getElementById('poll-options').innerHTML = ''
  pollOptionCount = 0

  if (pollToEdit && pollToEdit.options.length > 0) {
    pollToEdit.options.forEach(text => addPollOption(text))
  } else {
    addPollOption()
    addPollOption()
  }

  document.getElementById('poll-modal').style.display = 'flex'
  applyEmojiImages(document.getElementById('poll-modal'))
}

function closePollModal() {
  document.getElementById('poll-modal').style.display = 'none'
  editingPollId = null
}

function addPollOption(prefillText) {
  const container = document.getElementById('poll-options')
  if (container.children.length >= 10) return

  pollOptionCount++
  const group = document.createElement('div')
  group.className = 'input-group poll-option-input'

  const number = document.createElement('span')
  number.className = 'poll-option-number'
  number.textContent = pollOptionCount
  group.appendChild(number)

  const input = document.createElement('input')
  input.type = 'text'
  input.placeholder = 'Option ' + pollOptionCount
  input.maxLength = 100
  if (prefillText) input.value = prefillText

  group.appendChild(input)

  if (container.children.length >= 2) {
    const removeBtn = document.createElement('button')
    removeBtn.type = 'button'
    removeBtn.className = 'poll-option-remove'
    removeBtn.textContent = '✕'
    removeBtn.setAttribute('aria-label', 'Option entfernen')
    removeBtn.addEventListener('click', () => group.remove())
    group.appendChild(removeBtn)
  }

  container.appendChild(group)
}

async function submitPoll() {
  const errorEl = document.getElementById('poll-error')
  errorEl.style.display = 'none'

  const question = document.getElementById('poll-question').value.trim()
  const options = Array.from(document.querySelectorAll('#poll-options input'))
    .map(i => i.value.trim())
    .filter(Boolean)

  if (!question) { errorEl.textContent = 'Bitte eine Frage eingeben.'; errorEl.style.display = 'block'; return }
  if (options.length < 2) { errorEl.textContent = 'Mindestens 2 Optionen ausfüllen.'; errorEl.style.display = 'block'; return }

  if (editingPollId) {
    // Beim Bearbeiten: weniger Optionen als vorher = bisherige Stimmen auf den weggefallenen
    // Plätzen würden auf die falsche, neue Option zeigen - deshalb werden Stimmen dann zurückgesetzt.
    const existing = pollsMap[editingPollId]
    const votesStillValid = existing && options.length >= existing.options.length
      && existing.options.every((opt, i) => opt === options[i])

    const update = {
      question,
      options,
      allow_multiple: document.getElementById('poll-multiple').checked
    }

    const { data: updated, error } = await supabaseClient
      .from('polls')
      .update(update)
      .eq('id', editingPollId)
      .select()
      .single()

    if (error) {
      errorEl.textContent = 'Konnte nicht gespeichert werden. Bitte nochmal versuchen.'
      errorEl.style.display = 'block'
      return
    }

    closePollModal()
    const votesByOption = votesStillValid ? (existing.votesByOption || {}) : {}
    if (!votesStillValid) {
      await supabaseClient.from('poll_votes').delete().eq('poll_id', editingPollId)
    }
    pollsMap[updated.id] = { ...updated, votesByOption }
    refreshPollCard(updated.id)
    return
  }

  const key = pollChatKey(currentRoom)
  const row = {
    chat_key: key,
    question: question,
    options: options,
    allow_multiple: document.getElementById('poll-multiple').checked,
    created_by: currentUser.id
  }

  const { data: inserted, error } = await supabaseClient.from('polls').insert([row]).select().single()

  if (error) {
    console.error('Umfrage konnte nicht erstellt werden:', error)
    errorEl.textContent = 'Konnte nicht erstellt werden. Bitte nochmal versuchen.'
    errorEl.style.display = 'block'
    return
  }

  closePollModal()
  removeUnreadDivider()
  pollsMap[inserted.id] = { ...inserted, votesByOption: {} }
  insertPollRow(pollsMap[inserted.id])
  document.getElementById('chat-box').scrollTop = document.getElementById('chat-box').scrollHeight
}

// ----- "+"-Menü neben dem Eingabefeld (aktuell nur die Umfrage; Fotos folgen später) -----
let openAttachMenuEl = null

function closeAttachMenu() {
  if (openAttachMenuEl) {
    if (openAttachMenuEl._flyout) openAttachMenuEl._flyout.remove() // das Feld mit Foto / Audio / Dokument
    openAttachMenuEl.remove()
    openAttachMenuEl = null
  }
}

// ===== Dateien senden pausiert (Haken des Admins unter Einstellungen -> Verwaltung) =====
// Gilt für alle: kein Foto, keine Datei, keine Sprachnachricht, solange es z. B. mit Google Drive nicht geht.
// Gespeichert in der Tabelle app_settings (Schlüssel uploads_disabled, dateien-sperre.sql); upload-photo prüft es ebenfalls.
var uploadsDisabled = false
var uploadsFlagAt = 0
const UPLOADS_PAUSED_TEXT = 'Fotos, Dateien und Sprachnachrichten senden geht leider gerade nicht.'

async function loadUploadsDisabled() {
  try {
    const { data, error } = await supabaseClient.from('app_settings').select('value').eq('key', 'uploads_disabled').maybeSingle()
    if (!error) uploadsDisabled = !!(data && (data.value === true || data.value === 'true'))
  } catch (e) {
    // Tabelle fehlt noch oder kein Netz: dann gilt der letzte bekannte Stand
  }
  uploadsFlagAt = Date.now()
  const box = document.getElementById('uploads-paused-toggle')
  if (box) box.checked = uploadsDisabled
}

async function onUploadsPausedToggle() {
  if (!isAdmin()) return
  const box = document.getElementById('uploads-paused-toggle')
  const want = box.checked
  box.checked = !want // bis alles bestätigt und gespeichert ist, bleibt der alte Stand sichtbar
  if (want) {
    const first = await askConfirm('Senden von Fotos, Dateien und Sprachnachrichten für alle sperren?', { okText: 'Weiter', cancelText: 'Abbrechen' })
    if (!first) return
    const second = await askConfirm('Wirklich? Im Plus-Menü steht dann bei „Datei“, dass es gerade nicht geht, und Sprachnachrichten verschwinden, bis du den Haken wieder entfernst.', { okText: 'Ja, sperren', cancelText: 'Abbrechen', danger: true })
    if (!second) return
  }
  const { error } = await supabaseClient.from('app_settings').upsert({ key: 'uploads_disabled', value: want, updated_at: new Date().toISOString() })
  if (error) {
    showToast('Das konnte nicht gespeichert werden: ' + error.message)
    return
  }
  uploadsDisabled = want
  uploadsFlagAt = Date.now()
  box.checked = want
  showToast(want ? 'Dateien senden ist jetzt gesperrt.' : 'Dateien senden ist wieder erlaubt.', 'success')
}

async function toggleAttachMenu(anchorBtn, evt) {
  if (evt) evt.stopPropagation() // sonst schließt der Klick das Menü über den globalen Listener sofort wieder
  if (openAttachMenuEl) { closeAttachMenu(); return }
  if (Date.now() - uploadsFlagAt > 20000) await loadUploadsDisabled() // frischer Stand, falls der Admin inzwischen gesperrt hat
  closeMessageMenu() // sonst bleibt ein offenes Nachrichten-Menü (Rechtsklick) hinter dem Plus-Menü stehen
  closeTextEmojiPicker()

  const menu = document.createElement('div')
  menu.className = 'msg-menu attach-menu'
  menu.addEventListener('click', e => e.stopPropagation())

  // Menüpunkt mit Beschriftung und (optional) einer kleinen grauen Zeile darunter
  const addItem = (label, onClick, hint, parent = menu) => {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'msg-menu-item'
    const labelEl = document.createElement('span')
    labelEl.className = 'menu-label'
    labelEl.textContent = label
    item.appendChild(labelEl)
    if (hint) {
      const hintEl = document.createElement('span')
      hintEl.className = 'menu-hint'
      hintEl.textContent = hint
      item.appendChild(hintEl)
    }
    item.addEventListener('click', onClick)
    parent.appendChild(item)
    return item
  }

  // "Datei" ist ein ganz normaler Listeneintrag ohne Pfeil. Hält man darauf (am PC: Maus eine Sekunde darauf lassen) oder tippt man,
  // geht links daneben ein eigenes kleines Feld mit Foto, Audio und Dokument auf; in der Liste verschiebt sich nichts.
  // Ist links zu wenig Platz (schmales Handy), steht das Feld stattdessen direkt über dem Menü.
  const HOVER_OPEN_MS = 1000
  const addFileGroup = () => {
    let flyout = null
    let hoverTimer = null
    let leaveTimer = null

    const toggle = addItem('Datei', () => { if (flyout) closeFlyout(); else openFlyout() })
    toggle.classList.add('has-sub')
    toggle.setAttribute('aria-haspopup', 'true')
    toggle.setAttribute('aria-expanded', 'false')

    const closeFlyout = () => {
      clearTimeout(hoverTimer)
      clearTimeout(leaveTimer)
      if (flyout) { flyout.remove(); flyout = null; menu._flyout = null }
      toggle.classList.remove('open')
      toggle.setAttribute('aria-expanded', 'false')
    }
    menu._closeFlyout = closeFlyout

    const openFlyout = () => {
      if (flyout) return
      flyout = document.createElement('div')
      flyout.className = 'msg-menu attach-flyout'
      flyout.addEventListener('click', e => e.stopPropagation())
      const addSub = (label, hint, run) => addItem(label, () => { closeAttachMenu(); run() }, hint, flyout)
      addSub('Foto', 'Aufnehmen oder aus der Galerie wählen', () => startPhotoFlow(undefined))
      addSub('Audio', 'MP3, M4A, WAV · bis 50 MB', () => startAudioFlow())
      addSub('Dokument', 'PDF, Word, Excel, PowerPoint, TXT, CSV · bis 50 MB', () => startFileFlow())

      flyout.style.visibility = 'hidden'
      menu.parentElement.appendChild(flyout)
      menu._flyout = flyout

      const container = flyout.offsetParent || menu.parentElement
      const room = menu.getBoundingClientRect().left - 10
      if (room >= 160) {
        flyout.style.width = Math.min(230, room - 6) + 'px'
        flyout.style.right = (container.clientWidth - menu.offsetLeft + 6) + 'px'
        flyout.style.top = (menu.offsetTop + toggle.offsetTop) + 'px'
        flyout.style.bottom = 'auto'
      } else {
        flyout.style.width = Math.min(230, menu.offsetWidth + 40) + 'px'
        flyout.style.right = (container.clientWidth - menu.offsetLeft - menu.offsetWidth) + 'px'
        flyout.style.bottom = (container.clientHeight - menu.offsetTop + 6) + 'px'
        flyout.style.top = 'auto'
      }
      flyout.style.visibility = ''

      flyout.addEventListener('mouseenter', () => clearTimeout(leaveTimer))
      flyout.addEventListener('mouseleave', () => { leaveTimer = setTimeout(closeFlyout, 250) })
      toggle.classList.add('open')
      toggle.setAttribute('aria-expanded', 'true')
    }

    if (window.matchMedia('(hover: hover)').matches) {
      toggle.addEventListener('mouseenter', () => {
        clearTimeout(leaveTimer)
        if (!flyout) hoverTimer = setTimeout(openFlyout, HOVER_OPEN_MS)
      })
      toggle.addEventListener('mouseleave', () => {
        clearTimeout(hoverTimer)
        if (flyout) leaveTimer = setTimeout(closeFlyout, 250)
      })
    }
  }

  if (!isPhotoBlockedSelf()) { // wer keine Fotos senden darf, bekommt "Datei" und die Sprachnachricht gar nicht erst
    if (uploadsDisabled) {
      // Gesperrt: "Datei" bleibt sichtbar, sagt aber, dass es gerade nicht geht; Sprachnachricht fehlt ganz
      addItem('Datei', () => showToast(UPLOADS_PAUSED_TEXT), 'Geht leider gerade nicht').classList.add('is-paused')
    } else {
      addFileGroup()
      addItem('Sprachnachricht', () => { closeAttachMenu(); startVoiceFlow() })
    }
  }
  addItem('Umfrage', () => { closeAttachMenu(); openPollModal() })
  addItem('Einladung', () => { closeAttachMenu(); openInviteModal() })
  addItem('Formatierung', () => { closeAttachMenu(); openFormatHelp() })
  // Geht die Maus auf einen anderen Menüpunkt, geht das Feld wieder zu
  menu.querySelectorAll(':scope > .msg-menu-item').forEach(item => {
    if (!item.classList.contains('has-sub')) item.addEventListener('mouseenter', () => { if (menu._closeFlyout) menu._closeFlyout() })
  })

  anchorBtn.parentElement.appendChild(menu)
  applyEmojiImages(menu)
  openAttachMenuEl = menu
}

document.addEventListener('click', closeAttachMenu)

// ===== Hilfe: Textformatierung =====
// Pop-up aus dem Plus-Menü: links steht, was man tippt, rechts, wie es in der Nachricht aussieht (mit derselben Funktion, die
// auch die Nachrichten darstellt). Darunter ein Feld zum Ausprobieren mit Live-Vorschau und die Tasten für den PC.
const FORMAT_HELP_EXAMPLES = [
  '*fett*',
  '_kursiv_',
  '~durchgestrichen~',
  '`Code`',
  '```\nCode über\nmehrere Zeilen\n```',
  '- Äpfel\n- Birnen',
  '1. Erst das\n2. Dann das',
  '> Ein Zitat'
]
const FORMAT_HELP_KEYS = [
  ['Umschalt + Enter', 'neue Zeile (am Handy reicht Enter)'],
  ['Enter', 'senden (am Handy der Pfeil ➤)'],
  ['Strg + B', 'fett'],
  ['Strg + I', 'kursiv'],
  ['Strg + Umschalt + X', 'durchgestrichen'],
  ['Strg + E', 'Code']
]
let formatHelpBuilt = false

function renderFormatPreview(container, text) {
  container.textContent = ''
  appendFormattedText(container, text)
  applyEmojiImages(container)
}

function buildFormatHelp() {
  const list = document.getElementById('format-help-list')
  FORMAT_HELP_EXAMPLES.forEach(example => {
    const row = document.createElement('div')
    row.className = 'format-help-row'
    const typed = document.createElement('div')
    typed.className = 'format-typed'
    typed.textContent = example
    const shown = document.createElement('div')
    shown.className = 'format-shown'
    renderFormatPreview(shown, example)
    row.append(typed, shown)
    list.appendChild(row)
  })

  const keys = document.getElementById('format-help-keys')
  FORMAT_HELP_KEYS.forEach(([combo, what]) => {
    const row = document.createElement('div')
    row.className = 'format-keys-row'
    const kbd = document.createElement('kbd')
    kbd.textContent = combo
    const label = document.createElement('span')
    label.textContent = what
    row.append(kbd, label)
    keys.appendChild(row)
  })

  const tryInput = document.getElementById('format-try')
  const tryPreview = document.getElementById('format-try-preview')
  tryInput.addEventListener('input', () => renderFormatPreview(tryPreview, tryInput.value))
  formatHelpBuilt = true
}

function onFormatHelpKey(e) {
  if (e.key === 'Escape') closeFormatHelp()
}

function openFormatHelp() {
  if (!formatHelpBuilt) buildFormatHelp()
  document.getElementById('format-modal').style.display = 'flex'
  document.addEventListener('keydown', onFormatHelpKey)
}

function closeFormatHelp() {
  document.getElementById('format-modal').style.display = 'none'
  document.removeEventListener('keydown', onFormatHelpKey)
}

// ===== Sprachnachricht =====
// Plus -> "Sprachnachricht": aufnehmen (höchstens 2 Minuten), anhören, senden. Das Fenster sitzt unten wie ein Aufnahmefeld.
// Beim Aufnehmen zeigt eine selbst gezeichnete Wellenform (Striche, die mit der Lautstärke größer und kleiner werden), was das
// Mikrofon hört; danach gibt es einen eigenen Abspiel-Knopf mit derselben Wellenform (kein Browser-Player).
// Aufgenommen wird mit dem Browser (MediaRecorder), zum Senden wird die Aufnahme in eine kleine WAV-Datei (mono, 16 kHz, ca. 2 MB
// pro Minute) umgewandelt. WAV nehmen die Edge Functions "upload-photo" und "get-photo" schon an und jeder Browser spielt es ab.
// Gesendet wird sie als ganz normale Audio-Nachricht (sendAudioMessage) und lebt so lange wie alle anderen Nachrichten.
const VOICE_MAX_SECONDS = 120
const VOICE_MIN_SECONDS = 1
const VOICE_SAMPLE_RATE = 16000
const VOICE_LEVEL_INTERVAL_MS = 80
const VOICE_BAR_WIDTH = 3
const VOICE_BAR_GAP = 3
const VOICE_ICON_PLAY = '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>'
const VOICE_ICON_PAUSE = '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>'

let voiceState = 'idle' // idle | recording | recorded | sending
let voiceRecorder = null
let voiceStream = null
let voiceChunks = []
let voiceBlob = null
let voiceTimer = null
let voiceStartedAt = 0
let voiceCancelled = false
let voicePreviewUrl = null
let voiceAudioCtx = null
let voiceAnalyser = null
let voiceLevels = []   // Lautstärke (0 bis 1) alle 80 ms
let voiceDuration = 0  // Länge der fertigen Aufnahme in Sekunden
let voicePlayer = null
let voicePlayRaf = 0

function voiceSupported() {
  return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder &&
    (window.AudioContext || window.webkitAudioContext))
}

function startVoiceFlow() {
  if (!currentUser || isAdmin() || currentRoom.type === 'dm-view') return
  if (uploadsDisabled) { showToast(UPLOADS_PAUSED_TEXT); return }
  if (isPhotoBlockedSelf()) { showToast('Du darfst im Moment keine Fotos, Audios und Dateien senden.'); return }
  if (editingMessageId) { showToast('Schließe zuerst das Bearbeiten ab.'); return }
  if (!navigator.onLine) { showToast('Keine Internetverbindung.'); return }
  if (audioSending) { showToast('Es wird gerade noch etwas gesendet.'); return }
  if (!voiceSupported()) { showToast('Dein Browser kann keine Sprachnachrichten aufnehmen.'); return }
  resetVoice()
  document.getElementById('voice-modal').style.display = 'flex'
  setVoiceState('idle')
}

function formatVoiceTime(seconds) {
  const whole = Math.max(0, Math.floor(seconds))
  return Math.floor(whole / 60) + ':' + String(whole % 60).padStart(2, '0')
}

function releaseVoiceStream() {
  if (voiceStream) voiceStream.getTracks().forEach(t => t.stop())
  voiceStream = null
}

function closeVoiceAudioContext() {
  voiceAnalyser = null
  if (voiceAudioCtx) { try { voiceAudioCtx.close() } catch (e) { /* schon zu */ } }
  voiceAudioCtx = null
}

// Alles zurücksetzen: Aufnahme abbrechen, Mikrofon freigeben, Wiedergabe stoppen, Vorschau wegräumen
function resetVoice() {
  clearInterval(voiceTimer)
  voiceTimer = null
  if (voiceRecorder && voiceRecorder.state !== 'inactive') {
    voiceCancelled = true
    try { voiceRecorder.stop() } catch (e) { /* schon gestoppt */ }
  }
  voiceRecorder = null
  releaseVoiceStream()
  closeVoiceAudioContext()
  cancelAnimationFrame(voicePlayRaf)
  if (voicePlayer) { voicePlayer.pause(); voicePlayer = null }
  voiceChunks = []
  voiceBlob = null
  voiceLevels = []
  voiceDuration = 0
  if (voicePreviewUrl) URL.revokeObjectURL(voicePreviewUrl)
  voicePreviewUrl = null
}

function closeVoiceModal() {
  resetVoice()
  voiceState = 'idle'
  document.getElementById('voice-modal').style.display = 'none'
}

// ----- Wellenform (selbst gezeichnet auf einer Zeichenfläche) -----
function voiceColor(name, fallback) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
}

function voiceBarCount() {
  const width = document.getElementById('voice-wave').clientWidth || 240
  return Math.max(8, Math.floor((width + VOICE_BAR_GAP) / (VOICE_BAR_WIDTH + VOICE_BAR_GAP)))
}

// Beim Aufnehmen: die jüngsten Werte, der neueste ganz rechts (links wird mit leisen Strichen aufgefüllt)
function voiceLiveBars(count) {
  const recent = voiceLevels.slice(-count)
  return new Array(count - recent.length).fill(0).concat(recent)
}

// Nach der Aufnahme: die ganze Aufnahme auf die Breite verteilt (je Strich der lauteste Wert), so laut wie nötig gestreckt
function voiceStaticBars(count) {
  if (voiceLevels.length === 0) return new Array(count).fill(0)
  const bars = []
  for (let i = 0; i < count; i++) {
    const from = Math.floor((i * voiceLevels.length) / count)
    const to = Math.max(from + 1, Math.floor(((i + 1) * voiceLevels.length) / count))
    let peak = 0
    for (let j = from; j < to && j < voiceLevels.length; j++) peak = Math.max(peak, voiceLevels[j])
    bars.push(peak)
  }
  const loudest = Math.max(...bars, 0.25)
  return bars.map(v => v / loudest)
}

// progress: 0 bis 1 = beim Abspielen der schon gespielte Teil in Akzentfarbe, der Rest grau; ohne Angabe: laute Striche in Akzentfarbe
function drawVoiceWave(bars, progress) {
  const canvas = document.getElementById('voice-wave')
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  if (!width || !height) return
  const dpr = window.devicePixelRatio || 1
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
  }
  const ctx = canvas.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)
  ctx.lineCap = 'round'
  ctx.lineWidth = VOICE_BAR_WIDTH
  const accent = voiceColor('--accent', '#4ea3e0')
  const quiet = voiceColor('--text-secondary', '#7d8b99')
  const step = VOICE_BAR_WIDTH + VOICE_BAR_GAP
  const total = bars.length * step - VOICE_BAR_GAP
  const startX = Math.max(0, width - total) + VOICE_BAR_WIDTH / 2
  for (let i = 0; i < bars.length; i++) {
    const level = Math.max(0, Math.min(1, bars[i]))
    const barHeight = Math.max(VOICE_BAR_WIDTH, level * (height - 4))
    const x = startX + i * step
    const top = (height - barHeight) / 2 + VOICE_BAR_WIDTH / 2
    const bottom = (height + barHeight) / 2 - VOICE_BAR_WIDTH / 2
    ctx.strokeStyle = typeof progress === 'number' ? (i / bars.length < progress ? accent : quiet) : (level > 0.02 ? accent : quiet)
    ctx.beginPath()
    ctx.moveTo(x, top)
    ctx.lineTo(x, Math.max(top, bottom))
    ctx.stroke()
  }
}

function setVoiceTimeText(text, recording) {
  const el = document.getElementById('voice-time')
  el.textContent = text
  el.classList.toggle('recording', !!recording)
}

function redrawVoice() {
  if (document.getElementById('voice-modal').style.display === 'none') return
  const count = voiceBarCount()
  if (voiceState === 'recording') drawVoiceWave(voiceLiveBars(count))
  else if (voiceState === 'recorded' || voiceState === 'sending') {
    const progress = voicePlayer && !voicePlayer.paused && voiceDuration > 0 ? voicePlayer.currentTime / voiceDuration : undefined
    drawVoiceWave(voiceStaticBars(count), progress)
  } else drawVoiceWave(new Array(count).fill(0))
}
window.addEventListener('resize', redrawVoice)

// ----- Knöpfe und Zustände -----
function voiceButton(label, className, onClick, disabled) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = className
  btn.textContent = label
  btn.disabled = !!disabled
  if (onClick) btn.addEventListener('click', onClick)
  return btn
}

function setVoiceState(state) {
  voiceState = state
  const status = document.getElementById('voice-status')
  const play = document.getElementById('voice-play')
  const actions = document.getElementById('voice-actions')
  actions.textContent = ''
  play.style.display = state === 'recorded' || state === 'sending' ? 'flex' : 'none'
  play.innerHTML = VOICE_ICON_PLAY
  play.disabled = state === 'sending'

  if (state === 'idle') {
    status.textContent = 'Tippe auf „Aufnehmen“ und sprich. Du kannst bis zu ' + formatVoiceTime(VOICE_MAX_SECONDS) + ' Minuten aufnehmen.'
    setVoiceTimeText('0:00 / ' + formatVoiceTime(VOICE_MAX_SECONDS))
    actions.append(
      voiceButton('Abbrechen', 'modal-cancel', closeVoiceModal),
      voiceButton('Aufnehmen', 'modal-confirm', startVoiceRecording)
    )
  } else if (state === 'recording') {
    status.textContent = 'Aufnahme läuft …'
    actions.append(
      voiceButton('Abbrechen', 'modal-cancel', closeVoiceModal),
      voiceButton('Stopp', 'modal-confirm', stopVoiceRecording)
    )
  } else if (state === 'recorded') {
    status.textContent = 'Hör sie dir an. Dann senden oder neu aufnehmen.'
    setVoiceTimeText(formatVoiceTime(voiceDuration))
    actions.append(
      voiceButton('Abbrechen', 'modal-cancel', closeVoiceModal),
      voiceButton('Neu aufnehmen', 'modal-cancel', () => { resetVoice(); setVoiceState('idle') }),
      voiceButton('Senden', 'modal-confirm', sendVoiceMessage)
    )
  } else if (state === 'sending') {
    status.textContent = 'Wird vorbereitet …'
    actions.append(
      voiceButton('Abbrechen', 'modal-cancel', null, true),
      voiceButton('Senden', 'modal-confirm', null, true)
    )
  }
  redrawVoice()
}

// ----- Aufnehmen -----
function voiceTick() {
  const elapsed = (Date.now() - voiceStartedAt) / 1000
  let level = 0
  if (voiceAnalyser) {
    const samples = new Uint8Array(voiceAnalyser.fftSize)
    voiceAnalyser.getByteTimeDomainData(samples)
    let sum = 0
    for (let i = 0; i < samples.length; i++) {
      const x = (samples[i] - 128) / 128
      sum += x * x
    }
    // Wurzel zweimal: leises Sprechen soll schon sichtbar ausschlagen, Rauschen kaum
    level = Math.min(1, Math.sqrt(Math.sqrt(sum / samples.length)) * 1.15)
  }
  voiceLevels.push(level)
  drawVoiceWave(voiceLiveBars(voiceBarCount()))
  setVoiceTimeText(formatVoiceTime(elapsed) + ' / ' + formatVoiceTime(VOICE_MAX_SECONDS), true)
  if (elapsed >= VOICE_MAX_SECONDS) stopVoiceRecording()
}

async function startVoiceRecording() {
  // Der Audio-Kontext wird gleich beim Tippen angelegt (manche Browser erlauben das nur direkt nach einer Berührung)
  const AudioCtx = window.AudioContext || window.webkitAudioContext
  const audioCtx = new AudioCtx()
  try {
    voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true })
  } catch (e) {
    try { audioCtx.close() } catch (err) { /* egal */ }
    showToast('Kein Zugriff auf das Mikrofon. Bitte in den Einstellungen des Browsers erlauben.')
    return
  }
  try {
    if (audioCtx.state === 'suspended') await audioCtx.resume()
    voiceAnalyser = audioCtx.createAnalyser()
    voiceAnalyser.fftSize = 1024
    audioCtx.createMediaStreamSource(voiceStream).connect(voiceAnalyser)
    voiceAudioCtx = audioCtx
  } catch (e) {
    voiceAnalyser = null // ohne Wellenform geht es trotzdem
    voiceAudioCtx = audioCtx
  }
  voiceChunks = []
  voiceLevels = []
  voiceCancelled = false
  const recorder = new MediaRecorder(voiceStream)
  voiceRecorder = recorder
  recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) voiceChunks.push(e.data) }
  recorder.onstop = () => {
    const seconds = (Date.now() - voiceStartedAt) / 1000
    releaseVoiceStream()
    closeVoiceAudioContext()
    if (voiceCancelled || recorder !== voiceRecorder) return
    const blob = new Blob(voiceChunks, { type: recorder.mimeType || 'audio/webm' })
    if (seconds < VOICE_MIN_SECONDS || blob.size < 500) {
      showToast('Die Aufnahme war zu kurz.')
      voiceLevels = []
      setVoiceState('idle')
      return
    }
    voiceBlob = blob
    voiceDuration = seconds
    voicePreviewUrl = URL.createObjectURL(blob)
    setVoiceState('recorded')
  }
  voiceStartedAt = Date.now()
  recorder.start()
  setVoiceState('recording')
  voiceTimer = setInterval(voiceTick, VOICE_LEVEL_INTERVAL_MS)
}

function stopVoiceRecording() {
  clearInterval(voiceTimer)
  voiceTimer = null
  if (voiceRecorder && voiceRecorder.state !== 'inactive') voiceRecorder.stop()
}

// ----- Anhören (eigener Knopf, keine Browser-Leiste) -----
function voicePlayLoop() {
  if (!voicePlayer || voicePlayer.paused) return
  const progress = voiceDuration > 0 ? Math.min(1, voicePlayer.currentTime / voiceDuration) : 0
  drawVoiceWave(voiceStaticBars(voiceBarCount()), progress)
  setVoiceTimeText(formatVoiceTime(voicePlayer.currentTime) + ' / ' + formatVoiceTime(voiceDuration))
  voicePlayRaf = requestAnimationFrame(voicePlayLoop)
}

function toggleVoicePlayback() {
  if (!voiceBlob || !voicePreviewUrl || voiceState !== 'recorded') return
  if (!voicePlayer) {
    const player = new Audio(voicePreviewUrl)
    voicePlayer = player
    const playButton = document.getElementById('voice-play')
    player.addEventListener('play', () => { playButton.innerHTML = VOICE_ICON_PAUSE; voicePlayLoop() })
    player.addEventListener('pause', () => { playButton.innerHTML = VOICE_ICON_PLAY; cancelAnimationFrame(voicePlayRaf) })
    player.addEventListener('ended', () => {
      playButton.innerHTML = VOICE_ICON_PLAY
      cancelAnimationFrame(voicePlayRaf)
      player.currentTime = 0
      setVoiceTimeText(formatVoiceTime(voiceDuration))
      drawVoiceWave(voiceStaticBars(voiceBarCount()))
    })
  }
  if (voicePlayer.paused) {
    const started = voicePlayer.play()
    if (started && started.catch) started.catch(() => showToast('Das Abspielen klappt hier nicht.'))
  } else {
    voicePlayer.pause()
  }
}

// ----- Umwandeln und Senden -----
// Aufnahme (beliebiges Format des Browsers) -> WAV, mono, 16 kHz
async function voiceBlobToWav(blob) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext
  const ctx = new AudioCtx()
  try {
    const raw = await blob.arrayBuffer()
    const decoded = await new Promise((resolve, reject) => ctx.decodeAudioData(raw, resolve, reject))
    const length = Math.max(1, Math.ceil(decoded.duration * VOICE_SAMPLE_RATE))
    const offline = new OfflineCtx(1, length, VOICE_SAMPLE_RATE)
    const source = offline.createBufferSource()
    source.buffer = decoded
    source.connect(offline.destination)
    source.start()
    const rendered = await offline.startRendering()
    return encodeWav(rendered.getChannelData(0), VOICE_SAMPLE_RATE)
  } finally {
    if (ctx.close) ctx.close()
  }
}

// 16-Bit-PCM-WAV (mono) aus Fließkomma-Samples
function encodeWav(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(buffer)
  const writeText = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)) }
  writeText(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  writeText(8, 'WAVE')
  writeText(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeText(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true)
  }
  return new Blob([buffer], { type: 'audio/wav' })
}

async function sendVoiceMessage() {
  if (voiceState !== 'recorded' || !voiceBlob) return
  if (voicePlayer) voicePlayer.pause()
  setVoiceState('sending')
  let file
  // Name wie eine Datei, mit Datum und Uhrzeit: "Sprachnachricht 2026-10-21 14-32.wav"
  const now = new Date()
  const two = (n) => String(n).padStart(2, '0')
  const fileName = 'Sprachnachricht ' + now.getFullYear() + '-' + two(now.getMonth() + 1) + '-' + two(now.getDate()) +
    ' ' + two(now.getHours()) + '-' + two(now.getMinutes()) + '.wav'
  try {
    const wav = await voiceBlobToWav(voiceBlob)
    file = new File([wav], fileName, { type: 'audio/wav' })
  } catch (e) {
    console.error('Sprachnachricht umwandeln:', e)
    showToast('Die Sprachnachricht konnte nicht vorbereitet werden.')
    setVoiceState('recorded')
    return
  }
  closeVoiceModal()
  await sendAudioMessage(file, fileName)
}

// ===== Einladungs-Karte =====
// Eine Einladung (z. B. zum Geburtstag) ist eine ganz normale Textnachricht mit festem Aufbau - in der Datenbank ändert sich
// nichts. Erkennt renderMessage diesen Aufbau, zeigt es statt des Textes eine Karte. Überall, wo die Karte nicht erkannt wird
// (Push-Meldung, Suche), bleibt der Text gut lesbar. Aufbau:
//   🎉 Einladung: <Titel>
//   📅 Wann: <Datum und Uhrzeit, ggf. "von 15 bis 17 Uhr">
//   📍 Wo: <Ort>          (optional)
//   📝 <Hinweis>          (optional, darf mehrere Zeilen haben)
function parseInvitation(text) {
  const HEAD = '🎉 Einladung: '
  const WHEN = '📅 Wann: '
  const WHERE = '📍 Wo: '
  const NOTE = '📝 '
  if (!text || text.indexOf(HEAD) !== 0) return null

  const lines = text.split('\n')
  const title = lines[0].slice(HEAD.length).trim()
  let when = ''
  let where = ''
  let note = null
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (note !== null) { note += '\n' + line; continue }
    if (line.indexOf(WHEN) === 0) when = line.slice(WHEN.length).trim()
    else if (line.indexOf(WHERE) === 0) where = line.slice(WHERE.length).trim()
    else if (line.indexOf(NOTE) === 0) note = line.slice(NOTE.length)
    else return null // unbekannter Aufbau: ganz normaler Text
  }
  if (!title || !when) return null
  return { title, when, where, note: (note || '').trim() }
}

// "2026-10-25" + "15:00" -> "Sonntag, 25. Oktober um 15 Uhr"
// Mit Ende ("17:30" als dritter Wert): "Sonntag, 25. Oktober von 15 bis 17:30 Uhr"
function formatInviteWhen(dateStr, timeStr, endStr) {
  let dayPart = ''
  if (dateStr) {
    const d = new Date(dateStr + 'T12:00:00')
    if (!isNaN(d.getTime())) {
      const opts = { weekday: 'long', day: 'numeric', month: 'long' }
      if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric'
      dayPart = d.toLocaleDateString('de-DE', opts)
    }
  }
  const clock = (t) => {
    const [h, m] = t.split(':')
    return m === '00' ? String(Number(h)) : Number(h) + ':' + m
  }
  let timePart = ''
  let range = false
  if (timeStr && endStr) {
    timePart = 'von ' + clock(timeStr) + ' bis ' + clock(endStr) + ' Uhr'
    range = true
  } else if (timeStr) {
    timePart = clock(timeStr) + ' Uhr'
  }
  if (dayPart && timePart) return dayPart + (range ? ' ' : ' um ') + timePart
  return dayPart || timePart
}

const GERMAN_MONTHS = ['januar', 'februar', 'märz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember']

function parseInviteWhen(str) {
  if (!str) return null
  const m = /^[^,]+,\s*(\d{1,2})\.\s*([A-Za-zÄÖÜäöü]+)\s*(\d{4})?(?:\s+(?:um\s+(\d{1,2})(?::(\d{2}))?\s*Uhr|von\s+(\d{1,2})(?::(\d{2}))?\s*bis\s+(\d{1,2})(?::(\d{2}))?\s*Uhr))?$/.exec(str.trim())
  if (!m) return null
  const monthIdx = GERMAN_MONTHS.indexOf(m[2].toLowerCase())
  if (monthIdx === -1) return null
  const day = m[1].padStart(2, '0')
  const month = String(monthIdx + 1).padStart(2, '0')
  const year = m[3] || String(new Date().getFullYear())
  let time = '', timeEnd = ''
  if (m[4] !== undefined) time = m[4].padStart(2, '0') + ':' + (m[5] || '00')
  else if (m[6] !== undefined) {
    time = m[6].padStart(2, '0') + ':' + (m[7] || '00')
    timeEnd = m[8].padStart(2, '0') + ':' + (m[9] || '00')
  }
  return { date: year + '-' + month + '-' + day, time, timeEnd }
}

function buildInvitationCard(inv) {
  const card = document.createElement('div')
  card.className = 'invite-card'

  // Kopf mit Farbverlauf (Einladung + Titel), darunter der Körper mit Datum, Uhrzeit, Ort und Hinweis
  const head = document.createElement('div')
  head.className = 'invite-card-head'
  const label = document.createElement('div')
  label.className = 'invite-card-label'
  label.textContent = '🎉 Einladung'
  head.appendChild(label)
  const title = document.createElement('div')
  title.className = 'invite-card-title'
  title.textContent = inv.title
  head.appendChild(title)
  card.appendChild(head)

  const body = document.createElement('div')
  body.className = 'invite-card-body'
  card.appendChild(body)

  const addRow = (icon, key, value) => {
    if (!value) return
    const row = document.createElement('div')
    row.className = 'invite-card-row'
    const iconEl = document.createElement('span')
    iconEl.className = 'invite-card-icon'
    iconEl.textContent = icon
    const box = document.createElement('div')
    box.className = 'invite-card-value'
    const keyEl = document.createElement('span')
    keyEl.className = 'invite-card-key'
    keyEl.textContent = key
    const valEl = document.createElement('span')
    appendTextWithLinks(valEl, value)
    box.appendChild(keyEl)
    box.appendChild(valEl)
    row.appendChild(iconEl)
    row.appendChild(box)
    body.appendChild(row)
  }
  // Gespeichert ist nur "Freitag, 30. Oktober um 17 Uhr" bzw. "... von 17 bis 22 Uhr" - für die Karte in Datum und Uhrzeit teilen
  let dateText = inv.when
  let timeText = ''
  const whenMatch = /^(.*?) (?:um|von) (\d.*)$/.exec(inv.when)
  if (whenMatch) { dateText = whenMatch[1]; timeText = whenMatch[2] }
  addRow('📅', 'Datum', dateText)
  addRow('🕐', 'Uhrzeit', timeText)
  addRow('📍', 'Ort', inv.where)

  if (inv.note) {
    const noteEl = document.createElement('div')
    noteEl.className = 'invite-card-note'
    appendTextWithLinks(noteEl, inv.note)
    body.appendChild(noteEl)
  }
  return card
}

let inviteCardSending = false
let editingInvitationId = null // gesetzt, solange gerade eine bestehende Einladung bearbeitet wird statt eine neue erstellt

function openInviteModal() {
  editingInvitationId = null
  ;['invite-card-name', 'invite-date', 'invite-time', 'invite-time-end', 'invite-where', 'invite-note'].forEach(id => {
    document.getElementById(id).value = ''
  })
  document.getElementById('invite-error').style.display = 'none'
  document.getElementById('invite-submit-btn').disabled = false
  document.getElementById('invite-submit-btn').textContent = 'Senden'
  document.getElementById('invite-modal-title').textContent = 'Einladung erstellen'
  document.getElementById('invite-modal').style.display = 'flex'
}

// Innerhalb der 15-Minuten-Bearbeitungszeit eine bereits gesendete Einladung noch einmal öffnen, falls man sich
// vertippt hat: dieselbe Maske wie beim Erstellen, nur vorausgefüllt und mit "Speichern" statt "Senden".
function startEditingInvitation(msg, inv) {
  if (!withinEditWindow(msg.created_at)) {
    editWindowExpiredToast()
    return
  }
  const parsedWhen = parseInviteWhen(inv.when) || { date: '', time: '', timeEnd: '' }
  document.getElementById('invite-card-name').value = inv.title
  document.getElementById('invite-date').value = parsedWhen.date
  document.getElementById('invite-time').value = parsedWhen.time
  document.getElementById('invite-time-end').value = parsedWhen.timeEnd
  document.getElementById('invite-where').value = inv.where
  document.getElementById('invite-note').value = inv.note
  document.getElementById('invite-error').style.display = 'none'
  document.getElementById('invite-submit-btn').disabled = false
  document.getElementById('invite-submit-btn').textContent = 'Speichern'
  document.getElementById('invite-modal-title').textContent = 'Einladung bearbeiten'
  editingInvitationId = msg.id
  document.getElementById('invite-modal').style.display = 'flex'
}

function closeInviteModal() {
  editingInvitationId = null
  document.getElementById('invite-modal').style.display = 'none'
}

async function submitInvitation() {
  if (inviteCardSending || !currentUser || isAdmin()) return
  const isEdit = !!editingInvitationId
  if (!isEdit && currentRoom.type !== 'group' && currentRoom.type !== 'dm') return

  const title = document.getElementById('invite-card-name').value.trim()
  const date = document.getElementById('invite-date').value
  const time = document.getElementById('invite-time').value
  const timeEnd = document.getElementById('invite-time-end').value
  const where = document.getElementById('invite-where').value.trim()
  const note = document.getElementById('invite-note').value.trim()

  const errorEl = document.getElementById('invite-error')
  errorEl.style.display = 'none'
  // Fehler rot im Pop-up UND als Meldung oben, damit man sie auf dem Handy nicht übersieht
  const fail = (msg) => { errorEl.textContent = msg; errorEl.style.display = ''; showToast(msg) }
  if (!title) return fail('Bitte gib einen Titel ein.')
  if (!date) return fail('Bitte wähle ein Datum aus.')
  if (timeEnd && !time) return fail('Bitte trag auch die Anfangsuhrzeit ein.')
  if (timeEnd && timeEnd === time) return fail('Anfang und Ende sind dieselbe Uhrzeit.')

  // Zeilenumbrüche im Titel/Ort würden den Aufbau zerstören
  const oneLine = (t) => t.replace(/\s*\n+\s*/g, ' ')
  const lines = ['🎉 Einladung: ' + oneLine(title), '📅 Wann: ' + formatInviteWhen(date, time, timeEnd)]
  if (where) lines.push('📍 Wo: ' + oneLine(where))
  if (note) lines.push('📝 ' + note)
  const text = lines.join('\n')

  const btn = document.getElementById('invite-submit-btn')
  inviteCardSending = true
  btn.disabled = true

  if (isEdit) {
    // Die Zeit kann während des Bearbeitens abgelaufen sein
    const row = document.querySelector(`#chat-box [data-id="${editingInvitationId}"]`)
    if (row && row.dataset.createdAt && !withinEditWindow(row.dataset.createdAt)) {
      inviteCardSending = false
      btn.disabled = false
      editWindowExpiredToast()
      closeInviteModal()
      return
    }
    const { data, error } = await supabaseClient
      .from(currentTable())
      .update({ text: text, edited_at: new Date().toISOString() })
      .eq('id', editingInvitationId)
      .select()
    inviteCardSending = false
    btn.disabled = false

    if (error) {
      return fail('Speichern fehlgeschlagen: ' + error.message)
    }
    if (!data || data.length === 0) {
      return fail('Bearbeiten nicht erlaubt.')
    }
    closeInviteModal()
    try {
      updateMessageElement(data[0])
    } catch (e) {
      console.error('Einladung konnte nicht neu angezeigt werden:', e)
    }
    return
  }

  const row = { sender_id: currentUser.id, text: text }
  if (currentRoom.type === 'dm') row.recipient_id = currentRoom.userId
  else row.group_key = currentRoom.groupKey || null

  const { data: inserted, error } = await supabaseClient
    .from(currentTable())
    .insert([row])
    .select('*, profiles!sender_id(display_name)')
    .single()
  inviteCardSending = false
  btn.disabled = false

  if (error) {
    await handleSendError(error)
    return
  }
  closeInviteModal()
  removeUnreadDivider()
  renderMessage(inserted)
}

// ===== Fotos =====
// Ablauf: Plus -> "Foto" -> Hinweis auf SwissTransfer -> Foto aussuchen -> Vorschau (mit "HD"-Schalter und optionaler
// Bildunterschrift) -> Senden. Das Foto wird im Browser verkleinert und an die Edge Function "upload-photo" geschickt,
// die es privat in Google Drive ablegt. In der Nachricht stehen nur die Drive-Datei-IDs (photo_id = Foto,
// photo_thumb_id = kleine Vorschau). Angezeigt wird über die Edge Function "get-photo", die vorher prüft, ob man den Chat sehen darf.
const PHOTO_MAX_EDGE = 1600           // Standard: längste Seite in Pixeln
const PHOTO_QUALITY = 0.8
const PHOTO_MAX_BYTES = 1.5 * 1024 * 1024
const PHOTO_HD_MAX_EDGE = 4096        // HD: nur begrenzt, nicht im Original (spart Speicher und Zeit)
const PHOTO_HD_QUALITY = 0.92
const PHOTO_HD_MAX_BYTES = 8 * 1024 * 1024
const PHOTO_THUMB_EDGE = 480
const PHOTO_THUMB_QUALITY = 0.72
const PHOTO_THUMB_MAX_BYTES = 200 * 1024
const PHOTO_INPUT_MAX_BYTES = 40 * 1024 * 1024 // größer als das darf die Original-Datei nicht sein
const PHOTO_CAPTION_MAX = 1000
const SWISSTRANSFER_URL = 'https://www.swisstransfer.com'
const PHOTO_CACHE_NAME = 'chat-photos'
const PHOTO_CACHE_MAX_ENTRIES = 150

let photoInputEl = null
let photoSending = false

function messageSnippet(msg) {
  // Reaktion als Chatlisten-Vorschau (siehe applyReactionPreviews): "Max hat mit 👍 reagiert: „Text“"
  if (msg && msg.reaction) {
    const { reaction, ...original } = msg
    const mine = currentUser && reaction.user_id === currentUser.id
    const first = ((profileCache[reaction.user_id] && profileCache[reaction.user_id].name) || 'Jemand').trim().split(/\s+/)[0]
    return (mine ? 'Du hast' : first + ' hat') + ' mit ' + reaction.emoji + ' reagiert auf: „' + messageSnippet(original) + '“'
  }
  const inv = msg && msg.text ? parseInvitation(msg.text) : null
  if (inv) return '🎉 Einladung: ' + inv.title
  const plain = msg && msg.text ? stripFormatting(msg.text) : ''
  return plain || (msg && msg.photo_id ? '📷 Foto' : '') || (msg && msg.audio_id ? (isFileMessage(msg) ? (isPdfMessage(msg) ? '📄 PDF' : '📎 Datei') : (isVoiceName(msg.audio_name) ? '🎤 Sprachnachricht' : '🎵 Audio')) : '')
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(1).replace('.', ',') + ' MB'
}

// Ein unsichtbares Datei-Feld ohne "capture"-Attribut: dadurch entscheidet jedes Gerät selbst, was es beim
// Antippen anbietet - auf dem Handy fragt das Betriebssystem (nicht die App) erst "Kamera oder Galerie?" bzw.
// zeigt gleich seine eigene Foto-Auswahl, auf dem PC öffnet sich ganz normal der Datei-Explorer.
function getPhotoInput() {
  if (photoInputEl) return photoInputEl
  const el = document.createElement('input')
  el.type = 'file'
  el.accept = 'image/*'
  el.style.display = 'none'
  el.addEventListener('change', () => {
    const file = el.files && el.files[0]
    el.value = ''
    if (file) openPhotoPreview(file)
  })
  document.body.appendChild(el)
  photoInputEl = el
  return el
}

function startPhotoFlow(pastedFile) {
  if (!currentUser || isAdmin() || currentRoom.type === 'dm-view') return
  if (uploadsDisabled) { showToast(UPLOADS_PAUSED_TEXT); return }
  if (isPhotoBlockedSelf()) { showToast('Du darfst im Moment keine Fotos senden.'); return }
  if (editingMessageId) { showToast('Schließe zuerst das Bearbeiten ab.'); return }
  if (!navigator.onLine) { showToast('Keine Internetverbindung.'); return }
  // Der Hinweis kommt bei JEDEM Foto. Erst danach öffnet sich die Foto-Auswahl.
  showSwissTransferHint(() => {
    if (pastedFile) openPhotoPreview(pastedFile) // Foto kam aus der Zwischenablage
    else getPhotoInput().click()
  })
}

// Foto aus der Zwischenablage einfügen (Strg+V bzw. "Einfügen"), z. B. ein Screenshot
document.getElementById('message-input').addEventListener('paste', (e) => {
  const data = e.clipboardData
  if (!data || !data.items) return
  if (data.getData('text/plain')) return // normaler Text (auch aus Word/Excel, die zusätzlich ein Bild mitliefern)
  for (const item of data.items) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile()
      if (!file) continue
      e.preventDefault()
      startPhotoFlow(file)
      return
    }
  }
})

// Pop-up: bei vielen Fotos bitte SwissTransfer nutzen (kommt bei jedem Foto, ohne Wartezeit)
function showSwissTransferHint(onContinue) {
  const overlay = document.createElement('div')
  overlay.className = 'confirm-overlay'

  const dialog = document.createElement('div')
  dialog.className = 'confirm-dialog photo-hint-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')

  const title = document.createElement('p')
  title.className = 'photo-hint-title'
  title.textContent = 'Viele Fotos?'

  const text = document.createElement('p')
  text.className = 'photo-hint-text'
  text.textContent = 'Nutze dafür bitte SwissTransfer und schick den Link hier in den Chat.'

  const link = document.createElement('a')
  link.className = 'photo-hint-link'
  link.href = SWISSTRANSFER_URL
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  link.textContent = 'SwissTransfer öffnen'

  const buttons = document.createElement('div')
  buttons.className = 'confirm-buttons'
  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'confirm-cancel'
  cancelBtn.textContent = 'Abbrechen'
  const okBtn = document.createElement('button')
  okBtn.type = 'button'
  okBtn.className = 'confirm-ok'
  okBtn.textContent = 'Ein Foto senden'
  buttons.append(cancelBtn, okBtn)

  dialog.append(title, text, link, buttons)
  overlay.appendChild(dialog)
  document.body.appendChild(overlay)

  const finish = () => {
    document.removeEventListener('keydown', onKey)
    overlay.remove()
  }
  const onKey = e => { if (e.key === 'Escape') finish() }
  document.addEventListener('keydown', onKey)
  cancelBtn.addEventListener('click', finish)
  overlay.addEventListener('click', e => { if (e.target === overlay) finish() })
  okBtn.addEventListener('click', () => {
    finish()
    onContinue() // direkt im Klick, sonst blockt der Browser die Foto-Auswahl
  })
}

// ----- Verkleinern im Browser -----
async function loadImageSource(file) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }) } catch (e) { /* Fallback unten */ }
  }
  return await new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => { URL.revokeObjectURL(url); resolve(img) }
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Bild nicht lesbar')) }
    img.src = url
  })
}

function drawScaled(src, maxEdge) {
  const sw = src.naturalWidth || src.width
  const sh = src.naturalHeight || src.height
  const scale = Math.min(1, maxEdge / Math.max(sw, sh))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(sw * scale))
  canvas.height = Math.max(1, Math.round(sh * scale))
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ffffff' // durchsichtige Stellen (PNG) werden weiß statt schwarz
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(src, 0, 0, canvas.width, canvas.height)
  return canvas
}

function canvasToBlob(canvas, quality) {
  return new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
}

// Verkleinert, bis das Ergebnis unter maxBytes liegt (höchstens 5 Versuche)
async function compressImage(src, maxEdge, quality, maxBytes) {
  let edge = maxEdge
  let q = quality
  for (let i = 0; i < 5; i++) {
    const canvas = drawScaled(src, edge)
    const blob = await canvasToBlob(canvas, q)
    if (!blob) throw new Error('Verkleinern fehlgeschlagen')
    if (blob.size <= maxBytes || i === 4) return { blob, width: canvas.width, height: canvas.height }
    q = Math.max(0.6, q - 0.08)
    edge = Math.round(edge * 0.85)
  }
}

// ----- Vorschau vor dem Senden -----
async function openPhotoPreview(file) {
  if (!file.type || !file.type.startsWith('image/')) { showToast('Das ist kein Foto.'); return }
  if (file.size > PHOTO_INPUT_MAX_BYTES) { showToast('Das Foto ist zu groß (höchstens 40 MB).'); return }

  let src
  try {
    src = await loadImageSource(file)
  } catch (e) {
    showToast('Dieses Foto kann nicht geöffnet werden.')
    return
  }

  const results = {}      // 'normal' / 'hd' -> { blob, width, height, url }
  let thumbResult = null
  let hd = false
  let viewOnce = false
  let busy = false
  let closed = false

  const overlay = document.createElement('div')
  overlay.className = 'confirm-overlay'
  const dialog = document.createElement('div')
  dialog.className = 'confirm-dialog photo-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')

  // Das Foto mit kleinem "HD"-Knopf oben in der Ecke
  const previewWrap = document.createElement('div')
  previewWrap.className = 'photo-dialog-preview loading'
  const previewImg = document.createElement('img')
  previewImg.alt = 'Vorschau'
  const hdBtn = document.createElement('button')
  hdBtn.type = 'button'
  hdBtn.className = 'photo-hd-btn'
  hdBtn.textContent = 'HD'
  hdBtn.title = 'Volle Qualität'
  hdBtn.setAttribute('aria-pressed', 'false')

  const onceBtn = document.createElement('button')
  onceBtn.type = 'button'
  onceBtn.className = 'photo-once-btn'
  onceBtn.textContent = '1'
  onceBtn.title = 'Einmalansicht: Danach sehen es alle nur einmal, dann ist es weg'
  onceBtn.setAttribute('aria-pressed', 'false')
  onceBtn.setAttribute('aria-label', 'Einmalansicht ein- oder ausschalten')

  previewWrap.append(previewImg, hdBtn, onceBtn)

  const caption = document.createElement('input')
  caption.type = 'text'
  caption.className = 'photo-caption'
  caption.placeholder = 'Nachricht'
  caption.maxLength = PHOTO_CAPTION_MAX

  const buttons = document.createElement('div')
  buttons.className = 'confirm-buttons'
  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'confirm-cancel'
  cancelBtn.textContent = 'Abbrechen'
  const sendBtn = document.createElement('button')
  sendBtn.type = 'button'
  sendBtn.className = 'confirm-ok'
  sendBtn.textContent = 'Senden'
  sendBtn.disabled = true
  buttons.append(cancelBtn, sendBtn)

  dialog.append(previewWrap, caption, buttons)
  overlay.appendChild(dialog)
  document.body.appendChild(overlay)

  async function showVersion() {
    const key = hd ? 'hd' : 'normal'
    previewWrap.classList.add('loading')
    sendBtn.disabled = true
    try {
      if (!results[key]) {
        const r = hd
          ? await compressImage(src, PHOTO_HD_MAX_EDGE, PHOTO_HD_QUALITY, PHOTO_HD_MAX_BYTES)
          : await compressImage(src, PHOTO_MAX_EDGE, PHOTO_QUALITY, PHOTO_MAX_BYTES)
        r.url = URL.createObjectURL(r.blob)
        results[key] = r
      }
    } catch (e) {
      console.error('Foto verkleinern:', e)
      previewWrap.classList.remove('loading')
      showToast('Das Foto konnte nicht vorbereitet werden.')
      return
    }
    if (closed || key !== (hd ? 'hd' : 'normal')) return // inzwischen umgeschaltet oder geschlossen
    previewImg.src = results[key].url
    previewWrap.classList.remove('loading')
    sendBtn.disabled = busy
  }

  function close() {
    closed = true
    document.removeEventListener('keydown', onKey)
    overlay.remove()
    Object.values(results).forEach(r => URL.revokeObjectURL(r.url))
    if (src && typeof src.close === 'function') src.close()
  }

  function setBusy(value) {
    busy = value
    cancelBtn.disabled = value
    hdBtn.disabled = value
    caption.disabled = value
    sendBtn.disabled = value
    sendBtn.textContent = value ? 'Sendet …' : 'Senden'
  }

  async function submit() {
    if (busy || sendBtn.disabled) return
    setBusy(true)
    try {
      const main = results[hd ? 'hd' : 'normal']
      if (!thumbResult) thumbResult = await compressImage(src, PHOTO_THUMB_EDGE, PHOTO_THUMB_QUALITY, PHOTO_THUMB_MAX_BYTES)
      const ok = await sendPhotoMessage(main, thumbResult, caption.value.trim(), viewOnce)
      if (ok) { close(); return }
    } catch (e) {
      console.error('Foto senden:', e)
      showToast('Das Foto konnte nicht gesendet werden.')
    }
    setBusy(false)
  }

  const onKey = e => { if (e.key === 'Escape' && !busy) close() }
  document.addEventListener('keydown', onKey)
  cancelBtn.addEventListener('click', () => { if (!busy) close() })
  hdBtn.addEventListener('click', () => {
    if (busy) return
    hd = !hd
    hdBtn.classList.toggle('active', hd)
    hdBtn.setAttribute('aria-pressed', hd ? 'true' : 'false')
    showVersion()
  })
  onceBtn.addEventListener('click', () => {
    if (busy) return
    viewOnce = !viewOnce
    onceBtn.classList.toggle('active', viewOnce)
    onceBtn.setAttribute('aria-pressed', viewOnce ? 'true' : 'false')
    showToast(viewOnce ? 'Einmalansicht an: Jede Person sieht das Foto nur einmal, danach ist es weg.' : 'Einmalansicht aus.')
  })
  sendBtn.addEventListener('click', submit)
  caption.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit() } })

  showVersion()
}

// Lädt das Foto hoch und legt danach die Nachricht an. true = geschafft
async function sendPhotoMessage(main, thumb, captionText, viewOnce) {
  if (!currentUser || photoSending) return false
  photoSending = true

  // Den Chat von jetzt merken - falls man während des Hochladens in einen anderen Chat wechselt
  const room = currentRoom
  const table = currentTable()
  const replyId = replyingToId

  try {
    const form = new FormData()
    form.append('photo', main.blob, 'foto.jpg')
    form.append('thumb', thumb.blob, 'vorschau.jpg')

    const { data: up, error: upError } = await supabaseClient.functions.invoke('upload-photo', { body: form })
    if (upError || !up || !up.photo_id) {
      const detail = upError ? await readFunctionError(upError) : 'Unbekannter Fehler'
      showToast('Foto konnte nicht hochgeladen werden: ' + detail)
      return false
    }

    const row = {
      sender_id: currentUser.id,
      text: captionText || '',
      photo_id: up.photo_id,
      photo_thumb_id: up.thumb_id || null,
      photo_w: main.width,
      photo_h: main.height,
      view_once: !!viewOnce
    }
    if (room.type === 'dm') row.recipient_id = room.userId
    else row.group_key = room.groupKey || null
    if (replyId) row.reply_to_id = replyId

    const { data: inserted, error } = await supabaseClient
      .from(table)
      .insert([row])
      .select('*, profiles!sender_id(display_name)')
      .single()

    if (error) {
      await handleSendError(error)
      return false
    }

    if (replyingToId === replyId) cancelReplyingTo()
    if (currentRoom === room && belongsToCurrentRoom(inserted)) { removeUnreadDivider(); renderMessage(inserted) }
    return true
  } finally {
    photoSending = false
  }
}

// ===== Audio =====
// Ablauf: Plus -> "Audio" -> Datei aussuchen (.mp3, .m4a, .wav, höchstens 10 MB) -> bestätigen. Die Datei geht über
// dieselbe Edge Function wie die Fotos ("upload-photo") privat nach Google Drive; in der Nachricht stehen nur die
// Drive-ID (audio_id) und der Typ (audio_mime). Abgespielt wird über "get-photo", das vorher prüft, ob man den Chat sehen darf.
const AUDIO_MAX_BYTES = 50 * 1024 * 1024
const AUDIO_EXTENSIONS = ['mp3', 'm4a', 'wav']
let audioInputEl = null
let audioSending = false

function getAudioInput() {
  if (!audioInputEl) {
    audioInputEl = document.createElement('input')
    audioInputEl.type = 'file'
    audioInputEl.accept = '.mp3,.m4a,.wav,audio/mpeg,audio/mp4,audio/x-m4a,audio/wav,audio/x-wav'
    audioInputEl.style.display = 'none'
    audioInputEl.addEventListener('change', () => {
      const file = audioInputEl.files && audioInputEl.files[0]
      audioInputEl.value = ''
      if (file) confirmAndSendAudio(file)
    })
    document.body.appendChild(audioInputEl)
  }
  return audioInputEl
}

function startAudioFlow() {
  if (!currentUser || isAdmin() || currentRoom.type === 'dm-view') return
  if (uploadsDisabled) { showToast(UPLOADS_PAUSED_TEXT); return }
  if (isPhotoBlockedSelf()) { showToast('Du darfst im Moment keine Fotos, Audios und Dateien senden.'); return }
  if (editingMessageId) { showToast('Schließe zuerst das Bearbeiten ab.'); return }
  if (!navigator.onLine) { showToast('Keine Internetverbindung.'); return }
  getAudioInput().click()
}

async function confirmAndSendAudio(file) {
  const ext = (file.name.split('.').pop() || '').toLowerCase()
  if (!AUDIO_EXTENSIONS.includes(ext)) { showToast('Erlaubt sind nur .mp3, .m4a und .wav.'); return }
  if (file.size === 0) { showToast('Die Datei ist leer.'); return }
  if (file.size > AUDIO_MAX_BYTES) { showToast('Die Datei ist zu groß (höchstens ' + formatBytes(AUDIO_MAX_BYTES) + ').'); return }

  const name = await askAudioName(file)
  if (name) await sendAudioMessage(file, name)
}

// Kleines Fenster vor dem Senden: den Dateinamen ändern. Die Endung (.mp3 ...) steht fest dahinter und bleibt.
// Gibt den ganzen neuen Namen zurück, oder null bei "Abbrechen".
function askAudioName(file, label = 'Audio') {
  return new Promise(resolve => {
    const dot = file.name.lastIndexOf('.')
    const ext = dot > 0 ? file.name.slice(dot) : '.' + (file.name.split('.').pop() || 'mp3')
    const base = dot > 0 ? file.name.slice(0, dot) : file.name

    const overlay = document.createElement('div')
    overlay.className = 'confirm-overlay'
    const dialog = document.createElement('div')
    dialog.className = 'confirm-dialog audio-name-dialog'
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')

    const heading = document.createElement('p')
    heading.className = 'audio-name-heading'
    heading.textContent = label + ' senden (' + formatBytes(file.size) + ')'

    const row = document.createElement('div')
    row.className = 'audio-name-row'
    const input = document.createElement('input')
    input.type = 'text'
    input.value = base
    input.maxLength = 100
    input.autocomplete = 'off'
    input.setAttribute('aria-label', 'Dateiname')
    const suffix = document.createElement('span')
    suffix.className = 'audio-name-ext'
    suffix.textContent = ext
    row.append(input, suffix)

    const buttons = document.createElement('div')
    buttons.className = 'confirm-buttons'
    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'confirm-cancel'
    cancelBtn.textContent = 'Abbrechen'
    const okBtn = document.createElement('button')
    okBtn.type = 'button'
    okBtn.className = 'confirm-ok'
    okBtn.textContent = 'Senden'
    buttons.append(cancelBtn, okBtn)

    dialog.append(heading, row, buttons)
    overlay.appendChild(dialog)
    document.body.appendChild(overlay)
    input.focus()
    input.select()

    const finish = (send) => {
      document.removeEventListener('keydown', onKey)
      overlay.remove()
      if (!send) return resolve(null)
      const cleaned = input.value.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim()
      resolve((cleaned || base) + ext)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') finish(false)
      else if (e.key === 'Enter' && document.activeElement !== cancelBtn) { e.preventDefault(); finish(true) }
    }
    document.addEventListener('keydown', onKey)
    cancelBtn.addEventListener('click', () => finish(false))
    okBtn.addEventListener('click', () => finish(true))
    overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(false) })
  })
}

// Sofort nach dem Senden erscheint diese Blase im Chat: Dateiname, ein drehender Kreis statt Play und "wird hochgeladen".
// Sobald die echte Nachricht da ist, wird sie ersetzt.
function addPendingAudioBubble(name, size, file) {
  const chatBox = document.getElementById('chat-box')
  const emptyHint = chatBox.querySelector('.chat-empty')
  if (emptyHint) emptyHint.remove()

  const isDoc = !!file && isDocumentFile(file)
  const ext = isDoc ? fileExtOf(file.name) : ''

  const row = document.createElement('div')
  row.className = 'msg-row own pending-audio' + (!isDoc && isVoiceName(name) ? ' pending-voice' : '')
  const msgEl = document.createElement('div')
  msgEl.className = 'msg own has-audio' + (isDoc ? ' has-pdf' : '')

  const wrap = document.createElement('div')
  wrap.className = 'msg-audio' + (isDoc ? ' msg-pdf' : '')
  const btn = document.createElement('div')
  btn.className = 'msg-audio-play'
  if (isDoc) {
    // Dateien: gleich die Form der fertigen Karte (Icon statt drehendem Kreis)
    const color = fileIconColor(ext)
    btn.style.background = color
    btn.innerHTML = fileIconHTML(ext, color)
  } else {
    btn.innerHTML = AUDIO_SPINNER
  }
  const body = document.createElement('div')
  body.className = 'msg-audio-body'
  const title = document.createElement('div')
  title.className = 'msg-audio-title'
  title.textContent = isVoiceName(name) ? 'Sprachnachricht' : name
  const meta = document.createElement('div')
  meta.className = 'msg-audio-meta'
  // Sprachnachricht: kurzer Text, damit die Blase nicht breiter/höher ist als die fertige (siehe .pending-voice im CSS)
  meta.textContent = !isDoc && isVoiceName(name) ? 'wird gesendet …' : (isDoc ? ext.toUpperCase() + ' · ' : '') + formatBytes(size) + ' · wird hochgeladen …'
  body.append(title, meta)
  wrap.append(btn, body)
  // Die fertige Blase hat über dem Inhalt eine (leere) Zeile .msg-meta; bei Sprachnachrichten hier auch, damit die Höhe gleich ist
  if (!isDoc && isVoiceName(name)) {
    const metaTop = document.createElement('div')
    metaTop.className = 'msg-meta'
    msgEl.appendChild(metaTop)
  }
  msgEl.appendChild(wrap)
  row.appendChild(msgEl)

  chatBox.appendChild(row)
  chatBox.scrollTop = chatBox.scrollHeight
  return row
}

// Sobald bei einem PDF das Bild der ersten Seite fertig ist, erscheint es schon in der Blase beim Hochladen (wie später in der fertigen Karte)
function setPendingPdfPreview(row, preview) {
  if (!row || !preview || !preview.thumb) return
  const wrap = row.querySelector('.msg-audio')
  const msgEl = row.querySelector('.msg')
  if (!wrap || !msgEl || wrap.querySelector('.msg-pdf-preview')) return

  const previewEl = document.createElement('div')
  previewEl.className = 'msg-pdf-preview'
  const img = document.createElement('img')
  img.alt = 'Vorschau'
  img.draggable = false
  const url = URL.createObjectURL(preview.thumb)
  img.onload = () => URL.revokeObjectURL(url)
  img.src = url
  previewEl.appendChild(img)
  wrap.classList.add('with-preview')
  msgEl.classList.add('has-preview')
  wrap.prepend(previewEl)

  const meta = wrap.querySelector('.msg-audio-meta')
  if (meta && preview.pages) meta.textContent = preview.pages + (preview.pages === 1 ? ' Seite · ' : ' Seiten · ') + meta.textContent
  const chatBox = document.getElementById('chat-box')
  if (chatBox) chatBox.scrollTop = chatBox.scrollHeight
}

// Lädt die Audio-Datei hoch und legt danach die Nachricht an
async function sendAudioMessage(file, displayName) {
  if (!currentUser || audioSending) return
  audioSending = true

  // Den Chat von jetzt merken - falls man während des Hochladens in einen anderen Chat wechselt
  const room = currentRoom
  const table = currentTable()
  const replyId = replyingToId
  const title = displayName || file.name
  const pending = addPendingAudioBubble(title, file.size, file)

  try {
    const isDoc = isDocumentFile(file)
    const kindLabel = isDoc ? 'Datei' : 'Audio'
    // Bei PDFs: Bild der ersten Seite und Seitenzahl (im Browser mit pdf.js). Klappt das nicht, geht das PDF einfach ohne Vorschau raus.
    const preview = isDoc && fileExtOf(file.name) === 'pdf' ? await makePdfPreview(file) : null
    if (preview) setPendingPdfPreview(pending, preview)
    const durationPromise = isDoc ? Promise.resolve(null) : readAudioDuration(file) // läuft nebenher, damit das Hochladen sofort startet
    const form = new FormData()
    form.append('audio', file, file.name)
    if (preview && preview.thumb) form.append('thumb', preview.thumb, 'thumb.jpg')

    const { data: up, error: upError } = await supabaseClient.functions.invoke('upload-photo', { body: form })
    if (upError || !up || !up.audio_id) {
      const detail = upError ? await readFunctionError(upError) : 'Unbekannter Fehler'
      pending.remove()
      showToast(kindLabel + ' konnte nicht hochgeladen werden: ' + detail)
      return
    }
    const duration = await durationPromise

    const row = {
      sender_id: currentUser.id, text: '', audio_id: up.audio_id, audio_mime: up.audio_mime || null,
      audio_name: audioTitleFromFile(title), audio_size: file.size
    }
    if (duration) row.audio_duration = duration
    // PDF-Vorschau: das Bild der ersten Seite liegt in photo_thumb_id, die Seitenzahl in audio_duration (bei Dateien ist das die Seitenzahl)
    if (up.thumb_id) row.photo_thumb_id = up.thumb_id
    if (preview && preview.pages) row.audio_duration = preview.pages
    if (room.type === 'dm') row.recipient_id = room.userId
    else row.group_key = room.groupKey || null
    if (replyId) row.reply_to_id = replyId

    const insertRow = () => supabaseClient
      .from(table)
      .insert([row])
      .select('*, profiles!sender_id(display_name)')
      .single()
    let { data: inserted, error } = await insertRow()
    // Lehnt eine Regel der Datenbank die Vorschau-Felder ab, wird das PDF ohne Vorschau gesendet statt gar nicht
    if (error && error.code === '23514' && (row.photo_thumb_id || preview)) {
      console.warn('Vorschau-Felder abgelehnt, sende ohne Vorschau:', error.message)
      delete row.photo_thumb_id
      if (preview) delete row.audio_duration
      ;({ data: inserted, error } = await insertRow())
    }

    pending.remove()
    if (error) {
      await handleSendError(error)
      return
    }

    if (replyingToId === replyId) cancelReplyingTo()
    if (currentRoom === room && belongsToCurrentRoom(inserted)) { removeUnreadDivider(); renderMessage(inserted) }
  } catch (e) {
    pending.remove()
    console.error('Audio senden:', e)
    showToast((isDocumentFile(file) ? 'Datei' : 'Audio') + ' senden hat nicht geklappt.')
  } finally {
    audioSending = false
  }
}

// Titel = der echte Dateiname, unverändert (nur auf 120 Zeichen gekürzt, die Endung bleibt am Ende erhalten)
function audioTitleFromFile(fileName) {
  const name = String(fileName || '').trim()
  if (name.length <= 120) return name || 'Audio'
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 && name.length - dot <= 6 ? name.slice(dot) : ''
  return name.slice(0, 120 - ext.length) + ext
}

// Titel für die Anzeige. Ältere Audios haben keinen gespeicherten Namen: dann steht das Datum dabei statt nur "Audio".
// Aufgenommene Sprachnachrichten heißen intern "Sprachnachricht 2026-10-21 14-32.wav"; angezeigt wird nur "Sprachnachricht".
// Normale Audios behalten ihren Namen.
function isVoiceName(name) {
  return /^Sprachnachricht \d{4}-\d{2}-\d{2} \d{2}-\d{2}(\.[a-z0-9]+)?$/i.test(String(name || ''))
}

function audioDisplayTitle(msg) {
  if (msg.audio_name) return isVoiceName(msg.audio_name) ? 'Sprachnachricht' : msg.audio_name
  const d = msg.created_at ? new Date(msg.created_at) : null
  if (isFileMessage(msg)) return 'Datei'
  return d && !isNaN(d) ? 'Audio vom ' + d.toLocaleDateString('de-DE') : 'Audio'
}

// Länge der Datei in ganzen Sekunden (oder null, wenn der Browser sie nicht lesen kann)
function readAudioDuration(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file)
    const probe = document.createElement('audio')
    let timer = null
    const done = (value) => {
      clearTimeout(timer)
      probe.removeAttribute('src')
      URL.revokeObjectURL(url)
      resolve(value)
    }
    timer = setTimeout(() => done(null), 4000)
    probe.preload = 'metadata'
    probe.onloadedmetadata = () => done(isFinite(probe.duration) && probe.duration > 0 ? Math.round(probe.duration) : null)
    probe.onerror = () => done(null)
    probe.src = url
  })
}

function formatAudioTime(seconds) {
  if (!isFinite(seconds) || seconds < 0) seconds = 0
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = String(total % 60).padStart(2, '0')
  return h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + sec : m + ':' + sec
}

// Dateiendung nach dem gespeicherten Typ (Standard: mp3)
function audioExtension(msg) {
  const mime = String((msg && msg.audio_mime) || '').toLowerCase()
  if (FILE_MIME_EXT[mime]) return FILE_MIME_EXT[mime]
  if (mime.includes('wav')) return 'wav'
  if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) return 'm4a'
  return 'mp3'
}

async function downloadAudio(msg) {
  try {
    showToast(isFileMessage(msg) ? 'Datei wird geladen …' : 'Audio wird geladen …')
    const blob = await fetchPhotoBlob(msg.audio_id)
    const mime = msg.audio_mime || 'audio/mpeg'
    const file = blob.type === mime ? blob : new Blob([blob], { type: mime })
    let name = (msg.audio_name || audioDisplayTitle(msg)).replace(/[\\/:*?"<>|]+/g, '_')
    if (!/\.[a-z0-9]{2,5}$/i.test(name)) name += '.' + audioExtension(msg)
    const url = URL.createObjectURL(file)
    const link = document.createElement('a')
    link.href = url
    link.download = name
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 15000)
  } catch (e) {
    console.error('Audio herunterladen:', e)
    showToast(e && e.status === 404 ? (isFileMessage(msg) ? 'Die Datei gibt es nicht mehr.' : 'Das Audio gibt es nicht mehr.') : 'Herunterladen hat nicht geklappt.')
  }
}

// ===== Dateien (PDF, Word, Excel, PowerPoint, Text, CSV) =====
// Dateien laufen über denselben Weg wie Audio (Edge Function "upload-photo" -> privat in Google Drive, in der Nachricht stehen
// audio_id, audio_mime (z. B. 'application/pdf'), audio_name und audio_size). Eine Datei erkennt man daran, dass der gespeicherte
// Typ nicht mit "audio/" beginnt. Angezeigt wird eine Karte (Icon, Name, Größe): ein Tipp öffnet PDFs in einem neuen Tab, alle anderen
// Dateien werden heruntergeladen. Der Server prüft Endung UND Dateikopf, ausführbare Dateien kommen nicht durch.
const FILE_MAX_BYTES = 50 * 1024 * 1024
const FILE_EXTENSIONS = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf', 'txt', 'csv']
const FILE_MIME_EXT = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/vnd.oasis.opendocument.presentation': 'odp',
  'application/rtf': 'rtf',
  'text/plain': 'txt',
  'text/csv': 'csv'
}
let fileInputEl = null

function isFileMessage(msg) {
  return !!(msg && msg.audio_id && msg.audio_mime && !String(msg.audio_mime).toLowerCase().startsWith('audio/'))
}

function isPdfMessage(msg) {
  return isFileMessage(msg) && String(msg.audio_mime).toLowerCase().includes('pdf')
}

function fileExtOf(name) {
  const m = /\.([a-z0-9]{1,5})$/i.exec(String(name || ''))
  return m ? m[1].toLowerCase() : ''
}

function isDocumentFile(file) {
  return !!file && FILE_EXTENSIONS.includes(fileExtOf(file.name))
}

// Endung der Datei in einer Nachricht (aus dem Namen, sonst aus dem Typ)
function fileMessageExt(msg) {
  return fileExtOf(msg.audio_name) || FILE_MIME_EXT[String(msg.audio_mime || '').toLowerCase()] || ''
}

function getFileInput() {
  if (!fileInputEl) {
    fileInputEl = document.createElement('input')
    fileInputEl.type = 'file'
    fileInputEl.style.display = 'none'
    fileInputEl.addEventListener('change', () => {
      const file = fileInputEl.files && fileInputEl.files[0]
      fileInputEl.value = ''
      if (file) confirmAndSendFile(file)
    })
    document.body.appendChild(fileInputEl)
  }
  return fileInputEl
}

// Dokument senden: der Auswahldialog zeigt PDF, Word, Excel, PowerPoint, Text und CSV
function startFileFlow() {
  if (!currentUser || isAdmin() || currentRoom.type === 'dm-view') return
  if (uploadsDisabled) { showToast(UPLOADS_PAUSED_TEXT); return }
  if (isPhotoBlockedSelf()) { showToast('Du darfst im Moment keine Fotos, Audios und Dateien senden.'); return }
  if (editingMessageId) { showToast('Schließe zuerst das Bearbeiten ab.'); return }
  if (!navigator.onLine) { showToast('Keine Internetverbindung.'); return }
  const input = getFileInput()
  input.accept = FILE_EXTENSIONS.map(ext => '.' + ext).join(',')
  input.click()
}

async function confirmAndSendFile(file) {
  // Wurde (z. B. am PC über "Alle Dateien") ein Foto oder Audio gewählt, geht es einfach den passenden Weg
  if (file.type && file.type.startsWith('image/')) { startPhotoFlow(file); return }
  if (AUDIO_EXTENSIONS.includes(fileExtOf(file.name))) { confirmAndSendAudio(file); return }
  if (!isDocumentFile(file)) { showToast('Erlaubt sind PDF, Word, Excel, PowerPoint, Text und CSV.'); return }
  if (file.size === 0) { showToast('Die Datei ist leer.'); return }
  if (file.size > FILE_MAX_BYTES) { showToast('Die Datei ist zu groß (höchstens ' + formatBytes(FILE_MAX_BYTES) + ').'); return }

  const name = await askAudioName(file, fileExtOf(file.name) === 'pdf' ? 'PDF' : 'Datei')
  if (name) await sendAudioMessage(file, name) // gleicher Sendeweg wie Audio (siehe oben)
}

// Farbe und Beschriftung des Icons je nach Dateityp (Farben aus der Profilfarben-Liste)
function fileIconColor(ext) {
  if (ext === 'pdf') return '#e2665f'
  if (['doc', 'docx', 'odt', 'rtf'].includes(ext)) return '#5b8def'
  if (['xls', 'xlsx', 'ods', 'csv'].includes(ext)) return '#3fb98c'
  if (['ppt', 'pptx', 'odp'].includes(ext)) return '#4d6fa3'
  return '#7c8aa5'
}

function fileIconHTML(ext, color) {
  const label = (ext || 'DATEI').toUpperCase().slice(0, 4)
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 2h7.6L20 7.4V20a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/>' +
    '<text x="12.4" y="17.6" text-anchor="middle" font-size="' + (label.length > 3 ? '5.2' : '6.4') + '" font-weight="700" font-family="Arial, sans-serif" fill="' + color + '">' + label + '</text></svg>'
}

// ----- PDF-Vorschau erzeugen (beim Senden, im Browser) -----
// pdf.js wird erst beim ersten PDF nachgeladen (nicht beim Start der App). Das Bild zeigt den oberen Teil der ersten Seite,
// ist höchstens 480 Pixel breit und unter 400 KB (so viel nimmt der Server für Vorschaubilder an).
const PDFJS_BASE = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/'
const PDF_THUMB_WIDTH = 480
const PDF_THUMB_MAX_HEIGHT = 576
const PDF_THUMB_MAX_BYTES = 380 * 1024
let pdfJsPromise = null

function loadPdfJs() {
  if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib)
  if (!pdfJsPromise) {
    pdfJsPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script')
      script.src = PDFJS_BASE + 'pdf.min.js'
      script.crossOrigin = 'anonymous'
      script.onload = () => {
        try {
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_BASE + 'pdf.worker.min.js'
          resolve(window.pdfjsLib)
        } catch (e) { pdfJsPromise = null; reject(e) }
      }
      script.onerror = () => { pdfJsPromise = null; reject(new Error('pdf.js konnte nicht geladen werden')) }
      document.head.appendChild(script)
    })
  }
  return pdfJsPromise
}

// Gibt { thumb: Blob oder null, pages: Zahl oder null } zurück und wirft nie einen Fehler; nach 12 Sekunden wird aufgegeben
async function makePdfPreview(file) {
  const empty = { thumb: null, pages: null }
  const work = (async () => {
    const lib = await loadPdfJs()
    const data = new Uint8Array(await file.arrayBuffer())
    const pdf = await lib.getDocument({ data }).promise
    try {
      const pages = pdf.numPages
      const page = await pdf.getPage(1)
      const base = page.getViewport({ scale: 1 })
      const viewport = page.getViewport({ scale: PDF_THUMB_WIDTH / base.width })
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(viewport.width)
      canvas.height = Math.round(Math.min(viewport.height, PDF_THUMB_MAX_HEIGHT))
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      await page.render({ canvasContext: ctx, viewport }).promise
      const toBlob = (quality) => new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
      let blob = await toBlob(0.8)
      if (blob && blob.size > PDF_THUMB_MAX_BYTES) blob = await toBlob(0.55)
      if (blob && blob.size > PDF_THUMB_MAX_BYTES) blob = null
      return { thumb: blob, pages }
    } finally {
      try { pdf.destroy() } catch (e) { /* egal */ }
    }
  })()
  try {
    return await Promise.race([work, new Promise(resolve => setTimeout(() => resolve(empty), 12000))])
  } catch (e) {
    console.warn('PDF-Vorschau nicht möglich:', e)
    return empty
  }
}

// Öffnet das PDF in einem neuen Tab. Der Tab wird sofort beim Tippen geöffnet (sonst blockt ihn der Browser, weil das Laden
// etwas dauert) und danach mit dem PDF gefüllt. Klappt das Öffnen nicht, wird das PDF stattdessen heruntergeladen.
async function openPdf(msg, setMeta) {
  const win = window.open('', '_blank')
  try {
    const blob = await fetchPhotoBlob(msg.audio_id)
    const file = blob.type === 'application/pdf' ? blob : new Blob([blob], { type: 'application/pdf' })
    const url = URL.createObjectURL(file)
    if (win && !win.closed) {
      win.location.href = url
      setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000)
    } else {
      URL.revokeObjectURL(url)
      await downloadAudio(msg)
    }
    return true
  } catch (e) {
    if (win && !win.closed) win.close()
    if (e && e.status === 404) { if (setMeta) setMeta('Nicht mehr vorhanden'); return 'gone' }
    console.error('PDF öffnen:', e)
    if (setMeta) setMeta('Laden fehlgeschlagen - nochmal tippen')
    return false
  }
}

// ----- PDF-Viewer in der App -----
// Zeigt das PDF in einer Vollbild-Ansicht (wie bei WhatsApp): oben Zurück, Seitenzahl, Zoom und Herunterladen, darunter alle Seiten
// zum Runterscrollen. Die Seiten werden erst gezeichnet, wenn man in ihre Nähe kommt, und weit weg wieder freigegeben (spart Speicher).
// Rückgabe: true = geöffnet, 'gone' = PDF gibt es nicht mehr, false = hat nicht geklappt (dann gibt es den Weg über neuen Tab / Download).
let pdfViewerEl = null
let pdfViewerState = null

function closePdfViewer() {
  const state = pdfViewerState
  if (state) {
    state.closed = true
    try { if (state.observer) state.observer.disconnect() } catch (e) { /* egal */ }
    try { if (state.pdf) state.pdf.destroy() } catch (e) { /* egal */ }
  }
  if (pdfViewerEl) { pdfViewerEl.remove(); pdfViewerEl = null }
  pdfViewerState = null
  document.removeEventListener('keydown', onPdfViewerKey)
}

function onPdfViewerKey(e) {
  if (e.key === 'Escape') closePdfViewer()
}

async function openPdfViewer(msg) {
  closePdfViewer()
  const state = { closed: false, pdf: null, observer: null, zoom: 1, entries: [] }
  pdfViewerState = state

  const iconBack = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>'
  const iconMinus = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 12h12"/></svg>'
  const iconPlus = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 12h12"/><path d="M12 6v12"/></svg>'
  const iconDownload = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="M7 11l5 5 5-5"/><path d="M5 20h14"/></svg>'
  const makeBtn = (label, html, onClick) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'photo-viewer-btn'
    btn.setAttribute('aria-label', label)
    btn.title = label
    btn.innerHTML = html
    btn.addEventListener('click', onClick)
    return btn
  }

  const overlay = document.createElement('div')
  overlay.className = 'pdf-viewer'

  const bar = document.createElement('div')
  bar.className = 'pdf-viewer-bar'
  const titleWrap = document.createElement('div')
  titleWrap.className = 'pdf-viewer-title'
  const titleName = document.createElement('div')
  titleName.className = 'pdf-viewer-title-name'
  titleName.textContent = audioDisplayTitle(msg)
  const titlePage = document.createElement('div')
  titlePage.className = 'pdf-viewer-title-page'
  titlePage.textContent = 'Wird geladen …'
  titleWrap.append(titleName, titlePage)

  const backBtn = makeBtn('Schließen', iconBack, closePdfViewer)
  const zoomOutBtn = makeBtn('Verkleinern', iconMinus, () => setZoom(state.zoom - 0.5))
  const zoomInBtn = makeBtn('Vergrößern', iconPlus, () => setZoom(state.zoom + 0.5))
  const downloadBtn = makeBtn('Herunterladen', iconDownload, () => downloadAudio(msg))
  bar.append(backBtn, titleWrap, zoomOutBtn, zoomInBtn, downloadBtn)

  const scroller = document.createElement('div')
  scroller.className = 'pdf-viewer-scroll'
  const pagesEl = document.createElement('div')
  pagesEl.className = 'pdf-viewer-pages'
  scroller.appendChild(pagesEl)

  overlay.append(bar, scroller)
  document.body.appendChild(overlay)
  pdfViewerEl = overlay
  document.addEventListener('keydown', onPdfViewerKey)

  const dpr = Math.min(window.devicePixelRatio || 1, 3)

  const release = (entry) => {
    entry.token++
    if (entry.rendered) { entry.el.replaceChildren(); entry.rendered = false }
  }

  const renderEntry = async (entry) => {
    if (state.closed || entry.rendered || entry.rendering) return
    entry.rendering = true
    const token = ++entry.token
    try {
      const page = await state.pdf.getPage(entry.num)
      const base = page.getViewport({ scale: 1 })
      entry.el.style.aspectRatio = base.width + ' / ' + base.height
      const cssWidth = entry.el.clientWidth || 360
      const viewport = page.getViewport({ scale: (cssWidth / base.width) * dpr })
      const canvas = document.createElement('canvas')
      canvas.width = Math.floor(viewport.width)
      canvas.height = Math.floor(viewport.height)
      const ctx = canvas.getContext('2d')
      await page.render({ canvasContext: ctx, viewport }).promise
      if (state.closed || entry.token !== token) return // inzwischen weggescrollt, gezoomt oder geschlossen
      entry.el.replaceChildren(canvas)
      entry.rendered = true
    } catch (e) {
      if (!state.closed) console.warn('PDF-Seite ' + entry.num + ':', e)
    } finally {
      entry.rendering = false
    }
  }

  const updatePageLabel = () => {
    if (state.closed || state.entries.length === 0) return
    const line = scroller.scrollTop + scroller.clientHeight * 0.35
    let current = 1
    for (const entry of state.entries) {
      if (entry.el.offsetTop <= line) current = entry.num
      else break
    }
    titlePage.textContent = 'Seite ' + current + ' von ' + state.entries.length
  }

  function setZoom(value) {
    if (state.entries.length === 0) return
    const zoom = Math.max(1, Math.min(3, value))
    if (zoom === state.zoom) return
    const ratio = scroller.scrollHeight > 0 ? scroller.scrollTop / scroller.scrollHeight : 0
    state.zoom = zoom
    pagesEl.style.setProperty('--pdf-zoom', String(zoom))
    state.entries.forEach(release)
    scroller.scrollTop = ratio * scroller.scrollHeight
    state.entries.forEach(entry => { state.observer.unobserve(entry.el); state.observer.observe(entry.el) }) // zeichnet die sichtbaren neu
    zoomOutBtn.disabled = zoom <= 1
    zoomInBtn.disabled = zoom >= 3
    updatePageLabel()
  }

  try {
    const [lib, blob] = await Promise.all([loadPdfJs(), fetchPhotoBlob(msg.audio_id)])
    if (state.closed) return true
    const data = new Uint8Array(await blob.arrayBuffer())
    const pdf = await lib.getDocument({ data }).promise
    if (state.closed) { try { pdf.destroy() } catch (e) { /* egal */ } return true }
    state.pdf = pdf

    // Platzhalter in der Größe der ersten Seite, damit die Scrollleiste von Anfang an stimmt
    const first = await pdf.getPage(1)
    const firstView = first.getViewport({ scale: 1 })
    for (let n = 1; n <= pdf.numPages; n++) {
      const el = document.createElement('div')
      el.className = 'pdf-viewer-page'
      el.style.aspectRatio = firstView.width + ' / ' + firstView.height
      pagesEl.appendChild(el)
      state.entries.push({ num: n, el, rendered: false, rendering: false, token: 0 })
    }
    state.observer = new IntersectionObserver((observed) => {
      observed.forEach(o => {
        const entry = state.entries.find(en => en.el === o.target)
        if (!entry) return
        if (o.isIntersecting) renderEntry(entry)
        else release(entry)
      })
    }, { root: scroller, rootMargin: '1200px 0px' })
    state.entries.forEach(entry => state.observer.observe(entry.el))

    let ticking = false
    scroller.addEventListener('scroll', () => {
      if (ticking) return
      ticking = true
      requestAnimationFrame(() => { ticking = false; updatePageLabel() })
    }, { passive: true })
    zoomOutBtn.disabled = true
    updatePageLabel()
    return true
  } catch (e) {
    const gone = e && e.status === 404
    if (pdfViewerState === state) closePdfViewer()
    if (gone) { showToast('Das PDF gibt es nicht mehr.'); return 'gone' }
    console.warn('PDF-Viewer:', e)
    return false
  }
}

function buildFileElement(msg) {
  const ext = fileMessageExt(msg)
  const color = fileIconColor(ext)
  const iconHTML = fileIconHTML(ext, color)
  const isPdf = isPdfMessage(msg)

  const wrap = document.createElement('div')
  wrap.className = 'msg-audio msg-pdf'

  const iconBtn = document.createElement('button')
  iconBtn.type = 'button'
  iconBtn.className = 'msg-audio-play'
  iconBtn.style.background = color
  iconBtn.setAttribute('aria-label', isPdf ? 'PDF öffnen' : 'Datei herunterladen')
  iconBtn.innerHTML = iconHTML

  const body = document.createElement('div')
  body.className = 'msg-audio-body'
  const title = document.createElement('div')
  title.className = 'msg-audio-title'
  title.textContent = audioDisplayTitle(msg)
  const metaEl = document.createElement('div')
  metaEl.className = 'msg-audio-meta'
  const pages = isPdf && Number(msg.audio_duration) > 0 ? Number(msg.audio_duration) : 0 // bei PDFs steht hier die Seitenzahl
  const baseMeta = (pages ? pages + (pages === 1 ? ' Seite · ' : ' Seiten · ') : '') + (ext ? ext.toUpperCase() : 'Datei') +
    (Number(msg.audio_size) > 0 ? ' · ' + formatBytes(Number(msg.audio_size)) : '')
  metaEl.textContent = baseMeta
  body.append(title, metaEl)
  wrap.append(iconBtn, body)

  // Vorschau: Bild der ersten Seite über der Zeile mit Icon und Name
  if (isPdf && msg.photo_thumb_id) {
    const previewEl = document.createElement('div')
    previewEl.className = 'msg-pdf-preview loading'
    const img = document.createElement('img')
    img.alt = 'Vorschau'
    img.draggable = false
    previewEl.appendChild(img)
    wrap.classList.add('with-preview')
    wrap.prepend(previewEl)
    photoPending.push(async () => {
      try {
        img.src = await getThumbUrl(msg.photo_thumb_id)
        previewEl.classList.remove('loading')
      } catch (e) {
        previewEl.remove() // ohne Vorschau bleibt die normale Karte
        wrap.classList.remove('with-preview')
      }
    })
    pumpPhotoQueue()
  }

  let busy = false
  let gone = false
  const open = async () => {
    if (openMenuEl || selectMode) return // gerade wurde das Nachrichten-Menü per langem Drücken geöffnet
    if (busy || gone) return
    busy = true
    iconBtn.innerHTML = AUDIO_SPINNER
    metaEl.textContent = 'Lädt …'
    let result
    if (isPdf) {
      result = await openPdfViewer(msg)
      if (result === false) result = await openPdf(msg, (text) => { metaEl.textContent = text }) // Viewer nicht möglich (z. B. pdf.js lädt nicht): neuer Tab / Download
      else if (result === 'gone') metaEl.textContent = 'Nicht mehr vorhanden'
    } else {
      await downloadAudio(msg) // zeigt bei Fehlern selbst eine Meldung
      result = true
    }
    busy = false
    iconBtn.innerHTML = iconHTML
    if (result === true) metaEl.textContent = baseMeta
    else if (result === 'gone') gone = true
  }
  wrap.addEventListener('click', open)
  return wrap
}

const AUDIO_SPEEDS = [1, 1.25, 1.5, 2]
let audioSpeed = 1          // die gewählte Geschwindigkeit gilt für alle Audios (Auswahl über das Menü der Nachricht)
let activeAudioPause = null // es läuft immer nur ein Audio gleichzeitig

const AUDIO_PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.4-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>'
const AUDIO_SPINNER = '<span class="audio-spinner" aria-hidden="true"></span>'
const AUDIO_PAUSE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="5" width="4.2" height="14" rx="1.2"/><rect x="13.8" y="5" width="4.2" height="14" rx="1.2"/></svg>'

function audioSpeedLabel(speed) {
  return String(speed).replace('.', ',') + 'x'
}

// Geschwindigkeit setzen: wirkt sofort auf das laufende Audio und auf alle weiteren
function setAudioSpeed(speed) {
  audioSpeed = speed
  if (activeAudioPause && activeAudioPause.audio) activeAudioPause.audio.playbackRate = speed
}

// Der Player in der Nachrichten-Blase. Vor dem Start: Knopf, Titel und darunter "Länge, Größe" (wie bei Telegram).
// Ab dem Start: der Titel rückt nach oben, darunter die schlanke Leiste und darunter links die verstrichene Zeit,
// rechts die Gesamtlänge. Die Höhe bleibt gleich. Die Datei wird erst beim ersten Abspielen geholt.
function buildAudioElement(msg) {
  const wrap = document.createElement('div')
  wrap.className = 'msg-audio'

  const playBtn = document.createElement('button')
  playBtn.type = 'button'
  playBtn.className = 'msg-audio-play'
  playBtn.setAttribute('aria-label', 'Abspielen')
  playBtn.innerHTML = AUDIO_PLAY_ICON

  const body = document.createElement('div')
  body.className = 'msg-audio-body'

  const title = document.createElement('div')
  title.className = 'msg-audio-title'
  title.textContent = audioDisplayTitle(msg)

  const metaEl = document.createElement('div')
  metaEl.className = 'msg-audio-meta'

  const seek = document.createElement('input')
  seek.type = 'range'
  seek.className = 'msg-audio-seek'
  seek.min = '0'
  seek.max = '1000'
  seek.step = '1'
  seek.value = '0'
  seek.disabled = true
  seek.setAttribute('aria-label', 'Position im Audio')

  const times = document.createElement('div')
  times.className = 'msg-audio-times'

  body.append(title, metaEl, seek, times)
  wrap.append(playBtn, body)

  const knownDuration = Number(msg.audio_duration) > 0 ? Number(msg.audio_duration) : null
  let audio = null
  let started = false // ab dem ersten Abspielen gilt die Ansicht mit Leiste und Zeiten
  let loading = false
  let seeking = false
  let frame = 0

  const durationNow = () => (audio && isFinite(audio.duration) && audio.duration > 0 ? audio.duration : knownDuration)
  const showTimes = () => {
    const duration = durationNow()
    const durationText = duration ? formatAudioTime(duration) : '–:–'
    if (!started) {
      // Nur anzeigen, was bekannt ist (bei älteren Audios fehlen Länge und Größe in der Datenbank)
      const parts = []
      if (duration) parts.push(durationText)
      if (Number(msg.audio_size) > 0) parts.push(formatBytes(Number(msg.audio_size)))
      metaEl.textContent = parts.join(', ')
      return
    }
    times.textContent = formatAudioTime(audio ? audio.currentTime : 0) + ' / ' + durationText
  }
  const showProgress = () => {
    const duration = durationNow()
    const current = audio ? audio.currentTime : 0
    const fraction = duration ? Math.min(1, current / duration) : 0
    if (!seeking) seek.value = String(Math.round(fraction * 1000))
    seek.style.setProperty('--p', (Number(seek.value) / 10) + '%')
    showTimes()
  }
  const showPlaying = (playing) => {
    playBtn.innerHTML = playing ? AUDIO_PAUSE_ICON : AUDIO_PLAY_ICON
    playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Abspielen')
  }
  const tick = () => {
    showProgress()
    if (audio && !audio.paused && !audio.ended) frame = requestAnimationFrame(tick) // läuft Bild für Bild mit, nicht ruckelig
  }

  const attach = (blob) => {
    const playable = blob.type && blob.type.startsWith('audio/') ? blob : new Blob([blob], { type: msg.audio_mime || 'audio/mpeg' })
    audio = new Audio()
    audio.preload = 'auto'
    audio.src = URL.createObjectURL(playable)
    audio.playbackRate = audioSpeed
    audio.addEventListener('loadedmetadata', () => { audio.playbackRate = audioSpeed; showProgress() })
    audio.addEventListener('play', () => {
      started = true
      wrap.classList.add('started')
      audio.playbackRate = audioSpeed
      if (activeAudioPause && activeAudioPause.audio !== audio) activeAudioPause.pause()
      activeAudioPause = { audio, pause: () => audio.pause() }
      showPlaying(true)
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(tick)
    })
    audio.addEventListener('pause', () => { showPlaying(false); showProgress() })
    // Am Ende ist alles wieder wie vor dem ersten Start: keine Leiste mehr, wieder "Länge, Größe" unter dem Titel
    audio.addEventListener('ended', () => {
      started = false
      wrap.classList.remove('started')
      showPlaying(false)
      audio.currentTime = 0
      seek.value = '0'
      showProgress()
    })
    seek.disabled = false
  }

  playBtn.addEventListener('click', async () => {
    if (openMenuEl || selectMode) return // gerade wurde das Nachrichten-Menü per langem Drücken geöffnet
    if (loading) return
    if (audio) {
      if (audio.paused) audio.play().catch(() => {})
      else audio.pause()
      return
    }
    loading = true
    playBtn.disabled = true
    playBtn.innerHTML = AUDIO_SPINNER // dreht sich, solange die Datei geladen wird
    metaEl.textContent = 'Lädt …'
    let gone = false
    try {
      attach(await fetchPhotoBlob(msg.audio_id))
      showProgress()
      audio.play().catch(() => { /* manche Handys verlangen noch einen Tipp auf Play */ })
    } catch (e) {
      if (e && e.status === 404) {
        gone = true
        metaEl.textContent = 'Nicht mehr vorhanden'
      } else {
        console.error('Audio laden:', e)
        metaEl.textContent = 'Laden fehlgeschlagen - nochmal tippen'
      }
    } finally {
      loading = false
      playBtn.disabled = gone
      showPlaying(!!audio && !audio.paused)
    }
  })

  // Spulen: beim Ziehen springt die Position sofort mit
  ;['pointerdown', 'touchstart'].forEach(name => seek.addEventListener(name, () => { seeking = true }, { passive: true }))
  ;['pointerup', 'pointercancel', 'touchend', 'change'].forEach(name => seek.addEventListener(name, () => { seeking = false }))
  seek.addEventListener('input', () => {
    if (!audio) return
    const duration = durationNow()
    if (!duration) return
    audio.currentTime = (Number(seek.value) / 1000) * duration
    showProgress()
  })

  showProgress()
  return wrap
}

// ----- Anzeigen -----
const photoMemUrls = {}   // Drive-ID -> Objekt-URL (nur die kleinen Vorschaubilder)
const photoPending = []
let photoActive = 0
let photoViewerEl = null
let photoViewerUrl = null
let photoViewerKey = null

function pumpPhotoQueue() {
  while (photoActive < 4 && photoPending.length) {
    const job = photoPending.shift()
    photoActive++
    job().catch(() => {}).finally(() => { photoActive--; pumpPhotoQueue() })
  }
}

// Holt ein Bild: erst aus dem Zwischenspeicher des Browsers, sonst über "get-photo" (mit Rechte-Prüfung)
async function fetchPhotoBlob(id) {
  const req = new Request('https://photo-cache.invalid/' + encodeURIComponent(id))
  let cache = null
  if ('caches' in window) {
    try {
      cache = await caches.open(PHOTO_CACHE_NAME)
      const hit = await cache.match(req)
      if (hit) return await hit.blob()
    } catch (e) { cache = null }
  }

  const { data: sessionData } = await supabaseClient.auth.getSession()
  const session = sessionData && sessionData.session
  if (!session) throw new Error('Nicht angemeldet')

  const res = await fetch(SUPABASE_URL + '/functions/v1/get-photo?id=' + encodeURIComponent(id), {
    headers: { Authorization: 'Bearer ' + session.access_token, apikey: SUPABASE_KEY }
  })
  if (!res.ok) {
    const err = new Error('Foto nicht verfügbar (' + res.status + ')')
    err.status = res.status
    throw err
  }
  const blob = await res.blob()

  if (cache) {
    try {
      await cache.put(req, new Response(blob, { headers: { 'Content-Type': blob.type || 'image/jpeg' } }))
      const keys = await cache.keys()
      for (let i = 0; i < keys.length - PHOTO_CACHE_MAX_ENTRIES; i++) await cache.delete(keys[i]) // die ältesten zuerst
    } catch (e) { /* Zwischenspeicher voll - egal */ }
  }
  return blob
}

async function getThumbUrl(id) {
  if (photoMemUrls[id]) return photoMemUrls[id]
  const blob = await fetchPhotoBlob(id)
  if (!photoMemUrls[id]) photoMemUrls[id] = URL.createObjectURL(blob)
  return photoMemUrls[id]
}

function loadThumbInto(wrap, img, id) {
  wrap.classList.remove('failed')
  wrap.classList.add('loading')
  photoPending.push(async () => {
    try {
      img.src = await getThumbUrl(id)
    } catch (e) {
      if (e && e.status === 404) wrap.classList.add('gone') // Foto wurde gelöscht (Nachricht weg oder Speicher voll)
      else { console.error('Foto laden:', e); wrap.classList.add('failed') }
    }
    wrap.classList.remove('loading')
  })
  pumpPhotoQueue()
}

// Das Foto in der Nachrichten-Blase
function buildPhotoElement(msg) {
  const wrap = document.createElement('button')
  wrap.type = 'button'
  wrap.className = 'msg-photo'
  wrap.setAttribute('aria-label', 'Foto ansehen')

  const w = Number(msg.photo_w) || 4
  const h = Number(msg.photo_h) || 3
  wrap.style.aspectRatio = String(Math.min(1.8, Math.max(0.7, w / h))) // Platz ist reserviert, bevor das Bild da ist

  const img = document.createElement('img')
  img.alt = 'Foto'
  img.draggable = false
  wrap.appendChild(img)

  const thumbId = msg.photo_thumb_id || msg.photo_id
  wrap.addEventListener('click', () => {
    if (openMenuEl) return // gerade wurde das Nachrichten-Menü per langem Drücken geöffnet
    if (selectMode || wrap.classList.contains('gone')) return
    if (wrap.classList.contains('failed')) { loadThumbInto(wrap, img, thumbId); return }
    openPhotoViewer(msg)
  })

  loadThumbInto(wrap, img, thumbId)
  return wrap
}

// ===== Einmalansicht-Fotos =====
// Jede Person (außer dem Absender) darf so ein Foto genau einmal anschauen, danach ist es für sie weg.
// Erst wenn alle Berechtigten es einmal gesehen haben, löscht der Server die Datei wirklich - dann zeigt
// die Nachricht bei allen "Foto wurde angeschaut, nicht mehr verfügbar" (kommt per Realtime-Update automatisch).
const viewOnceSeenLocally = new Set() // message.id, damit ein zweites Antippen nicht nochmal den Server fragt

function buildViewOnceElement(msg, isOwn) {
  // Zwei Zustände, wie bei WhatsApp: "Foto" (blau, antippbar) oder "Geöffnet" (grau, nicht mehr antippbar).
  // Als Absender kannst du dein eigenes Einmalansicht-Foto nie (wieder) ansehen, nur verfolgen ob es schon offen ist.
  const done = !msg.photo_id || msg.view_once_done
  const openedByMe = !isOwn && viewOnceSeenLocally.has(msg.id)
  const opened = done || openedByMe

  // Bewusst KEIN "msg-photo" (das würde die Blase auf Foto-Größe aufziehen) - ohne Bild zum Anzeigen
  // soll das genauso klein bleiben wie eine normale Textnachricht.
  const wrap = document.createElement('button')
  wrap.type = 'button'
  wrap.className = 'msg-view-once'

  if (opened) {
    wrap.classList.add('opened')
    wrap.disabled = true
    wrap.innerHTML = '<span class="view-once-icon">1</span><span class="view-once-label">' + (isOwn ? 'Foto · Geöffnet' : 'Geöffnet') + '</span>'
    return wrap
  }

  if (isOwn) {
    // Noch nicht geöffnet, aber der Absender kann sein eigenes Einmalansicht-Foto nicht ansehen
    wrap.disabled = true
    wrap.setAttribute('aria-label', 'Einmalansicht-Foto, noch nicht geöffnet')
    wrap.innerHTML = '<span class="view-once-icon">1</span><span class="view-once-label">Foto</span>'
    return wrap
  }

  wrap.setAttribute('aria-label', 'Einmalansicht-Foto anschauen')
  wrap.innerHTML = '<span class="view-once-icon">1</span><span class="view-once-label">Foto</span>'
  wrap.addEventListener('click', () => {
    if (selectMode || wrap.classList.contains('loading')) return
    openViewOnceMessage(msg, wrap)
  })
  return wrap
}

async function openViewOnceMessage(msg, wrapEl) {
  if (wrapEl) wrapEl.classList.add('loading')
  try {
    const { data: sessionData } = await supabaseClient.auth.getSession()
    const session = sessionData && sessionData.session
    if (!session) throw new Error('Nicht angemeldet')

    const res = await fetch(SUPABASE_URL + '/functions/v1/view-once-open', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + session.access_token,
        apikey: SUPABASE_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ table: viewOnceTableName(msg), id: msg.id })
    })

    const contentType = res.headers.get('content-type') || ''
    if (res.ok && contentType.startsWith('image/')) {
      const blob = await res.blob()
      viewOnceSeenLocally.add(msg.id)
      openViewOnceViewer(blob)
      setOpenedState(wrapEl)
      return
    }

    const data = await res.json().catch(() => ({}))
    if (data && data.status === 'already_viewed') {
      viewOnceSeenLocally.add(msg.id)
      showToast('Das hast du dir schon angesehen.')
    } else if (data && data.status === 'gone') {
      showToast('Dieses Foto ist nicht mehr verfügbar.')
    } else {
      showToast(data && data.error ? data.error : 'Das Foto konnte nicht geöffnet werden.')
    }
    setOpenedState(wrapEl)
  } catch (e) {
    console.error('Einmalansicht:', e)
    if (wrapEl) wrapEl.classList.remove('loading')
    showToast('Keine Verbindung. Bitte versuch es gleich noch einmal.')
  }
}

function viewOnceTableName(msg) {
  return ('recipient_id' in msg) ? 'direct_messages' : 'messages'
}

function setOpenedState(wrapEl) {
  if (!wrapEl) return
  wrapEl.classList.remove('loading')
  wrapEl.classList.add('opened')
  wrapEl.disabled = true
  wrapEl.innerHTML = '<span class="view-once-icon">1</span><span class="view-once-label">Geöffnet</span>'
}

// Eigene kleine Vollbild-Ansicht: wird NICHT im Browser-Zwischenspeicher abgelegt (anders als normale Fotos)
// und die Objekt-URL wird beim Schließen sofort wieder freigegeben.
function openViewOnceViewer(blob) {
  closePhotoViewer()
  const url = URL.createObjectURL(blob)
  const overlay = document.createElement('div')
  overlay.className = 'photo-viewer'
  const img = document.createElement('img')
  img.alt = 'Foto'
  img.src = url
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'photo-viewer-btn photo-viewer-close'
  closeBtn.setAttribute('aria-label', 'Schließen')
  closeBtn.title = 'Schließen'
  closeBtn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12"/><path d="M18 6L6 18"/></svg>'
  const buttons = document.createElement('div')
  buttons.className = 'photo-viewer-buttons'
  buttons.appendChild(closeBtn)
  const hint = document.createElement('div')
  hint.className = 'photo-viewer-status'
  hint.textContent = 'Einmalansicht · kein Herunterladen möglich · nicht mehr abrufbar, sobald du schließt'
  overlay.append(img, buttons, hint)

  const finish = () => {
    overlay.remove()
    URL.revokeObjectURL(url)
    document.removeEventListener('keydown', onKey)
  }
  const onKey = e => { if (e.key === 'Escape') finish() }
  document.addEventListener('keydown', onKey)
  closeBtn.addEventListener('click', finish)
  overlay.addEventListener('click', e => { if (e.target === overlay) finish() })
  document.body.appendChild(overlay)
}

function closePhotoViewer() {
  if (photoViewerEl) { photoViewerEl.remove(); photoViewerEl = null }
  if (photoViewerUrl) { URL.revokeObjectURL(photoViewerUrl); photoViewerUrl = null }
  photoViewerKey = null
  document.removeEventListener('keydown', onPhotoViewerKey)
}

function onPhotoViewerKey(e) {
  if (e.key === 'Escape') closePhotoViewer()
}

// Großansicht: erst die Vorschau, dann nachgeladen das Foto in voller Qualität.
// Oben rechts zwei runde Knöpfe: Speichern (Pfeil nach unten) und Schließen (Kreuz).
async function openPhotoViewer(msg) {
  closePhotoViewer()
  const key = msg.photo_id + ':' + Date.now()
  photoViewerKey = key
  let fullBlob = null

  const overlay = document.createElement('div')
  overlay.className = 'photo-viewer loading'

  const img = document.createElement('img')
  img.alt = 'Foto'
  if (msg.photo_thumb_id && photoMemUrls[msg.photo_thumb_id]) img.src = photoMemUrls[msg.photo_thumb_id]

  const saveBtn = document.createElement('button')
  saveBtn.type = 'button'
  saveBtn.className = 'photo-viewer-btn photo-viewer-save'
  saveBtn.setAttribute('aria-label', 'In der Galerie speichern')
  saveBtn.title = 'Speichern'
  saveBtn.disabled = true
  saveBtn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="M7 11l5 5 5-5"/><path d="M5 20h14"/></svg>'

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'photo-viewer-btn photo-viewer-close'
  closeBtn.setAttribute('aria-label', 'Schließen')
  closeBtn.title = 'Schließen'
  closeBtn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12"/><path d="M18 6L6 18"/></svg>'
  closeBtn.addEventListener('click', closePhotoViewer)

  const buttons = document.createElement('div')
  buttons.className = 'photo-viewer-buttons'
  buttons.append(saveBtn, closeBtn)

  const status = document.createElement('div')
  status.className = 'photo-viewer-status'
  status.textContent = 'Wird geladen …'

  // Speichern: am Handy über das Teilen-Menü ("Bild speichern" -> Galerie), sonst normaler Download
  saveBtn.addEventListener('click', async () => {
    if (!fullBlob) return
    const name = 'Foto_' + String(msg.created_at || '').slice(0, 10) + '.jpg'
    try {
      const file = new File([fullBlob], name, { type: 'image/jpeg' })
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file] })
        return
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return // Teilen-Menü wurde geschlossen
    }
    const a = document.createElement('a')
    a.href = photoViewerUrl
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
  })

  overlay.append(img, buttons, status)
  overlay.addEventListener('click', e => { if (e.target === overlay) closePhotoViewer() })
  document.body.appendChild(overlay)
  photoViewerEl = overlay
  document.addEventListener('keydown', onPhotoViewerKey)

  try {
    const blob = await fetchPhotoBlob(msg.photo_id)
    if (photoViewerKey !== key) return // inzwischen geschlossen
    fullBlob = blob
    photoViewerUrl = URL.createObjectURL(blob)
    img.src = photoViewerUrl
    saveBtn.disabled = false
    overlay.classList.remove('loading')
  } catch (e) {
    console.error('Foto öffnen:', e)
    if (photoViewerKey === key) status.textContent = e && e.status === 404 ? 'Dieses Foto wurde gelöscht.' : 'Das Foto konnte nicht geladen werden.'
  }
}

// Beim Abmelden: Zwischenspeicher leeren (wichtig auf geteilten Geräten)
async function clearPhotoCache() {
  closePhotoViewer()
  Object.keys(photoMemUrls).forEach(id => { URL.revokeObjectURL(photoMemUrls[id]); delete photoMemUrls[id] })
  try { if ('caches' in window) await caches.delete(PHOTO_CACHE_NAME) } catch (e) { /* egal */ }
}

// ----- Emoji-Button links im Eingabefeld: fügt ein Emoji im Text ein -----
let openTextEmojiEl = null

function closeTextEmojiPicker() {
  if (openTextEmojiEl) { openTextEmojiEl.remove(); openTextEmojiEl = null }
}

// Die Emoji-Daten (emojis.json: name, category, code, search) werden beim ersten Öffnen geladen und gemerkt
const EMOJI_RECENT_NAME = 'Häufig genutzt'
const EMOJI_TAB_ICONS = {
  'Smileys & Emotionen': '😀', 'Menschen & Körper': '👋', 'Tiere & Natur': '🐻', 'Essen & Trinken': '🍔',
  'Reisen & Orte': '🚗', 'Aktivitäten': '⚽', 'Objekte': '💡', 'Symbole': '❤️', 'Flaggen': '🏁'
}
let emojiDataPromise = null

// Suchtext vereinheitlichen: klein geschrieben, ohne Akzente und Umlautpunkte ("Mädchen" findet auch "madchen")
function normalizeEmojiSearch(text) {
  return String(text).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
}

function loadEmojiData() {
  if (!emojiDataPromise) {
    emojiDataPromise = fetch('emojis.json')
      .then(res => {
        if (!res.ok) throw new Error('HTTP ' + res.status)
        return res.json()
      })
      .then(list => {
        const categories = []
        const byCategory = {}
        const byEmoji = {}
        list.forEach(item => {
          item._s = normalizeEmojiSearch(item.name + ' ' + item.search)
          if (!byCategory[item.category]) { byCategory[item.category] = []; categories.push(item.category) }
          byCategory[item.category].push(item)
          byEmoji[item.emoji] = item
        })
        return { list, categories, byCategory, byEmoji }
      })
      .catch(err => { emojiDataPromise = null; throw err })
  }
  return emojiDataPromise
}

// ----- "Häufig genutzt": pro Nutzer (auf diesem Gerät) die am meisten und zuletzt benutzten Emojis -----
const EMOJI_RECENT_SHOWN = 24
const EMOJI_RECENT_STORED = 60

function emojiRecentKey() {
  return 'emojiRecent:' + (currentUser ? currentUser.id : 'gast')
}

function readEmojiRecent() {
  try {
    const list = JSON.parse(localStorage.getItem(emojiRecentKey()) || '[]')
    return Array.isArray(list) ? list : []
  } catch (e) {
    return []
  }
}

// Wertung: Anzahl der Benutzungen, die mit der Zeit abklingt (Halbwertszeit 14 Tage) - so steigen oft benutzte
// Emojis nach oben, und neu benutzte werden nicht von alten Dauerbrennern verdrängt
function emojiRecentScore(entry) {
  const days = Math.max(0, (Date.now() - entry.t) / 86400000)
  return entry.n * Math.pow(0.5, days / 14)
}

function recordEmojiUse(emoji) {
  try {
    const list = readEmojiRecent()
    const entry = list.find(x => x.e === emoji)
    if (entry) { entry.n += 1; entry.t = Date.now() }
    else list.push({ e: emoji, n: 1, t: Date.now() })
    list.sort((a, b) => emojiRecentScore(b) - emojiRecentScore(a))
    localStorage.setItem(emojiRecentKey(), JSON.stringify(list.slice(0, EMOJI_RECENT_STORED)))
  } catch (e) { /* Speicher nicht verfügbar: dann merkt sich die App eben nichts */ }
}

// Ein Emoji aus "Häufig genutzt" entfernen (zum Beispiel, wenn man es aus Versehen angetippt hat)
function removeEmojiFromRecent(emoji) {
  try {
    const list = readEmojiRecent().filter(entry => entry.e !== emoji)
    localStorage.setItem(emojiRecentKey(), JSON.stringify(list))
  } catch (e) { /* nichts zu tun */ }
}

// Rechtsklick (PC) oder langes Drücken (Handy) auf ein Emoji ruft onOpen auf (öffnet das Löschen-Menü)
function enableEmojiMenu(btn, onOpen) {
  let timer = null
  let opened = false
  const open = () => {
    if (opened) return
    opened = true
    clearTimeout(timer)
    onOpen()
  }
  btn.addEventListener('mousedown', () => { opened = false })
  btn.addEventListener('contextmenu', e => { e.preventDefault(); open() })
  btn.addEventListener('touchstart', () => { opened = false; timer = setTimeout(open, 500) }, { passive: true })
  btn.addEventListener('touchmove', () => clearTimeout(timer), { passive: true })
  btn.addEventListener('touchcancel', () => clearTimeout(timer))
  btn.addEventListener('touchend', e => {
    clearTimeout(timer)
    if (opened) e.preventDefault() // das Loslassen nach dem langen Drücken soll nichts einfügen
  })
}

// Kleines Menü mit "Löschen" unter (oder über) dem Emoji. Schließt wie das Nachrichtenmenü bei einem Klick daneben.
function openEmojiDeleteMenu(anchorBtn, onDelete) {
  closeMessageMenu()

  const menu = document.createElement('div')
  menu.className = 'msg-menu'
  menu.addEventListener('click', e => e.stopPropagation())

  const del = document.createElement('button')
  del.className = 'msg-menu-item danger'
  del.textContent = 'Löschen'
  del.addEventListener('click', () => {
    closeMessageMenu()
    onDelete()
  })
  menu.appendChild(del)
  document.body.appendChild(menu)

  const margin = 8
  const rect = anchorBtn.getBoundingClientRect()
  const size = menu.getBoundingClientRect()
  let left = rect.left + rect.width / 2 - size.width / 2
  let top = rect.bottom + 6
  if (top + size.height > window.innerHeight - margin) top = rect.top - size.height - 6
  left = Math.min(Math.max(left, margin), window.innerWidth - size.width - margin)
  menu.style.left = left + 'px'
  menu.style.top = Math.max(margin, top) + 'px'

  openMenuEl = menu
}

function getRecentEmojiItems(data) {
  return readEmojiRecent()
    .sort((a, b) => emojiRecentScore(b) - emojiRecentScore(a))
    .map(entry => data.byEmoji[entry.e])
    .filter(Boolean)
    .slice(0, EMOJI_RECENT_SHOWN)
}

// Emoji-Auswahl im Hintergrund vorwärmen: Daten und die ersten Bilder werden schon nach dem Login geladen
// und liegen dann im Zwischenspeicher des Browsers - der Picker geht danach deutlich schneller auf
function warmUpEmojiPicker() {
  const run = () => loadEmojiData().then(data => {
    const firstCategory = data.byCategory[data.categories[0]] || []
    const emojis = firstCategory.slice(0, 48).map(item => item.emoji)
      .concat(Object.values(EMOJI_TAB_ICONS), ['🕒'])
    emojis.forEach(emoji => { new Image().src = emojiSourceChain(emojiIconId(emoji))[0] })
  }).catch(() => {})

  if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 5000 })
  else setTimeout(run, 3000)
}

// Baut die Emoji-Auswahl (Suche, Reiter, Raster). onPick(emoji) wird beim Antippen eines Emojis aufgerufen.
// Genutzt vom Nachrichtenfeld (Knopf 😊) und für Reaktionen (Knopf +). allowRemove: "Häufig genutzt" lässt sich aufräumen.
function buildEmojiPanel(onPick, { allowRemove = false } = {}) {
  const picker = document.createElement('div')
  picker.className = 'emoji-picker emoji-panel'
  // Klicks im Picker nicht an die Seite weitergeben (die schließt sonst Menüs); ein offenes Löschen-Menü schließen
  picker.addEventListener('click', e => { e.stopPropagation(); if (openMenuEl && openMenuEl !== picker) closeMessageMenu() })

  const search = document.createElement('input')
  search.type = 'text'
  search.className = 'emoji-search'
  search.placeholder = 'Emoji suchen …'
  search.autocomplete = 'off'
  search.setAttribute('aria-label', 'Emoji suchen')
  search.enterKeyHint = 'search'

  // Ein Klick auf ein Emoji soll den Cursor im Nachrichtenfeld nicht wegnehmen (nur das Suchfeld darf den Fokus holen)
  picker.addEventListener('mousedown', e => { if (e.target !== search) e.preventDefault() })

  const tabs = document.createElement('div')
  tabs.className = 'emoji-tabs'
  const grid = document.createElement('div')
  grid.className = 'emoji-grid'
  grid.textContent = 'Lade Emojis …'

  picker.appendChild(search)
  picker.appendChild(tabs)
  picker.appendChild(grid)

  loadEmojiData().then(data => {
    if (!picker.isConnected) return // wurde inzwischen wieder geschlossen

    const sections = []
    sections.push({ name: EMOJI_RECENT_NAME, icon: '🕒', items: getRecentEmojiItems(data) })
    data.categories.forEach(name => {
      sections.push({ name, icon: EMOJI_TAB_ICONS[name] || data.byCategory[name][0].emoji, items: data.byCategory[name] })
    })

    function renderItems(items, emptyText, removable = false) {
      grid.innerHTML = ''
      grid.scrollTop = 0
      if (items.length === 0) {
        const note = document.createElement('p')
        note.className = 'emoji-empty'
        note.textContent = emptyText
        grid.appendChild(note)
        return
      }
      items.forEach(item => {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'emoji-picker-btn'
        btn.title = item.name
        btn.setAttribute('aria-label', item.name)
        btn.appendChild(createEmojiImg(item.emoji))
        btn.addEventListener('click', () => {
          onPick(item.emoji)
          recordEmojiUse(item.emoji)
        })
        if (removable && allowRemove) {
          enableEmojiMenu(btn, () => openEmojiDeleteMenu(btn, () => {
            removeEmojiFromRecent(item.emoji)
            sections[0].items = getRecentEmojiItems(data)
            btn.remove()
            if (!grid.querySelector('.emoji-picker-btn')) showSection(0)
          }))
        }
        grid.appendChild(btn)
      })
      if (removable && allowRemove) {
        const hint = document.createElement('p')
        hint.className = 'emoji-hint'
        hint.textContent = 'Zum Löschen: Rechtsklick oder gedrückt halten'
        grid.appendChild(hint)
      }
    }

    let currentIndex = 0
    function showSection(index) {
      currentIndex = index
      search.value = ''
      tabs.querySelectorAll('.emoji-tab').forEach((tab, i) => tab.classList.toggle('active', i === index))
      const section = sections[index]
      renderItems(
        section.items,
        'Noch leer. Hier erscheinen deine am häufigsten und zuletzt benutzten Emojis.',
        section.name === EMOJI_RECENT_NAME
      )
    }

    sections.forEach((section, index) => {
      const tab = document.createElement('button')
      tab.type = 'button'
      tab.className = 'emoji-tab'
      tab.title = section.name
      tab.setAttribute('aria-label', section.name)
      tab.appendChild(createEmojiImg(section.icon))
      tab.addEventListener('click', () => showSection(index))
      tabs.appendChild(tab)
    })

    // Suche: alle Wörter müssen im Namen oder in den Suchbegriffen vorkommen (Deutsch und Englisch)
    search.addEventListener('input', () => {
      const query = normalizeEmojiSearch(search.value).trim()
      if (!query) { showSection(currentIndex); return }
      const words = query.split(/\s+/)
      tabs.querySelectorAll('.emoji-tab').forEach(tab => tab.classList.remove('active'))
      renderItems(
        data.list.filter(item => words.every(word => item._s.includes(word))).slice(0, 200),
        'Keine Treffer.'
      )
    })

    // Startet bei "Häufig genutzt", solange dort schon etwas steht, sonst bei den Smileys
    showSection(sections[0].items.length > 0 ? 0 : 1)
  }).catch(() => {
    if (picker.isConnected) grid.textContent = 'Emojis konnten nicht geladen werden.'
  })

  return picker
}

function toggleTextEmojiPicker(anchorBtn, evt) {
  if (evt) evt.stopPropagation() // sonst schließt der Klick den Picker über den globalen Listener sofort wieder
  if (openTextEmojiEl) { closeTextEmojiPicker(); return }
  closeAttachMenu()

  const picker = buildEmojiPanel(emoji => insertEmojiInInput(emoji), { allowRemove: true })
  picker.classList.add('input-emoji-picker')
  anchorBtn.parentElement.appendChild(picker)
  openTextEmojiEl = picker
}

document.addEventListener('click', closeTextEmojiPicker)

function insertEmojiInInput(emoji) {
  insertIntoMessageInput(emoji)
}

// Reaktionen (Daumen hoch/runter) zu einer Liste von Nachrichten-IDs laden
async function loadReactionsFor(ids) {
  const map = {}
  if (!ids || ids.length === 0) return map

  const table = isDmRoom() ? 'dm_reactions' : 'message_reactions'
  const { data } = await supabaseClient
    .from(table)
    .select('message_id, emoji, user_id')
    .in('message_id', ids)

  ;(data || []).forEach(r => {
    if (!map[r.message_id]) map[r.message_id] = { counts: {}, mine: null, users: [] }
    map[r.message_id].users.push({ user_id: r.user_id, emoji: r.emoji })
    map[r.message_id].counts[r.emoji] = (map[r.message_id].counts[r.emoji] || 0) + 1
    if (r.user_id === currentUser.id) map[r.message_id].mine = r.emoji
  })

  return map
}

function showEmptyHint() {
  const hint = document.createElement('p')
  hint.className = 'chat-empty'
  hint.textContent = 'Noch keine Nachrichten. Schreib die erste!'
  document.getElementById('chat-box').appendChild(hint)
}

// "Heute", "Gestern" oder "Vorgestern" für Nachrichten der letzten drei Kalendertage, sonst null
function relativeDayLabel(date) {
  const now = new Date()
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate())
  const days = Math.round((startOf(now) - startOf(date)) / 86400000)
  if (days === 0) return 'Heute'
  if (days === 1) return 'Gestern'
  if (days === 2) return 'Vorgestern'
  return null
}

// Zeitstempel: heute nur Uhrzeit, gestern/vorgestern mit Wort, sonst Datum
function formatTime(isoString) {
  const d = new Date(isoString)
  const time = d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })

  const label = relativeDayLabel(d)
  if (label === 'Heute') return time
  if (label) return label + ', ' + time

  const date = d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' })
  return date + ', ' + time
}

// Nur die Uhrzeit, ohne Datum - das Datum steht ja schon im Trenner über der Nachricht
function formatTimeOnly(isoString) {
  return new Date(isoString).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
}

// Zeit-Anzeige für die Chatliste: heute die Uhrzeit, dann "Gestern" und "Vorgestern", älter nur das Datum
function formatChatListTime(isoString) {
  const d = new Date(isoString)
  const label = relativeDayLabel(d)
  if (label === 'Heute') {
    return d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
  }
  if (label) return label
  return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' })
}

// ===== Emojis: überall als Noto-Bilder, nirgends als (hässliche) Systemzeichen =====
// Alle Emoji-Bilder kommen über das CDN jsDelivr aus dem Satz "Noto Emoji" von Google (Apache-Lizenz):
// Bild-Adresse = EMOJI_CDN_BASE + Emoji-Code + ".png". Es werden keine einzelnen Bilder im Projekt gespeichert.
// Achtung: Den Pfad ".../noto-emoji@main/png/72/..." gibt es im Noto-Repository nicht mehr (404). Die Bilder liegen
// jetzt unter 2D/ (flach) und 3D/ (plastisch). Für den flachen Look unten "3D" durch "2D" ersetzen.
// Die Version ist auf einen festen Stand gepinnt, damit spätere Umbauten im Repository nichts kaputt machen.
const EMOJI_CDN_BASE = 'https://cdn.jsdelivr.net/gh/googlefonts/noto-emoji@e20cbc2bbec1926686be9f9bee7d1d2cfa1fea0e/3D/png/72/emoji_u'
const EMOJI_TWEMOJI_BASE = 'https://cdn.jsdelivr.net/gh/jdecked/twemoji@15.1.0/assets/svg/' // Ersatz, falls ein Noto-Bild fehlt

function emojiHexParts(emoji) {
  return Array.from(emoji).map(ch => ch.codePointAt(0).toString(16))
}

// Twemoji-Schreibweise des Emoji-Codes: Hex mit "-", das Zusatzzeichen fe0f nur bei Verbund-Emojis
function emojiIconId(emoji) {
  const parts = emojiHexParts(emoji)
  return (parts.includes('200d') ? parts : parts.filter(part => part !== 'fe0f')).join('-')
}

// Reihenfolge der Bildquellen: Noto (ohne fe0f), Noto (mit fe0f, falls anders), Twemoji. Danach das Systemzeichen.
function emojiSourceChain(icon) {
  const parts = icon.split('-')
  const stripped = parts.filter(part => part !== 'fe0f').join('_')
  const kept = parts.join('_')
  const chain = [EMOJI_CDN_BASE + stripped + '.png']
  if (kept !== stripped) chain.push(EMOJI_CDN_BASE + kept + '.png')
  chain.push(EMOJI_TWEMOJI_BASE + icon + '.svg')
  return chain
}

// Fehlt ein Bild, geht es mit der nächsten Quelle weiter; zuletzt bleibt das Emoji-Zeichen stehen
function attachEmojiFallback(img) {
  if (img.dataset.emojiReady) return
  img.dataset.emojiReady = '1'
  img.addEventListener('error', () => {
    const chain = emojiSourceChain(img.dataset.emoji || '')
    const next = Number(img.dataset.emojiStage || 0) + 1
    if (next < chain.length) {
      img.dataset.emojiStage = String(next)
      img.src = chain[next]
    } else if (img.parentNode) {
      img.replaceWith(document.createTextNode(img.alt))
    }
  })
}

// Ein Emoji-Bild direkt bauen (für den Emoji-Picker)
function createEmojiImg(emoji) {
  const img = document.createElement('img')
  img.className = 'emoji'
  img.alt = emoji
  img.draggable = false
  img.loading = 'lazy'
  img.decoding = 'async'
  img.dataset.emoji = emojiIconId(emoji)
  attachEmojiFallback(img)
  img.src = emojiSourceChain(img.dataset.emoji)[0]
  return img
}

// Alle Emoji-Zeichen im Text eines Elements durch Bilder ersetzen.
// window.twemoji (aus index.html) wird nur zum Finden der Emojis benutzt, die Bilder kommen von Noto.
function applyEmojiImages(el) {
  if (!window.twemoji || !el) return
  window.twemoji.parse(el, {
    callback: icon => emojiSourceChain(icon)[0],
    attributes: (rawText, iconId) => ({ 'data-emoji': iconId })
  })
  if (el.querySelectorAll) el.querySelectorAll('img.emoji').forEach(attachEmojiFallback)
}

// Automatisch für ALLES, was in der App neu erscheint (empfangene und gesendete Nachrichten, Antworten, Chatliste,
// Reaktionen, Umfragen ...): Emoji-Zeichen werden sofort durch Bilder ersetzt. Das Nachrichtenfeld regelt sich selbst
// (wegen des Cursors) und wird hier ausgelassen.
function startEmojiObserver() {
  if (!window.twemoji || !('MutationObserver' in window)) return
  const pending = new Set()
  let scheduled = false

  function flush() {
    scheduled = false
    pending.forEach(node => {
      const target = node.nodeType === Node.TEXT_NODE ? node.parentElement : node
      if (!target || !target.isConnected) return
      if (target.closest && target.closest('#message-input')) return
      if (window.twemoji.test(target.textContent)) applyEmojiImages(target)
    })
    pending.clear()
  }

  new MutationObserver(mutations => {
    for (const mutation of mutations) {
      if (mutation.type === 'characterData') pending.add(mutation.target)
      else mutation.addedNodes.forEach(node => {
        if (node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.TEXT_NODE) pending.add(node)
      })
    }
    if (pending.size && !scheduled) {
      scheduled = true
      requestAnimationFrame(flush)
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true })
}

// Eine Nachricht als Element in den Chat einfügen
// (textContent statt innerHTML: Namen und Text können kein HTML einschleusen)
// Schreibt dieselbe Person mehrere Nachrichten hintereinander, steht das Profilbild nur bei der untersten. Bei den
// anderen bleibt der Platz frei (unsichtbar), damit alle Sprechblasen genau untereinander stehen. Datums-Trenner,
// die Linie "neue Nachrichten", Umfragen usw. unterbrechen so eine Reihe. Das passiert zentral über einen Beobachter auf
// dem Chatfenster, damit es auch bei neuen, gelöschten oder nachgeladenen Nachrichten stimmt.
function refreshAvatarRuns() {
  const chatBox = document.getElementById('chat-box')
  if (!chatBox) return
  const rows = chatBox.children
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (!row.classList.contains('msg-row') || !row.querySelector(':scope > .msg-avatar')) continue
    const next = row.nextElementSibling
    const sameRun = !!next && next.classList.contains('msg-row') && next.dataset.senderId === row.dataset.senderId &&
      !!next.querySelector(':scope > .msg-avatar')
    row.classList.toggle('avatar-hidden', sameRun)
  }
}

if (typeof MutationObserver !== 'undefined') {
  const chatBoxForRuns = document.getElementById('chat-box')
  if (chatBoxForRuns) new MutationObserver(refreshAvatarRuns).observe(chatBoxForRuns, { childList: true })
}

function renderMessage(msg) {
  const chatBox = document.getElementById('chat-box')

  // Doppelte vermeiden (z. B. wenn Realtime und Laden sich überschneiden)
  if (chatBox.querySelector(`[data-id="${msg.id}"]`)) return

  const emptyHint = chatBox.querySelector('.chat-empty')
  if (emptyHint) emptyHint.remove()

  noteSeenMessage(msg)

  messagesById[msg.id] = msg

  const isOwn = msg.sender_id === perspectiveUserId()
  const author =
    (msg.profiles && msg.profiles.display_name) ||
    (profileCache[msg.sender_id] && profileCache[msg.sender_id].name) ||
    'Unbekannt'

  const row = document.createElement('div')
  row.className = 'msg-row ' + (isOwn ? 'own' : 'other')
  row.dataset.id = msg.id
  row.dataset.createdAt = msg.created_at
  row.dataset.senderId = msg.sender_id

  if (!isOwn) {
    const avatar = document.createElement('div')
    avatar.className = 'msg-avatar'
    avatar.style.background = avatarColor(msg.sender_id); avatar.dataset.uid = msg.sender_id
    avatar.textContent = initialsOf(author)
    row.appendChild(avatar)
  }

  const msgElement = document.createElement('div')
  msgElement.className = 'msg ' + (isOwn ? 'own' : 'other')

  const meta = document.createElement('div')
  meta.className = 'msg-meta'

  // Im Einzelchat kennt man den Absender schon durch den Titel oben, im Gruppenchat nicht
  if (!isOwn && currentRoom.type === 'group') {
    const authorEl = document.createElement('span')
    authorEl.className = 'msg-author'
    authorEl.textContent = author + birthdayMark(msg.sender_id)
    meta.appendChild(authorEl)
  }

  // Uhrzeit (und "bearbeitet") stehen unten an der Nachricht, nicht oben
  const footer = document.createElement('div')
  footer.className = 'msg-footer'

  const timeEl = document.createElement('span')
  timeEl.className = 'msg-time'
  timeEl.textContent = formatTimeOnly(msg.created_at)
  footer.appendChild(timeEl)

  if (msg.edited_at) {
    const editedTag = document.createElement('span')
    editedTag.className = 'msg-edited'
    editedTag.textContent = '(bearbeitet)'
    footer.appendChild(editedTag)
  }

  // Menü öffnen: nicht mehr über einen eigenen Button, sondern per Rechtsklick (PC) oder
  // langem Tippen (Handy) direkt auf der Nachricht - Kopieren geht bei jeder Nachricht,
  // der Rest hängt davon ab, wem sie gehört
  const canEdit = isOwn && !isAdmin() && !msg.photo_id && !msg.audio_id // Foto- und Audio-Nachrichten lassen sich nicht bearbeiten, Einladungen (reiner Text) schon
  const canDelete = isOwn || isAdmin()
  const canReact = !isAdmin()
  const canReply = !isAdmin() && (currentRoom.type === 'group' || currentRoom.type === 'dm')
  const canCopy = !!msg.text
  const canDownloadAudio = !!msg.audio_id
  const canForward = !isAdmin() && !msg.view_once && (!!msg.text || ((!!msg.photo_id || !!msg.audio_id) && !isPhotoBlockedSelf() && !uploadsDisabled)) && (currentRoom.type === 'group' || currentRoom.type === 'dm')
  const canReport = !isOwn && !isAdmin() && (currentRoom.type === 'group' || currentRoom.type === 'dm')
  // Info (wer hat die Nachricht gelesen/bekommen) und Häkchen: für eigene Nachrichten in Einzelchat und Gruppe.
  // Der Admin sieht sie an allen Nachrichten (Gruppe und Einblick in Einzelchats): wer hat gelesen, wer nicht, und wann
  const canInfo = READ_RECEIPTS_ENABLED && (isAdmin()
    ? (currentRoom.type === 'group' || currentRoom.type === 'dm-view')
    : isOwn && (currentRoom.type === 'group' || currentRoom.type === 'dm'))

  attachMessageMenuTriggers(msgElement, msg, { canEdit, canDelete, canReact, canInfo, canReply, canCopy, canDownloadAudio, canReport, canForward })
  if (canReply) attachReplyGesture(row, msg)

  const textEl = document.createElement('div')
  textEl.className = 'msg-text'
  // Der Text selbst steht als reiner Textknoten davor, die Fußzeile (Uhrzeit + Haken)
  // wird gleich als eigenes, rechts schwebendes Element direkt danach eingehängt (siehe unten) -
  // dadurch rutscht sie bei kurzen Nachrichten ans Textende, bei langen presst sie sich unten rechts an
  const invitation = parseInvitation(msg.text)
  if (invitation) {
    textEl.appendChild(buildInvitationCard(invitation))
  } else {
    appendFormattedText(textEl, msg.text || '')
    markBigEmoji(textEl, msg.text || '')
  }

  const reactRow = document.createElement('div')
  reactRow.className = 'msg-reactions'
  renderReactionChips(reactRow, msg.id)

  if (meta.children.length > 0) msgElement.appendChild(meta)
  if (msg.forwarded) {
    const forwardedTag = document.createElement('div')
    forwardedTag.className = 'msg-forwarded'
    forwardedTag.textContent = 'Weitergeleitet'
    msgElement.appendChild(forwardedTag)
  }
  if (msg.reply_to_id) msgElement.appendChild(buildReplyQuote(msg.reply_to_id))
  if (msg.view_once) {
    msgElement.classList.add('has-view-once')
    if (!msg.text) msgElement.classList.add('view-once-row')
    msgElement.appendChild(buildViewOnceElement(msg, isOwn))
  } else if (msg.photo_id) {
    msgElement.classList.add('has-photo')
    msgElement.appendChild(buildPhotoElement(msg))
    if (!msg.text) textEl.classList.add('photo-only')
  }
  if (msg.audio_id) {
    msgElement.classList.add('has-audio')
    if (isFileMessage(msg)) msgElement.classList.add('has-pdf') // "pdf" im Klassennamen gilt für alle Dateikarten
    if (isPdfMessage(msg) && msg.photo_thumb_id) msgElement.classList.add('has-preview')
    msgElement.appendChild(isFileMessage(msg) ? buildFileElement(msg) : buildAudioElement(msg))
  }
  msgElement.appendChild(textEl)

  // Häkchen direkt neben der Uhrzeit (1 grau = gesendet, 2 grau = zugestellt, 2 blau = gelesen)
  if (canInfo) {
    const ticksEl = document.createElement('button')
    ticksEl.type = 'button'
    ticksEl.className = 'msg-ticks sent'
    ticksEl.addEventListener('click', (e) => {
      e.stopPropagation()
      openMessageInfo(msg.created_at, msg.sender_id)
    })
    footer.appendChild(ticksEl)
    row.classList.add('has-ticks')
  }

  // Als letztes Kind IN den Text eingehängt (nicht danach als eigener Block) - das "float" in der
  // CSS lässt den Text drum herum laufen, wie bei WhatsApp
  placeMessageFooter(textEl, footer)
  msgElement.appendChild(reactRow)
  msgElement.classList.toggle('has-reactions', reactRow.childElementCount > 0)

  row.appendChild(msgElement)
  updateTicks(row)

  // Nur nach unten scrollen, wenn man schon unten war (oder selbst schreibt)
  const nearBottom = chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight < 80

  if (selectMode) makeRowSelectable(row)

  // Normalfall: die Nachricht ist die neueste und kommt ans Ende. Kommt sie dagegen später an als eine neuere (zwei Nachrichten
  // fast gleichzeitig, kurzes Funkloch, Laden des Verlaufs und Live-Nachricht überschneiden sich), wird sie an die zeitlich
  // passende Stelle gesetzt und nicht oben oder unten angehängt.
  const msgTime = new Date(msg.created_at).getTime()
  const later = Array.from(chatBox.children).find(el => el.dataset.createdAt && new Date(el.dataset.createdAt).getTime() > msgTime)
  if (later) {
    chatBox.insertBefore(row, later)
    rebuildDateSeparators()
    applyEmojiImages(row)
    return
  }

  const key = dateKey(msg.created_at)
  if (key !== lastMessageDateKey) {
    insertDateSeparator(msg.created_at)
    lastMessageDateKey = key
  }

  chatBox.appendChild(row)
  applyEmojiImages(row)
  if (nearBottom || isOwn) chatBox.scrollTop = chatBox.scrollHeight
  else if (!suppressMissedCount) noteMissedMessage() // man liest weiter oben: der Knopf "nach unten" zeigt, wie viele neu sind
}

// ===== Häkchen und Nachrichten-Info =====
// Grundlage sind zwei Markierungen pro Person und Chat:
//  - zugestellt (delivery_marks): die App der Person hat die Nachricht bekommen
//  - gelesen (read_marks): die Person hat den Chat bis zu dieser Nachricht gesehen
// Einzelchat: 1 grau = gesendet, 2 grau = zugestellt, 2 blau = gelesen.
// Gruppe: 2 grau = an alle zugestellt, 2 blau = von allen gelesen (bis dahin 1 grau).

// Unter welchem Schlüssel die ANDEREN ihre Markierungen für diesen Chat speichern
function peerKeyForRoom(room) {
  if (room.type === 'group') return room.groupKey || 'main'
  if (room.type === 'dm') return 'dm:' + currentUser.id // aus Sicht des Partners ist "der andere" ich
  return null
}

// Wer zählt bei einer Nachricht als Empfänger? (Gruppe: alle Mitglieder außer mir, Admin und Gesperrten)
// senderId: Absender der Nachricht (nur beim Admin-Einblick wichtig, dort schreibt ja jemand anderes)
function recipientIdsForRoom(senderId) {
  const skip = id => id === currentUser.id || id === senderId
  if (currentRoom.type === 'dm') return [currentRoom.userId]
  if (currentRoom.type === 'dm-view') return [currentRoom.userA, currentRoom.userB].filter(id => id !== senderId)
  if (currentRoom.type !== 'group') return []
  if (currentRoom.groupId) return customGroupMemberIds(currentRoom.groupId).filter(id => !skip(id))

  const key = currentRoom.groupKey || 'main'
  return Object.entries(profileCache)
    .filter(([id, info]) => {
      if (skip(id) || info.role === 'admin' || info.blocked || info.active === false) return false
      return key === 'main' || info.gender === key
    })
    .map(([id]) => id)
}

function peerEntry(userId) {
  if (!peerMarks[userId]) peerMarks[userId] = { readAt: null, deliveredAt: null }
  return peerMarks[userId]
}

// Admin-Einblick in einen fremden Einzelchat: wer von beiden hat welchen Chat gelesen? (B liest "dm:A", A liest "dm:B")
function adminPairFilter(room) {
  return 'and(user_id.eq.' + room.userB + ',chat_key.eq.dm:' + room.userA + '),and(user_id.eq.' + room.userA + ',chat_key.eq.dm:' + room.userB + ')'
}

async function loadPeerMarks() {
  const key = isAdmin() ? (currentRoom.type === 'group' ? (currentRoom.groupKey || 'main') : null) : peerKeyForRoom(currentRoom)
  const adminPair = isAdmin() && currentRoom.type === 'dm-view'
  if (!READ_RECEIPTS_ENABLED || (!key && !adminPair)) return
  const roomAtStart = currentRoom

  let readQuery = supabaseClient.from('read_marks').select('user_id, last_read_at')
  let deliveredQuery = supabaseClient.from('delivery_marks').select('user_id, delivered_at')
  if (adminPair) {
    readQuery = readQuery.or(adminPairFilter(roomAtStart))
    deliveredQuery = deliveredQuery.or(adminPairFilter(roomAtStart))
  } else {
    readQuery = readQuery.eq('chat_key', key)
    deliveredQuery = deliveredQuery.eq('chat_key', key)
  }
  if (roomAtStart.type === 'dm') {
    readQuery = readQuery.eq('user_id', roomAtStart.userId)
    deliveredQuery = deliveredQuery.eq('user_id', roomAtStart.userId)
  }

  const [readRes, deliveredRes] = await Promise.all([readQuery, deliveredQuery])
  // Zwischenzeitlich in einen anderen Chat gewechselt? Dann verwerfen
  if (currentRoom !== roomAtStart) return

  peerMarks = {}
  readLogs = {}
  if (readRes.error) console.error('Lesemarkierungen konnten nicht geladen werden:', readRes.error)
  else (readRes.data || []).forEach(m => { peerEntry(m.user_id).readAt = new Date(m.last_read_at) })

  if (deliveredRes.error) console.error('Zustellmarkierungen konnten nicht geladen werden:', deliveredRes.error)
  else (deliveredRes.data || []).forEach(m => { peerEntry(m.user_id).deliveredAt = new Date(m.delivered_at) })

  refreshTicks()
}

// Neue Markierungen der anderen live mithören - in einem eigenen Channel, damit die Nachrichten
// selbst auch dann weiterlaufen, falls hier mal etwas nicht klappt
function startPeerListening() {
  stopPeerListening()
  const key = isAdmin() ? (currentRoom.type === 'group' ? (currentRoom.groupKey || 'main') : null) : peerKeyForRoom(currentRoom)
  const adminPair = isAdmin() && currentRoom.type === 'dm-view'
  if (!READ_RECEIPTS_ENABLED || (!key && !adminPair)) return

  function apply(kind, row) {
    if (!row || row.user_id === currentUser.id) return
    if (adminPair) {
      const a = currentRoom.userA
      const b = currentRoom.userB
      const ok = (row.user_id === b && row.chat_key === 'dm:' + a) || (row.user_id === a && row.chat_key === 'dm:' + b)
      if (!ok) return
    } else if (row.chat_key !== key) {
      return
    }
    if (currentRoom.type === 'dm' && row.user_id !== currentRoom.userId) return
    const entry = peerEntry(row.user_id)
    if (kind === 'read') {
      entry.readAt = new Date(row.last_read_at)
    } else {
      entry.deliveredAt = new Date(row.delivered_at)
    }
    refreshTicks()
  }

  peerChannel = supabaseClient
    .channel('peers:' + (adminPair ? 'adm:' + currentRoom.userA + ':' + currentRoom.userB : key))
    .on('postgres_changes', { event: '*', schema: 'public', table: 'read_marks' }, (p) => apply('read', p.new))
    .on('postgres_changes', { event: '*', schema: 'public', table: 'delivery_marks' }, (p) => apply('delivered', p.new))
    .subscribe()
}

function stopPeerListening() {
  if (peerChannel) {
    supabaseClient.removeChannel(peerChannel)
    peerChannel = null
  }
}

// Für eine Nachricht: wer hat sie gelesen, wem wurde sie zugestellt, wer hat sie noch nicht
function deliveryListsFor(createdAt, senderId) {
  const sentAt = new Date(createdAt)
  const lists = { read: [], delivered: [], pending: [] }

  recipientIdsForRoom(senderId).forEach(id => {
    const marks = peerMarks[id] || {}
    const person = { id: id, name: (profileCache[id] && profileCache[id].name) || 'Unbekannt', at: null }
    if (marks.readAt && marks.readAt >= sentAt) {
      // Echte Lesezeit: der früheste Moment, in dem die Markierung der Person diese Nachricht schon eingeschlossen hat
      const hit = (readLogs[id] || []).find(entry => entry.lastReadAt >= sentAt)
      person.at = hit ? hit.seenAt : null
      lists.read.push(person)
    }
    else if (marks.deliveredAt && marks.deliveredAt >= sentAt) { lists.delivered.push(person) }
    else lists.pending.push(person)
  })

  Object.values(lists).forEach(l => l.sort((a, b) => a.name.localeCompare(b.name)))
  return lists
}

function tickStatus(createdAt, senderId) {
  const lists = deliveryListsFor(createdAt, senderId)
  const total = lists.read.length + lists.delivered.length + lists.pending.length
  if (total === 0 || lists.pending.length > 0) return 'sent'
  return lists.delivered.length > 0 ? 'delivered' : 'read'
}

const TICK_LABELS = { sent: 'Gesendet', delivered: 'Zugestellt', read: 'Gelesen' }

// Ein Häkchen (gesendet) oder zwei Häkchen (zugestellt/gelesen) als kleine Grafik
function tickSVG(double) {
  const check = 'M1 5.8l3.2 3.2L10.6 1.8'
  const second = 'M5.6 5.8l3.2 3.2L15.2 1.8'
  return '<svg viewBox="0 0 17 11" width="17" height="11" fill="none" stroke="currentColor" ' +
    'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="' + check + '"/>' + (double ? '<path d="' + second + '"/>' : '') + '</svg>'
}

function updateTicks(row) {
  const el = row.querySelector('.msg-ticks')
  if (!el) return
  const status = tickStatus(row.dataset.createdAt, row.dataset.senderId)
  el.className = 'msg-ticks ' + status
  el.innerHTML = tickSVG(status !== 'sent')
  el.setAttribute('aria-label', TICK_LABELS[status] + ' - Info öffnen')
}

function refreshTicks() {
  document.querySelectorAll('#chat-box .msg-row.has-ticks').forEach(updateTicks)
}

// Pop-up "Nachrichten-Info": wer hat die Nachricht gelesen, wem wurde sie zugestellt, wer noch nicht
function openMessageInfo(createdAt, senderId) {
  const lists = deliveryListsFor(createdAt, senderId)
  document.getElementById('info-sent').textContent = 'Gesendet: ' + formatTime(createdAt)

  const box = document.getElementById('info-sections')
  box.innerHTML = ''

  // Im Einzelchat gibt es nur eine Person - da muss man niemanden namentlich auflisten,
  // ein einzelner Status reicht (die Häkchen selbst zeigen das eigentlich schon)
  if (currentRoom.type === 'dm') {
    const status = tickStatus(createdAt)
    const labels = { sent: 'Noch nicht zugestellt', delivered: 'Zugestellt', read: 'Gelesen' }

    const head = document.createElement('div')
    head.className = 'info-section-title ' + status
    const icon = document.createElement('span')
    icon.className = 'info-tick'
    icon.innerHTML = tickSVG(status !== 'sent')
    head.appendChild(icon)
    head.appendChild(document.createTextNode(labels[status]))
    box.appendChild(head)

    document.getElementById('info-modal').style.display = 'flex'
    return
  }

  const sections = [
    { title: 'Gelesen von', people: lists.read, status: 'read' },
    { title: 'Zugestellt an', people: lists.delivered, status: 'delivered' },
    { title: 'Noch nicht zugestellt an', people: lists.pending, status: 'sent' }
  ]

  sections.forEach(section => {
    if (section.people.length === 0) return

    const head = document.createElement('div')
    head.className = 'info-section-title ' + section.status
    const icon = document.createElement('span')
    icon.className = 'info-tick'
    icon.innerHTML = tickSVG(section.status !== 'sent')
    head.appendChild(icon)
    head.appendChild(document.createTextNode(section.title + ' (' + section.people.length + ')'))
    box.appendChild(head)

    const list = document.createElement('ul')
    list.className = 'info-list'
    section.people.forEach(person => {
      const item = document.createElement('li')
      item.className = 'info-item'
      // Der Admin sieht bei "gelesen" dazu die Uhrzeit (per CSS rechts angezeigt)
      if (isAdmin() && section.status === 'read' && person.at) item.dataset.when = 'gelesen ' + formatTime(person.at)

      const avatar = document.createElement('div')
      avatar.className = 'info-avatar'
      avatar.style.background = avatarColor(person.id); avatar.dataset.uid = person.id
      avatar.textContent = initialsOf(person.name)

      const name = document.createElement('span')
      name.textContent = person.name

      item.appendChild(avatar)
      item.appendChild(name)
      list.appendChild(item)
    })
    box.appendChild(list)
  })

  if (box.children.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'info-empty'
    empty.textContent = 'Noch keine Empfänger.'
    box.appendChild(empty)
  }

  document.getElementById('info-modal').style.display = 'flex'
}

function closeInfoModal() {
  document.getElementById('info-modal').style.display = 'none'
}

// ===== Reaktionen =====
// Pro Person gibt es eine Reaktion je Nachricht (Tabellen message_reactions für Gruppen, dm_reactions für Einzelchats).
// Unter der Nachricht steht unten links ein kleiner dunkler Chip mit den Emojis und der Anzahl. Ein Klick darauf öffnet
// das Fenster "Reaktionen" mit allen Personen. Zum Reagieren gibt es die Emoji-Leiste: am PC erscheint sie beim
// Darüberfahren mit der Maus, am Handy oben im Menü beim langen Drücken.
const QUICK_EMOJI = ['👍', '👎', '❤️', '😅', '🙏']
const QUICK_EXTRA_MAX = 2     // so viele Extra-Emojis (die man über das Plus oft nimmt) rücken automatisch in die Leiste
const QUICK_EXTRA_MIN_USES = 2 // ab so vielen Benutzungen über das Plus gilt ein Emoji als "oft genutzt"

function reactionExtraKey() {
  return 'reactionExtra:' + (currentUser ? currentUser.id : 'gast')
}

function readReactionExtra() {
  try {
    const list = JSON.parse(localStorage.getItem(reactionExtraKey()) || '[]')
    return Array.isArray(list) ? list : []
  } catch (e) {
    return []
  }
}

// Merkt sich, welche Emojis man über das Plus für Reaktionen nimmt (nur die, die nicht schon fest in der Leiste sind)
function recordReactionExtra(emoji) {
  if (QUICK_EMOJI.includes(emoji)) return
  try {
    const list = readReactionExtra()
    const entry = list.find(x => x.e === emoji)
    if (entry) { entry.n += 1; entry.t = Date.now() }
    else list.push({ e: emoji, n: 1, t: Date.now() })
    list.sort((a, b) => emojiRecentScore(b) - emojiRecentScore(a))
    localStorage.setItem(reactionExtraKey(), JSON.stringify(list.slice(0, 30)))
  } catch (e) { /* Speicher nicht verfügbar: dann merkt sich die App eben nichts */ }
}

// Die 5 festen Emojis plus die (bis zu 2) am häufigsten über das Plus genutzten Emojis
function quickEmojiList() {
  const extras = readReactionExtra()
    .filter(x => x.n >= QUICK_EXTRA_MIN_USES && !QUICK_EMOJI.includes(x.e))
    .sort((a, b) => emojiRecentScore(b) - emojiRecentScore(a))
    .slice(0, QUICK_EXTRA_MAX)
    .map(x => x.e)
  return QUICK_EMOJI.concat(extras)
}

// Eine Reaktion macht die Nachricht höher. Wer unten im Chat ist, bleibt deshalb ganz unten,
// damit die Reaktion nicht abgeschnitten wird.
function renderReactionChips(container, messageId) {
  const chatBox = document.getElementById('chat-box')
  const wasNearBottom = chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight < 160
  renderReactionChipsInner(container, messageId)
  if (wasNearBottom) {
    chatBox.scrollTop = chatBox.scrollHeight
    requestAnimationFrame(() => { chatBox.scrollTop = chatBox.scrollHeight })
  }
}

function renderReactionChipsInner(container, messageId) {
  container.innerHTML = ''
  const info = reactionMap[messageId] || { counts: {}, mine: null, users: [] }
  const entries = Object.entries(info.counts).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
  const total = entries.reduce((sum, [, n]) => sum + n, 0)

  const msgEl = container.closest('.msg')
  if (msgEl) msgEl.classList.toggle('has-reactions', total > 0)
  if (total === 0) return

  const chip = document.createElement('button')
  chip.type = 'button'
  chip.className = 'reaction-btn reaction-chip' + (info.mine ? ' active' : '')
  chip.setAttribute('aria-label', 'Reaktionen anzeigen')
  entries.slice(0, 3).forEach(([emoji]) => chip.appendChild(createEmojiImg(emoji)))
  // Wie bei WhatsApp: eine einzelne Reaktion zeigt nur das Emoji, erst ab zwei Reaktionen steht eine Zahl daneben
  if (total >= 2) {
    const count = document.createElement('span')
    count.className = 'reaction-count'
    count.textContent = String(total)
    chip.appendChild(count)
  }
  chip.addEventListener('click', e => {
    e.stopPropagation()
    openReactionsModal(messageId)
  })
  container.appendChild(chip)
}

function closeReactionsModal() {
  document.getElementById('reactions-modal').style.display = 'none'
}

// Fenster "Reaktionen" (wie bei WhatsApp): oben ein Knopf für ein neues Emoji, daneben ein Knopf je vorhandenem Emoji
// mit Anzahl. Ein vorhandenes Emoji antippen = selbst auch so reagieren (ist es schon deins, ist es hervorgehoben und
// ein weiteres Tippen nimmt es zurück). Darunter stehen alle Personen mit ihrem Emoji.
function openReactionsModal(messageId) {
  closeMessageMenu()
  hideReactionBar()
  const info = reactionMap[messageId]
  const users = info && info.users ? info.users : []
  if (users.length === 0) return

  const modal = document.getElementById('reactions-modal')
  const tabs = document.getElementById('reactions-tabs')
  const list = document.getElementById('reactions-list')

  const counts = {}
  users.forEach(u => { counts[u.emoji] = (counts[u.emoji] || 0) + 1 })
  const emojis = Object.keys(counts).sort((a, b) => counts[b] - counts[a])
  const mineEmoji = (users.find(u => u.user_id === currentUser.id) || {}).emoji || null

  document.getElementById('reactions-title').textContent = users.length + (users.length === 1 ? ' Reaktion' : ' Reaktionen')

  // Nach dem Antippen: Fenster mit dem neuen Stand neu aufbauen (oder schließen, wenn nichts mehr da ist)
  async function reactWith(emoji) {
    await toggleReaction(messageId, emoji)
    refreshModal()
  }
  function refreshModal() {
    const rest = reactionMap[messageId] && reactionMap[messageId].users ? reactionMap[messageId].users : []
    if (rest.length > 0) openReactionsModal(messageId)
    else closeReactionsModal()
  }

  const realName = userId => (profileCache[userId] && profileCache[userId].name) || 'Unbekannt'

  function render() {
    tabs.innerHTML = ''

    // Ganz links: ein neues Emoji aussuchen
    const addBtn = document.createElement('button')
    addBtn.type = 'button'
    addBtn.className = 'reactions-tab reactions-add'
    addBtn.setAttribute('aria-label', 'Emoji hinzufügen')
    addBtn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="13" r="8"/><path d="M7.8 15.2c.8 1.1 2 1.7 3.2 1.7s2.4-.6 3.2-1.7"/><circle cx="8.6" cy="11.6" r=".7" fill="currentColor"/><circle cx="13.4" cy="11.6" r=".7" fill="currentColor"/><path d="M19 2.5v5M16.5 5h5"/></svg>'
    addBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      openReactionPicker(addBtn, messagesById[messageId] || { id: messageId }, refreshModal)
    })
    tabs.appendChild(addBtn)

    // Daneben ein Knopf je vorhandenem Emoji (mit Anzahl); das eigene ist hervorgehoben
    emojis.forEach(emoji => {
      const tab = document.createElement('button')
      tab.type = 'button'
      tab.className = 'reactions-tab' + (emoji === mineEmoji ? ' active' : '')
      tab.appendChild(createEmojiImg(emoji))
      const count = document.createElement('span')
      count.textContent = String(counts[emoji])
      tab.appendChild(count)
      tab.addEventListener('click', () => reactWith(emoji))
      tabs.appendChild(tab)
    })

    list.innerHTML = ''
    users
      .slice()
      .sort((a, b) => {
        if (a.user_id === currentUser.id) return -1
        if (b.user_id === currentUser.id) return 1
        return realName(a.user_id).localeCompare(realName(b.user_id), 'de')
      })
      .forEach(u => {
        const isMe = u.user_id === currentUser.id
        const li = document.createElement('li')
        li.className = 'reactions-item' + (isMe ? ' mine' : '')

        const avatar = document.createElement('div')
        avatar.className = 'reaction-avatar'
        avatar.style.background = avatarColor(u.user_id); avatar.dataset.uid = u.user_id
        avatar.textContent = initialsOf(realName(u.user_id))

        const text = document.createElement('div')
        text.className = 'reactions-item-text'
        const name = document.createElement('span')
        name.className = 'reactions-item-name'
        name.textContent = realName(u.user_id) + (isMe ? ' (Du)' : '')
        text.appendChild(name)
        if (isMe) {
          const hint = document.createElement('span')
          hint.className = 'reactions-item-hint'
          hint.textContent = 'Tippen zum Entfernen'
          text.appendChild(hint)
        }

        li.append(avatar, text, createEmojiImg(u.emoji))

        if (isMe) {
          li.addEventListener('click', async () => {
            await toggleReaction(messageId, u.emoji)
            const rest = reactionMap[messageId] && reactionMap[messageId].users ? reactionMap[messageId].users : []
            if (rest.length > 0) openReactionsModal(messageId)
            else closeReactionsModal()
          })
        }
        list.appendChild(li)
      })
  }

  render()
  modal.style.display = 'flex'
}

// Die Emoji-Leiste: 5 feste Emojis, bis zu 2 oft genutzte aus dem Plus (also höchstens 7), und ganz rechts ein Plus für die volle Auswahl
function buildReactionBar(msg, { onPick, onMore }) {
  const bar = document.createElement('div')
  bar.className = 'reaction-bar'
  const mine = reactionMap[msg.id] ? reactionMap[msg.id].mine : null

  quickEmojiList().forEach(emoji => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'reaction-bar-btn' + (mine === emoji ? ' active' : '')
    btn.appendChild(createEmojiImg(emoji))
    btn.addEventListener('click', e => {
      e.stopPropagation()
      onPick()
      toggleReaction(msg.id, emoji)
    })
    bar.appendChild(btn)
  })

  const more = document.createElement('button')
  more.type = 'button'
  more.className = 'reaction-bar-btn reaction-plus'
  more.textContent = '+'
  more.setAttribute('aria-label', 'Weitere Emojis')
  more.addEventListener('click', e => {
    e.stopPropagation()
    onMore()
  })
  bar.appendChild(more)
  return bar
}

// Die volle Emoji-Auswahl (aus emojis.json) für eine Reaktion, direkt unter oder über der Nachricht
function openReactionPicker(anchorEl, msg, afterPick) {
  closeMessageMenu()
  hideReactionBar()

  const panel = buildEmojiPanel(async emoji => {
    closeMessageMenu()
    recordReactionExtra(emoji)
    await toggleReaction(msg.id, emoji)
    if (afterPick) afterPick()
  })
  panel.classList.add('reaction-full-picker')
  document.body.appendChild(panel)

  const margin = 8
  const rect = anchorEl.getBoundingClientRect()
  const size = panel.getBoundingClientRect()
  let top = rect.bottom + 8
  if (top + size.height > window.innerHeight - margin) top = rect.top - size.height - 8
  top = Math.min(Math.max(top, margin), Math.max(margin, window.innerHeight - size.height - margin))
  let left = rect.left + rect.width / 2 - size.width / 2
  left = Math.min(Math.max(left, margin), Math.max(margin, window.innerWidth - size.width - margin))
  panel.style.left = left + 'px'
  panel.style.top = top + 'px'

  openMenuEl = panel
}

// ----- PC: Beim Darüberfahren mit der Maus erscheint die Emoji-Leiste an der Nachricht -----
let hoverBarEl = null
let hoverBarMsgEl = null
let hoverBarTimer = null
let hoverBarSticky = false // true = Leiste gehört zum geöffneten Menü (Handy), verschwindet mit ihm statt per Maus

// Nur Geräte mit echter Maus (Hover). Am Handy gibt es stattdessen das Menü beim langen Drücken.
function canHoverReact() {
  return window.matchMedia('(hover: hover) and (pointer: fine)').matches
}

function hideReactionBar() {
  clearTimeout(hoverBarTimer)
  if (hoverBarEl) hoverBarEl.remove()
  hoverBarEl = null
  hoverBarMsgEl = null
  hoverBarSticky = false
}

// Kurze Verzögerung, damit die Maus von der Nachricht zur Leiste wandern kann
function scheduleHideReactionBar() {
  clearTimeout(hoverBarTimer)
  hoverBarTimer = setTimeout(hideReactionBar, 250)
}

function showReactionBar(msgElement, msg) {
  if (!canHoverReact() || selectMode || openMenuEl) return
  clearTimeout(hoverBarTimer)
  if (hoverBarEl && hoverBarMsgEl === msgElement) return
  hideReactionBar()

  const bar = buildReactionBar(msg, {
    onPick: hideReactionBar,
    onMore: () => openReactionPicker(msgElement, msg)
  })
  bar.classList.add('floating')
  bar.addEventListener('mouseenter', () => clearTimeout(hoverBarTimer))
  bar.addEventListener('mouseleave', scheduleHideReactionBar)
  document.body.appendChild(bar)

  const margin = 8
  const rect = msgElement.getBoundingClientRect()
  const size = bar.getBoundingClientRect()
  const chatRect = document.getElementById('chat-box').getBoundingClientRect()
  const isOwn = msgElement.classList.contains('own')

  let top = rect.top - size.height - 2 // direkt über der Sprechblase
  if (top < chatRect.top) top = rect.bottom + 2 // oben kein Platz: darunter
  let left = isOwn ? rect.right - size.width : rect.left
  left = Math.min(Math.max(left, margin), Math.max(margin, window.innerWidth - size.width - margin))
  top = Math.min(Math.max(top, margin), Math.max(margin, window.innerHeight - size.height - margin))
  bar.style.left = left + 'px'
  bar.style.top = top + 'px'

  hoverBarEl = bar
  hoverBarMsgEl = msgElement
}

document.getElementById('chat-box').addEventListener('scroll', hideReactionBar, { passive: true })

// Reaktionen anderer Personen live nachladen (wenn die Tabelle in Supabase Realtime freigegeben ist)
let reactionRefreshTimer = null
function scheduleReactionRefresh() {
  clearTimeout(reactionRefreshTimer)
  reactionRefreshTimer = setTimeout(async () => {
    const rows = Array.from(document.querySelectorAll('#chat-box .msg-row[data-id]:not(.poll-row)'))
    const ids = rows.map(row => row.dataset.id)
    if (ids.length === 0) return
    const fresh = await loadReactionsFor(ids)
    rows.forEach(row => {
      const id = row.dataset.id
      reactionMap[id] = fresh[id] || { counts: {}, mine: null, users: [] }
      const reactRow = row.querySelector('.msg-reactions')
      if (reactRow) renderReactionChips(reactRow, id)
    })
  }, 300)
}

let openMenuEl = null

function closeMessageMenu() {
  document.querySelectorAll('.msg-row.menu-open').forEach(r => r.classList.remove('menu-open'))
  if (openMenuEl) {
    openMenuEl.remove()
    openMenuEl = null
  }
  // Die Emoji-Leiste vom Handy (langes Drücken) schließt zusammen mit dem Menü
  if (hoverBarSticky) hideReactionBar()
}

document.addEventListener('click', closeMessageMenu)
// 'scroll' bubbelt nicht - mit capture:true trifft das trotzdem den Chatverlauf beim Scrollen
document.addEventListener('scroll', (e) => {
  if (openMenuEl && e.target instanceof Node && openMenuEl.contains(e.target)) return // Scrollen im Menü selbst
  closeMessageMenu()
}, true)

// Öffnet das Drei-Punkte-Menü neben einer Nachricht
// Öffnet das Nachrichtenmenü nicht mehr über einen eigenen Button, sondern per Rechtsklick
// (PC) oder langem Tippen (Handy) direkt auf der Nachricht. Auf den Haken, dem Zitat und den
// Reaktions-Chips wird das ignoriert, die haben ihre eigene Funktion bei einem normalen Klick.
// Doppelklick (PC) oder Doppeltipp (Handy) auf die Höhe einer Nachricht startet die Antwort - aber nur NEBEN der Sprechblase
// (gleiche Höhe, die Seite ist egal). Direkt auf der Sprechblase passiert nichts. Ausgenommen sind außerdem Knöpfe, Links,
// Fotos, der Audio-Player und die Reaktionen.
function attachReplyGesture(row, msg) {
  const IGNORED = 'a, button, input, textarea, .msg-photo, .msg-audio, .msg-reactions, .msg-ticks, .msg-reply-quote, .msg-avatar'
  let lastTap = null
  let lastReplyAt = 0

  const reply = () => {
    if (selectMode || openMenuEl) return
    if (Date.now() - lastReplyAt < 600) return // dblclick und Doppeltipp nicht doppelt auslösen
    lastReplyAt = Date.now()
    startReplyingTo(msg.id)
    const selection = window.getSelection && window.getSelection()
    if (selection) selection.removeAllRanges() // der Doppelklick markiert sonst ein Wort
  }

  row.addEventListener('dblclick', (event) => {
    if (event.target.closest && (event.target.closest(IGNORED) || event.target.closest('.msg'))) return
    reply()
  })

  // Doppeltipp am Handy: zwei kurze Tipps kurz hintereinander an fast derselben Stelle
  row.addEventListener('pointerup', (event) => {
    if (event.pointerType === 'mouse') return
    if (event.target.closest && (event.target.closest(IGNORED) || event.target.closest('.msg'))) return
    const now = Date.now()
    if (lastTap && now - lastTap.time < 320 && Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) < 30) {
      lastTap = null
      reply()
    } else {
      lastTap = { time: now, x: event.clientX, y: event.clientY }
    }
  })
}

function attachMessageMenuTriggers(msgElement, msg, options) {
  const hasMenu = options.canEdit || options.canDelete || options.canReact || options.canReply || options.canCopy
  if (!hasMenu) return

  function isExcluded(target) {
    return target.closest('.msg-ticks, .msg-reply-quote, .reaction-btn, .msg-audio-seek')
  }

  // Rechtsklick (PC) und langes Drücken (Handy): Emoji-Leiste und Menü erscheinen gemeinsam,
  // als zwei getrennte Elemente. Beim bloßen Darüberfahren mit der Maus passiert nichts.
  msgElement.addEventListener('contextmenu', (e) => {
    if (selectMode) { e.preventDefault(); return } // im Auswahlmodus gibt es kein Menü
    if (isExcluded(e.target)) return
    e.preventDefault()
    openMessageMenu(msgElement, msg, options, { withReactions: true })
  })

  let pressTimer = null

  msgElement.addEventListener('touchstart', (e) => {
    if (selectMode || isExcluded(e.target)) return
    pressTimer = setTimeout(() => {
      pressTimer = null
      openMessageMenu(msgElement, msg, options, { withReactions: true })
    }, 450)
  }, { passive: true })

  ;['touchmove', 'touchend', 'touchcancel'].forEach(evt => {
    msgElement.addEventListener(evt, () => { clearTimeout(pressTimer) })
  })
}

function openMessageMenu(anchorEl, msg, options, { withReactions = false } = {}) {
  closeMessageMenu()
  closeAttachMenu() // ein offenes Plus-Menü schließt sich, das zuletzt geöffnete Menü liegt vorn
  // Die Nachricht, zu der das Menü gehört, bekommt einen hellen Streifen über die ganze Breite (wie bei WhatsApp)
  const menuRow = anchorEl && anchorEl.closest ? anchorEl.closest('.msg-row') : null
  if (menuRow) menuRow.classList.add('menu-open')

  // Handy: die Emoji-Leiste ist ein eigenes, freistehendes Element (nicht im Menü-Kasten)
  let bar = null
  if (withReactions && options.canReact) {
    hideReactionBar()
    bar = buildReactionBar(msg, {
      onPick: closeMessageMenu,
      onMore: () => openReactionPicker(anchorEl, msg)
    })
    bar.classList.add('floating')
    bar.addEventListener('click', (e) => e.stopPropagation())
    document.body.appendChild(bar)
    hoverBarEl = bar
    hoverBarMsgEl = anchorEl
    hoverBarSticky = true
  }

  const menu = document.createElement('div')
  menu.className = 'msg-menu'
  menu.addEventListener('click', (e) => e.stopPropagation())

  // Untermenü: die vier Geschwindigkeiten, die aktive ist markiert
  function showSpeedOptions() {
    menu.innerHTML = ''
    AUDIO_SPEEDS.forEach(speed => {
      const item = document.createElement('button')
      item.className = 'msg-menu-item'
      item.textContent = (speed === audioSpeed ? '✓ ' : '') + audioSpeedLabel(speed)
      item.addEventListener('click', () => {
        setAudioSpeed(speed)
        closeMessageMenu()
      })
      menu.appendChild(item)
    })
  }

  function showMainOptions() {
    menu.innerHTML = ''

    if (options.canReply) {
      const replyItem = document.createElement('button')
      replyItem.className = 'msg-menu-item'
      replyItem.textContent = 'Antworten'
      replyItem.addEventListener('click', () => {
        closeMessageMenu()
        startReplyingTo(msg.id)
      })
      menu.appendChild(replyItem)
    }

    if (options.canForward) {
      const forwardItem = document.createElement('button')
      forwardItem.className = 'msg-menu-item'
      forwardItem.textContent = 'Weiterleiten'
      forwardItem.addEventListener('click', () => {
        closeMessageMenu()
        openForwardModal([msg])
      })
      menu.appendChild(forwardItem)
    }

    if (options.canReport) {
      const reportItem = document.createElement('button')
      reportItem.className = 'msg-menu-item danger'
      reportItem.textContent = 'Melden'
      reportItem.addEventListener('click', () => {
        closeMessageMenu()
        reportMessage(msg)
      })
      menu.appendChild(reportItem)
    }

    if (options.canDownloadAudio) {
      const downloadItem = document.createElement('button')
      downloadItem.className = 'msg-menu-item'
      downloadItem.textContent = 'Herunterladen'
      downloadItem.addEventListener('click', () => {
        closeMessageMenu()
        downloadAudio(msg)
      })
      menu.appendChild(downloadItem)
    }

    if (options.canDownloadAudio && !isFileMessage(msg)) {
      const speedItem = document.createElement('button')
      speedItem.className = 'msg-menu-item'
      speedItem.textContent = 'Geschwindigkeit'
      speedItem.addEventListener('click', showSpeedOptions)
      menu.appendChild(speedItem)
    }

    if (options.canCopy) {
      const copyItem = document.createElement('button')
      copyItem.className = 'msg-menu-item'
      copyItem.textContent = 'Kopieren'
      copyItem.addEventListener('click', async () => {
        closeMessageMenu()
        try {
          await navigator.clipboard.writeText(msg.text)
        } catch (err) {
          console.error('Kopieren fehlgeschlagen:', err)
        }
      })
      menu.appendChild(copyItem)
    }

    // Anpinnen: nur für VIPs; "Anpinnen aufheben" nur für den, der angepinnt hat, und den Admin
    const pinnedHere = !!currentPin && String(currentPin.message_id) === String(msg.id)
    if (canPinHere() && !pinnedHere) {
      const pinItem = document.createElement('button')
      pinItem.className = 'msg-menu-item'
      pinItem.textContent = 'Anpinnen'
      pinItem.addEventListener('click', () => {
        closeMessageMenu()
        pinMessage(msg)
      })
      menu.appendChild(pinItem)
    }
    if (pinnedHere && canUnpinCurrent()) {
      const unpinItem = document.createElement('button')
      unpinItem.className = 'msg-menu-item'
      unpinItem.textContent = 'Anpinnen aufheben'
      unpinItem.addEventListener('click', () => {
        closeMessageMenu()
        unpinCurrent()
      })
      menu.appendChild(unpinItem)
    }

    if (options.canInfo) {
      const infoItem = document.createElement('button')
      infoItem.className = 'msg-menu-item'
      infoItem.textContent = 'Info'
      infoItem.addEventListener('click', () => {
        closeMessageMenu()
        openMessageInfo(msg.created_at, msg.sender_id)
      })
      menu.appendChild(infoItem)
    }

    if (options.canEdit && withinEditWindow(msg.created_at)) {
      const editItem = document.createElement('button')
      editItem.className = 'msg-menu-item'
      editItem.textContent = 'Bearbeiten'
      editItem.addEventListener('click', () => {
        closeMessageMenu()
        const inv = parseInvitation(msg.text)
        if (inv) startEditingInvitation(msg, inv)
        else startEditingMessage(msg.id, msg.text)
      })
      menu.appendChild(editItem)
    }

    if (options.canDelete || options.canForward) {
      const selectItem = document.createElement('button')
      selectItem.className = 'msg-menu-item'
      selectItem.textContent = 'Auswählen'
      selectItem.addEventListener('click', () => {
        closeMessageMenu()
        enterSelectMode(msg.id)
      })
      menu.appendChild(selectItem)
    }

    if (options.canDelete) {
      const delItem = document.createElement('button')
      delItem.className = 'msg-menu-item danger'
      delItem.textContent = 'Löschen'
      delItem.addEventListener('click', () => {
        closeMessageMenu()
        deleteMessage(msg.id)
      })
      menu.appendChild(delItem)
    }
  }

  showMainOptions()
  const hasItems = menu.children.length > 0

  if (hasItems) {
    document.body.appendChild(menu)
    openMenuEl = menu
  }

  if (bar) positionBarAndMenu(bar, hasItems ? menu : null, anchorEl)
  else if (hasItems) positionFloatingMenu(menu, anchorEl)
}

// Handy: Emoji-Leiste und Menü-Kasten sind zwei getrennte Elemente. Ideal: Leiste direkt über der Nachricht,
// Menü darunter. Ist dafür kein Platz, werden beide zusammen unter oder über die Nachricht gesetzt.
function positionBarAndMenu(bar, menu, anchorEl) {
  const margin = 8
  const gap = 6
  const rect = anchorEl.getBoundingClientRect()
  const isOwn = anchorEl.classList.contains('own')
  const barSize = bar.getBoundingClientRect()
  const menuSize = menu ? menu.getBoundingClientRect() : { width: 0, height: 0 }
  const stackHeight = barSize.height + (menu ? gap + menuSize.height : 0)
  const spaceAbove = rect.top - margin
  const spaceBelow = window.innerHeight - rect.bottom - margin

  let barTop, menuTop
  if (spaceAbove >= barSize.height + gap && (!menu || spaceBelow >= menuSize.height + gap)) {
    barTop = rect.top - gap - barSize.height
    menuTop = rect.bottom + gap
  } else if (spaceBelow >= stackHeight + gap) {
    barTop = rect.bottom + gap
    menuTop = barTop + barSize.height + gap
  } else if (spaceAbove >= stackHeight + gap) {
    barTop = rect.top - gap - barSize.height
    menuTop = rect.top - gap - stackHeight
  } else {
    // Sehr hohe Nachricht: beide am Bildschirm halten
    barTop = Math.max(margin, Math.min(rect.top - gap - barSize.height, window.innerHeight - stackHeight - margin))
    menuTop = barTop + barSize.height + gap
  }

  const place = (el, size, top) => {
    let left = isOwn ? rect.right - size.width : rect.left
    left = Math.min(Math.max(left, margin), Math.max(margin, window.innerWidth - size.width - margin))
    top = Math.min(Math.max(top, margin), Math.max(margin, window.innerHeight - size.height - margin))
    el.style.position = 'fixed'
    el.style.left = left + 'px'
    el.style.top = top + 'px'
  }
  place(bar, barSize, barTop)
  if (menu) place(menu, menuSize, menuTop)
}

// Platziert ein frei schwebendes Menü neben seinem Auslöser, innerhalb des Bildschirms:
// seitlich wie bisher (eigene Nachrichten links vom Text, fremde rechts), und senkrecht so,
// dass es nie über den unteren oder oberen Bildschirmrand hinausragt und unlesbar wird
function positionFloatingMenu(menu, anchorEl) {
  const rect = anchorEl.getBoundingClientRect()
  const isOwn = anchorEl.classList.contains('own')
  const margin = 8

  const menuRect = menu.getBoundingClientRect()
  let left, top

  // Zuerst versuchen, das Menü seitlich NEBEN die Blase zu setzen (eigene Nachrichten: links davon,
  // fremde: rechts davon) - so verdeckt es die Nachricht nie. Erst wenn seitlich zu wenig Platz ist
  // (z.B. schmaler Handy-Bildschirm), weicht es stattdessen nach unten oder oben aus.
  if (isOwn && rect.left - margin * 2 >= menuRect.width) {
    left = rect.left - menuRect.width - margin
    top = rect.top
  } else if (!isOwn && window.innerWidth - rect.right - margin * 2 >= menuRect.width) {
    left = rect.right + margin
    top = rect.top
  } else {
    // Kein Platz seitlich: unter die Nachricht setzen, oder darüber, falls unten nicht genug Raum ist
    left = isOwn ? rect.right - menuRect.width : rect.left
    top = (rect.bottom + margin + menuRect.height <= window.innerHeight - margin)
      ? rect.bottom + margin
      : rect.top - menuRect.height - margin
  }

  left = Math.min(Math.max(left, margin), window.innerWidth - menuRect.width - margin)
  top = Math.min(Math.max(top, margin), window.innerHeight - menuRect.height - margin)

  menu.style.position = 'fixed'
  menu.style.left = left + 'px'
  menu.style.top = top + 'px'
}

// 6. Neue Nachricht senden (Gruppe oder Einzelchat)
async function sendMessage() {
  const input = document.getElementById('message-input')
  const sendBtn = document.getElementById('send-btn')
  const text = getMessageText().trim()

  if (!text || !currentUser) return

  if (editingMessageId) {
    await saveEditedMessage(text)
    return
  }

  sendBtn.dataset.busy = '1'
  sendBtn.disabled = true
  const sentFromKey = draftRoomKey

  const row = { sender_id: currentUser.id, text: text }
  if (currentRoom.type === 'dm') row.recipient_id = currentRoom.userId
  else row.group_key = currentRoom.groupKey || null
  if (replyingToId) row.reply_to_id = replyingToId

  // .select() liefert die neue Zeile zurück, damit sie sofort angezeigt werden kann
  const { data: inserted, error } = await supabaseClient
    .from(currentTable())
    .insert([row])
    .select('*, profiles!sender_id(display_name)')
    .single()

  delete sendBtn.dataset.busy
  updateSendButton()

  if (error) {
    await handleSendError(error)
  } else {
    cancelReplyingTo()
    removeUnreadDivider()
    renderMessage(inserted)
    clearMessageInput()
    saveDraftNow() // gesendet: der Entwurf ist erledigt (sofort, nicht erst nach der kurzen Wartezeit)
    if (sentFromKey && sentFromKey !== draftRoomKey) removeDraft(sentFromKey)
    notifyTyping() // Feld ist leer -> "tippt" beim anderen ausblenden
    input.focus()
  }
}

// Wenn Senden fehlschlägt: prüfen, ob der Grund eine Sperre ist
async function handleSendError(error) {
  const { data: profile } = await supabaseClient
    .from('profiles')
    .select('is_blocked')
    .eq('id', currentUser.id)
    .single()

  if (profile && profile.is_blocked) {
    showToast('Dein Zugang wurde gesperrt.')
    await logout()
  } else if (/failed to fetch|networkerror|network request|load failed/i.test(String(error.message))) {
    // Kein Netz: der Text bleibt im Eingabefeld, man kann einfach nochmal auf Senden tippen
    showToast('Keine Verbindung. Deine Nachricht steht noch im Feld, tippe später nochmal auf Senden.')
  } else {
    showToast('Fehler beim Senden: ' + error.message)
  }
}

// 7. Live-Updates für den gerade offenen Chat (Echtzeit)
function listenForNewMessages() {
  stopListening()
  const table = currentTable()
  const roomKey =
    currentRoom.type === 'dm-view' ? currentRoom.userA + '-' + currentRoom.userB
    : (currentRoom.userId || currentRoom.groupKey || 'main')

  let channel = supabaseClient
    .channel('room:' + table + ':' + roomKey)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: table }, async (payload) => {
      if (!belongsToCurrentRoom(payload.new)) return
      const msg = payload.new
      if (!profileCache[msg.sender_id]) await fetchProfileName(msg.sender_id)
      if (!belongsToCurrentRoom(msg)) return // währenddessen in einen anderen Chat gewechselt: nicht in den falschen Chat setzen
      renderMessage(msg)
      clearTyping(msg.sender_id) // die Nachricht ist da, "tippt" ist erledigt
      // Ton nur, wenn das Fenster gerade aktiv ist. Sonst kommt über den Service Worker das Banner - nicht beides.
      if (msg.sender_id !== currentUser.id && !isAdmin() && document.visibilityState === 'visible' && document.hasFocus() && !isChatMuted(chatKeyForRoom(currentRoom))) playMessageSound()
      // Der Chat ist offen, die Nachricht wird gerade gesehen -> nicht später als ungelesen zählen
      if (msg.sender_id !== currentUser.id && document.visibilityState === 'visible') markCurrentRoomRead()
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: table }, (payload) => {
      if (!belongsToCurrentRoom(payload.new)) return
      updateMessageElement(payload.new)
    })
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: table }, (payload) => {
      removeMessageElement(payload.old.id)
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: isDmRoom() ? 'dm_reactions' : 'message_reactions' }, () => {
      scheduleReactionRefresh()
    })

  // Sobald der Kanal steht (und nach jedem erneuten Verbinden), fehlende Nachrichten nachholen: Was zwischen dem Laden
  // des Verlaufs und dem Start des Live-Kanals ankam, wäre sonst nie im Chat aufgetaucht.
  chatChannel = channel.subscribe((status) => {
    if (status === 'SUBSCRIBED' && chatChannel === channel) fetchMissedMessages()
  })
  startPeerListening()
  startTypingChannel()
}

function stopListening() {
  exitSelectMode()
  hideReactionBar()
  clearTimeout(reactionRefreshTimer)
  if (chatChannel) {
    supabaseClient.removeChannel(chatChannel)
    chatChannel = null
  }
  stopPeerListening()
  stopPollListening()
  stopPinListening()
  stopTypingChannel()
}

// Solange man eingeloggt ist: bei jeder neuen Nachricht (egal wo) die Chatliste neu sortieren
// und Vorschauen/Zähler auffrischen. Läuft in einem eigenen Channel, damit der offene Chat (am PC
// neben der Liste) davon unberührt bleibt.
let listChannel = null
let listRefreshTimer = null

function scheduleListRefresh() {
  // Kurz sammeln: kommen mehrere Nachrichten hintereinander, wird nur einmal neu geladen
  clearTimeout(listRefreshTimer)
  listRefreshTimer = setTimeout(() => { if (currentUser) renderChatList() }, 250)
}

function listenForListUpdates() {
  if (listChannel) return
  listChannel = supabaseClient
    .channel('list-updates')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, scheduleListRefresh)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'direct_messages' }, scheduleListRefresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'message_reactions' }, scheduleListRefresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'dm_reactions' }, scheduleListRefresh)
    .subscribe()
}

function stopListListening() {
  clearTimeout(listRefreshTimer)
  stopGroupListening()
  if (listChannel) {
    supabaseClient.removeChannel(listChannel)
    listChannel = null
  }
}

// Prüft, ob eine per Realtime hereinkommende Zeile zum gerade geöffneten Chat gehört
function belongsToCurrentRoom(row) {
  if (currentRoom.type === 'group') {
    return (row.group_key || null) === (currentRoom.groupKey || null)
  }
  if (currentRoom.type === 'dm-view') {
    const a = currentRoom.userA
    const b = currentRoom.userB
    return (
      (row.sender_id === a && row.recipient_id === b) ||
      (row.sender_id === b && row.recipient_id === a)
    )
  }
  const me = currentUser.id
  const other = currentRoom.userId
  return (
    (row.sender_id === me && row.recipient_id === other) ||
    (row.sender_id === other && row.recipient_id === me)
  )
}

function removeMessageElement(id, cleanup = true) {
  const el = document.querySelector(`#chat-box [data-id="${id}"]`)
  if (el) el.remove()
  if (cleanup) cleanupDateSeparators()
}

// Ein Datums-Trenner ("Gestern", "Heute", ...) bleibt nur, solange darunter noch mindestens eine
// Nachricht oder Umfrage von diesem Tag steht. Wird nach jedem Löschen aufgerufen.
function cleanupDateSeparators() {
  const chatBox = document.getElementById('chat-box')
  const children = Array.from(chatBox.children)

  children.forEach((el, i) => {
    if (!el.classList.contains('date-separator')) return
    let hasRow = false
    for (let j = i + 1; j < children.length; j++) {
      if (children[j].classList.contains('date-separator')) break
      if (children[j].classList.contains('msg-row')) { hasRow = true; break }
    }
    if (!hasRow) el.remove()
  })

  // Für den nächsten neuen Eintrag: Tag der letzten verbleibenden Nachricht merken
  const rows = chatBox.querySelectorAll('.msg-row[data-created-at]')
  lastMessageDateKey = rows.length ? dateKey(rows[rows.length - 1].dataset.createdAt) : null

  if (chatBox.children.length === 0) showEmptyHint()
}

// ===== Mehrere Nachrichten auswählen und gemeinsam löschen oder weiterleiten =====
// Löschen: nur eigene Nachrichten (als Admin alle). Weiterleiten: alle Nachrichten außer Umfragen (nicht für den Admin).
// Umfragen sind von beidem ausgenommen.
function isRowDeletable(row) {
  return !!row.dataset.id && !row.classList.contains('poll-row') &&
    (isAdmin() || row.dataset.senderId === currentUser.id)
}

function isRowSelectable(row) {
  if (!row.dataset.id || row.classList.contains('poll-row')) return false
  return isAdmin() ? isRowDeletable(row) : true
}

function makeRowSelectable(row) {
  if (!isRowSelectable(row)) return
  row.classList.add('selectable')
  if (!row.querySelector('.select-dot')) {
    const dot = document.createElement('span')
    dot.className = 'select-dot'
    row.appendChild(dot)
  }
}

function enterSelectMode(firstId) {
  closeMessageMenu()
  hideReactionBar()
  if (typeof cancelReplyingTo === 'function') cancelReplyingTo()
  if (typeof cancelEditingMessage === 'function') cancelEditingMessage()

  selectMode = true
  selectedMessageIds = new Set()

  const chatBox = document.getElementById('chat-box')
  chatBox.classList.add('select-mode')
  chatBox.querySelectorAll('.msg-row').forEach(makeRowSelectable)

  const bar = document.getElementById('select-bar')
  const input = document.querySelector('.chat-input-area')
  if (bar) bar.style.display = 'flex'
  if (input) input.style.display = 'none' // die Auswahl-Leiste ersetzt das Eingabefeld

  if (firstId !== undefined) toggleSelected(String(firstId))
  else updateSelectBar()
}

function exitSelectMode() {
  selectMode = false
  selectedMessageIds = new Set()

  const chatBox = document.getElementById('chat-box')
  chatBox.classList.remove('select-mode')
  chatBox.querySelectorAll('.msg-row.selectable, .msg-row.selected').forEach(row => row.classList.remove('selectable', 'selected'))
  chatBox.querySelectorAll('.select-dot').forEach(dot => dot.remove())

  const bar = document.getElementById('select-bar')
  const input = document.querySelector('.chat-input-area')
  if (bar) bar.style.display = 'none'
  if (input) input.style.display = isAdmin() ? 'none' : 'flex' // beim Admin bleibt das Eingabefeld immer weg (nur lesen)
}

function toggleSelected(id) {
  const row = document.querySelector(`#chat-box .msg-row[data-id="${id}"]`)
  if (!row || !row.classList.contains('selectable')) return

  if (selectedMessageIds.has(id)) {
    selectedMessageIds.delete(id)
    row.classList.remove('selected')
  } else {
    selectedMessageIds.add(id)
    row.classList.add('selected')
  }
  updateSelectBar()
}

function updateSelectBar() {
  const count = selectedMessageIds.size
  const countEl = document.getElementById('select-bar-count')
  const deleteBtn = document.getElementById('select-bar-delete')
  const forwardBtn = document.getElementById('select-bar-forward')
  if (countEl) countEl.textContent = count === 1 ? '1 ausgewählt' : count + ' ausgewählt'
  const selectedRows = Array.from(selectedMessageIds)
    .map(id => document.querySelector(`#chat-box .msg-row[data-id="${id}"]`))
    .filter(Boolean)
  const allDeletable = selectedRows.length > 0 && selectedRows.every(isRowDeletable)
  if (deleteBtn) {
    deleteBtn.disabled = !allDeletable
    deleteBtn.title = count > 0 && !allDeletable ? 'Löschen geht nur bei eigenen Nachrichten' : ''
  }
  if (forwardBtn) {
    forwardBtn.style.display = isAdmin() ? 'none' : ''
    forwardBtn.disabled = count === 0
  }
}

// Ausgewählte Nachrichten frisch aus der Datenbank holen (mit allen Feldern, auch Datei-IDs) und zum Weiterleiten anbieten
async function forwardSelectedMessages() {
  const ids = Array.from(selectedMessageIds)
  if (ids.length === 0 || isAdmin()) return
  const { data, error } = await supabaseClient
    .from(currentTable())
    .select('*')
    .in('id', ids)
    .order('created_at', { ascending: true })
  if (error) {
    showToast('Die Auswahl konnte nicht geladen werden: ' + error.message)
    return
  }
  const blocked = isPhotoBlockedSelf() || uploadsDisabled
  const msgs = (data || []).filter(m => m.text || (!blocked && (m.photo_id || m.audio_id)))
  if (msgs.length === 0) {
    showToast('Diese Nachrichten lassen sich nicht weiterleiten.')
    return
  }
  if (msgs.length < ids.length) showToast((ids.length - msgs.length) + ' Nachricht(en) lassen sich nicht weiterleiten und bleiben weg.')
  exitSelectMode()
  openForwardModal(msgs)
}

function deleteSelectedMessages() {
  const ids = Array.from(selectedMessageIds)
  if (ids.length === 0) return

  const question = ids.length === 1 ? 'Diese Nachricht wirklich löschen?' : ids.length + ' Nachrichten wirklich löschen?'
  showConfirmModal(question, async () => {
    // .select() liefert die tatsächlich gelöschten Zeilen zurück (fehlende Berechtigung = nicht dabei)
    const { data, error } = await supabaseClient
      .from(currentTable())
      .delete()
      .in('id', ids)
      .select()

    if (error) {
      showToast('Löschen fehlgeschlagen: ' + error.message)
      return
    }

    const deleted = (data || []).map(r => String(r.id))
    deleted.forEach(id => removeMessageElement(id, false))
    cleanupDateSeparators()
    dropPinForMessages(deleted)

    if (deleted.length < ids.length) {
      showToast((ids.length - deleted.length) + ' Nachricht(en) konnten nicht gelöscht werden.')
    }
    exitSelectMode()
  })
}

// Im Auswahlmodus wählt ein Klick (oder Tippen) auf eine Nachricht sie aus/ab - Links, Reaktionen usw. sind dann aus
document.getElementById('chat-box').addEventListener('click', (e) => {
  if (!selectMode) return
  e.preventDefault()
  e.stopPropagation()
  const row = e.target.closest('.msg-row')
  if (row && row.classList.contains('selectable')) toggleSelected(row.dataset.id)
}, true)

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && selectMode) exitSelectMode()
})

// Reaktion setzen, wechseln oder wieder entfernen (ein Klick auf die bereits aktive schaltet sie aus)
async function toggleReaction(messageId, emoji) {
  if (isAdmin()) return // der Admin liest nur mit und reagiert nie (auch nicht über bestehende Reaktionen)
  const table = isDmRoom() ? 'dm_reactions' : 'message_reactions'
  const info = reactionMap[messageId] || { counts: {}, mine: null, users: [] }

  if (info.mine === emoji) {
    await supabaseClient
      .from(table)
      .delete()
      .eq('message_id', messageId)
      .eq('user_id', currentUser.id)
      .eq('emoji', emoji)
  } else {
    if (info.mine) {
      await supabaseClient
        .from(table)
        .delete()
        .eq('message_id', messageId)
        .eq('user_id', currentUser.id)
        .eq('emoji', info.mine)
    }
    await supabaseClient
      .from(table)
      .insert([{ message_id: messageId, user_id: currentUser.id, emoji: emoji }])
  }

  const updated = await loadReactionsFor([messageId])
  reactionMap[messageId] = updated[messageId] || { counts: {}, mine: null, users: [] }

  const row = document.querySelector(`#chat-box [data-id="${messageId}"] .msg-reactions`)
  if (row) renderReactionChips(row, messageId)
}

// ===== Datums-Trenner zwischen Nachrichten verschiedener Tage =====
function dateKey(iso) {
  const d = new Date(iso)
  return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate()
}

function formatDateSeparator(iso) {
  const d = new Date(iso)
  const label = relativeDayLabel(d)
  if (label) return label

  return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

function buildDateSeparator(iso) {
  const el = document.createElement('div')
  el.className = 'date-separator'
  const pill = document.createElement('span')
  pill.className = 'date-separator-pill'
  pill.textContent = formatDateSeparator(iso)
  el.appendChild(pill)
  return el
}

function insertDateSeparator(iso) {
  document.getElementById('chat-box').appendChild(buildDateSeparator(iso))
}

// Setzt alle Datums-Trenner ("Heute", "Gestern" ...) nach der Reihenfolge der Nachrichten neu. Nötig, wenn eine Nachricht
// mitten zwischen die anderen einsortiert wurde.
function rebuildDateSeparators() {
  const chatBox = document.getElementById('chat-box')
  chatBox.querySelectorAll(':scope > .date-separator').forEach(el => el.remove())
  let lastKey = null
  Array.from(chatBox.children).forEach(el => {
    if (!el.dataset.id || !el.dataset.createdAt) return // nur echte Nachrichten bestimmen die Tage
    const key = dateKey(el.dataset.createdAt)
    if (key !== lastKey) {
      chatBox.insertBefore(buildDateSeparator(el.dataset.createdAt), el)
      lastKey = key
    }
  })
  lastMessageDateKey = lastKey
}

// Erkennt Links (http/https, www. oder eine .de-Adresse) in einem Nachrichtentext und baut daraus
// echte, in einem neuen Tab öffnende <a>-Elemente, der Rest bleibt normaler Text
function appendTextWithLinks(container, text) {
  const LINK_REGEX = /(https?:\/\/[^\s]+)|(www\.[^\s]+)|(\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.de(?:\/[^\s]*)?)/gi
  let lastIndex = 0
  let match

  while ((match = LINK_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)))
    }

    let raw = match[0]
    // Satzzeichen am Ende (Punkt, Komma, Klammer zu, ...) gehören meist nicht mehr zum Link
    const trailMatch = raw.match(/[).,!?;:]+$/)
    let trailing = ''
    if (trailMatch) {
      trailing = trailMatch[0]
      raw = raw.slice(0, -trailing.length)
    }

    const link = document.createElement('a')
    link.href = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw
    link.textContent = raw
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.className = 'msg-link'
    link.addEventListener('click', (e) => e.stopPropagation())
    container.appendChild(link)

    if (trailing) container.appendChild(document.createTextNode(trailing))
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < text.length) container.appendChild(document.createTextNode(text.slice(lastIndex)))
}

// ===== Textformatierung (wie bei WhatsApp) =====
// In der Datenbank steht ganz normaler Text mit Zeichen drumherum, erst beim Anzeigen wird formatiert. HTML-Tags werden NICHT
// ausgewertet (das wäre ein Sicherheitsloch) - alles wird als Textknoten gebaut, nie als HTML.
//   *fett*   _kursiv_   ~durchgestrichen~   `Code`   ```Code-Block (auch mehrzeilig)```
//   "- " oder "* " am Zeilenanfang = Aufzählung, "1. " = nummerierte Liste (ab 2 Zeilen), "> " = Zitat
// Wie bei WhatsApp zählt ein Zeichen nur, wenn es am Wortanfang steht und direkt am Text klebt (kein Leerzeichen innen),
// so bleiben snake_case_namen, Links mit Unterstrich und "2 * 3 * 4" unangetastet.
function isFormatBoundary(ch) {
  return ch === undefined || !/[\p{L}\p{N}]/u.test(ch)
}

function parseInlineFormat(text) {
  const MARKS = { '*': 'b', '_': 'i', '~': 's', '`': 'code' }
  const out = []
  let buf = ''
  let i = 0
  const flush = () => { if (buf) { out.push({ type: 'text', value: buf }); buf = '' } }

  while (i < text.length) {
    const c = text[i]
    const type = MARKS[c]
    if (type && isFormatBoundary(text[i - 1]) && text[i + 1] !== undefined && !/\s/.test(text[i + 1]) && text[i + 1] !== c) {
      // passendes Schlusszeichen suchen: davor kein Leerzeichen, danach kein Buchstabe/Zahl
      let close = -1
      let j = i + 1
      while (j < text.length) {
        j = text.indexOf(c, j)
        if (j === -1) break
        if (j > i + 1 && !/\s/.test(text[j - 1]) && isFormatBoundary(text[j + 1])) { close = j; break }
        j++
      }
      if (close !== -1) {
        flush()
        const inner = text.slice(i + 1, close)
        out.push(type === 'code' ? { type, value: inner } : { type, children: parseInlineFormat(inner) })
        i = close + 1
        continue
      }
    }
    buf += c
    i++
  }
  flush()
  return out
}

function appendInlineNodes(container, nodes) {
  nodes.forEach(n => {
    if (n.type === 'text') { appendTextWithLinks(container, n.value); return }
    const tag = n.type === 'b' ? 'strong' : n.type === 'i' ? 'em' : n.type === 's' ? 's' : 'code'
    const el = document.createElement(tag)
    if (n.type === 'code') { el.className = 'msg-code'; el.textContent = n.value }
    else appendInlineNodes(el, n.children)
    container.appendChild(el)
  })
}

// Eine Zeile (oder mehrere, durch Zeilenumbruch getrennt) mit Inline-Formatierung einhängen
function appendInlineLines(container, lines) {
  lines.forEach((line, k) => {
    if (k > 0) container.appendChild(document.createElement('br'))
    appendInlineNodes(container, parseInlineFormat(line))
  })
}

function appendFormattedLines(container, text) {
  const lines = text.split('\n')
  let plain = []
  const flushPlain = () => {
    if (plain.length) appendInlineLines(container, plain)
    plain = []
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]

    if (/^>\s/.test(line)) { // Zitat
      flushPlain()
      const quote = document.createElement('blockquote')
      quote.className = 'msg-quote'
      const qLines = []
      while (i < lines.length && /^>\s/.test(lines[i])) { qLines.push(lines[i].replace(/^>\s+/, '')); i++ }
      appendInlineLines(quote, qLines)
      container.appendChild(quote)
      continue
    }

    if (/^[-*•]\s+\S/.test(line)) { // Aufzählung
      flushPlain()
      const ul = document.createElement('ul')
      ul.className = 'msg-list'
      while (i < lines.length && /^[-*•]\s+\S/.test(lines[i])) {
        const li = document.createElement('li')
        appendInlineNodes(li, parseInlineFormat(lines[i].replace(/^[-*•]\s+/, '')))
        ul.appendChild(li)
        i++
      }
      container.appendChild(ul)
      continue
    }

    if (/^\d+[.)]\s+\S/.test(line) && i + 1 < lines.length && /^\d+[.)]\s+\S/.test(lines[i + 1])) { // nummerierte Liste (erst ab 2 Zeilen, damit "3. Oktober ..." normal bleibt)
      flushPlain()
      const ol = document.createElement('ol')
      ol.className = 'msg-list'
      while (i < lines.length && /^\d+[.)]\s+\S/.test(lines[i])) {
        const m = lines[i].match(/^(\d+)[.)]\s+(.*)$/)
        const li = document.createElement('li')
        li.value = Number(m[1])
        appendInlineNodes(li, parseInlineFormat(m[2]))
        ol.appendChild(li)
        i++
      }
      container.appendChild(ol)
      continue
    }

    plain.push(line)
    i++
  }
  flushPlain()
}

function appendFormattedText(container, text) {
  // ```Text``` in einer Zeile ist einfach Code im Text; mehrzeilig wird es ein eigener Block
  const src = String(text).replace(/```([^\n`]+)```/g, (m, c) => (c.trim() ? '`' + c.trim() + '`' : m))
  const parts = src.split(/```([\s\S]*?)```/)
  parts.forEach((part, idx) => {
    if (idx % 2 === 1) {
      const pre = document.createElement('pre')
      pre.className = 'msg-code-block'
      pre.textContent = part.replace(/^\n/, '').replace(/\n$/, '')
      container.appendChild(pre)
      return
    }
    let t = part
    if (idx > 0) t = t.replace(/^\n/, '')
    if (idx < parts.length - 1) t = t.replace(/\n$/, '')
    if (t !== '') appendFormattedLines(container, t)
  })
}

// Text ohne die Formatierzeichen - für Vorschau in der Chatliste, Antwort-Zitat und angepinnte Nachricht
function stripFormatting(text) {
  const flat = (nodes) => nodes.map(n => n.type === 'text' || n.type === 'code' ? n.value : flat(n.children)).join('')
  return String(text)
    .replace(/```([\s\S]*?)```/g, (m, c) => c.trim())
    .split('\n')
    .map(line => flat(parseInlineFormat(line.replace(/^>\s+/, ''))))
    .join('\n')
}

// Tastenkürzel im Nachrichtenfeld (PC): Strg+B fett, Strg+I kursiv, Strg+Umschalt+X durchgestrichen, Strg+E Code.
// Markierter Text bekommt die Zeichen davor und danach; ohne Markierung steht der Cursor zwischen zwei Zeichen.
function wrapMessageSelection(marker) {
  const el = messageInputEl()
  const sel = window.getSelection()
  if (!el || !sel || sel.rangeCount === 0) return
  const range = sel.getRangeAt(0)
  if (!el.contains(range.commonAncestorContainer)) return

  if (range.collapsed) {
    const node = document.createTextNode(marker + marker)
    range.insertNode(node)
    const caret = document.createRange()
    caret.setStart(node, marker.length)
    caret.collapse(true)
    sel.removeAllRanges()
    sel.addRange(caret)
  } else {
    const endNode = document.createTextNode(marker)
    const startNode = document.createTextNode(marker)
    const endRange = range.cloneRange()
    endRange.collapse(false)
    endRange.insertNode(endNode)
    const startRange = range.cloneRange()
    startRange.collapse(true)
    startRange.insertNode(startNode)
    const inner = document.createRange()
    inner.setStartAfter(startNode)
    inner.setEndBefore(endNode)
    sel.removeAllRanges()
    sel.addRange(inner)
  }
  savedMessageRange = sel.getRangeAt(0).cloneRange()
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

document.getElementById('message-input').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return
  const key = e.key.toLowerCase()
  let marker = null
  if (!e.shiftKey && key === 'b') marker = '*'
  else if (!e.shiftKey && key === 'i') marker = '_'
  else if (e.shiftKey && key === 'x') marker = '~'
  else if (!e.shiftKey && key === 'e') marker = '`'
  if (!marker) return
  e.preventDefault()
  wrapMessageSelection(marker)
})

// Baut das kleine Zitat der beantworteten Nachricht oben in einer Sprechblase
function buildReplyQuote(replyToId) {
  const original = messagesById[replyToId]
  const quote = document.createElement('button')
  quote.type = 'button'
  quote.className = 'msg-reply-quote'

  if (!original) {
    quote.classList.add('missing')
    quote.disabled = true
    quote.textContent = 'Ursprüngliche Nachricht nicht mehr verfügbar'
    return quote
  }

  const authorName =
    (original.profiles && original.profiles.display_name) ||
    (profileCache[original.sender_id] && profileCache[original.sender_id].name) ||
    'Unbekannt'

  const authorEl = document.createElement('span')
  authorEl.className = 'msg-reply-author'
  authorEl.textContent = authorName
  const snippetEl = document.createElement('span')
  snippetEl.className = 'msg-reply-snippet'
  snippetEl.textContent = messageSnippet(original)

  quote.appendChild(authorEl)
  quote.appendChild(snippetEl)
  quote.addEventListener('click', (e) => {
    e.stopPropagation()
    jumpToMessage(replyToId)
  })
  return quote
}

// Springt zur ursprünglichen Nachricht und hebt sie kurz hervor
function jumpToMessage(id) {
  const target = document.querySelector(`#chat-box [data-id="${id}"]`)
  if (!target) return
  target.scrollIntoView({ behavior: 'smooth', block: 'center' })
  target.classList.add('highlight')
  setTimeout(() => target.classList.remove('highlight'), 1500)
}

// ----- Auf eine bestimmte Nachricht antworten -----
let replyingToId = null

function startReplyingTo(id) {
  const original = messagesById[id]
  if (!original) return

  cancelEditingMessage() // Antworten und gleichzeitig eine eigene Nachricht bearbeiten schließen sich aus
  replyingToId = id

  const authorName =
    (original.profiles && original.profiles.display_name) ||
    (profileCache[original.sender_id] && profileCache[original.sender_id].name) ||
    'Unbekannt'

  document.getElementById('reply-bar-author').textContent = authorName
  document.getElementById('reply-bar-snippet').textContent = messageSnippet(original)
  applyEmojiImages(document.getElementById('reply-bar-snippet'))
  document.getElementById('reply-bar').style.display = 'flex'
  document.getElementById('message-input').focus()
}

function cancelReplyingTo() {
  replyingToId = null
  document.getElementById('reply-bar').style.display = 'none'
}

// Eigene Nachricht bearbeiten: der Text wandert unten ins Eingabefeld,
// der Senden-Pfeil wird währenddessen zu einem Häkchen (wie bei WhatsApp)
let editingMessageId = null

// Eine Nachricht lässt sich nur 15 Minuten nach dem Senden bearbeiten (die Datenbank prüft das ebenfalls)
const EDIT_WINDOW_MS = 15 * 60 * 1000

function withinEditWindow(createdAt) {
  const time = new Date(createdAt).getTime()
  return !isNaN(time) && Date.now() - time < EDIT_WINDOW_MS
}

function editWindowExpiredToast() {
  showToast('Bearbeiten ist nur in den ersten 15 Minuten nach dem Senden möglich.')
}

function startEditingMessage(id, oldText) {
  const row = document.querySelector(`#chat-box [data-id="${id}"]`)
  if (row && row.dataset.createdAt && !withinEditWindow(row.dataset.createdAt)) {
    editWindowExpiredToast()
    return
  }
  cancelReplyingTo() // Bearbeiten und gleichzeitig auf etwas antworten schließen sich aus
  saveDraftNow() // der angefangene Text bleibt als Entwurf erhalten, während man bearbeitet
  editingMessageId = id
  setMessageText(oldText)
  document.getElementById('edit-bar').style.display = 'flex'
  document.getElementById('send-btn').textContent = '✓'
}

function cancelEditingMessage() {
  const wasEditing = !!editingMessageId
  editingMessageId = null
  document.getElementById('edit-bar').style.display = 'none'
  document.getElementById('send-btn').textContent = '➤'
  // Nur beim Bearbeiten wird das Feld geleert. Ohne Bearbeiten (Antworten, Auswählen) bleibt der getippte Text stehen.
  if (!wasEditing) return
  clearMessageInput()
  if (draftRoomKey) restoreDraftText(draftRoomKey) // der Entwurf kommt nach dem Bearbeiten zurück
}

let savingEdit = false // verhindert, dass ein doppelter Enter-Druck die Änderung zweimal abschickt

// Das Bearbeiten wieder öffnen, falls das Speichern nicht geklappt hat (nur wenn das Feld inzwischen leer ist)
function reopenEditing(id, text) {
  if (getMessageText().trim() !== '') return
  editingMessageId = id
  setMessageText(text)
  document.getElementById('edit-bar').style.display = 'flex'
  document.getElementById('send-btn').textContent = '✓'
}

async function saveEditedMessage(newText) {
  const id = editingMessageId
  if (!id || savingEdit) return

  // Die Zeit kann während des Bearbeitens abgelaufen sein
  const row = document.querySelector(`#chat-box [data-id="${id}"]`)
  if (row && row.dataset.createdAt && !withinEditWindow(row.dataset.createdAt)) {
    editWindowExpiredToast()
    cancelEditingMessage()
    return
  }

  // Das Eingabefeld sofort schließen, nicht erst nach der Antwort vom Server
  savingEdit = true
  cancelEditingMessage()

  try {
    const { data, error } = await supabaseClient
      .from(currentTable())
      .update({ text: newText, edited_at: new Date().toISOString() })
      .eq('id', id)
      .select()

    if (error) {
      showToast('Bearbeiten fehlgeschlagen: ' + error.message)
      reopenEditing(id, newText)
    } else if (!data || data.length === 0) {
      showToast('Bearbeiten nicht erlaubt.')
      reopenEditing(id, newText)
    } else {
      try {
        updateMessageElement(data[0])
      } catch (e) {
        console.error('Nachricht konnte nicht neu angezeigt werden:', e)
      }
    }
  } catch (e) {
    showToast('Bearbeiten fehlgeschlagen.')
    reopenEditing(id, newText)
  } finally {
    savingEdit = false
  }
}

// Text (und ggf. den "bearbeitet"-Hinweis) einer bereits angezeigten Nachricht aktualisieren
// Besteht eine Nachricht nur aus 1 bis 3 Emojis (sonst nichts), werden sie groß dargestellt wie bei WhatsApp
const BIG_EMOJI_ONE = '(?:\\p{Regional_Indicator}{2}|[0-9#*]\\uFE0F?\\u20E3|\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier})?(?:\\u200D\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier})?)*)'

function bigEmojiCount(text) {
  try {
    const compact = String(text || '').replace(/\s+/g, '')
    if (!compact) return 0
    if (!new RegExp('^' + BIG_EMOJI_ONE + '+$', 'u').test(compact)) return 0
    const count = (compact.match(new RegExp(BIG_EMOJI_ONE, 'gu')) || []).length
    return count >= 1 && count <= 3 ? count : 0
  } catch (e) {
    return 0 // ältere Browser ohne diese Emoji-Erkennung: normale Größe
  }
}

function markBigEmoji(textEl, text) {
  textEl.classList.remove('emoji-big', 'emoji-big-1', 'emoji-big-2', 'emoji-big-3')
  const count = bigEmojiCount(text)
  if (count > 0) textEl.classList.add('emoji-big', 'emoji-big-' + count)
}

// Endet der Text mit einer Liste oder einem Zitat, kommt die Uhrzeit in die letzte Zeile davon (wie bei normalem Text, rechts
// unten) statt in eine eigene Zeile darunter.
function placeMessageFooter(textEl, footer) {
  let host = textEl
  const last = textEl.lastChild
  if (last && last.nodeType === 1) {
    if (last.tagName === 'UL' || last.tagName === 'OL') host = last.lastElementChild || textEl
    else if (last.tagName === 'BLOCKQUOTE') host = last
  }
  host.appendChild(footer)
}

function updateMessageElement(msg) {
  const row = document.querySelector(`#chat-box [data-id="${msg.id}"]`)
  if (!row) return

  messagesById[msg.id] = msg

  // Einmalansicht-Foto wurde inzwischen gelöscht (alle Berechtigten haben es gesehen): Blase ersetzen
  if (msg.view_once && (msg.view_once_done || !msg.photo_id)) {
    const oldWrap = row.querySelector('.msg-view-once')
    if (oldWrap && !oldWrap.classList.contains('opened')) {
      const isOwn = msg.sender_id === perspectiveUserId()
      oldWrap.replaceWith(buildViewOnceElement(msg, isOwn))
    }
  }

  const textEl = row.querySelector('.msg-text')
  if (textEl && !msg.photo_id && !msg.audio_id) {
    const footer = textEl.querySelector('.msg-footer')
    const inv = parseInvitation(msg.text)
    textEl.textContent = ''
    if (inv) textEl.appendChild(buildInvitationCard(inv))
    else appendFormattedText(textEl, msg.text || '')
    if (footer) placeMessageFooter(textEl, footer)
    applyEmojiImages(textEl)
    markBigEmoji(textEl, inv ? '' : msg.text)
  }

  if (msg.edited_at && !row.querySelector('.msg-edited')) {
    const footer = row.querySelector('.msg-footer')
    if (footer) {
      const tag = document.createElement('span')
      tag.className = 'msg-edited'
      tag.textContent = '(bearbeitet)'
      const time = footer.querySelector('.msg-time')
      if (time) time.after(tag)
      else footer.prepend(tag)
    }
  }
}

// 8. Nachricht löschen (eigene Nachricht oder, als Admin, jede Nachricht)
function deleteMessage(id) {
  showConfirmModal('Diese Nachricht wirklich löschen?', async () => {
    // .select() liefert die gelöschten Zeilen zurück; leer = keine Berechtigung (RLS)
    const { data, error } = await supabaseClient
      .from(currentTable())
      .delete()
      .eq('id', id)
      .select()

    if (error) {
      showToast('Löschen fehlgeschlagen: ' + error.message)
    } else if (!data || data.length === 0) {
      showToast('Löschen nicht erlaubt.')
    } else {
      removeMessageElement(id)
      dropPinForMessages([id])
    }
  })
}

// 9. Einstellungen: eigener Bildschirm. Eigenes Passwort ändern für alle,
//    bei Admins zusätzlich die Nutzerverwaltung darunter.
// Startseite des Admins: Verwaltung mit Überblick (Zahlen), Aufgaben, Mitgliedern, System und eigenem Konto
// Welche Version der App läuft hier? (steht als ?v=... an script.js in index.html, z. B. 2.0.0)
function appVersion() {
  const tag = Array.from(document.scripts).find(el => /script\.js/.test(el.src))
  const match = tag && tag.src.match(/[?&]v=([^&]+)/)
  return match ? 'v' + match[1] : ''
}

// ===== Verwaltung (Admin) =====
// Startseite: Zahlen oben und vier Bereiche (Mein Konto, Aufgaben, Mitglieder, System). Ein Bereich öffnet sich am PC mit einer
// Seitenleiste links und dem Inhalt rechts (wie die Nutzerverwaltung), am Handy als Liste und dann als eigene Seite.
let adminSection = null // 'konto' | 'aufgaben' | 'system' | null (= Startseite)
let adminItem = null

function adminSections() {
  return {
    konto: {
      title: 'Mein Konto',
      items: [
        { id: 'email', icon: '✉️', title: 'E-Mail-Adresse ändern', open: () => openEmailChange() },
        { id: 'password', icon: '🔑', title: 'Passwort ändern', open: () => openPasswordChange() },
        { id: 'devices', icon: '📱', title: 'Angemeldete Geräte', open: () => openDevices() }
      ]
    },
    aufgaben: {
      title: 'Aufgaben',
      items: [
        { id: 'reports', icon: '🚩', title: 'Meldungen', sub: 'Gemeldete Nachrichten', count: () => openReports.length, open: () => openAdminPane('Meldungen', host => openReportsModal(host)) },
        { id: 'feedback', icon: '💌', title: 'Rückmeldungen', sub: 'Probleme und Ideen', count: () => feedbackItems.length, open: () => openAdminPane('Rückmeldungen', host => openFeedbackListModal(host)) },
        { id: 'requests', icon: '📩', title: 'Einladungs-Anfragen', sub: 'Wer dabei sein möchte', count: () => inviteRequests.length, open: () => openAdminPane('Einladungs-Anfragen', host => openInviteRequestsModal(host)) },
        { id: 'guest-requests', icon: '🧑‍🤝‍🧑', title: 'Gast-Vorschläge', sub: 'Mit wem Gäste schreiben möchten', count: () => guestRequests.length, open: () => openAdminPane('Gast-Vorschläge', host => openGuestRequestsPane(host)) }
      ]
    },
    system: {
      title: 'System',
      items: [
        { id: 'uploads', icon: '📁', title: 'Dateien senden', sub: 'Sperren, wenn Drive nicht geht', open: () => openAdminPane('Dateien senden', renderUploadsPane) },
        { id: 'push', icon: '🔔', title: 'Benachrichtigungen', sub: 'Meldungen, Rückmeldungen, Anfragen', open: () => openAdminPane('Benachrichtigungen', renderAdminPushPane) },
        { id: 'reload', icon: '🔄', title: 'App neu laden', sub: 'Holt die neueste Version', open: () => reloadApp() }
      ]
    }
  }
}

function openAdminHome() {
  adminSection = null
  adminItem = null
  if (!desktopQuery.matches) stopListening()
  showScreen('admin-bereich')
  const sub = document.getElementById('admin-subtitle')
  if (sub) sub.textContent = 'Angemeldet als ' + ((currentProfile && currentProfile.display_name) || 'Admin') + (appVersion() ? ' · ' + appVersion() : '')
  refreshAdminCounts()
}

// Die Zahlen neu holen (Meldungen, Rückmeldungen, Anfragen); updateAdminStats läuft danach von selbst
function refreshAdminCounts() {
  updateAdminStats()
  updateReportsBadge()
  updateInviteRequestsBadge()
  updateFeedbackBadge()
  loadGuestRequests().then(updateAdminStats)
}

function defaultAdminItem(section, def) {
  if (section === 'aufgaben') return def.items.find(i => i.count && i.count() > 0) || def.items[0]
  return def.items[0]
}

function openAdminSection(section, opts = {}) {
  if (!isAdmin()) return
  const def = adminSections()[section]
  if (!def) { openAdminHome(); return }
  adminSection = section
  if (!desktopQuery.matches) stopListening()
  showScreen('admin-nav-bereich')
  document.getElementById('admin-nav-title').textContent = def.title
  if (opts.item) adminItem = opts.item
  else if (!opts.keep) adminItem = null
  if (section === 'aufgaben') refreshAdminCounts()
  renderAdminNav()

  // Am PC gleich etwas rechts öffnen, damit die Fläche nicht leer bleibt
  let wanted = opts.item ? def.items.find(i => i.id === opts.item) : null
  if (!wanted && desktopQuery.matches && opts.auto !== false) wanted = (adminItem && def.items.find(i => i.id === adminItem)) || defaultAdminItem(section, def)
  if (wanted) chooseAdminItem(wanted)
}

function chooseAdminItem(item) {
  adminItem = item.id
  renderAdminNav()
  item.open()
}

function renderAdminNav() {
  const list = document.getElementById('admin-nav-list')
  const def = adminSection && adminSections()[adminSection]
  if (!list || !def) return
  list.innerHTML = ''
  def.items.forEach(item => {
    const li = document.createElement('li')
    li.className = 'admin-nav-item' + (item.id === adminItem ? ' active' : '')
    li.setAttribute('role', 'button')
    li.tabIndex = 0
    const icon = document.createElement('span')
    icon.className = 'admin-row-icon'
    icon.textContent = item.icon
    const text = document.createElement('span')
    text.className = 'admin-row-text'
    const title = document.createElement('span')
    title.className = 'admin-row-title'
    title.textContent = item.title
    text.appendChild(title)
    if (item.sub) {
      const sub = document.createElement('span')
      sub.className = 'admin-row-sub'
      sub.textContent = item.sub
      text.appendChild(sub)
    }
    li.append(icon, text)
    const count = item.count ? item.count() : 0
    if (count > 0) {
      const badge = document.createElement('span')
      badge.className = 'reports-badge'
      badge.textContent = String(count)
      li.appendChild(badge)
    }
    li.addEventListener('click', () => chooseAdminItem(item))
    li.addEventListener('keydown', e => { if (e.key === 'Enter') chooseAdminItem(item) })
    list.appendChild(li)
  })
}

// Inhalt rechts (am Handy eine eigene Seite). renderFn bekommt das Element, in das es zeichnet.
function openAdminPane(title, renderFn) {
  document.getElementById('admin-pane-title').textContent = title
  const host = document.getElementById('admin-pane-content')
  host.innerHTML = ''
  host.classList.remove('admin-embedded')
  showScreen('admin-pane-bereich')
  renderFn(host)
}

// Zurück-Pfeil der Inhaltsseite (nur am Handy zu sehen): zurück zur Liste des Bereichs
function adminPaneBack() {
  if (adminSection) openAdminSection(adminSection, { keep: true, auto: false })
  else openAdminHome()
}

function makeAdminCard(titleText, introText) {
  const card = document.createElement('div')
  card.className = 'admin-pane-card'
  const title = document.createElement('h3')
  title.className = 'admin-pane-card-title'
  title.textContent = titleText
  card.appendChild(title)
  if (introText) {
    const intro = document.createElement('p')
    intro.className = 'admin-pane-card-text'
    intro.textContent = introText
    card.appendChild(intro)
  }
  return card
}

function makeSwitchRow(labelText, inputEl) {
  const row = document.createElement('label')
  row.className = 'admin-switch-row'
  const label = document.createElement('span')
  label.textContent = labelText
  const sw = document.createElement('span')
  sw.className = 'switch'
  const slider = document.createElement('span')
  slider.className = 'switch-slider'
  sw.append(inputEl, slider)
  row.append(label, sw)
  return row
}

function renderUploadsPane(host) {
  const card = makeAdminCard('Dateien senden', 'Für den Fall, dass Google Drive gerade nicht geht: Mit dem Haken kann niemand Fotos, Dateien oder Sprachnachrichten senden, bis du ihn wieder entfernst.')
  const input = document.createElement('input')
  input.type = 'checkbox'
  input.id = 'uploads-paused-toggle'
  input.addEventListener('change', onUploadsPausedToggle)
  card.appendChild(makeSwitchRow('Dateien senden sperren', input))
  host.appendChild(card)
  loadUploadsDisabled()
}

function renderAdminPushPane(host) {
  const card = makeAdminCard('Benachrichtigungen', 'Auf diesem Gerät eine Meldung bekommen, wenn jemand eine Rückmeldung schreibt, eine Einladung anfragt oder eine Nachricht meldet. Chat-Nachrichten kommen nie bei dir an.')
  const input = document.createElement('input')
  input.type = 'checkbox'
  input.className = 'push-toggle-input'
  input.addEventListener('change', () => onPushToggleChanged(input))
  card.appendChild(makeSwitchRow('Auf diesem Gerät benachrichtigen', input))
  const hint = document.createElement('p')
  hint.className = 'settings-hint push-unsupported-hint'
  hint.style.display = 'none'
  card.appendChild(hint)
  host.appendChild(card)
  refreshPushToggleUI()
}

// Die Zahlen oben in der Verwaltung, das Abzeichen am Bereich "Aufgaben" und die Zahlen in der Seitenleiste
function updateAdminStats() {
  const set = (id, value, alert) => {
    const el = document.getElementById(id)
    if (!el) return
    el.textContent = String(value)
    const tile = el.closest('.admin-stat')
    if (tile) tile.classList.toggle('alert', !!alert && value > 0)
  }
  const members = Object.values(profileCache || {}).filter(p => p.role !== 'admin')
  set('stat-members', members.filter(p => p.active !== false).length)
  set('stat-invited', members.filter(p => p.active === false).length)
  set('stat-requests', inviteRequests.length, true)
  set('stat-feedback', feedbackItems.length, true)
  set('stat-reports', openReports.length, true)
  const tasks = openReports.length + feedbackItems.length + inviteRequests.length + guestRequests.length
  const badge = document.getElementById('tasks-badge')
  if (badge) {
    badge.textContent = String(tasks)
    badge.style.display = tasks > 0 ? '' : 'none'
  }
  const nav = document.getElementById('admin-nav-bereich')
  if (nav && nav.style.display !== 'none') renderAdminNav()
}

function openSettings() {
  if (isAdmin()) {
    // Der Admin hat keine Einstellungen, nur die Verwaltung: zurück in den Bereich, aus dem er kam, sonst auf die Startseite
    if (adminSection && isRightVisible()) openAdminSection(adminSection, { keep: true, auto: false })
    else openAdminHome()
    return
  }
  if (!desktopQuery.matches) stopListening() // am PC bleibt der Chat rechts offen
  showScreen('settings-bereich')
  document.getElementById('push-group').style.display = ''
  document.getElementById('feedback-settings-group').style.display = ''
  const guestGroup = document.getElementById('guest-settings-group')
  if (guestGroup) guestGroup.style.display = isGuest() ? '' : 'none'
  updateNewGroupButton()
  updateMyFeedbackBadge()
  updatePendingInvitesEntry()
  refreshPushToggleUI()
  updateInstallMenu()
  const versionEl = document.getElementById('app-version')
  if (versionEl) versionEl.textContent = appVersion() ? 'Version ' + appVersion().slice(1) : ''
}

function openEmailChange() {
  showScreen('email-change-bereich')
  document.getElementById('current-email-display').value = currentUser.email || ''
  document.getElementById('new-email').value = ''
}

function openPasswordChange() {
  showScreen('password-change-bereich')
  document.getElementById('old-password').value = ''
  document.getElementById('new-password').value = ''
  document.getElementById('repeat-password').value = ''
  refreshPasswordToggles()
}

// ===== Passwort-Auge =====
// Deine beiden SVGs (visible.svg / invisible.svg), direkt eingebaut. So übernehmen sie die Textfarbe
// (auch im dunklen Modus) und brauchen keine extra Datei.
const EYE_VISIBLE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="20" height="20" aria-hidden="true"><g transform="translate(0,96) scale(0.1,-0.1)" fill="currentColor" stroke="none"><path d="M360 764 c-93 -25 -162 -64 -231 -133 -101 -102 -158 -241 -101 -249 14 -2 24 3 28 15 24 72 68 146 112 190 224 224 599 148 718 -146 19 -45 27 -56 46 -56 59 0 -1 145 -101 245 -129 127 -306 178 -471 134z"/><path d="M405 601 c-125 -58 -155 -207 -61 -309 111 -122 326 -35 326 132 0 25 -5 57 -11 73 -24 64 -109 123 -179 123 -19 0 -53 -9 -75 -19z m130 -55 c104 -44 98 -200 -10 -241 -45 -18 -88 -12 -125 18 -75 58 -62 186 23 222 41 18 69 18 112 1z"/></g></svg>'
const EYE_INVISIBLE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="20" height="20" aria-hidden="true"><g transform="translate(0,96) scale(0.1,-0.1)" fill="currentColor" stroke="none"><path d="M456 502 c-380 -381 -404 -410 -352 -420 13 -3 52 29 126 103 l108 108 29 -21 c78 -56 189 -47 249 20 67 73 73 190 13 254 -19 20 -18 20 29 67 l47 47 46 -38 c61 -50 106 -110 135 -179 19 -47 27 -58 46 -58 20 0 23 5 21 33 -2 58 -52 143 -128 218 l-73 72 65 63 c43 43 63 71 61 84 -8 55 -40 29 -422 -353z m139 -12 c36 -69 5 -156 -65 -184 -51 -20 -55 -20 -108 5 l-44 22 93 93 c52 52 97 94 101 94 4 0 14 -13 23 -30z"/><path d="M360 764 c-93 -25 -162 -64 -231 -133 -101 -102 -158 -241 -101 -249 14 -2 24 3 28 15 71 210 254 337 460 319 66 -5 73 -4 93 18 l23 24 -52 11 c-68 15 -153 13 -220 -5z"/><path d="M405 601 c-69 -31 -130 -123 -114 -170 2 -5 48 35 103 90 83 83 95 99 75 99 -13 0 -42 -9 -64 -19z"/></g></svg>'

// Passt Auge und Feld an: Auge nur sichtbar, wenn etwas im Feld steht.
// Passwort verborgen -> "visible"-Icon (Klick zeigt es), Passwort sichtbar -> "invisible"-Icon (Klick verbirgt es).
function updatePasswordToggle(input) {
  const btn = input.closest('.password-field')?.querySelector('.toggle-password')
  if (!btn) return

  // Feld leer: Passwort wieder verbergen und Auge ausblenden
  if (input.value === '') {
    input.type = 'password'
    btn.style.display = 'none'
    return
  }

  const isShown = input.type !== 'password'
  btn.style.display = ''
  btn.innerHTML = isShown ? EYE_INVISIBLE_SVG : EYE_VISIBLE_SVG
  btn.setAttribute('aria-label', isShown ? 'Passwort verbergen' : 'Passwort anzeigen')
}

// Nach programmatischem Leeren der Felder (Logout, Passwort geändert, ...) aufrufen
function refreshPasswordToggles() {
  document.querySelectorAll('.password-field input').forEach(updatePasswordToggle)
  document.querySelectorAll('[data-rules-for]').forEach(list => updatePasswordRules(list.dataset.rulesFor))
  document.querySelectorAll('[data-match-for]').forEach(hint => updatePasswordMatch(hint.dataset.matchFor))
}

// Regeln unter einem neuen Passwort-Feld: erscheinen beim Tippen, erfüllte Punkte werden grün.
// pwId ist die id des Passwort-Felds, z.B. 'new-password' (Einstellungen) oder 'reset-password'
// (Passwort setzen/Einladung) - so funktioniert dieselbe Logik für beide Stellen.
function updatePasswordRules(pwId) {
  const pw = document.getElementById(pwId).value
  const list = document.querySelector(`[data-rules-for="${pwId}"]`)
  if (!list) return
  list.style.display = pw ? '' : 'none'
  const ok = { length: pw.length >= 8, letter: /[a-zA-Z]/.test(pw), digit: /[0-9]/.test(pw) }
  list.querySelectorAll('li').forEach(li => li.classList.toggle('ok', ok[li.dataset.rule]))
}

// Unter der Wiederholung: stimmt sie mit dem neuen Passwort überein? (siehe updatePasswordRules)
function updatePasswordMatch(pwId) {
  const repeatInput = document.querySelector(`[data-repeat-for="${pwId}"]`)
  const hint = document.querySelector(`[data-match-for="${pwId}"]`)
  if (!repeatInput || !hint) return
  const pw = document.getElementById(pwId).value
  const repeat = repeatInput.value
  hint.style.display = repeat ? '' : 'none'
  const same = repeat === pw
  hint.textContent = same ? '✓ Passwörter stimmen überein' : 'Passwörter stimmen noch nicht überein'
  hint.className = 'pw-match ' + (same ? 'ok' : 'bad')
}

// Zeigt/versteckt den Inhalt eines Passwortfelds über das zugehörige Augen-Symbol
function toggleFieldVisibility(inputId, btn) {
  const input = document.getElementById(inputId)
  input.type = input.type === 'password' ? 'text' : 'password'
  updatePasswordToggle(input)
  input.focus()
}

document.querySelectorAll('.password-field input').forEach(input => {
  input.addEventListener('input', () => updatePasswordToggle(input))
})
document.getElementById('new-password').addEventListener('input', () => { updatePasswordRules('new-password'); updatePasswordMatch('new-password') })
document.getElementById('repeat-password').addEventListener('input', () => updatePasswordMatch('new-password'))
document.getElementById('reset-password').addEventListener('input', () => { updatePasswordRules('reset-password'); updatePasswordMatch('reset-password') })
document.getElementById('reset-repeat-password').addEventListener('input', () => updatePasswordMatch('reset-password'))
refreshPasswordToggles()

async function sendPasswordReset() {
  const username = document.getElementById('forgot-username').value.trim()

  if (!username) {
    showToast('Bitte trage deinen Benutzernamen ein.')
    return
  }

  const btn = document.getElementById('forgot-send-btn')
  btn.disabled = true

  // Die E-Mail wird nur auf dem Server nachgeschlagen; die Antwort ist immer gleich (verrät nicht, ob es den Namen gibt)
  const redirectTo = window.location.href.split('#')[0].split('?')[0]
  let { error } = await supabaseClient.functions.invoke('request-password-reset', { body: { username, redirectTo } })
  if (error && !(error.context && error.context.status)) {
    // Netzfehler beim ersten Versuch: einmal automatisch wiederholen
    await new Promise(resolve => setTimeout(resolve, 1200))
    ;({ error } = await supabaseClient.functions.invoke('request-password-reset', { body: { username, redirectTo } }))
  }

  btn.disabled = false

  if (error) {
    showToast('Das hat gerade nicht geklappt. Bitte versuche es gleich noch einmal.')
  } else {
    showToast('Falls es diesen Benutzernamen gibt, wurde ein Link an die hinterlegte E-Mail-Adresse geschickt. Bitte auch den Spam-Ordner prüfen.', 'success')
    showLogin()
  }
}

// Eigene E-Mail-Adresse ändern (der Benutzername bleibt dabei unverändert,
// er wird nur beim Anlegen eines Kontos einmalig aus der E-Mail abgeleitet)
async function changeEmail() {
  const input = document.getElementById('new-email')
  const newEmail = input.value.trim()

  if (!newEmail) {
    showToast('Bitte eine neue E-Mail-Adresse eingeben.')
    return
  }

  const btn = document.getElementById('change-email-btn')
  btn.disabled = true

  const { error } = await supabaseClient.auth.updateUser({ email: newEmail })

  btn.disabled = false

  if (error) {
    showToast('Fehler beim Ändern: ' + error.message)
  } else {
    input.value = ''
    showToast('Prüf-Link wurde an die neue Adresse geschickt. Erst nach dem Bestätigen gilt die Änderung.', 'success')
    openSettings()
  }
}

// Ein einfacher Mindeststandard: 8+ Zeichen, mindestens ein Buchstabe und eine Zahl
function isStrongPassword(pw) {
  return pw.length >= 8 && /[a-zA-Z]/.test(pw) && /[0-9]/.test(pw)
}

async function changePassword() {
  const oldPassword = document.getElementById('old-password').value
  const newPassword = document.getElementById('new-password').value
  const repeatPassword = document.getElementById('repeat-password').value

  if (!oldPassword) {
    showToast('Bitte dein aktuelles Passwort eingeben.')
    return
  }

  if (!isStrongPassword(newPassword)) {
    showToast('Das neue Passwort muss mindestens 8 Zeichen haben, mit Buchstaben und einer Zahl.')
    return
  }

  if (newPassword !== repeatPassword) {
    showToast('Die Wiederholung stimmt nicht mit dem neuen Passwort überein.')
    return
  }

  const btn = document.getElementById('change-password-btn')
  btn.disabled = true

  // Altes Passwort bestätigen, bevor das neue gesetzt wird
  const { error: checkError } = await supabaseClient.auth.signInWithPassword({
    email: currentUser.email,
    password: oldPassword
  })

  if (checkError) {
    btn.disabled = false
    showToast('Das aktuelle Passwort ist falsch.')
    return
  }

  const { error } = await supabaseClient.auth.updateUser({ password: newPassword })

  btn.disabled = false

  if (error) {
    showToast('Fehler beim Ändern: ' + error.message)
  } else {
    document.getElementById('old-password').value = ''
    document.getElementById('new-password').value = ''
    document.getElementById('repeat-password').value = ''
    refreshPasswordToggles()
    await signOutOtherDevices(currentUser.id)
    showToast('Passwort wurde geändert. Auf allen anderen Geräten wurdest du abgemeldet.', 'success')
    openSettings()
  }
}

// Nach Klick auf den Link aus der "Passwort vergessen"-E-Mail: neues Passwort setzen,
// bis dahin ist nichts anderes möglich als genau das
async function completePasswordReset() {
  const input = document.getElementById('reset-password')
  const newPassword = input.value
  const repeatPassword = document.getElementById('reset-repeat-password').value

  if (!isStrongPassword(newPassword)) {
    showToast('Das Passwort erfüllt noch nicht alle Anforderungen.')
    return
  }
  if (newPassword !== repeatPassword) {
    showToast('Die Passwörter stimmen nicht überein.')
    return
  }

  const btn = document.getElementById('reset-password-btn')
  btn.disabled = true

  // needs_password: false hebt die Sperre für eingeladene Nutzer dauerhaft auf
  const { error } = await supabaseClient.auth.updateUser({
    password: newPassword,
    data: { needs_password: false }
  })

  btn.disabled = false

  if (error) {
    showToast('Fehler beim Setzen des Passworts: ' + error.message)
    return
  }

  const wasRecovery = recoveryMode
  recoveryMode = false
  inviteMode = false
  localStorage.removeItem(PENDING_INVITE_KEY)
  showToast('Passwort gesetzt. Du bist jetzt eingeloggt.', 'success')

  const { data: { user } } = await supabaseClient.auth.getUser()
  // Nach "Passwort vergessen" sind alle anderen Anmeldungen weg (falls jemand Fremdes noch eingeloggt war)
  if (user && wasRecovery) await signOutOtherDevices(user.id)
  if (user) await enterApp(user)
  else showLogin()
}

// 10. Admin: Nutzerverwaltung - Liste A bis Z, Klick auf einen Namen öffnet rechts die Einstellungen der Person
function openUserManagement() {
  if (!isAdmin()) return
  adminSection = null // Zurück führt von hier auf die Startseite der Verwaltung
  adminItem = null
  if (!desktopQuery.matches) stopListening()
  selectedUserId = null
  showScreen('users-bereich')
  if (desktopQuery.matches) closeSettingsPanels()
  loadUsers()
}

async function loadUsers() {
  const list = document.getElementById('user-list')
  await loadVipIds()

  const { data: users, error } = await supabaseClient
    .from('profiles')
    .select('*')
    .order('display_name')

  if (error) {
    list.textContent = 'Nutzer konnten nicht geladen werden: ' + error.message
    return
  }

  allUsers = users
    .filter(u => u.id !== currentUser.id)
    .sort((x, y) => (x.display_name || '').localeCompare(y.display_name || '', 'de', { sensitivity: 'base' }))
  renderUserList()
}

// Nutzerliste mit Suche (Name) und Filter (Alle / Jungs / Mädchen)
let allUsers = []
let userFilterGender = 'all'

function setUserFilter(value) {
  userFilterGender = value
  document.querySelectorAll('#user-filter .filter-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.value === value)
  })
  renderUserList()
}

// Die gerade rechts geöffnete Person (in der Liste hervorgehoben)
let selectedUserId = null

function markActiveUserRow() {
  document.querySelectorAll('#user-list .chat-list-item').forEach(li => {
    li.classList.toggle('active', !!selectedUserId && li.dataset.userId === selectedUserId)
  })
}

// "heute eingeladen", "gestern eingeladen", "vor 5 Tagen eingeladen" (Datum steht seit der Einladung im Profil: invited_at)
function invitedAgoText(value) {
  const date = new Date(value)
  if (isNaN(date.getTime())) return ''
  const days = Math.floor((Date.now() - date.getTime()) / 86400000)
  if (days < 1) return 'heute eingeladen'
  if (days === 1) return 'gestern eingeladen'
  return 'vor ' + days + ' Tagen eingeladen'
}

function renderUserList() {
  // Filterknopf "Offen": nur da, solange jemand die Einladung noch nicht angenommen hat (mit Anzahl)
  const openCount = allUsers.filter(u => u.active === false).length
  const openBtn = document.querySelector('#user-filter .filter-btn[data-value="invited"]')
  if (openBtn) {
    openBtn.style.display = openCount > 0 ? '' : 'none'
    openBtn.textContent = 'Offen (' + openCount + ')'
  }
  if (userFilterGender === 'invited' && openCount === 0) setUserFilter('all')

  const list = document.getElementById('user-list')
  const query = (document.getElementById('user-search').value || '').trim().toLowerCase()
  list.innerHTML = ''

  allUsers
    .filter(u => userFilterGender === 'all' || (userFilterGender === 'invited' ? u.active === false : u.gender === userFilterGender))
    .filter(u => !query || (u.display_name || '').toLowerCase().includes(query))
    .forEach(u => {
      // Aufgebaut wie eine Zeile der Chatliste: Profilbild in der Profilfarbe, Name, darunter eine kleine Angabe statt der Nachricht
      const row = document.createElement('li')
      row.className = 'chat-list-item' + (u.is_blocked ? ' blocked' : '') + (u.active === false ? ' invited' : '')
      row.dataset.userId = u.id

      const avatar = document.createElement('div')
      avatar.className = 'chat-list-avatar'
      avatar.style.background = avatarColorOf(u.id, u); avatar.dataset.uid = u.id
      avatar.textContent = initialsOf(u.display_name || '')
      row.appendChild(avatar)

      const text = document.createElement('div')
      text.className = 'chat-list-text'
      const name = document.createElement('div')
      name.className = 'chat-list-name'
      name.textContent = u.display_name || 'Ohne Namen'
      text.appendChild(name)

      const info = []
      if (u.gender === 'junge') info.push('Junge')
      else if (u.gender === 'maedchen') info.push('Mädchen')
      else if (u.role !== 'admin') info.push('Geschlecht fehlt')
      if (u.is_guest) info.push('Gast')
      if (u.is_blocked) info.push('gesperrt')
      if (u.active === false && u.invited_at) info.push(invitedAgoText(u.invited_at))
      if (info.length > 0) {
        const sub = document.createElement('div')
        sub.className = 'chat-list-preview'
        sub.textContent = info.join(' · ')
        text.appendChild(sub)
      }
      row.appendChild(text)

      // Einladung verschickt, aber noch nicht angenommen: gut sichtbares Schild rechts in der Zeile
      if (u.active === false) {
        const pill = document.createElement('span')
        pill.className = 'user-invite-pill'
        pill.textContent = 'Einladung offen'
        row.appendChild(pill)
      }

      row.addEventListener('click', () => openUserDetail(u))
      list.appendChild(row)
    })

  if (list.children.length === 0) {
    list.textContent = allUsers.length === 0 ? 'Noch keine anderen Nutzer.' : 'Keine passenden Nutzer gefunden.'
  }
  markActiveUserRow()
}

// <details> klappt von Haus aus ruckartig auf und zu. Hier gleitet der Inhalt stattdessen auf bzw. zu
// (Höhe und Durchsichtigkeit). Wer am Gerät "Bewegung reduzieren" eingestellt hat, bekommt wie bisher kein Gleiten.
function makeDetailsSmooth(details) {
  const summary = details.querySelector(':scope > summary')
  const body = details.querySelector(':scope > .admin-section-body')
  if (!summary || !body) return
  let anim = null

  // Auf- oder zuklappen (mit Gleiten); auch von außen nutzbar, damit beim Öffnen eines Bereichs die anderen zugehen
  const setOpen = (opening) => {
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (anim) { anim.cancel(); anim = null } // erneut getippt, mitten in der Bewegung: neu ansetzen

    if (reduce || !body.animate) { details.open = opening; return }

    if (opening) details.open = true
    const cs = getComputedStyle(body)
    const full = {
      height: body.offsetHeight + 'px',
      paddingTop: cs.paddingTop,
      paddingBottom: cs.paddingBottom,
      opacity: 1
    }
    const none = { height: '0px', paddingTop: '0px', paddingBottom: '0px', opacity: 0 }
    anim = body.animate(opening ? [none, full] : [full, none], { duration: opening ? 240 : 190, easing: 'ease' })
    anim.onfinish = () => {
      anim = null
      if (!opening) details.open = false
    }
  }
  details._setOpen = setOpen

  summary.addEventListener('click', (e) => {
    e.preventDefault()
    const opening = !details.open
    if (opening && details.parentElement) {
      details.parentElement.querySelectorAll(':scope > details.admin-section').forEach(other => {
        if (other !== details && other.open && other._setOpen) other._setOpen(false)
      })
    }
    setOpen(opening)
  })
}

// Welcher Bereich auf der Seite einer Person gerade aufgeklappt ist. Die Seite wird nach jeder Änderung neu gezeichnet
// (z. B. beim Umschalten eines Rechts) - so bleibt, was offen war, offen. Auch beim Wechsel zu einer anderen Person bleibt
// derselbe Bereich offen, nur die Angaben darin ändern sich. Es ist immer höchstens ein Bereich offen.
let userDetailOpenSections = new Set()

// Einstellungen einer einzelnen Person (Name, Geschlecht, Rechte, Sperren)
// Knopf in der Nutzer-Ansicht (nur bei offener Einladung): schickt die Einladungs-E-Mail nochmal an dieselbe Person
async function resendInviteToUser(u, btn) {
  if (!isAdmin() || btn.disabled) return
  btn.disabled = true
  const oldText = btn.textContent
  try {
    let email = profileEmailCache[u.id] || ''
    if (!email) {
      const { data, error } = await supabaseClient.functions.invoke('get-user-email', { body: { userId: u.id } })
      if (error || !data || !data.email) {
        showToast('Die E-Mail-Adresse konnte nicht geladen werden.')
        return
      }
      email = data.email
      profileEmailCache[u.id] = email
    }
    const ok = await askConfirm('Die Einladung nochmal an ' + email + ' senden?', { okText: 'Senden', cancelText: 'Abbrechen' })
    if (!ok) return

    btn.textContent = 'Wird gesendet …'
    const { data: { session } } = await supabaseClient.auth.getSession()
    if (!session) {
      showToast('Deine Sitzung ist abgelaufen. Bitte melde dich neu an.')
      return
    }
    const res = await invokeWithRetry('invite-user', async () => {
      const { data: { session: fresh } } = await supabaseClient.auth.getSession()
      return { body: { email, resend: true }, headers: { Authorization: 'Bearer ' + (fresh || session).access_token } }
    })
    const errorText = res.error ? await readFunctionError(res.error) : (res.data && res.data.error ? res.data.error : '')
    if (errorText) {
      showToast(errorText)
      return
    }
    await showInfoDialog('Die Einladung wurde nochmal an ' + email + ' gesendet.')
    loadUsers()
  } finally {
    btn.disabled = false
    btn.textContent = oldText
  }
}

function openUserDetail(u) {
  selectedUserId = u.id
  markActiveUserRow()
  showScreen('user-detail-bereich')
  renderUserDetail(u)
}

function renderUserDetail(u) {
  document.getElementById('user-detail-title').textContent = u.display_name || 'Ohne Namen'
  const box = document.getElementById('user-detail-content')
  const isVipUser = vipIds.has(u.id)
  const canPhoto = !photoBlockedIds.has(u.id)
  const canGroup = !groupCreateBlockedIds.has(u.id)
  // Kurzfassung für die zugeklappte Zeile "Rechte": welche Rechte die Person gerade hat
  const rightsList = []
  if (isVipUser) rightsList.push('Besondere Rechte')
  if (canPhoto) rightsList.push('Dateien')
  if (canGroup) rightsList.push('Gruppen')
  const rightsText = rightsList.length ? rightsList.join(', ') : 'keine'
  const genderText = u.gender === 'junge' ? 'Junge' : u.gender === 'maedchen' ? 'Mädchen' : 'fehlt'

  // Jeder Bereich ist ein Ausklapp-Feld: zu sieht man nur die Überschrift (und rechts eine kurze Zusammenfassung)
  const section = (key, title, meta, body) => `
    <details class="admin-section" data-section="${key}"${userDetailOpenSections.has(key) ? ' open' : ''}>
      <summary>
        <span class="admin-section-title">${title}</span>
        <span class="admin-section-meta">${meta}</span>
        <span class="admin-section-chevron" aria-hidden="true">›</span>
      </summary>
      <div class="admin-section-body">${body}</div>
    </details>`

  // Ein einzelnes Recht mit eigenem Schalter
  const rightsRow = (title, on, id) => `
    <div class="input-group">
      <div class="rights-row">
        <div class="rights-row-text">
          <span class="rights-row-title">${title}</span>
          <span class="rights-row-state">${on ? 'Ja' : 'Nein'}</span>
        </div>
        <button type="button" class="rights-switch${on ? ' on' : ''}" id="${id}" role="switch" aria-checked="${on}" aria-label="${title}"></button>
      </div>
    </div>`

  const identityBody = `
    <div class="input-group">
      <label for="user-name-input">Name (so steht er im Chat)</label>
      <input type="text" id="user-name-input" maxlength="40" autocomplete="off" value="${escapeHTML(u.display_name || '')}">
      <label for="user-username-input" class="user-edit-label">Benutzername zum Anmelden</label>
      <input type="text" id="user-username-input" maxlength="40" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="vorname.nachname" value="${escapeHTML(u.username || '')}">
      <label for="user-email-input" class="user-edit-label">E-Mail-Adresse</label>
      <input type="email" id="user-email-input" autocomplete="off" placeholder="Wird geladen …" disabled>
      <p class="field-error" id="user-identity-error" style="display: none;"></p>
      <button type="button" class="user-color-btn" id="user-identity-save-btn" disabled>Speichern</button>
    </div>`

  const genderBody = `
    <div class="input-group">
      <div class="gender-choice">
        <button type="button" class="gender-btn junge${u.gender === 'junge' ? ' active' : ''}" data-value="junge">Junge</button>
        <button type="button" class="gender-btn maedchen${u.gender === 'maedchen' ? ' active' : ''}" data-value="maedchen">Mädchen</button>
      </div>
    </div>`

  const rightsBody =
    rightsRow('Besondere Rechte', isVipUser, 'user-rights-switch') +
    rightsRow('Darf Dateien senden', canPhoto, 'user-photo-switch') +
    rightsRow('Darf Gruppen erstellen', canGroup, 'user-group-switch')

  // Profilfarbe: links die Vorschau mit den Initialen, daneben ein Kreis je Farbe - Antippen wählt die Farbe.
  // Rosa gibt es nur bei Mädchen.
  const currentColor = avatarColorOf(u.id, u).toLowerCase()
  const swatches = AVATAR_COLORS.filter(col => colorAllowedFor(col, u.gender)).map(col => {
    const on = col.toLowerCase() === currentColor
    return `<button type="button" class="color-swatch${on ? ' active' : ''}" data-color="${col}" style="background:${col}" role="radio" aria-checked="${on}" aria-label="Farbe ${col}"></button>`
  }).join('')
  const colorBody = `
    <div class="input-group">
      <div class="color-picker">
        <div class="reaction-avatar" id="user-color-preview" style="background:${avatarColorOf(u.id, u)}">${escapeHTML(initialsOf(u.display_name || ''))}</div>
        <div class="color-swatches" role="radiogroup" aria-label="Profilfarbe">${swatches}</div>
      </div>
    </div>`

  const birthBody = `
    <div class="input-group">
      <div class="birth-select-row">
        <select id="user-birth-day" aria-label="Tag"></select>
        <select id="user-birth-month" aria-label="Monat"></select>
        <select id="user-birth-year" aria-label="Jahr"></select>
      </div>
      <p class="field-error" id="user-birth-error" style="display: none;"></p>
      <button type="button" class="user-color-btn" id="user-birth-save-btn" disabled>Geburtsdatum speichern</button>
      <button type="button" class="user-color-btn" id="user-birth-reset-btn">Neu abfragen (Pop-up nochmal zeigen)</button>
    </div>`

  box.innerHTML =
    section('identity', 'Name und E-Mail', '', identityBody) +
    section('gender', 'Geschlecht', genderText, genderBody) +
    section('avatar', 'Profilbild', u.avatar_v ? 'Ja' : 'Keins', '<div id="avatar-admin-box"></div>') +
    section('guest', 'Gast-Konto', u.is_guest ? 'Ja' : 'Nein', '<div id="guest-box"></div>') +
    section('rights', 'Rechte', rightsText, rightsBody) +
    section('color', 'Profilfarbe', `<span class="admin-section-dot" style="background:${avatarColorOf(u.id, u)}"></span>`, colorBody) +
    section('birth', 'Geburtsdatum', '', birthBody) +
    (u.active === false ? `<div class="user-actions"><button type="button" class="user-color-btn" id="user-resend-btn">Einladung nochmal senden</button></div>` : '') +
    `<div class="user-actions">
      <button type="button" class="${u.is_blocked ? 'unblock-btn' : 'block-btn'}" id="user-block-btn">${u.is_blocked ? 'Entsperren' : 'Sperren'}</button>
      <button type="button" class="delete-btn" id="user-delete-btn">Nutzer löschen</button>
    </div>`

  // Auf-/Zuklappen merken, damit es nach dem Neuzeichnen so bleibt
  box.querySelectorAll('details.admin-section').forEach(d => {
    d.addEventListener('toggle', () => {
      if (d.open) userDetailOpenSections.add(d.dataset.section)
      else userDetailOpenSections.delete(d.dataset.section)
    })
    makeDetailsSmooth(d)
  })
  box.querySelectorAll('.gender-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      // Das Geschlecht muss immer eingestellt sein: die gewählte Option nochmal drücken ändert nichts
      if (btn.classList.contains('active')) return
      setGender(u, btn.dataset.value)
    })
  })
  document.getElementById('user-rights-switch').addEventListener('click', () => setVip(u, !vipIds.has(u.id)))
  document.getElementById('user-photo-switch').addEventListener('click', () => setPhotoAllowed(u, photoBlockedIds.has(u.id)))
  document.getElementById('user-group-switch').addEventListener('click', () => setGroupCreateAllowed(u, groupCreateBlockedIds.has(u.id)))
  setupAdminIdentity(u)
  setupGuestSection(u)
  setupAvatarAdmin(u)
  box.querySelectorAll('.color-swatch').forEach(btn => {
    btn.addEventListener('click', () => setUserColor(u, btn.dataset.color))
  })
  setupAdminBirthdate(u)
  const resendBtn = document.getElementById('user-resend-btn')
  if (resendBtn) resendBtn.addEventListener('click', () => resendInviteToUser(u, resendBtn))
  document.getElementById('user-block-btn').addEventListener('click', () => setBlocked(u, !u.is_blocked))
  document.getElementById('user-delete-btn').addEventListener('click', () => deleteUser(u))
}

// Admin: Name (Anzeigename im Chat), Benutzername (zum Anmelden, klein geschrieben, z. B. vorname.nachname) und E-Mail-Adresse
// einer Person ändern. Name und Benutzername stehen in "profiles" (Admin-Policy), die E-Mail in auth.users und lässt sich nur über die Edge Function
// "admin-update-user" ändern, die serverseitig prüft, ob der Aufrufer Admin ist.
function setupAdminIdentity(user) {
  const nameInput = document.getElementById('user-name-input')
  const usernameInput = document.getElementById('user-username-input')
  const emailInput = document.getElementById('user-email-input')
  const saveBtn = document.getElementById('user-identity-save-btn')
  const errorEl = document.getElementById('user-identity-error')
  let savedName = user.display_name || ''
  let savedEmail = profileEmailCache[user.id] || ''
  let savedUsername = (user.username || '').trim().toLowerCase()
  nameInput.value = savedName
  usernameInput.value = savedUsername
  let emailLoaded = !!savedEmail
  let saving = false

  const showError = (text) => {
    errorEl.textContent = text || ''
    errorEl.style.display = text ? '' : 'none'
  }
  const nameProblem = (name) => {
    if (name.length < 2) return 'Der Name ist zu kurz.'
    const taken = allUsers.some(o => o.id !== user.id && (o.display_name || '').trim().toLowerCase() === name.toLowerCase())
    return taken ? 'Diesen Namen gibt es schon.' : ''
  }
  const normUsername = (v) => v.trim().toLowerCase()
  const usernameProblem = (un) => {
    if (un.length < 2) return 'Der Benutzername ist zu kurz.'
    if (/\s/.test(un) || un.includes('@')) return 'Der Benutzername darf keine Leerzeichen und kein @ enthalten.'
    const taken = allUsers.some(o => o.id !== user.id && (o.username || '').trim().toLowerCase() === un)
    return taken ? 'Diesen Benutzernamen gibt es schon.' : ''
  }
  const emailProblem = (email) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? '' : 'Bitte eine gültige E-Mail-Adresse eingeben.')
  const refresh = () => {
    const name = nameInput.value.trim()
    const username = normUsername(usernameInput.value)
    const email = emailInput.value.trim().toLowerCase()
    const nameChanged = name !== savedName
    const usernameChanged = username !== savedUsername
    const emailChanged = emailLoaded && email !== savedEmail.toLowerCase()
    const problem = (nameChanged ? nameProblem(name) : '') || (usernameChanged ? usernameProblem(username) : '') || (emailChanged ? emailProblem(email) : '')
    showError(problem)
    saveBtn.disabled = saving || !(nameChanged || usernameChanged || emailChanged) || !!problem
  }
  nameInput.addEventListener('input', refresh)
  usernameInput.addEventListener('input', refresh)
  emailInput.addEventListener('input', refresh)

  // Aktuelle E-Mail-Adresse holen (kommt nur für den Admin über die Edge Function "get-user-email")
  const showEmail = () => {
    emailInput.value = savedEmail
    emailInput.disabled = false
    emailInput.placeholder = ''
    refresh()
  }
  if (emailLoaded) showEmail()
  else {
    supabaseClient.functions.invoke('get-user-email', { body: { userId: user.id } }).then(({ data, error }) => {
      if (!document.body.contains(emailInput)) return
      if (error || !data || !data.email) {
        emailInput.placeholder = 'Konnte nicht geladen werden'
        return
      }
      savedEmail = data.email
      emailLoaded = true
      profileEmailCache[user.id] = savedEmail
      showEmail()
    })
  }

  saveBtn.addEventListener('click', async () => {
    if (!isAdmin() || saving) return
    const name = nameInput.value.trim()
    const username = normUsername(usernameInput.value)
    const email = emailInput.value.trim().toLowerCase()
    const nameChanged = name !== savedName
    const usernameChanged = username !== savedUsername
    const emailChanged = emailLoaded && email !== savedEmail.toLowerCase()
    if (!nameChanged && !usernameChanged && !emailChanged) return
    if ((nameChanged && nameProblem(name)) || (usernameChanged && usernameProblem(username)) || (emailChanged && emailProblem(email))) return

    if (usernameChanged && !(await askConfirm('Den Benutzernamen von ' + (savedName || 'dieser Person') + ' wirklich auf "' + username + '" ändern? Zum Anmelden gilt dann nur noch dieser Name.', { okText: 'Ändern' }))) return

    if (emailChanged && !(await askConfirm('Die E-Mail-Adresse von ' + (savedName || 'dieser Person') + ' wirklich auf ' + email + ' ändern? Einladungs- und Passwort-Mails gehen dann dorthin.', { okText: 'Ändern' }))) return

    saving = true
    saveBtn.disabled = true
    showError('')
    try {
      if (nameChanged) {
        const { data, error } = await supabaseClient.from('profiles').update({ display_name: name }).eq('id', user.id).select('id')
        if (error) throw new Error(error.code === '23505' ? 'Diesen Namen gibt es schon.' : error.message)
        if (!data || data.length === 0) throw new Error('Änderung nicht erlaubt.')
        user.display_name = name
        savedName = name
        if (profileCache[user.id]) profileCache[user.id].name = name
        document.getElementById('user-detail-title').textContent = name
        const preview = document.getElementById('user-color-preview')
        if (preview) preview.textContent = initialsOf(name)
        renderUserList()
        renderChatList()
      }
      if (usernameChanged) {
        const { data, error } = await supabaseClient.from('profiles').update({ username: username }).eq('id', user.id).select('id')
        if (error) throw new Error(error.code === '23505' ? 'Diesen Benutzernamen gibt es schon.' : error.message)
        if (!data || data.length === 0) throw new Error('Änderung nicht erlaubt.')
        user.username = username
        savedUsername = username
        usernameInput.value = username
      }
      if (emailChanged) {
        const { data: session } = await supabaseClient.auth.getSession()
        if (!session || !session.session) throw new Error('Deine Sitzung ist abgelaufen. Bitte melde dich neu an.')
        const { data, error } = await supabaseClient.functions.invoke('admin-update-user', {
          body: { userId: user.id, email },
          headers: { Authorization: 'Bearer ' + session.session.access_token }
        })
        if (error) throw new Error(await readFunctionError(error))
        if (data && data.error) throw new Error(data.error)
        savedEmail = email
        profileEmailCache[user.id] = email
      }
      showToast('Gespeichert.', 'success')
    } catch (e) {
      showError(e.message || 'Speichern hat nicht geklappt.')
    } finally {
      saving = false
      refresh()
    }
  })
}

// Admin: der Person die angetippte Farbe aus der Palette geben (gespeichert in profiles.color)
async function setUserColor(user, color) {
  if (!isAdmin() || !AVATAR_COLORS.includes(color) || !colorAllowedFor(color, user.gender)) return
  if (avatarColorOf(user.id, user).toLowerCase() === color.toLowerCase()) return // schon die aktuelle Farbe

  const swatches = document.querySelectorAll('#user-detail-content .color-swatch')
  swatches.forEach(b => { b.disabled = true })
  const { data, error } = await supabaseClient.from('profiles').update({ color }).eq('id', user.id).select('id')
  swatches.forEach(b => { b.disabled = false })

  if (error) {
    showToast('Fehler: ' + error.message)
    return
  }
  if (!data || data.length === 0) {
    showToast('Änderung nicht erlaubt (oder die Spalte "color" fehlt noch).')
    return
  }
  user.color = color
  if (profileCache[user.id]) profileCache[user.id].color = color
  const preview = document.getElementById('user-color-preview')
  if (preview) preview.style.background = color
  swatches.forEach(b => {
    const on = b.dataset.color === color
    b.classList.toggle('active', on)
    b.setAttribute('aria-checked', String(on))
  })
  const dot = document.querySelector('#user-detail-content .admin-section-dot')
  if (dot) dot.style.background = color
  renderUserList()
  renderChatList()
}

// Admin: Geburtsdatum mit drei Auswahlfeldern (Tag, Monat, Jahr) - das Jahr steht direkt zur Wahl
const MONTH_NAMES = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember']

function fillSelect(select, placeholder, options, selected) {
  select.innerHTML = ''
  const first = document.createElement('option')
  first.value = ''
  first.textContent = placeholder
  select.appendChild(first)
  options.forEach(([value, label]) => {
    const opt = document.createElement('option')
    opt.value = String(value)
    opt.textContent = label
    select.appendChild(opt)
  })
  select.value = selected ? String(selected) : ''
}

function setupAdminBirthdate(user) {
  const daySel = document.getElementById('user-birth-day')
  const monthSel = document.getElementById('user-birth-month')
  const yearSel = document.getElementById('user-birth-year')
  const saveBtn = document.getElementById('user-birth-save-btn')
  const errorEl = document.getElementById('user-birth-error')
  const saved = (profileCache[user.id] && profileCache[user.id].birthdate) || user.birthdate || null
  const [sy, sm, sd] = saved ? saved.split('-').map(Number) : [0, 0, 0]

  const thisYear = new Date().getFullYear()
  const years = []
  for (let y = thisYear - BIRTH_MIN_AGE; y >= thisYear - BIRTH_MAX_AGE; y--) years.push([y, String(y)])
  const days = []
  for (let d = 1; d <= 31; d++) days.push([d, String(d)])
  fillSelect(daySel, 'Tag', days, sd)
  fillSelect(monthSel, 'Monat', MONTH_NAMES.map((name, i) => [i + 1, name]), sm)
  fillSelect(yearSel, 'Jahr', years, sy)

  const currentValue = () => {
    if (!daySel.value || !monthSel.value || !yearSel.value) return null
    return yearSel.value + '-' + pad2(Number(monthSel.value)) + '-' + pad2(Number(daySel.value))
  }
  const refresh = () => {
    const value = currentValue()
    const problem = value ? birthdateError(value) : null
    errorEl.textContent = problem || ''
    errorEl.style.display = problem ? '' : 'none'
    saveBtn.disabled = !value || !!problem || value === saved
  }
  ;[daySel, monthSel, yearSel].forEach(sel => sel.addEventListener('change', refresh))
  refresh()

  // "Neu abfragen": löscht das gespeicherte Datum; die Person bekommt beim nächsten Öffnen der App das Pop-up "Dein Geburtsdatum" nochmal.
  // Ohne gespeichertes Datum gibt es nichts zu tun (die Person wird ohnehin gefragt).
  const resetBtn = document.getElementById('user-birth-reset-btn')
  if (!saved) resetBtn.style.display = 'none'
  resetBtn.addEventListener('click', async () => {
    if (!isAdmin() || !saved) return
    const name = user.display_name || 'Die Person'
    const shown = saved.split('-').reverse().join('.')
    const ok = await askConfirm('Das Geburtsdatum von ' + name + ' (' + shown + ') löschen? ' + name + ' bekommt beim nächsten Öffnen der App das Pop-up und trägt es neu ein.', { okText: 'Neu abfragen', danger: true })
    if (!ok) return
    resetBtn.disabled = true
    const { data, error } = await supabaseClient.from('profiles').update({ birthdate: null }).eq('id', user.id).select('id')
    if (error || !data || data.length === 0) {
      errorEl.textContent = error ? error.message : 'Änderung nicht erlaubt.'
      errorEl.style.display = ''
      resetBtn.disabled = false
      return
    }
    user.birthdate = null
    if (profileCache[user.id]) profileCache[user.id].birthdate = null
    showToast(name + ' wird beim nächsten Öffnen nach dem Geburtsdatum gefragt.', 'success')
    renderUserDetail(user)
    renderChatList() // Geburtstags-Markierungen neu setzen
  })

  saveBtn.addEventListener('click', async () => {
    if (!isAdmin()) return
    const value = currentValue()
    const problem = value ? birthdateError(value) : 'Bitte Tag, Monat und Jahr wählen.'
    if (problem) {
      errorEl.textContent = problem
      errorEl.style.display = ''
      return
    }
    saveBtn.disabled = true
    const { data, error } = await supabaseClient.from('profiles').update({ birthdate: value }).eq('id', user.id).select('id')
    if (error || !data || data.length === 0) {
      errorEl.textContent = error ? error.message : 'Änderung nicht erlaubt.'
      errorEl.style.display = ''
      saveBtn.disabled = false
      return
    }
    user.birthdate = value
    if (profileCache[user.id]) profileCache[user.id].birthdate = value
    showToast('Geburtsdatum gespeichert.', 'success')
    renderUserDetail(user)
    renderChatList() // Geburtstags-Markierungen neu setzen
  })
}

// Nutzer endgültig löschen - läuft über die Edge Function "delete-user" (braucht den geheimen Schlüssel)
async function deleteUser(user) {
  if (!isAdmin()) return
  const name = user.display_name || 'diesen Nutzer'
  // Doppelte Warnung: erst nach beiden Bestätigungen wird wirklich gelöscht
  if (!(await askConfirm('Bist du dir sicher, dass du diesen Nutzer unwiderruflich löschen möchtest? (' + name + ')', { okText: 'Ja, weiter', danger: true }))) return
  if (!(await askConfirm('Letzte Warnung: ' + name + ' und das Konto werden endgültig gelöscht und können NICHT wiederhergestellt werden. Wirklich löschen?', { okText: 'Endgültig löschen', danger: true }))) return

  const { error } = await supabaseClient.functions.invoke('delete-user', { body: { userId: user.id } })
  if (error) {
    showToast('Löschen fehlgeschlagen: ' + await readFunctionError(error))
    return
  }
  openUserManagement()
}

// ===== VIP und angepinnte Nachrichten =====
// VIPs (Tabelle vip_users) dürfen Nachrichten anpinnen. Pro Chat gibt es höchstens eine angepinnte Nachricht
// (Tabelle pinned_messages, mit Kopie des Textes - sie bleibt also auch nach dem Ringpuffer stehen).
let vipIds = new Set()   // IDs aller VIP-Nutzer
let currentPin = null    // angepinnte Nachricht des gerade offenen Chats (oder null)
let pinChannel = null    // Realtime: anpinnen/lösen im offenen Chat

// Wer keine Fotos senden darf (Tabelle photo_blocked_users). Die Person sieht Fotos weiterhin, kann aber keine senden.
// Der Admin sieht die ganze Liste, alle anderen nur ihre eigene Zeile.
let photoBlockedIds = new Set()

async function loadPhotoBlockedIds() {
  const { data, error } = await supabaseClient.from('photo_blocked_users').select('user_id')
  if (error) {
    console.error('Foto-Sperrliste konnte nicht geladen werden:', error)
    return
  }
  photoBlockedIds = new Set((data || []).map(r => r.user_id))
}

function isPhotoBlockedSelf() {
  return !isAdmin() && !!currentUser && photoBlockedIds.has(currentUser.id)
}

async function setPhotoAllowed(user, allowed) {
  if (!isAdmin()) return
  const { error } = allowed
    ? await supabaseClient.from('photo_blocked_users').delete().eq('user_id', user.id)
    : await supabaseClient.from('photo_blocked_users').insert({ user_id: user.id })

  if (error) {
    showToast('Fehler: ' + error.message)
    return
  }
  if (allowed) photoBlockedIds.delete(user.id)
  else photoBlockedIds.add(user.id)
  renderUserDetail(user)
}

async function setGroupCreateAllowed(user, allowed) {
  if (!isAdmin()) return
  const { error } = allowed
    ? await supabaseClient.from('group_create_blocked_users').delete().eq('user_id', user.id)
    : await supabaseClient.from('group_create_blocked_users').insert({ user_id: user.id })

  if (error) {
    showToast('Fehler: ' + error.message)
    return
  }
  if (allowed) groupCreateBlockedIds.delete(user.id)
  else groupCreateBlockedIds.add(user.id)
  renderUserDetail(user)
}

async function loadVipIds() {
  await loadPhotoBlockedIds()
  await loadGroupBlockedIds()
  const { data, error } = await supabaseClient.from('vip_users').select('user_id')
  if (error) {
    console.error('VIP-Liste konnte nicht geladen werden:', error)
    return
  }
  vipIds = new Set((data || []).map(r => r.user_id))
}

function isVip() {
  return !isAdmin() && !!currentUser && vipIds.has(currentUser.id)
}

// Anpinnen darf in Einzelchats und allen Gruppen (Jungs, Mädels, eigene Gruppen) jeder, in der Hauptgruppe nur ein VIP
// ("Besondere Rechte"). Nicht im rein lesenden Einblick in fremde Einzelchats und nie der Admin. Die Datenbank prüft dasselbe
// (Policies auf pinned_messages).
function canPinHere() {
  if (!currentUser || isAdmin()) return false
  if (currentRoom.type === 'dm') return true
  if (currentRoom.type === 'group') return pinChatKey() !== 'main' || isVip()
  return false
}

// Aufheben darf, wer angepinnt hat, und der Admin
function canUnpinCurrent() {
  return !!currentPin && !!currentUser && (isAdmin() || currentPin.pinned_by === currentUser.id)
}

function pinChatKey() {
  return pollChatKey(currentRoom)
}

// Zeigt im Verlauf die aktuelle Fassung, solange die Nachricht noch geladen ist, sonst die gespeicherte Kopie
function currentPinText() {
  if (!currentPin) return ''
  const live = messagesById[currentPin.message_id]
  return live ? messageSnippet(live) : currentPin.message_text
}

async function loadPinForRoom() {
  currentPin = null
  const key = pinChatKey()
  if (key) {
    const { data, error } = await supabaseClient
      .from('pinned_messages')
      .select('*')
      .eq('chat_key', key)
      .maybeSingle()
    if (error) console.error('Angepinnte Nachricht konnte nicht geladen werden:', error)
    else currentPin = data
  }
  renderPin()
}

// Zeichnet die Leiste oben und den Hinweis "<Name> hat eine Nachricht angepinnt" mitten im Verlauf neu
function renderPin() {
  const chatBox = document.getElementById('chat-box')
  const bar = document.getElementById('pin-bar')
  chatBox.querySelectorAll('.pin-notice').forEach(el => el.remove())

  if (!currentPin) {
    bar.style.display = 'none'
    return
  }

  const name = (profileCache[currentPin.pinned_by] && profileCache[currentPin.pinned_by].name) || 'Jemand'
  document.getElementById('pin-bar-label').textContent = 'Angepinnt von ' + name
  const textEl = document.getElementById('pin-bar-text')
  textEl.textContent = truncate(currentPinText().replace(/\s+/g, ' '), 120)
  applyEmojiImages(textEl)
  document.getElementById('pin-bar-close').style.display = canUnpinCurrent() ? '' : 'none'
  bar.style.display = 'flex'

  // Hinweis-Pille zeitlich einsortieren (wie die Umfragen)
  const notice = document.createElement('div')
  notice.className = 'pin-notice'
  notice.dataset.createdAt = currentPin.pinned_at
  const pill = document.createElement('span')
  pill.className = 'pin-notice-pill'
  pill.textContent = name + ' hat eine Nachricht angepinnt'
  notice.appendChild(pill)

  const pinnedAt = new Date(currentPin.pinned_at)
  const sibling = Array.from(chatBox.children).find(el => el.dataset.createdAt && new Date(el.dataset.createdAt) > pinnedAt)
  if (sibling) chatBox.insertBefore(notice, sibling)
  else chatBox.appendChild(notice)
}

// Tipp auf die Leiste: zur Nachricht springen, oder (wenn sie nicht mehr im Chat steht) den ganzen Text zeigen
function onPinBarClick() {
  if (!currentPin) return
  const target = document.querySelector(`#chat-box .msg-row[data-id="${currentPin.message_id}"]`)
  if (target) jumpToMessage(currentPin.message_id)
  else showInfoDialog(currentPinText())
}

async function pinMessage(msg) {
  const key = pinChatKey()
  if (!key || !canPinHere()) return
  const { data, error } = await supabaseClient
    .from('pinned_messages')
    .upsert({
      chat_key: key,
      message_id: String(msg.id),
      message_text: messageSnippet(msg),
      sender_id: msg.sender_id,
      message_created_at: msg.created_at,
      pinned_by: currentUser.id
    }, { onConflict: 'chat_key' })
    .select()
    .single()

  if (error) {
    showToast('Anpinnen fehlgeschlagen: ' + error.message)
    return
  }
  currentPin = data
  renderPin()
}

async function unpinCurrent() {
  if (!currentPin || !canUnpinCurrent()) return
  const { data, error } = await supabaseClient
    .from('pinned_messages')
    .delete()
    .eq('id', currentPin.id)
    .select()

  if (error) {
    showToast('Aufheben fehlgeschlagen: ' + error.message)
  } else if (!data || data.length === 0) {
    showToast('Aufheben nicht erlaubt.')
  } else {
    currentPin = null
    renderPin()
  }
}

// Das ✕ in der Leiste (nur für den, der angepinnt hat, und den Admin)
async function unpinFromBar() {
  if (!(await askConfirm('Soll die Nachricht nicht mehr angepinnt sein?', { okText: 'Aufheben', cancelText: 'Abbrechen' }))) return
  unpinCurrent()
}

// Wird eine angepinnte Nachricht gelöscht, verschwindet auch das Anpinnen
async function dropPinForMessages(ids) {
  if (!currentPin) return
  if (!ids.map(String).includes(String(currentPin.message_id))) return
  const pinId = currentPin.id
  currentPin = null
  renderPin()
  await supabaseClient.from('pinned_messages').delete().eq('id', pinId)
}

function startPinListening() {
  stopPinListening()
  const key = pinChatKey()
  if (!key) return

  pinChannel = supabaseClient
    .channel('pin:' + key)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'pinned_messages', filter: 'chat_key=eq.' + key },
      (payload) => {
        currentPin = payload.eventType === 'DELETE' ? null : payload.new
        renderPin()
      })
    .subscribe()
}

function stopPinListening() {
  if (pinChannel) {
    supabaseClient.removeChannel(pinChannel)
    pinChannel = null
  }
}

// Admin: einer Person VIP-Rechte geben oder wieder wegnehmen
async function setVip(user, makeVip) {
  if (!isAdmin()) return
  const { error } = makeVip
    ? await supabaseClient.from('vip_users').insert({ user_id: user.id })
    : await supabaseClient.from('vip_users').delete().eq('user_id', user.id)

  if (error) {
    showToast('Fehler: ' + error.message)
    return
  }
  if (makeVip) vipIds.add(user.id)
  else vipIds.delete(user.id)
  renderUserDetail(user)
  loadUsers()
}

async function setGender(user, gender) {
  if (!isAdmin() || !gender) return
  // Wechsel von einer Gruppe in die andere (z. B. Mädchen -> Junge): erst nachfragen
  if (user.gender && gender && user.gender !== gender) {
    const question = gender === 'junge' ? 'Ist das wirklich ein Junge?' : 'Ist das wirklich ein Mädchen?'
    if (!(await askConfirm(question, { okText: 'Ja, wechseln', cancelText: 'Abbrechen' }))) return
  }

  const { error } = await supabaseClient
    .from('profiles')
    .update({ gender })
    .eq('id', user.id)

  if (error) {
    showToast('Fehler: ' + error.message)
  } else {
    user.gender = gender
    renderUserDetail(user)
  }
  loadUsers()
}

async function setBlocked(user, blocked) {
  if (!isAdmin()) return
  const name = user.display_name || 'diesen Nutzer'
  const question = blocked
    ? 'Möchtest du diesen Nutzer wirklich sperren? (' + name + ' kann sich danach nicht mehr im Chat anmelden oder schreiben, bis du die Sperre wieder aufhebst.)'
    : name + ' wieder entsperren?'
  if (!(await askConfirm(question, { okText: blocked ? 'Sperren' : 'Entsperren', danger: blocked }))) return

  const { data, error } = await supabaseClient
    .from('profiles')
    .update({ is_blocked: blocked })
    .eq('id', user.id)
    .select()

  if (error) {
    showToast('Fehler: ' + error.message)
  } else if (!data || data.length === 0) {
    showToast('Änderung nicht erlaubt.')
  } else {
    user.is_blocked = blocked
    renderUserDetail(user)
  }

  loadUsers()
}

// Neuen Nutzer per E-Mail einladen. Die eigentliche Arbeit macht eine Supabase Edge Function
// ("invite-user"), weil das Anlegen von Konten nicht im Browser passieren darf.
function openNewUser() {
  selectedUserId = null
  markActiveUserRow()
  showScreen('new-user-bereich')
  document.getElementById('new-user-email').value = ''
  document.querySelectorAll('#new-user-gender .gender-btn').forEach(b => b.classList.remove('active'))
  setNewUserGuest(false)
  updateInviteButton()
  document.getElementById('new-user-email').focus()
}

// Einladen: Schalter "Gast-Konto"
function setNewUserGuest(on) {
  const sw = document.getElementById('new-user-guest')
  if (!sw) return
  sw.classList.toggle('on', !!on)
  sw.setAttribute('aria-checked', String(!!on))
  const state = document.getElementById('new-user-guest-state')
  if (state) state.textContent = on ? 'Ja' : 'Nein'
}

// "Einladung senden" ist ausgegraut, bis eine gültige E-Mail-Adresse eingetragen und Junge/Mädchen gewählt ist
let inviteSending = false
function updateInviteButton() {
  const email = document.getElementById('new-user-email').value.trim()
  const hasGender = !!document.querySelector('#new-user-gender .gender-btn.active')
  const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  document.getElementById('invite-user-btn').disabled = inviteSending || !validEmail || !hasGender
}

// Edge Functions antworten beim allerersten Aufruf manchmal nicht ("kalter Start", kurzer Netzaussetzer).
// Solche Fehler (Netzwerk, Serverfehler, abgelaufener Schlüssel) werden deshalb einmal automatisch wiederholt;
// echte Fehler der Anfrage (z. B. 400/403) nicht. buildOptions wird bei jedem Versuch neu aufgerufen (frischer Schlüssel).
async function invokeWithRetry(name, buildOptions, retries = 1) {
  let result = await supabaseClient.functions.invoke(name, await buildOptions())
  for (let i = 0; i < retries && result.error; i++) {
    const status = result.error.context && result.error.context.status
    if (typeof status === 'number' && status < 500 && status !== 401 && status !== 408 && status !== 429) break
    if (status === 401) await supabaseClient.auth.refreshSession()
    await new Promise(resolve => setTimeout(resolve, 1200))
    result = await supabaseClient.functions.invoke(name, await buildOptions())
  }
  return result
}

// Junge/Mädchen im Admin-Formular auswählen (einmal gewählt bleibt immer eins ausgewählt)
function selectNewUserGender(value) {
  document.querySelectorAll('#new-user-gender .gender-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.value === value)
  })
  updateInviteButton()
}

// Edge Functions melden Fehler als "non-2xx" - der eigentliche Grund steckt im Antworttext
async function readFunctionError(error) {
  try {
    const res = error && error.context
    if (res && typeof res.json === 'function') {
      const body = await res.json()
      if (body && (body.error || body.message)) return body.error || body.message
    }
  } catch (e) { /* Antwort war kein JSON */ }
  return error.message
}

// Kleines Pop-up: Junge oder Mädchen? Gibt 'junge', 'maedchen' oder null (abgebrochen) zurück
function askGender(email) {
  return new Promise(resolve => {
    const overlay = document.createElement('div')
    overlay.className = 'confirm-overlay'

    const dialog = document.createElement('div')
    dialog.className = 'confirm-dialog'
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')

    const text = document.createElement('p')
    text.textContent = 'Ist ' + email + ' ein Junge oder ein Mädchen?'

    const choice = document.createElement('div')
    choice.className = 'gender-choice'
    const boyBtn = document.createElement('button')
    boyBtn.type = 'button'
    boyBtn.className = 'gender-btn junge'
    boyBtn.textContent = 'Junge'
    const girlBtn = document.createElement('button')
    girlBtn.type = 'button'
    girlBtn.className = 'gender-btn maedchen'
    girlBtn.textContent = 'Mädchen'
    choice.append(boyBtn, girlBtn)

    const buttons = document.createElement('div')
    buttons.className = 'confirm-buttons'
    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'confirm-cancel'
    cancelBtn.textContent = 'Abbrechen'
    buttons.appendChild(cancelBtn)

    dialog.append(text, choice, buttons)
    overlay.appendChild(dialog)
    document.body.appendChild(overlay)

    const finish = result => {
      document.removeEventListener('keydown', onKey)
      overlay.remove()
      resolve(result)
    }
    const onKey = e => { if (e.key === 'Escape') finish(null) }
    document.addEventListener('keydown', onKey)
    boyBtn.addEventListener('click', () => finish('junge'))
    girlBtn.addEventListener('click', () => finish('maedchen'))
    cancelBtn.addEventListener('click', () => finish(null))
    overlay.addEventListener('click', e => { if (e.target === overlay) finish(null) })
  })
}

// Pop-up vor dem Senden einer Einladung: Name im Chat und Benutzername zum Anmelden prüfen/ändern.
// Vorgeschlagen wird beides aus der E-Mail-Adresse (alles vor dem @: "timo.ebert" -> Name "Timo Ebert", Benutzername
// "timo.ebert"). Schreibt der Admin einen anderen Namen (z. B. "Timo Ebert"), baut das Fenster den Benutzernamen daraus
// (klein, Punkt statt Leerzeichen) - solange er den Benutzernamen nicht selbst ändert. Gibt { displayName, username }
// zurück oder null (abgebrochen).
function nameFromLocalPart(local) {
  return local.split(/[._\-\s]+/).filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
}

function usernameFromName(name) {
  return name.trim().toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/\s+/g, '.')
}

function askInviteDetails(email) {
  return new Promise(resolve => {
    const local = email.split('@')[0].trim()

    const overlay = document.createElement('div')
    overlay.className = 'confirm-overlay'

    const dialog = document.createElement('div')
    dialog.className = 'confirm-dialog'
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')

    const text = document.createElement('p')
    text.textContent = 'Einladung an ' + email + ' senden?'

    const makeField = (id, labelText, value, maxLength) => {
      const label = document.createElement('label')
      label.className = 'confirm-label'
      label.textContent = labelText
      label.setAttribute('for', id)
      const input = document.createElement('input')
      input.type = 'text'
      input.id = id
      input.maxLength = maxLength
      input.autocomplete = 'off'
      input.setAttribute('autocapitalize', 'none')
      input.spellcheck = false
      input.value = value
      return { label, input }
    }
    const nameField = makeField('invite-dialog-name', 'Name im Chat', nameFromLocalPart(local), 60)
    const userField = makeField('invite-dialog-username', 'Benutzername zum Anmelden', local.toLowerCase().replace(/\s+/g, '.'), 40)
    nameField.input.setAttribute('autocapitalize', 'words')

    const hint = document.createElement('p')
    hint.className = 'confirm-hint'
    hint.textContent = 'Passen Name oder Benutzername nicht zur E-Mail-Adresse, ändere sie hier. Der Benutzername wird aus dem Namen gebaut (klein, Punkt statt Leerzeichen), bis du ihn selbst änderst.'

    const error = document.createElement('p')
    error.className = 'confirm-error'
    error.style.display = 'none'

    const buttons = document.createElement('div')
    buttons.className = 'confirm-buttons'
    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'confirm-cancel'
    cancelBtn.textContent = 'Abbrechen'
    const okBtn = document.createElement('button')
    okBtn.type = 'button'
    okBtn.className = 'confirm-ok'
    okBtn.textContent = 'Senden'
    buttons.append(cancelBtn, okBtn)

    dialog.append(text, nameField.label, nameField.input, userField.label, userField.input, hint, error, buttons)
    overlay.appendChild(dialog)
    document.body.appendChild(overlay)

    let usernameTouched = false
    const same = (a, b) => (a || '').trim().toLowerCase() === b
    const problemOf = (name, username) => {
      if (name.length < 1) return 'Bitte gib einen Namen ein.'
      if (allUsers.some(u => same(u.display_name, name.toLowerCase()))) return 'Diesen Namen gibt es schon.'
      if (username.length < 2) return 'Der Benutzername ist zu kurz.'
      if (/\s/.test(username) || username.includes('@')) return 'Der Benutzername darf keine Leerzeichen und kein @ enthalten.'
      if (allUsers.some(u => same(u.username, username))) return 'Diesen Benutzernamen gibt es schon.'
      return ''
    }
    const current = () => ({ name: nameField.input.value.trim(), username: userField.input.value.trim().toLowerCase() })
    const refresh = () => {
      const c = current()
      const problem = problemOf(c.name, c.username)
      error.textContent = problem
      error.style.display = problem ? '' : 'none'
      okBtn.disabled = !!problem
    }
    refresh()
    nameField.input.focus()
    nameField.input.select()

    const finish = result => {
      document.removeEventListener('keydown', onKey)
      overlay.remove()
      resolve(result)
    }
    const submit = () => {
      const c = current()
      if (problemOf(c.name, c.username)) return
      finish({ displayName: c.name, username: c.username })
    }
    const onKey = e => { if (e.key === 'Escape') finish(null) }
    document.addEventListener('keydown', onKey)
    nameField.input.addEventListener('input', () => {
      if (!usernameTouched) userField.input.value = usernameFromName(nameField.input.value)
      refresh()
    })
    userField.input.addEventListener('input', () => { usernameTouched = true; refresh() })
    const onEnter = e => { if (e.key === 'Enter') { e.preventDefault(); submit() } }
    nameField.input.addEventListener('keydown', onEnter)
    userField.input.addEventListener('keydown', onEnter)
    cancelBtn.addEventListener('click', () => finish(null))
    okBtn.addEventListener('click', submit)
    overlay.addEventListener('click', e => { if (e.target === overlay) finish(null) })
  })
}

// E-Mail-Adressen werden beim Tippen sofort klein geschrieben (Groß-/Kleinschreibung spielt bei Adressen keine Rolle;
// der Cursor bleibt dabei an seiner Stelle).
function lowercaseEmailInput(input) {
  const lower = input.value.toLowerCase()
  if (lower === input.value) return
  const start = input.selectionStart
  const end = input.selectionEnd
  input.value = lower
  try { input.setSelectionRange(start, end) } catch (e) { /* E-Mail-Felder kennen das auf manchen Geräten nicht */ }
}

// Sucht unter allen Nutzern den mit dieser E-Mail-Adresse (die Adressen holt die Funktion get-user-email, jeweils nur einmal)
async function findUserByEmail(email) {
  const target = email.trim().toLowerCase()
  const users = allUsers.slice()
  for (let i = 0; i < users.length; i += 8) {
    const batch = users.slice(i, i + 8)
    const emails = await Promise.all(batch.map(async u => {
      if (profileEmailCache[u.id]) return profileEmailCache[u.id]
      const { data, error } = await supabaseClient.functions.invoke('get-user-email', { body: { userId: u.id } })
      if (error || !data || !data.email) return null
      profileEmailCache[u.id] = data.email
      return data.email
    }))
    const index = emails.findIndex(e => e && e.toLowerCase() === target)
    if (index >= 0) return batch[index]
  }
  return null
}

// Dialog mit mehreren Knöpfen untereinander: gibt den "value" des angetippten Knopfs zurück (Abbrechen, Esc oder daneben tippen = null)
function askChoice(message, choices) {
  return new Promise(resolve => {
    const overlay = document.createElement('div')
    overlay.className = 'confirm-overlay'
    const dialog = document.createElement('div')
    dialog.className = 'confirm-dialog'
    dialog.setAttribute('role', 'alertdialog')
    dialog.setAttribute('aria-modal', 'true')

    const text = document.createElement('p')
    text.textContent = message
    const buttons = document.createElement('div')
    buttons.className = 'confirm-buttons stacked'

    const finish = value => {
      document.removeEventListener('keydown', onKey)
      overlay.remove()
      resolve(value)
    }
    const onKey = e => { if (e.key === 'Escape') finish(null) }
    let cancelBtn = null
    choices.forEach(choice => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = choice.kind === 'danger' ? 'confirm-ok danger' : choice.kind === 'cancel' ? 'confirm-cancel' : 'confirm-ok'
      btn.textContent = choice.label
      btn.addEventListener('click', () => finish(choice.value))
      if (choice.kind === 'cancel') cancelBtn = btn
      buttons.appendChild(btn)
    })

    dialog.append(text, buttons)
    overlay.appendChild(dialog)
    document.body.appendChild(overlay)
    document.addEventListener('keydown', onKey)
    overlay.addEventListener('click', e => { if (e.target === overlay) finish(null) })
    if (cancelBtn) cancelBtn.focus() // Vorauswahl ist "Abbrechen", damit man nicht aus Versehen bestätigt
  })
}

// Es gibt schon einen Nutzer mit dieser E-Mail-Adresse. Ergebnis: 'resend' (Einladung nochmal senden), 'replace'
// (bisherigen Nutzer löschen und neu einladen) oder null (abbrechen)
function askExistingUser(info) {
  const name = info.name || 'ein Nutzer'
  if (!info.accepted) {
    return askChoice(
      'Diese E-Mail-Adresse gibt es schon: ' + name + '. Die Einladung wurde noch nicht angenommen. Soll die E-Mail nochmal gesendet werden, falls sie nicht gelesen wurde?',
      [
        { value: 'resend', label: 'E-Mail nochmal senden', kind: 'primary' },
        { value: 'replace', label: 'Löschen und neu einladen', kind: 'danger' },
        { value: null, label: 'Abbrechen', kind: 'cancel' }
      ]
    )
  }
  return askChoice(
    'Diese E-Mail-Adresse gibt es schon: ' + name + '. Diese Person hat die Einladung schon angenommen. Soll ihr Konto gelöscht und neu eingeladen werden? Das Konto wird dabei endgültig gelöscht.',
    [
      { value: 'replace', label: 'Löschen und neu einladen', kind: 'danger' },
      { value: null, label: 'Abbrechen', kind: 'cancel' }
    ]
  )
}

async function deleteUserById(userId) {
  const { error } = await supabaseClient.functions.invoke('delete-user', { body: { userId } })
  if (error) {
    showToast('Löschen fehlgeschlagen: ' + await readFunctionError(error))
    return false
  }
  allUsers = allUsers.filter(u => u.id !== userId)
  return true
}

async function inviteUser() {
  if (!isAdmin()) return
  const input = document.getElementById('new-user-email')
  const btn = document.getElementById('invite-user-btn')
  const email = input.value.trim().toLowerCase()

  if (!email || !email.includes('@')) {
    showToast('Bitte eine gültige E-Mail-Adresse eingeben.')
    return
  }

  const activeGenderBtn = document.querySelector('#new-user-gender .gender-btn.active')
  const gender = activeGenderBtn ? activeGenderBtn.dataset.value : null
  if (!gender) {
    showToast('Bitte Junge oder Mädchen auswählen.')
    return
  }

  // Besondere Rechte werden beim Einladen nicht mehr gefragt: Neue starten ohne, der Admin kann sie jederzeit unter
  // Einstellungen > Nutzer verwalten > (Person) > Rechte geben.
  const makeVip = false
  const makeGuest = !!document.getElementById('new-user-guest')?.classList.contains('on')

  // Frage: wirklich senden? Dabei gleich den Benutzernamen prüfen/ändern lassen (er wird mitgeschickt und im Profil gespeichert)
  const details = await askInviteDetails(email)
  if (!details) return
  const { username, displayName } = details

  inviteSending = true
  btn.disabled = true
  btn.textContent = 'Wird gesendet …'
  const finishSending = () => {
    inviteSending = false
    btn.textContent = 'Einladung senden'
    updateInviteButton()
  }

  // Aktuelle Sitzung holen (erneuert den Token bei Bedarf) und das Admin-JWT ausdrücklich mitschicken
  const { data: { session } } = await supabaseClient.auth.getSession()
  if (!session) {
    finishSending()
    showToast('Deine Sitzung ist abgelaufen. Bitte melde dich neu an.')
    return
  }

  const sendInvite = () => invokeWithRetry('invite-user', async () => {
    const { data: { session: fresh } } = await supabaseClient.auth.getSession()
    return {
      body: { email, gender, vip: makeVip, username, display_name: displayName },
      headers: { Authorization: 'Bearer ' + (fresh || session).access_token }
    }
  })
  const errorTextOf = async (res) => res.error ? await readFunctionError(res.error) : (res.data && res.data.error ? res.data.error : '')

  let { data, error } = await sendInvite()
  let errorText = await errorTextOf({ data, error })

  // Gibt es diese E-Mail-Adresse schon als Nutzer? Die (neue) Funktion meldet das als { exists: true, ... }, die alte Fassung
  // antwortet mit der Fehlermeldung von Supabase ("already been registered").
  let existing = null
  if (data && data.exists === true) {
    existing = { id: data.userId, name: data.displayName, accepted: data.accepted === true }
  } else if (errorText && /already (been )?registered|already exists|email.?exists|bereits registriert|schon registriert/i.test(errorText)) {
    const found = await findUserByEmail(email)
    if (found) existing = { id: found.id, name: found.display_name, accepted: found.active !== false }
  }
  if (existing) {
    const choice = await askExistingUser(existing)

    if (choice === 'resend') {
      // Die Einladungs-E-Mail geht nochmal an dieselbe Person (nur möglich, solange sie nicht angenommen wurde)
      const res = await invokeWithRetry('invite-user', async () => {
        const { data: { session: fresh } } = await supabaseClient.auth.getSession()
        return { body: { email, resend: true }, headers: { Authorization: 'Bearer ' + (fresh || session).access_token } }
      })
      const resendError = await errorTextOf(res)
      finishSending()
      if (resendError) {
        showToast(resendError)
        return
      }
      input.value = ''
      document.querySelectorAll('#new-user-gender .gender-btn').forEach(b => b.classList.remove('active'))
      await showInfoDialog('Die Einladung wurde nochmal an ' + email + ' gesendet.')
      loadUsers()
      return
    }

    if (choice === 'replace') {
      // Zweite Sicherheitsfrage: das Konto ist danach endgültig weg
      const sure = await askConfirm(
        'Wirklich? ' + (existing.name || 'Der bisherige Nutzer') + ' wird endgültig gelöscht und die Einladung geht danach an ' + email + '. Das lässt sich nicht rückgängig machen.',
        { okText: 'Ja, löschen und einladen', cancelText: 'Abbrechen', danger: true }
      )
      if (!sure) {
        finishSending()
        return
      }
    }

    if (choice !== 'replace' || !(await deleteUserById(existing.id))) {
      finishSending()
      return
    }
    ;({ data, error } = await sendInvite())
    errorText = await errorTextOf({ data, error })
    if (!errorText && data && data.exists === true) errorText = 'Die E-Mail-Adresse gibt es immer noch als Nutzer.'
  }
  finishSending()

  if (errorText) {
    showToast('Einladung konnte nicht gesendet werden: ' + errorText)
    return
  }

  input.value = ''
  document.querySelectorAll('#new-user-gender .gender-btn').forEach(b => b.classList.remove('active'))
  setNewUserGuest(false)

  // Die (neue) Funktion speichert Geschlecht und Rechte selbst und meldet das zurück. Bei der alten Fassung
  // der Funktion wird das Geschlecht hier nachgetragen (mehrere Versuche, falls das Profil noch angelegt wird).
  const userId = (data && (data.userId || data.user_id || data.id || (data.user && data.user.id))) || null
  let genderSaved = !!(data && data.genderSaved === true)
  let genderProblem = ''

  if (!genderSaved) {
    if (!userId) {
      genderProblem = 'Die Funktion hat keine Nutzer-ID zurückgegeben.'
    } else {
      for (let attempt = 0; attempt < 6 && !genderSaved; attempt++) {
        if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 700))
        const { data: updated, error: genderError } = await supabaseClient
          .from('profiles')
          .update({ gender })
          .eq('id', userId)
          .select('id')
        if (genderError) genderProblem = genderError.message
        else if (!updated || updated.length === 0) genderProblem = 'Das Profil wurde nicht gefunden oder darf nicht geändert werden.'
        else genderSaved = true
      }
    }
  }

  if (makeVip && userId && !(data && data.vipSaved === true)) {
    const { error: vipError } = await supabaseClient.from('vip_users').insert({ user_id: userId })
    if (vipError && vipError.code !== '23505') showToast('Besondere Rechte konnten nicht gespeichert werden: ' + vipError.message)
  }

  // Benutzername: Die neue Fassung der Funktion meldet usernameSaved, sonst tragen wir ihn hier im Profil nach
  let usernameSaved = !!(data && data.usernameSaved === true)
  let usernameProblem = ''
  if (!usernameSaved) {
    if (!userId) {
      usernameProblem = 'Die Funktion hat keine Nutzer-ID zurückgegeben.'
    } else {
      for (let attempt = 0; attempt < 6 && !usernameSaved; attempt++) {
        if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 700))
        const { data: updated, error: usernameError } = await supabaseClient
          .from('profiles')
          .update({ username, display_name: displayName })
          .eq('id', userId)
          .select('id')
        if (usernameError) usernameProblem = usernameError.code === '23505' ? 'Diesen Benutzernamen gibt es schon.' : usernameError.message
        else if (!updated || updated.length === 0) usernameProblem = 'Das Profil wurde nicht gefunden oder darf nicht geändert werden.'
        else usernameSaved = true
      }
    }
  }

  // Gast-Konto: erst jetzt, wenn das Profil sicher da ist
  let guestProblem = ''
  if (makeGuest) {
    if (!userId) {
      guestProblem = 'Die Funktion hat keine Nutzer-ID zurückgegeben.'
    } else {
      let ok = false
      for (let attempt = 0; attempt < 6 && !ok; attempt++) {
        if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 700))
        const { error: guestError } = await supabaseClient.rpc('admin_set_guest', { p_user_id: userId, p_guest: true })
        if (guestError) guestProblem = guestError.message
        else ok = true
      }
      if (ok) guestProblem = ''
    }
  }

  const unsaved = []
  if (guestProblem) unsaved.push('das Gast-Konto (' + guestProblem + ')')
  if (!genderSaved) unsaved.push('das Geschlecht (' + genderProblem + ')')
  if (!usernameSaved) unsaved.push('Name und Benutzername (' + usernameProblem + ')')
  if (unsaved.length > 0) {
    await showInfoDialog('Die E-Mail an ' + email + ' wurde gesendet, aber ' + unsaved.join(' und ') + ' konnte NICHT gespeichert werden. Bitte sofort unter „Nutzer verwalten“ nachtragen.')
  } else {
    await showInfoDialog('Die E-Mail an ' + email + ' wurde erfolgreich gesendet!\n\nName: ' + displayName + '\nBenutzername: ' + username + (makeGuest ? '\nGast-Konto: ja. Gib ihm jetzt unter „Nutzer verwalten“ die Kontakte frei.' : ''))
  }
  loadUsers()
}

// 11. Ausloggen
async function logout() {
  const confirmed = await askConfirm(
    'Möchtest du dich wirklich abmelden? Du erhältst auf diesem Gerät erst wieder Benachrichtigungen, wenn du dich erneut anmeldest.',
    { okText: 'Abmelden', cancelText: 'Abbrechen', danger: true }
  )
  if (!confirmed) return

  // Jeder Schritt einzeln abgesichert: klappt einer nicht (z. B. Push im iPad-Browser), wird trotzdem abgemeldet
  try { await teardownPushSubscription() } catch (e) { console.error('Push beim Abmelden:', e) } // vor dem Abmelden, solange die Berechtigung zum Löschen noch da ist
  try { await clearPhotoCache() } catch (e) { console.error('Foto-Zwischenspeicher beim Abmelden:', e) }
  // scope 'local': nur dieses Gerät melden wir ab, Anmeldungen auf anderen Geräten (z. B. Handy) bleiben unberührt
  try { await supabaseClient.auth.signOut({ scope: 'local' }) } catch (e) { console.error('Abmelden:', e) }
  showLogin()
}

// ===== Angemeldete Geräte =====
// Die Liste kommt aus der Datenbank (Funktion list_my_sessions). Ein Gerät abmelden heißt: seine Anmeldung
// löschen. Es bleibt noch bis zu etwa einer Stunde drin (so lange gilt sein letzter Zugangsschlüssel),
// kann sich danach aber nicht mehr erneuern und landet im Login.
async function getCurrentSessionId() {
  try {
    const { data: { session } } = await supabaseClient.auth.getSession()
    if (!session) return null
    const part = session.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(atob(part)).session_id || null
  } catch (e) {
    return null
  }
}

// Aus dem technischen Browser-Text einen lesbaren Gerätenamen machen ("Chrome auf Windows")
function describeDevice(ua) {
  ua = ua || ''
  if (!ua) return 'Unbekanntes Gerät'
  let browser = 'Browser'
  if (/edg\//i.test(ua)) browser = 'Edge'
  else if (/opr\/|opera/i.test(ua)) browser = 'Opera'
  else if (/samsungbrowser/i.test(ua)) browser = 'Samsung Internet'
  else if (/firefox|fxios/i.test(ua)) browser = 'Firefox'
  else if (/chrome|crios/i.test(ua)) browser = 'Chrome'
  else if (/safari/i.test(ua)) browser = 'Safari'

  let os = ''
  if (/windows/i.test(ua)) os = 'Windows'
  else if (/iphone/i.test(ua)) os = 'iPhone'
  else if (/ipad/i.test(ua)) os = 'iPad'
  else if (/android/i.test(ua)) os = 'Android'
  else if (/cros/i.test(ua)) os = 'Chromebook'
  else if (/mac os x|macintosh/i.test(ua)) os = 'Mac'
  else if (/linux/i.test(ua)) os = 'Linux'

  return os ? browser + ' auf ' + os : browser
}

function formatLastActive(value) {
  const date = new Date(value)
  if (isNaN(date.getTime())) return ''
  const minutes = Math.round((Date.now() - date.getTime()) / 60000)
  if (minutes < 2) return 'gerade eben aktiv'
  if (minutes < 60) return 'zuletzt aktiv vor ' + minutes + ' Min.'
  const hours = Math.round(minutes / 60)
  if (hours < 24) return 'zuletzt aktiv vor ' + hours + ' Std.'
  return 'zuletzt aktiv am ' + date.toLocaleString('de-DE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

function openDevices() {
  showScreen('devices-bereich')
  loadDevices()
}

async function loadDevices() {
  const list = document.getElementById('device-list')
  list.innerHTML = ''
  const loading = document.createElement('li')
  loading.className = 'device-empty'
  loading.textContent = 'Lade ...'
  list.appendChild(loading)

  const [{ data, error }, currentId] = await Promise.all([
    supabaseClient.rpc('list_my_sessions'),
    getCurrentSessionId()
  ])

  list.innerHTML = ''
  if (error) {
    const li = document.createElement('li')
    li.className = 'device-empty'
    li.textContent = 'Geräte konnten nicht geladen werden: ' + error.message
    list.appendChild(li)
    return
  }

  // Dieses Gerät zuerst, dann nach letzter Aktivität
  const sessions = (data || []).slice().sort((a, b) => {
    if (a.id === currentId) return -1
    if (b.id === currentId) return 1
    return new Date(b.last_active) - new Date(a.last_active)
  })

  sessions.forEach(sess => {
    const isThis = sess.id === currentId
    const li = document.createElement('li')
    li.className = 'device-item'

    const info = document.createElement('div')
    info.className = 'device-info'

    const name = document.createElement('span')
    name.className = 'device-name'
    name.textContent = describeDevice(sess.user_agent)
    info.appendChild(name)

    const meta = document.createElement('span')
    meta.className = 'device-meta'
    meta.textContent = isThis ? 'Dieses Gerät' : formatLastActive(sess.last_active)
    info.appendChild(meta)

    li.appendChild(info)

    if (!isThis) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'device-logout-btn'
      btn.textContent = 'Abmelden'
      btn.addEventListener('click', () => logoutDevice(sess))
      li.appendChild(btn)
    }
    list.appendChild(li)
  })

  if (sessions.length === 0) {
    const li = document.createElement('li')
    li.className = 'device-empty'
    li.textContent = 'Keine Geräte gefunden.'
    list.appendChild(li)
  }
}

async function logoutDevice(sess) {
  const name = describeDevice(sess.user_agent)
  if (!(await askConfirm(name + ' abmelden?', { okText: 'Abmelden', danger: true }))) return

  const { error } = await supabaseClient.rpc('revoke_my_session', { session_id: sess.id })
  if (error) {
    showToast('Abmelden fehlgeschlagen: ' + error.message)
    return
  }
  showToast(name + ' wurde abgemeldet.', 'success')
  loadDevices()
}

// Push-Abos dieser Person löschen - auf Wunsch das dieses Geräts behalten
async function dropPushSubscriptions(userId, { keepThisDevice }) {
  let query = supabaseClient.from('push_subscriptions').delete().eq('user_id', userId)
  if (keepThisDevice && 'serviceWorker' in navigator) {
    const registration = await navigator.serviceWorker.getRegistration()
    const subscription = registration && await registration.pushManager.getSubscription()
    if (subscription) query = query.neq('endpoint', subscription.endpoint)
  }
  const { error } = await query
  if (error) console.error('Push-Abos konnten nicht gelöscht werden:', error)
}

// Alle anderen Geräte abmelden (dieses bleibt drin) - samt ihrer Benachrichtigungen
async function signOutOtherDevices(userId) {
  await dropPushSubscriptions(userId, { keepThisDevice: true })
  const { error } = await supabaseClient.auth.signOut({ scope: 'others' })
  if (error) console.error('Andere Geräte konnten nicht abgemeldet werden:', error)
  return !error
}

async function logoutOtherDevices() {
  const question = 'Alle anderen Geräte abmelden? Dieses Gerät bleibt angemeldet.'
  if (!(await askConfirm(question, { okText: 'Abmelden', danger: true }))) return

  if (await signOutOtherDevices(currentUser.id)) {
    showToast('Alle anderen Geräte wurden abgemeldet.', 'success')
  } else {
    showToast('Abmelden fehlgeschlagen. Bitte versuche es nochmal.')
  }
  loadDevices()
}

async function logoutAllDevices() {
  const question = 'Auf allen Geräten abmelden, auch auf diesem? Danach musst du dich überall neu anmelden.'
  if (!(await askConfirm(question, { okText: 'Überall abmelden', danger: true }))) return

  await teardownPushSubscription() // dieses Gerät
  await dropPushSubscriptions(currentUser.id, { keepThisDevice: false }) // alle anderen Abos
  const { error } = await supabaseClient.auth.signOut({ scope: 'global' })
  if (error) console.error('Globales Abmelden fehlgeschlagen:', error)
  showLogin()
}

// ===== Eigene Pop-ups statt alert()/confirm() =====
// Meldung oben am Bildschirm: type 'error' (rot, Standard) oder 'success' (grün).
// Verschwindet nach einigen Sekunden von selbst, ein Klick schließt sie sofort.
function showToast(message, type = 'error') {
  let box = document.getElementById('toast-container')
  if (!box) {
    box = document.createElement('div')
    box.id = 'toast-container'
    box.setAttribute('aria-live', 'polite')
    document.body.appendChild(box)
  }

  // Gleiche Meldung schon sichtbar: nicht doppelt anzeigen
  const existing = Array.from(box.children).find(t => t.dataset.msg === message)
  if (existing) existing.remove()

  // Höchstens drei Meldungen gleichzeitig
  while (box.children.length >= 3) box.firstChild.remove()

  const toast = document.createElement('div')
  toast.className = 'toast ' + (type === 'success' ? 'toast-success' : 'toast-error')
  toast.dataset.msg = message
  toast.setAttribute('role', type === 'success' ? 'status' : 'alert')

  const icon = document.createElement('span')
  icon.className = 'toast-icon'
  icon.textContent = type === 'success' ? '✓' : '!'
  const text = document.createElement('span')
  text.className = 'toast-text'
  text.textContent = message
  toast.append(icon, text)

  const close = () => {
    toast.classList.add('toast-out')
    setTimeout(() => toast.remove(), 200)
  }
  toast.addEventListener('click', close)
  box.appendChild(toast)
  setTimeout(close, 3500 + message.length * 40) // längere Texte bleiben länger stehen
}

// Bestätigungsfenster in der Mitte. Gibt true (bestätigt) oder false (abgebrochen) zurück:
// if (!(await askConfirm('Wirklich löschen?', { okText: 'Löschen', danger: true }))) return
function askConfirm(message, { okText = 'OK', cancelText = 'Abbrechen', danger = false } = {}) {
  return new Promise(resolve => {
    const overlay = document.createElement('div')
    overlay.className = 'confirm-overlay'

    const dialog = document.createElement('div')
    dialog.className = 'confirm-dialog'
    dialog.setAttribute('role', 'alertdialog')
    dialog.setAttribute('aria-modal', 'true')

    const text = document.createElement('p')
    text.textContent = message

    const buttons = document.createElement('div')
    buttons.className = 'confirm-buttons'
    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'confirm-cancel'
    cancelBtn.textContent = cancelText
    const okBtn = document.createElement('button')
    okBtn.type = 'button'
    okBtn.className = danger ? 'confirm-ok danger' : 'confirm-ok'
    okBtn.textContent = okText
    buttons.append(cancelBtn, okBtn)

    dialog.append(text, buttons)
    overlay.appendChild(dialog)
    document.body.appendChild(overlay)
    cancelBtn.focus() // Vorauswahl ist "Abbrechen", damit man nicht aus Versehen bestätigt

    const finish = result => {
      document.removeEventListener('keydown', onKey)
      overlay.remove()
      resolve(result)
    }
    const onKey = e => { if (e.key === 'Escape') finish(false) }
    document.addEventListener('keydown', onKey)
    cancelBtn.addEventListener('click', () => finish(false))
    okBtn.addEventListener('click', () => finish(true))
    overlay.addEventListener('click', e => { if (e.target === overlay) finish(false) })
  })
}

// Einfaches Hinweis-Pop-up mit nur einem "OK"-Knopf
function showInfoDialog(message, okText = 'OK') {
  return new Promise(resolve => {
    const overlay = document.createElement('div')
    overlay.className = 'confirm-overlay'

    const dialog = document.createElement('div')
    dialog.className = 'confirm-dialog'
    dialog.setAttribute('role', 'alertdialog')
    dialog.setAttribute('aria-modal', 'true')

    const text = document.createElement('p')
    text.textContent = message
    if (message.includes('\n')) text.style.whiteSpace = 'pre-line' // Zeilenumbrüche (\n) im Text bleiben sichtbar

    const buttons = document.createElement('div')
    buttons.className = 'confirm-buttons'
    const okBtn = document.createElement('button')
    okBtn.type = 'button'
    okBtn.className = 'confirm-ok'
    okBtn.textContent = okText
    buttons.appendChild(okBtn)

    dialog.append(text, buttons)
    overlay.appendChild(dialog)
    document.body.appendChild(overlay)
    okBtn.focus()

    const finish = () => {
      document.removeEventListener('keydown', onKey)
      overlay.remove()
      resolve()
    }
    const onKey = e => { if (e.key === 'Escape' || e.key === 'Enter') finish() }
    document.addEventListener('keydown', onKey)
    okBtn.addEventListener('click', finish)
    overlay.addEventListener('click', e => { if (e.target === overlay) finish() })
  })
}

// Enter-Taste
function onEnter(id, fn) {
  document.getElementById(id).addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return // Bestätigen eines Vorschlags der Tastatur ist kein Senden
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      fn()
    }
  })
}

// Nachrichtenfeld: Am PC sendet Enter (Umschalt+Enter = neue Zeile). Am Handy (Touch) macht Enter eine neue Zeile,
// gesendet wird mit dem Pfeil-Knopf - dort gibt es ja keine Umschalt-Taste.
document.getElementById('message-input').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return // Bestätigen eines Vorschlags der Tastatur ist kein Senden
  if (e.key !== 'Enter') return
  e.preventDefault()
  // Umschalt+Enter (oder Alt+Enter) ist immer eine neue Zeile. Sie wird hier ausdrücklich gesetzt, statt sich auf das
  // Standardverhalten des Browsers zu verlassen.
  if (e.shiftKey || e.altKey) { insertMessageLineBreak(); return }
  if (window.matchMedia('(pointer: coarse)').matches) insertMessageLineBreak()
  else sendMessage()
})

// Setzt an der Cursorstelle einen Zeilenumbruch ins Nachrichtenfeld
function insertMessageLineBreak() {
  const el = document.getElementById('message-input')
  if (document.activeElement !== el) el.focus()
  if (document.execCommand('insertLineBreak')) return // der Browser meldet die Änderung selbst (input-Ereignis)
  // Rückfall, falls der Browser das nicht kann: von Hand einen Umbruch einsetzen
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0) return
  const range = sel.getRangeAt(0)
  range.deleteContents()
  const br = document.createElement('br')
  range.insertNode(br)
  range.setStartAfter(br)
  range.collapse(true)
  sel.removeAllRanges()
  sel.addRange(range)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

const MESSAGE_INPUT_MAX_LINES = 5 // so viele Zeilen wächst das Feld mit - danach scrollt es für sich weiter

// Platzhalter "Nachricht" zeigen, sobald im Feld nichts Sichtbares mehr steht. Das Feld selbst ist danach oft nicht
// ganz leer (übrig gebliebene Zeilenumbrüche), deshalb reicht der CSS-Test ":empty" allein nicht.
function updateMessagePlaceholder() {
  const input = document.getElementById('message-input')
  const isEmpty = input.textContent.replace(/[\u200b\s]/g, '') === '' && !input.querySelector('img')
  input.classList.toggle('is-empty', isEmpty)

  // Leer, aber mit Resten (z. B. einem Zeilenumbruch): ganz leeren, sonst blinkt der Cursor HINTER dem Platzhalter
  // statt davor. Nicht mitten in einer Tastatur-Eingabe (Handy), die würde dadurch gestört.
  if (isEmpty && input.innerHTML !== '' && !messageComposing) {
    input.innerHTML = ''
    if (document.activeElement === input) {
      const range = document.createRange()
      range.selectNodeContents(input)
      range.collapse(true)
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      savedMessageRange = range.cloneRange()
    }
  }
}

// Der Senden-Knopf ist ausgegraut, solange nichts im Feld steht (oder gerade gesendet wird)
// ===== Entwürfe =====
// Was in einem Chat angefangen, aber nicht gesendet wurde, bleibt pro Chat gespeichert (nur auf diesem Gerät, im Browser,
// getrennt je Konto). Es kommt zurück, wenn man den Chat wieder öffnet - auch nach Schließen der App oder Neuladen.
const DRAFTS_STORAGE_PREFIX = 'chatDrafts:'
let draftRoomKey = null // Chat, dessen Text gerade im Nachrichtenfeld steht (null: keiner, z. B. beim Admin)
let draftTimer = null

function readDrafts() {
  try {
    if (!currentUser) return {}
    const raw = localStorage.getItem(DRAFTS_STORAGE_PREFIX + currentUser.id)
    const obj = raw ? JSON.parse(raw) : {}
    return obj && typeof obj === 'object' ? obj : {}
  } catch (e) {
    return {}
  }
}

function writeDrafts(drafts) {
  try {
    if (!currentUser) return
    const storageKey = DRAFTS_STORAGE_PREFIX + currentUser.id
    if (Object.keys(drafts).length === 0) localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, JSON.stringify(drafts))
  } catch (e) {
    // Nicht schlimm (z. B. privater Modus): dann gibt es eben keinen Entwurf
  }
}

function removeDraft(key) {
  const drafts = readDrafts()
  if (!(key in drafts)) return
  delete drafts[key]
  writeDrafts(drafts)
  updateDraftPreview(key)
}

// Vorschau-Zeile in der Chatliste bei einem Entwurf: rotes "Entwurf:" und dahinter der Anfang des Textes
function draftPreviewHTML(text, key) {
  if (isAdmin() || typeof text !== 'string') return ''
  if (key && key === draftRoomKey && isConversationVisible()) return '' // der gerade offene Chat zeigt noch keinen Entwurf
  const flat = text.replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  return '<span class="chat-list-draft">Entwurf:</span> ' + escapeHTML(truncate(flat, 34))
}

// Die Zeile eines Chats in der (schon gezeichneten) Liste auf Entwurf oder wieder auf die letzte Nachricht stellen,
// ohne die ganze Liste neu zu laden
function updateDraftPreview(key) {
  const list = document.getElementById('chat-list')
  if (!list || !key) return
  const item = Array.from(list.querySelectorAll('li[data-chat-key]')).find(li => li.dataset.chatKey === key)
  const box = item && item.querySelector('.chat-list-preview[data-base]')
  if (!box) return
  const html = draftPreviewHTML(readDrafts()[key], key)
  if (html) box.innerHTML = html
  else box.textContent = box.dataset.base
}

// Text im Feld jetzt als Entwurf des offenen Chats speichern (leer = Entwurf löschen). Beim Bearbeiten nicht:
// dann steht im Feld die alte Nachricht, kein Entwurf.
function saveDraftNow() {
  clearTimeout(draftTimer)
  draftTimer = null
  if (!currentUser || !draftRoomKey || editingMessageId) return
  const text = getMessageText()
  if (text.trim() === '') {
    removeDraft(draftRoomKey)
    return
  }
  const drafts = readDrafts()
  if (drafts[draftRoomKey] === text) return
  drafts[draftRoomKey] = text
  writeDrafts(drafts)
  updateDraftPreview(draftRoomKey)
}

function scheduleDraftSave() {
  if (!draftRoomKey) return
  clearTimeout(draftTimer)
  draftTimer = setTimeout(saveDraftNow, 400)
}

// Gespeicherten Entwurf ins Feld setzen - ohne den Cursor hineinzusetzen, sonst springt am Handy die Tastatur auf
function restoreDraftText(key) {
  const text = readDrafts()[key]
  if (!text) return
  const el = messageInputEl()
  el.textContent = ''
  el.appendChild(textToNodes(clipToLength(String(text), MESSAGE_MAX_LENGTH)))
  autoResizeMessageInput()
}

// App schließen, in den Hintergrund wechseln oder Seite verlassen: sofort sichern
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveDraftNow() })
window.addEventListener('pagehide', saveDraftNow)

function updateSendButton() {
  const btn = document.getElementById('send-btn')
  if (!btn) return
  btn.disabled = !!btn.dataset.busy || getMessageText().trim() === ''
}

function autoResizeMessageInput() {
  scheduleDraftSave()
  updateSendButton()
  const input = document.getElementById('message-input')
  updateMessagePlaceholder()
  input.style.height = 'auto'

  // Das Feld rechnet mit Rahmen (border-box): scrollHeight enthält den Rahmen nicht. Ohne diese 2px blieb das Feld
  // immer ein kleines Stück zu niedrig und war dadurch schon bei einer Zeile "scrollbar".
  const style = getComputedStyle(input)
  const paddingY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0)
  const borderY = input.offsetHeight - input.clientHeight
  let lineHeight = parseFloat(style.lineHeight)
  if (isNaN(lineHeight)) lineHeight = (parseFloat(style.fontSize) || 16) * 1.35

  const maxHeight = Math.ceil(lineHeight * MESSAGE_INPUT_MAX_LINES + paddingY + borderY) // genau 5 Zeilen
  const wanted = input.scrollHeight + borderY
  input.style.height = Math.min(wanted, maxHeight) + 'px'
  input.style.overflowY = wanted > maxHeight + 1 ? 'auto' : 'hidden'

  document.getElementById('attach-btn').classList.toggle('hidden-btn', getMessageText().trim() !== '')
  updateMessageScrollbar()
}

// Eigener Scroll-Balken im Nachrichtenfeld: erscheint erst, wenn der Text nicht mehr komplett ins Feld passt
// (ab der sechsten Zeile) und zeigt dann, wo man im Text ist. Seine Länge bleibt immer gleich.
function updateMessageScrollbar() {
  const input = document.getElementById('message-input')
  const bar = document.getElementById('message-scrollbar')
  if (!input || !bar) return
  const thumb = bar.firstElementChild

  const style = getComputedStyle(input)
  const paddingY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0)
  let lineHeight = parseFloat(style.lineHeight)
  if (isNaN(lineHeight)) lineHeight = (parseFloat(style.fontSize) || 16) * 1.35
  const overflow = input.scrollHeight - input.clientHeight

  // Alles Geschriebene ist im Feld sichtbar (bis zur fünften Zeile): Balken komplett aus dem Layout nehmen
  if (overflow <= 2) {
    bar.classList.remove('visible')
    thumb.style.transform = ''
    return
  }
  bar.classList.add('visible') // erst jetzt hat der Balken eine Höhe zum Messen

  const SCROLLBAR_INSET = 24 // 12px oben + 12px unten (siehe .field-scrollbar im CSS)
  const trackHeight = bar.clientHeight
  const twoLineLength = Math.round(lineHeight * 2 + paddingY - SCROLLBAR_INSET) // feste Länge des Balkens
  const thumbHeight = Math.max(14, Math.min(twoLineLength, trackHeight))

  // Ganz unten, solange man am Textende schreibt; wandert nach oben, wenn man im Text hochscrollt
  const top = (trackHeight - thumbHeight) * (input.scrollTop / overflow)
  thumb.style.height = thumbHeight + 'px'
  thumb.style.transform = 'translateY(' + Math.round(top) + 'px)'
}

// ===== Nachrichtenfeld: ein beschreibbares Feld, das Emojis als schöne Bilder zeigt =====
// Ein normales Textfeld kann keine Bilder zeigen, deshalb ist das Feld ein <div contenteditable>.
// Die Funktionen unten ersetzen das frühere ".value": Text lesen, setzen, leeren, an der Cursor-Stelle einfügen.
const MESSAGE_MAX_LENGTH = 3000
let savedMessageRange = null // zuletzt bekannte Cursor-Stelle, falls der Klick auf einen Knopf sie kurz wegnimmt
let messageComposing = false // true, solange die Handy-Tastatur gerade einen Vorschlag bildet

function messageInputEl() {
  return document.getElementById('message-input')
}

// Inhalt als reiner Text: Emoji-Bilder werden wieder zu Emoji-Zeichen, Zeilenumbrüche zu \n
function serializeMessageNode(node) {
  let out = ''
  node.childNodes.forEach(child => {
    if (child.nodeType === Node.TEXT_NODE) {
      out += child.nodeValue
    } else if (child.nodeName === 'BR') {
      out += '\n'
    } else if (child.nodeName === 'IMG') {
      out += child.getAttribute('alt') || ''
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      if ((child.nodeName === 'DIV' || child.nodeName === 'P') && out && !out.endsWith('\n')) out += '\n'
      out += serializeMessageNode(child)
    }
  })
  return out
}

function getMessageText() {
  return serializeMessageNode(messageInputEl()).replace(/\u00a0/g, ' ')
}

// Text kürzen, ohne ein Emoji (zwei Zeichen) in der Mitte zu zerschneiden
function clipToLength(text, max) {
  let out = ''
  for (const ch of Array.from(text)) {
    if (out.length + ch.length > max) break
    out += ch
  }
  return out
}

function textToNodes(text) {
  const holder = document.createElement('span')
  String(text).split('\n').forEach((line, i) => {
    if (i > 0) holder.appendChild(document.createElement('br'))
    if (line) holder.appendChild(document.createTextNode(line))
  })
  applyEmojiImages(holder) // Emoji im Text -> Bilder
  const frag = document.createDocumentFragment()
  while (holder.firstChild) frag.appendChild(holder.firstChild)
  return frag
}

function placeCaretAtEnd(el) {
  el.focus()
  const range = document.createRange()
  range.selectNodeContents(el)
  range.collapse(false)
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(range)
}

function setMessageText(text) {
  const el = messageInputEl()
  el.textContent = ''
  el.appendChild(textToNodes(text))
  placeCaretAtEnd(el)
  autoResizeMessageInput()
}

function clearMessageInput() {
  messageInputEl().textContent = ''
  savedMessageRange = null
  autoResizeMessageInput()
}

// Text oder Emoji an der Cursor-Stelle einfügen (ersetzt eine markierte Stelle)
function insertIntoMessageInput(text) {
  const el = messageInputEl()
  if (!el || !text) return

  // Die Einfüge-Stelle muss VOR dem focus() bestimmt werden: focus() setzt den Cursor sonst oft an den
  // Textanfang, und das Emoji landete dort (zum Beispiel nach dem Suchen im Emoji-Fenster).
  const sel = window.getSelection()
  let range = null
  if (sel.rangeCount && el.contains(sel.anchorNode)) range = sel.getRangeAt(0).cloneRange()
  else if (savedMessageRange && el.contains(savedMessageRange.startContainer)) range = savedMessageRange.cloneRange()
  if (!range) {
    range = document.createRange()
    range.selectNodeContents(el)
    range.collapse(false)
  }

  el.focus()
  sel.removeAllRanges()
  sel.addRange(range)

  range.deleteContents()
  const room = MESSAGE_MAX_LENGTH - getMessageText().length
  if (room <= 0) return
  const frag = textToNodes(clipToLength(text, room))
  const last = frag.lastChild
  if (!last) return
  range.insertNode(frag)

  range.setStartAfter(last)
  range.collapse(true)
  sel.removeAllRanges()
  sel.addRange(range)
  savedMessageRange = range.cloneRange()
  autoResizeMessageInput()
}

// Cursor-Stelle als Zeichenzahl vom Textanfang (Emoji-Bilder zählen mit der Länge ihres Zeichens)
function caretOffsetIn(el) {
  const sel = window.getSelection()
  if (!sel.rangeCount || !el.contains(sel.anchorNode)) return null
  const range = sel.getRangeAt(0)
  const pre = document.createRange()
  pre.selectNodeContents(el)
  pre.setEnd(range.endContainer, range.endOffset)
  const holder = document.createElement('div')
  holder.appendChild(pre.cloneContents())
  return serializeMessageNode(holder).length
}

function setCaretOffsetIn(el, offset) {
  let remaining = offset
  let target = null
  const walk = (node) => {
    for (let i = 0; i < node.childNodes.length && !target; i++) {
      const child = node.childNodes[i]
      if (child.nodeType === Node.TEXT_NODE) {
        const len = child.nodeValue.length
        if (remaining <= len) target = [child, remaining]
        else remaining -= len
      } else if (child.nodeName === 'BR') {
        if (remaining === 0) target = [node, i]
        else remaining -= 1
      } else if (child.nodeName === 'IMG') {
        const len = (child.getAttribute('alt') || '').length
        if (remaining === 0) target = [node, i]
        else if (remaining <= len) target = [node, i + 1]
        else remaining -= len
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        walk(child)
      }
    }
  }
  walk(el)
  if (!target) target = [el, el.childNodes.length]

  const range = document.createRange()
  range.setStart(target[0], target[1])
  range.collapse(true)
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(range)
}

// Emoji, die mit der Tastatur getippt wurden (zum Beispiel über Win+.), werden gleich zu schönen Bildern
function convertTypedEmoji() {
  const el = messageInputEl()
  if (!window.twemoji) return
  let hasEmojiText = false
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    if (window.twemoji.test(walker.currentNode.nodeValue)) { hasEmojiText = true; break }
  }
  if (!hasEmojiText) return

  const offset = caretOffsetIn(el)
  applyEmojiImages(el)
  if (offset !== null) setCaretOffsetIn(el, offset)
}

function onMessageInput() {
  const el = messageInputEl()
  if (!messageComposing) {
    try { convertTypedEmoji() } catch (e) { console.error('Emoji-Umwandlung:', e) }
    const text = getMessageText()
    if (text.length > MESSAGE_MAX_LENGTH) setMessageText(clipToLength(text, MESSAGE_MAX_LENGTH))
    else if (text === '') el.innerHTML = '' // übrig gebliebene Umbrüche entfernen, damit der Platzhalter wieder erscheint
  }
  autoResizeMessageInput()
  notifyTyping()
}

;(function setupMessageInput() {
  const el = messageInputEl()

  el.addEventListener('input', onMessageInput)
  el.addEventListener('scroll', updateMessageScrollbar)
  el.addEventListener('compositionstart', () => { messageComposing = true })
  el.addEventListener('compositionend', () => { messageComposing = false; onMessageInput() })

  // Enter an der Handy-Tastatur sendet (Umschalt+Enter macht eine neue Zeile); Längenbegrenzung
  el.addEventListener('beforeinput', (e) => {
    if (e.inputType === 'insertParagraph') {
      e.preventDefault()
      sendMessage()
      return
    }
    if (e.inputType.startsWith('insert') && !e.isComposing) {
      const selected = window.getSelection().toString().length
      if (getMessageText().length - selected >= MESSAGE_MAX_LENGTH) e.preventDefault()
    }
  })

  // Einfügen und Ziehen: immer nur reiner Text, nie fremde Formatierung
  el.addEventListener('paste', (e) => {
    e.preventDefault()
    const text = (e.clipboardData || window.clipboardData).getData('text/plain')
    insertIntoMessageInput(String(text).replace(/\r\n?/g, '\n'))
  })
  el.addEventListener('drop', (e) => {
    e.preventDefault()
    const text = e.dataTransfer && e.dataTransfer.getData('text/plain')
    if (text) insertIntoMessageInput(String(text).replace(/\r\n?/g, '\n'))
  })

  // Cursor-Stelle merken, falls ein Klick auf den Emoji-Knopf sie kurz wegnimmt
  document.addEventListener('selectionchange', () => {
    const sel = window.getSelection()
    if (sel.rangeCount && el.contains(sel.anchorNode)) savedMessageRange = sel.getRangeAt(0).cloneRange()
  })
})()
window.addEventListener('resize', updateMessageScrollbar)
autoResizeMessageInput()

// ===== Meldung bei fehlender Internetverbindung =====
function updateOfflineBanner() {
  document.getElementById('offline-banner').style.display = navigator.onLine ? 'none' : 'block'
}
window.addEventListener('online', updateOfflineBanner)
window.addEventListener('offline', updateOfflineBanner)
updateOfflineBanner()
onEnter('username', login)
onEnter('password', login)
onEnter('forgot-username', sendPasswordReset)
onEnter('invite-request-email', sendInviteRequest)
onEnter('new-user-email', inviteUser)

// ===== Push-Benachrichtigungen (kommen auch an, wenn die Seite gar nicht offen ist) =====
// Öffentlicher VAPID-Schlüssel - passend zum privaten Gegenstück, das als Supabase-Secret hinterlegt ist
const VAPID_PUBLIC_KEY = 'BIWDoDgxglJlPAOdWtaY5e3kjw-Q2Fg0DXnM4RsPqiwbxjhhOHIjB2_vHSE_TeYw2tN1JinxIhFCIg4eY27l66Q'

// Geräte-Einstellung (nicht Konto-Einstellung!): merkt sich pro Browser/Gerät, ob hier schon einmal
// über Push entschieden wurde - '1' aktiviert, '0' bewusst deaktiviert, nichts = noch nie gefragt.
// Bleibt beim Abmelden bestehen, damit sich das Gerät beim nächsten Login selbst wieder anmeldet,
// ohne erneut nachzufragen. Mehrere Geräte gleichzeitig sind kein Problem, jedes hat sein eigenes Abo.
const PUSH_DEVICE_FLAG = 'pushDeviceEnabled'
const ADMIN_PUSH_FLAG = 'adminPushEnabled' // Admin: nur dort an, wo er es selbst eingeschaltet hat (nie still auf einem fremden Gerät)

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)))
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return null
  try {
    return await navigator.serviceWorker.register('sw.js')
  } catch (err) {
    console.error('Service Worker konnte nicht registriert werden:', err)
    return null
  }
}

function pushSupported() {
  return 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window
}

// Läuft nach jedem Login. Entscheidet anhand der Geräte-Einstellung, ob still weitergemacht,
// gefragt, oder gar nichts getan wird - und fragt dabei NIE erneut, wenn für dieses Gerät schon
// einmal eine Entscheidung getroffen wurde.
async function initPushForDevice() {
  if (!pushSupported()) return
  if (isAdmin()) {
    // Der Admin bekommt Benachrichtigungen (Meldungen, Rückmeldungen, Anfragen) nur auf Geräten, wo er sie selbst eingeschaltet hat
    if (localStorage.getItem(ADMIN_PUSH_FLAG) === '1' && Notification.permission === 'granted') await enablePushNotifications({ silent: true })
    return
  }

  const deviceFlag = localStorage.getItem(PUSH_DEVICE_FLAG)

  if (deviceFlag === '1') {
    // War auf diesem Gerät schon aktiviert (evtl. für einen anderen Account) - beim erneuten
    // Anmelden automatisch wieder verbinden, ohne die Person nochmal zu fragen
    if (Notification.permission === 'granted') {
      await enablePushNotifications({ silent: true })
    } else {
      localStorage.removeItem(PUSH_DEVICE_FLAG) // Berechtigung wurde inzwischen extern entzogen
    }
    return
  }

  if (deviceFlag === '0') return // hier bewusst ausgeschaltet - nicht erneut fragen

  // Noch nie auf diesem Gerät entschieden
  const ok = await askConfirm(
    'Benachrichtigungen aktivieren, damit du neue Nachrichten auch mitbekommst, wenn die Seite gerade nicht offen ist?',
    { okText: 'Aktivieren', cancelText: 'Später' }
  )
  if (ok) {
    await enablePushNotifications()
  } else {
    localStorage.setItem(PUSH_DEVICE_FLAG, '0')
  }
}

async function enablePushNotifications({ silent = false } = {}) {
  try {
    const permission = await Notification.requestPermission()
    if (permission !== 'granted') {
      refreshPushToggleUI()
      if (!silent) {
        if (permission === 'denied') {
          // Wurde einmal "Blockieren" gedrückt, fragt der Browser nicht mehr nach - das geht nur noch in seinen Einstellungen
          await showInfoDialog('Benachrichtigungen sind in deinem Browser blockiert. So gibst du sie wieder frei: Tippe oben neben der Adresse auf das Schloss- bzw. Info-Symbol → Berechtigungen → Benachrichtigungen → Zulassen. Bei der installierten App: Handy-Einstellungen → Apps → JungscharChat → Benachrichtigungen → Erlauben. Danach hier den Schalter nochmal aus- und einschalten.')
        } else {
          showToast('Ohne Erlaubnis im Browser können keine Benachrichtigungen ankommen.')
        }
      }
      return false
    }

    const registration = await registerServiceWorker()
    if (!registration) return false

    let subscription = await registration.pushManager.getSubscription()
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
      })
    }

    const json = subscription.toJSON()
    const subRow = {
      user_id: currentUser.id,
      endpoint: json.endpoint,
      p256dh: json.keys.p256dh,
      auth: json.keys.auth
    }
    // session_id verknüpft das Push-Abo mit der Anmeldung: wird ein Gerät abgemeldet, verschwindet auch sein Abo.
    // Gibt es die Spalte noch nicht, wird ohne gespeichert (läuft dann wie bisher).
    let { error } = await supabaseClient.from('push_subscriptions')
      .upsert({ ...subRow, session_id: await getCurrentSessionId() }, { onConflict: 'endpoint' })
    if (error && /session_id/.test(error.message || '')) {
      ({ error } = await supabaseClient.from('push_subscriptions').upsert(subRow, { onConflict: 'endpoint' }))
    }

    if (error) {
      console.error('Push-Abo konnte nicht gespeichert werden:', error)
      if (!silent) showToast('Push-Abo konnte nicht gespeichert werden.')
      return false
    }

    localStorage.setItem(isAdmin() ? ADMIN_PUSH_FLAG : PUSH_DEVICE_FLAG, '1')
    refreshPushToggleUI()
    return true
  } catch (err) {
    console.error('Push-Benachrichtigungen konnten nicht aktiviert werden:', err)
    if (!silent) showToast('Push-Benachrichtigungen konnten nicht aktiviert werden.')
    return false
  }
}

// Meldet das aktuelle Gerät komplett ab: Browser-Abo kündigen und den Eintrag in Supabase löschen.
// Rührt die Geräte-Einstellung (PUSH_DEVICE_FLAG) NICHT an - das entscheiden logout() und der
// Einstellungen-Schalter jeweils selbst, je nachdem, ob es ein bewusstes Ausschalten war oder nicht.
async function teardownPushSubscription() {
  if (!('serviceWorker' in navigator)) return
  const registration = await navigator.serviceWorker.getRegistration()
  if (!registration || !registration.pushManager) return // iPad/iPhone im normalen Browser-Tab: es gibt dort kein Push

  const subscription = await registration.pushManager.getSubscription()
  if (!subscription) return

  const endpoint = subscription.endpoint
  try {
    await subscription.unsubscribe()
  } catch (err) {
    console.error('Push-Abo konnte nicht gekündigt werden:', err)
  }

  const { error } = await supabaseClient.from('push_subscriptions').delete().eq('endpoint', endpoint)
  if (error) console.error('Push-Eintrag konnte nicht gelöscht werden:', error)
}

// Schalter in den Einstellungen: manuelles Ein-/Ausschalten pro Gerät
async function onPushToggleChanged(el) {
  const toggle = el || document.getElementById('push-toggle')
  if (!toggle) return
  if (toggle.checked) {
    const ok = await enablePushNotifications()
    toggle.checked = ok
  } else {
    await teardownPushSubscription()
    localStorage.setItem(isAdmin() ? ADMIN_PUSH_FLAG : PUSH_DEVICE_FLAG, '0') // bewusst ausgeschaltet - hier nicht erneut fragen
  }
}

// Setzt den Schalter in den Einstellungen auf den tatsächlichen Stand dieses Geräts
async function refreshPushToggleUI() {
  const toggles = document.querySelectorAll('#push-toggle, .push-toggle-input')
  if (toggles.length === 0) return
  if (!pushSupported()) {
    toggles.forEach(toggle => { toggle.checked = false; toggle.disabled = true })
    document.querySelectorAll('#push-unsupported-hint, .push-unsupported-hint').forEach(hint => {
      hint.textContent = isIosDevice()
        ? 'Auf iPhone und iPad gehen Benachrichtigungen nur, wenn der Chat als App auf dem Home-Bildschirm liegt: Teilen-Symbol → „Zum Home-Bildschirm“, dann von dort öffnen.'
        : 'Dieser Browser unterstützt keine Benachrichtigungen.'
      hint.style.display = ''
    })
    return
  }
  // Sofort den zuletzt gemerkten Stand zeigen: die Abfrage beim Browser unten dauert einen Moment,
  // und ohne das sprang der Schalter bei jedem Öffnen sichtbar von "aus" auf "an"
  const remembered = Notification.permission === 'granted' && localStorage.getItem(isAdmin() ? ADMIN_PUSH_FLAG : PUSH_DEVICE_FLAG) === '1'
  toggles.forEach(toggle => { toggle.checked = remembered })
  const registration = await navigator.serviceWorker.getRegistration()
  const subscription = registration ? await registration.pushManager.getSubscription() : null
  const on = Notification.permission === 'granted' && !!subscription
  toggles.forEach(toggle => { toggle.checked = on })
}

// Kleiner Zahlen-Kreis auf dem App-Symbol (Homescreen/Taskleiste) - nur bei installierter App
// sichtbar und nur in Browsern, die das unterstützen (Chrome/Edge, Safari ab iOS 16.4).
function updateAppBadge(count) {
  if (!('setAppBadge' in navigator)) return
  if (isAdmin()) count = 0 // Admin: keine Zahl auf dem App-Symbol
  if (count > 0) navigator.setAppBadge(count).catch(() => {})
  else navigator.clearAppBadge?.().catch(() => {})
}

// ===== Wer ist online? =====
// Jede angemeldete Person (außer dem Admin, der nur mitliest) meldet sich in einem gemeinsamen Echtzeit-Kanal
// an, solange die App offen und sichtbar ist. Daraus entsteht "online" im Einzelchat und "2 online" in Gruppen.
let presenceChannel = null
let presenceSubscribed = false
let onlineUserIds = new Set()

function startPresence() {
  if (presenceChannel || !currentUser || isGuest()) return // Gäste sehen nicht, wer online ist

  presenceChannel = supabaseClient.channel('online-users', {
    config: { presence: { key: currentUser.id } }
  })

  presenceChannel
    .on('presence', { event: 'sync' }, () => {
      onlineUserIds = new Set(Object.keys(presenceChannel.presenceState()))
      updateOnlineIndicator()
    })
    .subscribe((status) => {
      presenceSubscribed = status === 'SUBSCRIBED'
      if (presenceSubscribed) syncPresenceTracking()
    })
}

// Online ist man, solange die App sichtbar ist (im Hintergrund oder bei gesperrtem Handy nicht)
function syncPresenceTracking() {
  if (!presenceChannel || !presenceSubscribed || isAdmin()) return
  if (document.visibilityState === 'visible') {
    presenceChannel.track({ online_at: new Date().toISOString() })
  } else {
    presenceChannel.untrack()
  }
}

document.addEventListener('visibilitychange', syncPresenceTracking)

function stopPresence() {
  if (presenceChannel) supabaseClient.removeChannel(presenceChannel)
  presenceChannel = null
  presenceSubscribed = false
  onlineUserIds = new Set()
  updateOnlineIndicator()
}

// Die anderen Personen dieses Chats, die gerade online sind (ich selbst zähle nicht mit)
function onlineMembersOfRoom() {
  return recipientIdsForRoom().filter(id => onlineUserIds.has(id))
}

function updateOnlineIndicator() {
  const el = document.getElementById('online-status')
  if (!el) return

  let text = ''
  let clickable = false

  if (currentUser && currentRoom) {
    const online = onlineMembersOfRoom()
    if (currentRoom.type === 'dm') {
      if (online.length > 0) text = 'online'
    } else if (currentRoom.type === 'group') {
      if (online.length > 0) text = online.length + ' online'
      clickable = online.length > 0
    }
  }

  // Tippt jemand gerade, steht das an derselben Stelle statt "online"
  const typing = typingText()
  if (typing) {
    text = typing
    clickable = false
  }

  el.textContent = text
  el.style.display = text ? '' : 'none'
  el.classList.toggle('clickable', clickable)
}

function openOnlineList() {
  if (!currentRoom || currentRoom.type !== 'group') return
  const names = onlineMembersOfRoom()
    .map(id => (profileCache[id] && profileCache[id].name) || 'Ohne Namen')
    .sort((a, b) => a.localeCompare(b, 'de'))
  if (names.length === 0) return

  const list = document.getElementById('online-list')
  list.innerHTML = ''
  names.forEach(name => {
    const li = document.createElement('li')
    li.textContent = name
    list.appendChild(li)
  })
  document.getElementById('online-modal').style.display = 'flex'
}

function closeOnlineList() {
  document.getElementById('online-modal').style.display = 'none'
}

// ===== "tippt …" oben im Chat =====
// Läuft über einen eigenen Broadcast-Channel pro Chat (nichts wird gespeichert). Wer tippt, sendet höchstens alle
// 2,5 Sekunden ein Zeichen; beim Empfänger verschwindet die Anzeige nach 5 Sekunden ohne neues Zeichen von selbst.
const TYPING_EXPIRE_MS = 5000
const TYPING_SEND_EVERY_MS = 2500

function typingChannelName() {
  if (!currentUser || !currentRoom) return null
  if (currentRoom.type === 'dm') return 'typing:dm:' + [currentUser.id, currentRoom.userId].sort().join(':')
  if (currentRoom.type === 'group') return 'typing:group:' + (currentRoom.groupKey || 'main')
  return null
}

function startTypingChannel() {
  stopTypingChannel()
  const name = typingChannelName()
  if (!name) return
  const channel = supabaseClient.channel(name, { config: { broadcast: { self: false } } })
  channel.on('broadcast', { event: 'typing' }, ({ payload }) => onTypingEvent(payload))
  channel.subscribe((status) => {
    if (channel === typingChannel) typingSubscribed = status === 'SUBSCRIBED'
  })
  typingChannel = channel
}

function stopTypingChannel() {
  Object.values(typingUsers).forEach(timer => clearTimeout(timer))
  typingUsers = {}
  lastTypingSent = 0
  typingSubscribed = false
  if (typingChannel) {
    supabaseClient.removeChannel(typingChannel)
    typingChannel = null
  }
  updateOnlineIndicator()
}

function onTypingEvent(payload) {
  if (!payload || !payload.userId || !currentUser || !currentRoom) return
  const id = payload.userId
  if (id === currentUser.id) return
  const info = profileCache[id]
  if (!info || info.role === 'admin') return
  if (currentRoom.type === 'dm' && id !== currentRoom.userId) return
  if (currentRoom.type === 'group' && currentRoom.groupId) {
    if (!customGroupMemberIds(currentRoom.groupId).includes(id)) return
  } else if (currentRoom.type === 'group' && currentRoom.groupKey && info.gender !== currentRoom.groupKey) return

  if (payload.typing) {
    clearTimeout(typingUsers[id])
    typingUsers[id] = setTimeout(() => clearTyping(id), TYPING_EXPIRE_MS)
    updateOnlineIndicator()
  } else {
    clearTyping(id)
  }
}

function clearTyping(id) {
  if (!(id in typingUsers)) return
  clearTimeout(typingUsers[id])
  delete typingUsers[id]
  updateOnlineIndicator()
}

function sendTyping(isTyping) {
  if (!typingChannel || !typingSubscribed || !currentUser || isAdmin()) return
  typingChannel.send({ type: 'broadcast', event: 'typing', payload: { userId: currentUser.id, typing: isTyping } })
}

// Wird bei jeder Eingabe im Nachrichtenfeld aufgerufen
function notifyTyping() {
  const hasText = !editingMessageId && getMessageText().trim() !== ''
  if (hasText) {
    const now = Date.now()
    if (now - lastTypingSent >= TYPING_SEND_EVERY_MS) {
      lastTypingSent = now
      sendTyping(true)
    }
  } else if (lastTypingSent) {
    lastTypingSent = 0
    sendTyping(false)
  }
}

// Text für den grünen Hinweis oben: "tippt …", "Anna tippt …", "Anna und Ben tippen …", "3 tippen …"
function typingText() {
  if (!currentUser || !currentRoom) return ''
  const ids = Object.keys(typingUsers)
  if (ids.length === 0) return ''
  if (currentRoom.type === 'dm') return 'tippt …'
  const first = id => (((profileCache[id] && profileCache[id].name) || 'Jemand').split(/[\s._-]+/)[0]) || 'Jemand'
  if (ids.length === 1) return first(ids[0]) + ' tippt …'
  if (ids.length === 2) return first(ids[0]) + ' und ' + first(ids[1]) + ' tippen …'
  return ids.length + ' tippen …'
}

// ===== Geburtstage =====
// Wer heute Geburtstag hat (nach dem Geburtsdatum im Profil), bekommt ein 🎂 neben dem Namen (Chatliste, Chat-Kopf,
// Gruppenchat, Mitgliederliste, Profil) und einen goldenen Ring um den Avatar. Beim ersten Öffnen am Tag gibt es
// einmal ein Pop-up mit Konfetti (pro Gerät, gemerkt im LocalStorage).
const BIRTHDAY_EMOJI = '🎂'
const BIRTHDAY_SHOWN_KEY = 'birthdayShownOn'
let birthdayDayRendered = ''

function isBirthdayToday(iso) {
  if (!iso) return false
  const [, m, d] = iso.split('-').map(Number)
  const now = new Date()
  const year = now.getFullYear()
  const leapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  // Wer am 29. Februar geboren ist, feiert in Jahren ohne Schalttag am 28. Februar
  if (m === 2 && d === 29 && !leapYear) return now.getMonth() === 1 && now.getDate() === 28
  return now.getMonth() + 1 === m && now.getDate() === d
}

function hasBirthdayToday(userId) {
  const info = profileCache[userId]
  return !!info && info.role !== 'admin' && !info.blocked && info.active !== false && isBirthdayToday(info.birthdate)
}

function birthdayMark(userId) {
  return hasBirthdayToday(userId) ? ' ' + BIRTHDAY_EMOJI : ''
}

function birthdayTurningAge(userId) {
  const info = profileCache[userId]
  if (!info || !info.birthdate) return 0
  return new Date().getFullYear() - Number(info.birthdate.slice(0, 4))
}

function birthdayPeopleToday() {
  const nameOf = id => (profileCache[id] && profileCache[id].name) || ''
  return Object.keys(profileCache).filter(hasBirthdayToday).sort((a, b) => nameOf(a).localeCompare(nameOf(b), 'de', { sensitivity: 'base' }))
}

// Konfetti kommt von beiden Seiten, solange das Geburtstags-Fenster offen ist (Ende: Knopf oder Tipp daneben).
// Jedes Stück entfernt sich nach seinem Flug selbst, es sammelt sich also nichts an.
let confettiTimer = null

function startConfetti(container) {
  stopConfetti()
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const colors = ['#ffc83d', '#ff6b6b', '#4ea3e0', '#6bd68a', '#c77dff', '#ff9f43']
  const spawn = (side) => {
    const piece = document.createElement('span')
    piece.className = 'confetti-piece confetti-side ' + side
    piece.style.background = colors[Math.floor(Math.random() * colors.length)]
    piece.style.top = (8 + Math.random() * 40) + '%'
    piece.style.setProperty('--dx', (side === 'left' ? 1 : -1) * (25 + Math.random() * 50) + 'vw')
    piece.style.setProperty('--dy', (40 + Math.random() * 60) + 'vh')
    piece.style.setProperty('--rot', (360 + Math.random() * 720) + 'deg')
    piece.style.animationDuration = (2.4 + Math.random() * 1.8) + 's'
    piece.addEventListener('animationend', () => piece.remove())
    container.appendChild(piece)
  }
  const burst = () => {
    for (let i = 0; i < 3; i++) { spawn('left'); spawn('right') }
  }
  burst()
  confettiTimer = setInterval(burst, 500)
}

function stopConfetti() {
  if (confettiTimer) clearInterval(confettiTimer)
  confettiTimer = null
  document.querySelectorAll('#birthday-modal .confetti-piece').forEach(p => p.remove())
}

function showBirthdayAnnouncement(force) {
  if (!currentUser || !currentProfile || isAdmin()) return
  if (document.getElementById('birthdate-modal').style.display === 'flex') return // erst das Pflicht-Fenster
  if (document.getElementById('birthday-modal').style.display === 'flex') return
  const today = toISODate(new Date())
  // Von selbst nur einmal am Tag; "force" (Tipp auf die Pille in der Chatliste) zeigt es immer wieder
  if (!force && localStorage.getItem(BIRTHDAY_SHOWN_KEY) === today) return
  const ids = birthdayPeopleToday()
  if (ids.length === 0) return
  if (!force) localStorage.setItem(BIRTHDAY_SHOWN_KEY, today)

  const nameOf = id => (profileCache[id] && profileCache[id].name) || 'Ohne Namen'
  const mine = ids.includes(currentUser.id)
  const others = ids.filter(id => id !== currentUser.id)

  const root = document.getElementById('birthday-body')
  root.innerHTML = ''
  const emojiSlot = document.createElement('div')
  emojiSlot.className = 'birthday-emoji'
  const emojiInner = document.createElement('span')
  emojiInner.className = 'birthday-emoji-inner'
  emojiInner.textContent = mine ? '🎉' : BIRTHDAY_EMOJI
  emojiSlot.appendChild(emojiInner)
  root.appendChild(emojiSlot)
  const body = document.createElement('div')
  body.className = 'birthday-text'
  root.appendChild(body)
  const add = (tag, className, text) => {
    const el = document.createElement(tag)
    el.className = className
    el.textContent = text
    body.appendChild(el)
    return el
  }
  // Überschrift als Satz, die Namen hervorgehoben: "Heute haben <A> und <B> Geburtstag"
  const addTitle = (before, names, after) => {
    const p = document.createElement('p')
    p.className = 'birthday-name'
    p.append(before)
    names.forEach((name, i) => {
      if (i > 0) p.append(i === names.length - 1 ? ' und ' : ', ')
      const strong = document.createElement('strong')
      strong.className = 'birthday-name-strong'
      strong.textContent = name
      p.append(strong)
    })
    p.append(after)
    body.appendChild(p)
  }
  // Zeile mit hervorgehobenem Alter: "<vorne> 12 Jahre <hinten>"; vorne darf ein Name (fett) stehen
  const addAgeLine = (before, id, after, nameInFront, shortAge) => {
    const p = document.createElement('p')
    p.className = 'birthday-sub birthday-age' + (nameInFront ? ' birthday-person' : '')
    if (nameInFront) {
      const who = document.createElement('strong')
      who.className = 'birthday-person-name'
      who.textContent = nameInFront
      p.append(who)
    }
    p.append(before)
    const strong = document.createElement('strong')
    strong.textContent = shortAge ? String(birthdayTurningAge(id)) : birthdayTurningAge(id) + ' Jahre'
    p.append(strong, after)
    body.appendChild(p)
  }
  // "Er" / "Sie" nach dem Geschlecht aus dem Profil (ohne Angabe: kurze Form ohne Fürwort)
  const pronounOf = (id) => {
    const gender = profileCache[id] && profileCache[id].gender
    return gender === 'junge' ? 'Er' : gender === 'maedchen' ? 'Sie' : ''
  }
  // Ein Knopf pro Geburtstagskind (außer einem selbst): öffnet direkt den Chat mit der Person zum Gratulieren.
  const addCongratsButtons = (ids) => {
    const wrap = document.createElement('div')
    wrap.className = 'birthday-congrats'
    ids.forEach(id => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'birthday-congrats-btn'
      btn.textContent = '🎉 ' + nameOf(id).split(/\s+/)[0] + ' gratulieren'
      btn.addEventListener('click', () => { closeBirthdayModal(); openDirectChat(id, nameOf(id)) })
      wrap.appendChild(btn)
    })
    body.appendChild(wrap)
  }

  if (mine) {
    addTitle('Alles Gute zum Geburtstag, ', [nameOf(currentUser.id).split(/\s+/)[0]], '!')
    addAgeLine('Du bist jetzt ', currentUser.id, ' alt\u00a0🎈')
    if (others.length > 0) {
      add('p', 'birthday-sub', 'Außerdem hat heute Geburtstag:')
      others.forEach(id => addAgeLine(' ist jetzt ', id, '', nameOf(id), true))
    }
  } else if (others.length === 1) {
    addTitle('Heute hat ', [nameOf(others[0])], ' Geburtstag')
    const pronoun = pronounOf(others[0])
    addAgeLine(pronoun ? pronoun + ' ist jetzt ' : 'Jetzt ', others[0], ' alt\u00a0🎈')
  } else {
    addTitle('Heute haben ', others.map(nameOf), ' Geburtstag')
    others.forEach(id => addAgeLine(' ist jetzt ', id, '', nameOf(id), true))
  }
  if (others.length > 0) addCongratsButtons(others)
  // Emoji im Text gleich jetzt durch Bilder ersetzen (nicht erst nach dem Anzeigen), damit sich danach nichts mehr verschiebt
  applyEmojiImages(root)
  const modal = document.getElementById('birthday-modal')
  modal.style.display = 'flex'
  startConfetti(modal)

  // Das Kreuz oben rechts: Beim automatischen Pop-up (erstes Öffnen am Tag) erscheint es erst nach 3 Sekunden, damit man den
  // Text und das Konfetti sieht. Öffnet man das Pop-up selbst (Tipp auf "Geburtstag"), ist es sofort da.
  const closeX = document.getElementById('birthday-x-btn')
  clearTimeout(birthdayXTimer)
  birthdayCloseLocked = !force
  closeX.classList.toggle('show', !!force)
  if (!force) {
    birthdayXTimer = setTimeout(() => {
      birthdayCloseLocked = false
      closeX.classList.add('show')
    }, 3000)
  }
}

let birthdayXTimer = null
let birthdayCloseLocked = false // solange das Kreuz noch nicht da ist, schließt auch ein Tipp daneben das Pop-up nicht

function closeBirthdayModal() {
  if (birthdayCloseLocked) return
  clearTimeout(birthdayXTimer)
  stopConfetti()
  document.getElementById('birthday-modal').style.display = 'none'
}

function openJokeModal() {
  document.getElementById('joke-modal').style.display = 'flex'
}

function closeJokeModal() {
  document.getElementById('joke-modal').style.display = 'none'
}

// Wird die App nach Mitternacht aus dem Hintergrund geholt: Markierungen neu setzen und Pop-up zeigen
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !currentUser || !currentProfile) return
  if (birthdayDayRendered && birthdayDayRendered !== toISODate(new Date())) renderChatList()
  showBirthdayAnnouncement()
})

// ===== Eigene Gruppen =====
// Jedes Mitglied darf Gruppen erstellen (der Admin kann es einzelnen Personen abschalten, siehe "Darf Gruppen erstellen").
// Eine Gruppe steht in chat_groups, ihre Mitglieder in chat_group_members. Nachrichten liegen wie bei Jungs/Mädels in
// "messages", mit group_key = "grp_<Gruppen-ID>". Erstellen, Ändern und Löschen laufen über Datenbankfunktionen
// (create_chat_group, update_chat_group, delete_chat_group, leave_chat_group), die die Rechte auf dem Server prüfen.
let chatGroups = {}              // Gruppen-ID -> { id, name, created_by, created_at, color, members: [Nutzer-IDs], admins: [Nutzer-IDs der Gruppen-Admins] }
let chatGroupsAvailable = false  // false, solange die Tabellen in der Datenbank noch fehlen
let chatGroupsDirty = true
let chatGroupsLoadedAt = 0
let groupCreateBlockedIds = new Set()
let groupChannel = null
let groupEditorId = null         // null = neue Gruppe, sonst die Gruppe, die gerade bearbeitet wird
let groupPicked = new Set()
let groupSaving = false
let groupAdminPicked = new Set() // beim Bearbeiten: wer Gruppen-Admin sein soll
let groupColorPicked = null      // gewählte Gruppenfarbe als #rrggbb (null = automatisch)
let groupOriginal = { admins: new Set(), color: null } // Stand beim Öffnen, damit nur Änderungen an den Server gehen
const GROUP_COLORS = ['#5b8def', '#4ea3e0', '#3fb98c', '#e0a93c', '#e2665f', '#e07ca8', '#b07cd8', '#7c8aa5']

function customGroupKey(id) {
  return 'grp_' + id
}

async function loadChatGroups(force) {
  if (!currentUser) return
  if (!force && !chatGroupsDirty && Date.now() - chatGroupsLoadedAt < 60000) return

  const fetchGroups = (groupColumns, memberColumns) => Promise.all([
    supabaseClient.from('chat_groups').select(groupColumns),
    supabaseClient.from('chat_group_members').select(memberColumns)
  ])
  let [groupsRes, membersRes] = await fetchGroups('id, name, created_by, created_at, color', 'group_id, user_id, is_admin')
  // Fehlen die neuen Spalten noch (SQL für Gruppen-Admins nicht ausgeführt), mit den alten Feldern nochmal fragen, damit die Gruppen nicht verschwinden
  if (groupsRes.error || membersRes.error) [groupsRes, membersRes] = await fetchGroups('id, name, created_by, created_at', 'group_id, user_id')
  if (!currentUser) return
  if (groupsRes.error || membersRes.error) {
    // Tabellen gibt es noch nicht (SQL noch nicht ausgeführt): dann einfach keine eigenen Gruppen anzeigen
    chatGroups = {}
    chatGroupsAvailable = false
    chatGroupsDirty = false // nicht bei jedem Neuzeichnen erneut fragen, sondern erst in einer Minute wieder
    chatGroupsLoadedAt = Date.now()
    return
  }

  const next = {}
  const hasAdminColumn = (membersRes.data || []).some(m => 'is_admin' in m)
  ;(groupsRes.data || []).forEach(g => { next[g.id] = { ...g, members: [], admins: [] } })
  ;(membersRes.data || []).forEach(m => {
    const group = next[m.group_id]
    if (!group) return
    group.members.push(m.user_id)
    if (m.is_admin) group.admins.push(m.user_id)
  })
  // Ohne die Spalte is_admin gilt wie früher der Ersteller als Admin
  if (!hasAdminColumn) Object.values(next).forEach(group => { group.admins = group.created_by ? [group.created_by] : [] })
  chatGroups = next
  chatGroupsAvailable = true
  chatGroupsDirty = false
  chatGroupsLoadedAt = Date.now()
  listenForGroupUpdates()

  // Die gerade offene Gruppe gibt es nicht mehr (gelöscht oder man wurde entfernt)
  if (currentRoom && currentRoom.groupId && !chatGroups[currentRoom.groupId]) {
    showToast('Diese Gruppe gibt es nicht mehr oder du bist nicht mehr dabei.')
    if (desktopQuery.matches) openGroupChat() // am PC rechts stattdessen die Hauptgruppe zeigen
    else showList()
  }
}

function listenForGroupUpdates() {
  if (groupChannel || !chatGroupsAvailable) return
  const changed = () => {
    chatGroupsDirty = true
    scheduleListRefresh()
  }
  groupChannel = supabaseClient
    .channel('group-updates')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_group_members' }, changed)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_groups' }, changed)
    .subscribe()
}

function stopGroupListening() {
  if (groupChannel) {
    supabaseClient.removeChannel(groupChannel)
    groupChannel = null
  }
}

// Beim Abmelden alles Gruppen-Zeug vergessen
function resetGroupState() {
  stopGroupListening()
  chatGroups = {}
  chatGroupsAvailable = false
  chatGroupsDirty = true
  groupCreateBlockedIds = new Set()
  mutedChatKeys = new Set()
  mutedChatsLoadedAt = 0
  closeChatMenu()
  closeGroupModal()
}

async function loadGroupBlockedIds() {
  const { data, error } = await supabaseClient.from('group_create_blocked_users').select('user_id')
  if (error) return // Tabelle fehlt noch
  groupCreateBlockedIds = new Set((data || []).map(r => r.user_id))
}

function canCreateGroups() {
  return chatGroupsAvailable && !!currentUser && !isGuest() && (isAdmin() || !groupCreateBlockedIds.has(currentUser.id))
}

// Der Eintrag "Neue Gruppe erstellen" sitzt in den Einstellungen und ist nur sichtbar, wenn man Gruppen erstellen darf
function updateNewGroupButton() {
  const section = document.getElementById('group-settings-group')
  if (section) section.style.display = canCreateGroups() ? '' : 'none'
}

// Aus den Einstellungen: erst zurück zur Chatliste, dann das gewohnte Pop-up
function openGroupCreatorFromSettings() {
  if (!canCreateGroups()) return
  openGroupCreator()
}

// Gruppen-Admin ist, wer in der Gruppe als Admin eingetragen ist (mehrere möglich), und der Admin der ganzen App
function isGroupAdmin(group) {
  return !!group && !!currentUser && (isAdmin() || (group.admins || []).includes(currentUser.id))
}

// Farbe einer eigenen Gruppe: die gewählte, sonst automatisch aus der Gruppen-ID
function groupColor(group) {
  return /^#[0-9a-f]{6}$/i.test(group.color || '') ? group.color : computedAvatarColor(group.id)
}

function customGroupMemberIds(groupId) {
  const group = chatGroups[groupId]
  if (!group) return []
  return group.members.filter(id => {
    const info = profileCache[id]
    return info && info.role !== 'admin' && !info.blocked && info.active !== false
  })
}

function openCustomGroup(groupId) {
  const group = chatGroups[groupId]
  if (!group) return
  switchRoom({ type: 'group', groupKey: customGroupKey(groupId), groupId: groupId })
  openConversation(group.name)
}

// Gruppen für die Chatliste: neueste Aktivität zuerst (die frisch erstellte steht also ganz oben, unter der Hauptgruppe)
function customGroupsForList() {
  const activity = g => {
    const preview = groupPreviews[customGroupKey(g.id)]
    return new Date(preview ? preview.created_at : g.created_at).getTime()
  }
  return Object.values(chatGroups).sort((a, b) => activity(b) - activity(a))
}

// Kürzel einer eigenen Gruppe fürs Avatar-Bild: mehrere Wörter = erster Buchstabe vom 1. und vom 2. Wort ("Kleine Helden Team" = KH),
// ein Wort = die ersten zwei Buchstaben ("Gruppe" = GR)
function groupInitials(name) {
  const parts = String(name || '?').trim().split(/[\s._-]+/).filter(Boolean)
  if (parts.length === 0) return '?'
  const letters = Array.from(parts[0])
  if (parts.length === 1) return letters.slice(0, 2).join('').toUpperCase()
  return (letters[0] + Array.from(parts[1])[0]).toUpperCase()
}

function customGroupRows() {
  return customGroupsForList().map(group => {
    const key = customGroupKey(group.id)
    const item = document.createElement('li')
    item.className = 'chat-list-item' + (isChatMuted(key) ? ' muted' : '')
    item.innerHTML = chatListItemHTML(
      `<div class="chat-list-avatar" style="background:${groupColor(group)}">${escapeHTML(groupInitials(group.name))}</div>`,
      group.name,
      groupPreviews[key],
      unreadFor(key),
      isChatMuted(key),
      false,
      key
    )
    item.dataset.chatKey = key
    item.dataset.tabs = 'alle gruppen'
    item.dataset.name = group.name
    item.addEventListener('click', () => openCustomGroup(group.id))
    const preview = groupPreviews[key]
    return { item, time: new Date(preview ? preview.created_at : group.created_at).getTime() }
  })
}

// ----- Pop-up: Gruppe erstellen / bearbeiten -----
function groupPickCandidates() {
  return Object.entries(profileCache)
    .filter(([id, info]) => id !== currentUser.id && info.role !== 'admin' && !info.guest && !info.blocked && info.active !== false)
    .sort((a, b) => (a[1].name || '').localeCompare(b[1].name || '', 'de', { sensitivity: 'base' }))
    .map(([id]) => id)
}

function openGroupCreator() {
  if (!canCreateGroups()) return
  groupEditorId = null
  groupPicked = new Set()
  groupAdminPicked = new Set()
  groupColorPicked = null
  groupOriginal = { admins: new Set(), color: null }
  showGroupModal('Neue Gruppe', '')
}

function openGroupEditor() {
  const group = currentRoom && currentRoom.groupId ? chatGroups[currentRoom.groupId] : null
  if (!group || !isGroupAdmin(group)) return
  groupEditorId = group.id
  groupPicked = new Set(group.members.filter(id => profileCache[id] && profileCache[id].role !== 'admin' && id !== currentUser.id))
  groupAdminPicked = new Set((group.admins || []).filter(id => groupPicked.has(id)))
  groupColorPicked = /^#[0-9a-f]{6}$/i.test(group.color || '') ? group.color.toLowerCase() : null
  groupOriginal = { admins: new Set(groupAdminPicked), color: groupColorPicked }
  showGroupModal('Gruppe bearbeiten', group.name)
}

function showGroupModal(title, name) {
  document.getElementById('group-modal-title').textContent = title
  document.getElementById('group-name-input').value = name
  document.getElementById('group-save-btn').textContent = groupEditorId ? 'Speichern' : 'Erstellen'
  document.getElementById('group-delete-btn').style.display = groupEditorId ? '' : 'none'
  renderGroupColors()
  renderGroupPicker()
  document.getElementById('group-modal').style.display = 'flex'
  if (desktopQuery.matches) document.getElementById('group-name-input').focus()
}

function closeGroupModal() {
  document.getElementById('group-modal').style.display = 'none'
}

// Farbauswahl für die Gruppe (nur Gruppen-Admins kommen überhaupt in dieses Pop-up)
function renderGroupColors() {
  const row = document.getElementById('group-color-row')
  if (!row) return
  row.innerHTML = ''
  const add = (color, label) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    const selected = (groupColorPicked || null) === color
    btn.className = 'group-color-swatch' + (color ? '' : ' auto') + (selected ? ' selected' : '')
    btn.setAttribute('aria-label', color ? 'Farbe ' + color : 'Farbe automatisch')
    btn.setAttribute('aria-pressed', selected ? 'true' : 'false')
    if (color) btn.style.background = color
    else btn.textContent = label
    btn.addEventListener('click', () => { groupColorPicked = color; renderGroupColors() })
    row.appendChild(btn)
  }
  add(null, 'Auto')
  GROUP_COLORS.forEach(color => add(color, ''))
}

function renderGroupPicker() {
  const list = document.getElementById('group-members-pick')
  list.innerHTML = ''
  // Aufgeteilt in Jungs und Mädchen (wer noch kein Geschlecht hat, steht unten ohne Überschrift)
  const candidates = groupPickCandidates()
  const sections = [
    ['Jungs', candidates.filter(id => profileCache[id].gender === 'junge')],
    ['Mädchen', candidates.filter(id => profileCache[id].gender === 'maedchen')],
    ['', candidates.filter(id => profileCache[id].gender !== 'junge' && profileCache[id].gender !== 'maedchen')]
  ]
  sections.forEach(([title, ids]) => {
    if (ids.length === 0) return
    if (title) {
      const head = document.createElement('li')
      head.className = 'group-pick-title'
      head.textContent = title
      list.appendChild(head)
    }
    ids.forEach(id => addGroupPickItem(list, id))
  })
  updateGroupModalButton()
}

function addGroupPickItem(list, id) {
  const info = profileCache[id]
  const li = document.createElement('li')
  li.className = 'group-pick-item' + (groupPicked.has(id) ? ' on' : '')
  li.setAttribute('role', 'checkbox')
  li.setAttribute('aria-checked', groupPicked.has(id) ? 'true' : 'false')

  const check = document.createElement('span')
  check.className = 'group-pick-check'
  check.textContent = '✓'

  const avatar = document.createElement('div')
  avatar.className = 'reaction-avatar'
  avatar.style.background = avatarColor(id); avatar.dataset.uid = id
  avatar.textContent = initialsOf(info.name || '')

  const name = document.createElement('span')
  name.className = 'reactions-item-name'
  name.textContent = info.name || 'Ohne Namen'

  li.append(check, avatar, name)

  // Beim Bearbeiten: kleiner Schalter "Admin" bei jedem ausgewählten Mitglied (es dürfen mehrere Admins sein)
  if (groupEditorId) {
    const adminBtn = document.createElement('button')
    adminBtn.type = 'button'
    adminBtn.className = 'group-pick-admin' + (groupAdminPicked.has(id) ? ' on' : '')
    adminBtn.textContent = 'Admin'
    adminBtn.setAttribute('aria-pressed', groupAdminPicked.has(id) ? 'true' : 'false')
    adminBtn.addEventListener('click', e => {
      e.stopPropagation()
      if (groupAdminPicked.has(id)) groupAdminPicked.delete(id)
      else groupAdminPicked.add(id)
      adminBtn.classList.toggle('on', groupAdminPicked.has(id))
      adminBtn.setAttribute('aria-pressed', groupAdminPicked.has(id) ? 'true' : 'false')
    })
    li.appendChild(adminBtn)
  }

  li.addEventListener('click', () => {
    if (groupPicked.has(id)) { groupPicked.delete(id); groupAdminPicked.delete(id) }
    else groupPicked.add(id)
    li.classList.toggle('on', groupPicked.has(id))
    li.setAttribute('aria-checked', groupPicked.has(id) ? 'true' : 'false')
    const adminBtn = li.querySelector('.group-pick-admin')
    if (adminBtn) { adminBtn.classList.toggle('on', groupAdminPicked.has(id)); adminBtn.setAttribute('aria-pressed', groupAdminPicked.has(id) ? 'true' : 'false') }
    updateGroupModalButton()
  })
  list.appendChild(li)
}

// "Erstellen" ist ausgegraut, bis ein Name da ist. Eine Gruppe darf auch nur aus einem selbst bestehen; nur der Admin der App
// (der in keiner Gruppe Mitglied ist) muss mindestens eine Person wählen.
function updateGroupModalButton() {
  const name = document.getElementById('group-name-input').value.trim()
  document.getElementById('group-members-count').textContent = groupPicked.size === 0 && !isAdmin() ? 'Nur du' : groupPicked.size + ' ausgewählt'
  document.getElementById('group-save-btn').disabled = groupSaving || name.length < 1 || groupPicked.size < (isAdmin() ? 1 : 0)
}

async function saveGroup() {
  if (groupSaving) return
  const name = document.getElementById('group-name-input').value.trim()
  if (!name || groupPicked.size < (isAdmin() ? 1 : 0)) return
  groupSaving = true
  updateGroupModalButton()

  const memberIds = [...groupPicked]
  const { data, error } = groupEditorId
    ? await supabaseClient.rpc('update_chat_group', { p_group_id: groupEditorId, p_name: name, p_member_ids: memberIds })
    : await supabaseClient.rpc('create_chat_group', { p_name: name, p_member_ids: memberIds })
  groupSaving = false

  if (error) {
    updateGroupModalButton()
    showToast(error.message || 'Das hat nicht geklappt.')
    return
  }

  const editedId = groupEditorId
  const groupId = editedId || (typeof data === 'string' ? data : null) // create_chat_group gibt die neue Gruppen-ID zurück

  // Admins (erst ernennen, dann entfernen, damit immer mindestens einer bleibt) und Farbe: eigene Datenbankfunktionen
  const extraErrors = []
  if (groupId && editedId) {
    const added = [...groupAdminPicked].filter(id => !groupOriginal.admins.has(id))
    const removed = [...groupOriginal.admins].filter(id => !groupAdminPicked.has(id) && groupPicked.has(id))
    for (const [id, makeAdmin] of [...added.map(id => [id, true]), ...removed.map(id => [id, false])]) {
      const res = await supabaseClient.rpc('set_chat_group_admin', { p_group_id: groupId, p_user_id: id, p_make_admin: makeAdmin })
      if (res.error) extraErrors.push(res.error.message)
    }
  }
  if (groupId && (groupColorPicked || null) !== (groupOriginal.color || null)) {
    const res = await supabaseClient.rpc('set_chat_group_color', { p_group_id: groupId, p_color: groupColorPicked })
    if (res.error) extraErrors.push(res.error.message)
  }

  closeGroupModal()
  await loadChatGroups(true)
  if (editedId && currentRoom && currentRoom.groupId === editedId && chatGroups[editedId]) {
    document.getElementById('conversation-title').textContent = chatGroups[editedId].name
    if (isMembersModalOpen()) renderMembersList()
  }
  if (!editedId && !isListVisible() && document.getElementById('settings-bereich').style.display !== 'none') showList()
  else renderChatList()
  if (extraErrors.length > 0) showToast(extraErrors[0] || 'Admins oder Farbe konnten nicht gespeichert werden.')
  else showToast(editedId ? 'Gruppe gespeichert.' : 'Gruppe erstellt.', 'success')
}

// Fragt nach und löscht die Gruppe auf dem Server (die Rechte prüft die Datenbankfunktion). true = gelöscht
async function confirmAndDeleteGroup(group) {
  const ok = await askConfirm('Die Gruppe "' + group.name + '" mit allen Nachrichten löschen? Das kann nicht rückgängig gemacht werden.', { okText: 'Gruppe löschen', danger: true })
  if (!ok) return false

  const { error } = await supabaseClient.rpc('delete_chat_group', { p_group_id: group.id })
  if (error) {
    showToast(error.message || 'Löschen hat nicht geklappt.')
    return false
  }
  return true
}

async function deleteGroup() {
  const group = chatGroups[groupEditorId]
  if (!group) return
  if (!(await confirmAndDeleteGroup(group))) return
  closeGroupModal()
  closeMembersModal()
  await loadChatGroups(true) // zeigt bei offener Gruppe den Hinweis und geht zurück zur Liste
  renderChatList()
  showToast('Gruppe gelöscht.', 'success')
}

// Aus dem Kontextmenü der Chatliste
async function deleteGroupFromList(groupId) {
  const group = chatGroups[groupId]
  if (!group) return
  if (!(await confirmAndDeleteGroup(group))) return
  await loadChatGroups(true)
  renderChatList()
  showToast('Gruppe gelöscht.', 'success')
}

// Pop-up: der letzte Gruppen-Admin muss erst bestimmen, wer ab jetzt Admin ist. Gibt die gewählte Person (ID) oder null zurück.
function askPickNewAdmin(group, candidateIds) {
  return new Promise(resolve => {
    let picked = null
    const overlay = document.createElement('div')
    overlay.className = 'confirm-overlay'
    const dialog = document.createElement('div')
    dialog.className = 'confirm-dialog'
    dialog.setAttribute('role', 'alertdialog')
    dialog.setAttribute('aria-modal', 'true')

    const text = document.createElement('p')
    text.textContent = 'Du bist der einzige Admin der Gruppe "' + group.name + '". Wähle zuerst, wer ab jetzt Admin ist, dann kannst du die Gruppe verlassen.'

    const nameOf = id => (profileCache[id] && profileCache[id].name) || 'Ohne Namen'
    const list = document.createElement('ul')
    list.className = 'group-pick-list group-handover-list'
    candidateIds.slice().sort((x, y) => nameOf(x).localeCompare(nameOf(y), 'de', { sensitivity: 'base' })).forEach(id => {
      const li = document.createElement('li')
      li.className = 'group-pick-item'
      li.setAttribute('role', 'radio')
      li.setAttribute('aria-checked', 'false')
      const check = document.createElement('span')
      check.className = 'group-pick-check'
      check.textContent = '✓'
      const avatar = document.createElement('div')
      avatar.className = 'reaction-avatar'
      avatar.style.background = avatarColor(id); avatar.dataset.uid = id
      avatar.textContent = initialsOf(nameOf(id))
      const name = document.createElement('span')
      name.className = 'reactions-item-name'
      name.textContent = nameOf(id)
      li.append(check, avatar, name)
      li.addEventListener('click', () => {
        picked = id
        list.querySelectorAll('.group-pick-item').forEach(item => {
          item.classList.toggle('on', item === li)
          item.setAttribute('aria-checked', item === li ? 'true' : 'false')
        })
        okBtn.disabled = false
      })
      list.appendChild(li)
    })

    const buttons = document.createElement('div')
    buttons.className = 'confirm-buttons'
    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'confirm-cancel'
    cancelBtn.textContent = 'Abbrechen'
    const okBtn = document.createElement('button')
    okBtn.type = 'button'
    okBtn.className = 'confirm-ok danger'
    okBtn.textContent = 'Admin ernennen und verlassen'
    okBtn.disabled = true
    buttons.append(cancelBtn, okBtn)

    dialog.append(text, list, buttons)
    overlay.appendChild(dialog)
    document.body.appendChild(overlay)

    const finish = result => {
      document.removeEventListener('keydown', onKey)
      overlay.remove()
      resolve(result)
    }
    const onKey = e => { if (e.key === 'Escape') finish(null) }
    document.addEventListener('keydown', onKey)
    cancelBtn.addEventListener('click', () => finish(null))
    okBtn.addEventListener('click', () => finish(picked))
    overlay.addEventListener('click', e => { if (e.target === overlay) finish(null) })
  })
}

// Jedes Mitglied darf gehen. Ist man der einzige Gruppen-Admin und gibt es noch andere Mitglieder, muss man vorher einen neuen
// Admin bestimmen. Geht das letzte Mitglied, wird die Gruppe gelöscht (das macht die Datenbankfunktion).
async function leaveCurrentGroup() {
  const group = currentRoom && currentRoom.groupId ? chatGroups[currentRoom.groupId] : null
  if (!group) return
  closeMembersModal()
  await leaveGroupById(group.id)
}

// Aus dem Kontextmenü der Chatliste: dieselbe Logik, aber für eine Gruppe, die gerade nicht offen sein muss.
async function leaveGroupFromList(groupId) {
  await leaveGroupById(groupId)
}

async function leaveGroupById(groupId) {
  const group = chatGroups[groupId]
  if (!group || !currentUser) return
  const me = currentUser.id
  const others = customGroupMemberIds(group.id).filter(id => id !== me)
  const iAmAdmin = (group.admins || []).includes(me)
  const otherAdmins = (group.admins || []).filter(id => id !== me && group.members.includes(id))

  if (others.length === 0) {
    const ok = await askConfirm('Du bist die letzte Person in der Gruppe "' + group.name + '". Wenn du gehst, wird sie mit allen Nachrichten gelöscht.', { okText: 'Verlassen und löschen', danger: true })
    if (!ok) return
  } else if (iAmAdmin && otherAdmins.length === 0) {
    const newAdminId = await askPickNewAdmin(group, others)
    if (!newAdminId) return
    const promote = await supabaseClient.rpc('set_chat_group_admin', { p_group_id: group.id, p_user_id: newAdminId, p_make_admin: true })
    if (promote.error) {
      showToast(promote.error.message || 'Der neue Admin konnte nicht festgelegt werden.')
      return
    }
  } else {
    const ok = await askConfirm('Die Gruppe "' + group.name + '" verlassen? Du siehst die Nachrichten dann nicht mehr.', { okText: 'Verlassen', danger: true })
    if (!ok) return
  }

  const { error } = await supabaseClient.rpc('leave_chat_group', { p_group_id: group.id })
  if (error) {
    showToast(error.message || 'Das hat nicht geklappt.')
    return
  }
  closeMembersModal()
  await loadChatGroups(true)
  renderChatList()
  showToast('Du hast die Gruppe verlassen.', 'success')
}

// Knöpfe in der Mitgliederliste: bearbeiten (Gruppen-Admins) und verlassen (alle Mitglieder; der App-Admin ist in keiner Gruppe Mitglied)
function updateMembersModalButtons() {
  const group = currentRoom && currentRoom.groupId ? chatGroups[currentRoom.groupId] : null
  document.getElementById('members-edit-btn').style.display = group && isGroupAdmin(group) ? '' : 'none'
  document.getElementById('members-leave-btn').style.display = group && !isAdmin() ? '' : 'none'
}

// ===== Weiterleiten =====
// Texte, Fotos, Dateien und Sprachnachrichten, einzeln oder mehrere zusammen (Auswählen -> Weiterleiten). Die Kopie bekommt den
// Vermerk "Weitergeleitet" (Spalte forwarded) und geht an einen Chat, in dem man selbst schreiben darf: Hauptgruppe, die eigene
// Jungs- oder Mädels-Gruppe, eigene Gruppen oder eine Person. Nach der Wahl des Chats geht dieser Chat auf, und unten steht eine
// Leiste mit "Senden" - erst dann wird wirklich gesendet. Fotos, Dateien und Sprachnachrichten werden NICHT neu hochgeladen:
// die neue Nachricht zeigt auf dieselbe Datei in Google Drive (get-photo und cleanup-photos kommen damit klar).
function forwardTargets() {
  const targets = [{ label: 'JungscharChat (Hauptgruppe)', table: 'messages', fields: { group_key: null } }]
  if (currentProfile && currentProfile.gender === 'junge') targets.push({ label: 'Jungs', table: 'messages', fields: { group_key: 'junge' } })
  if (currentProfile && currentProfile.gender === 'maedchen') targets.push({ label: 'Mädels', table: 'messages', fields: { group_key: 'maedchen' } })
  customGroupsForList().forEach(group => {
    targets.push({ label: group.name, table: 'messages', fields: { group_key: customGroupKey(group.id) }, isGroup: true })
  })
  Object.entries(profileCache)
    .filter(([id, info]) => id !== currentUser.id && info.role !== 'admin' && info.active !== false)
    .sort((a, b) => (a[1].name || '').localeCompare(b[1].name || ''))
    .forEach(([id, info]) => targets.push({ label: info.name || 'Ohne Namen', table: 'direct_messages', fields: { recipient_id: id } }))
  return targets
}

function forwardPreviewText(msgs) {
  if (msgs.length > 1) return msgs.length + ' Nachrichten'
  const m = msgs[0]
  const text = m.text ? String(m.text) : messageSnippet(m)
  return text.length > 140 ? text.slice(0, 140) + ' …' : text
}

function openForwardModal(msgs) {
  if (!Array.isArray(msgs)) msgs = [msgs]
  if (!currentUser || isAdmin() || msgs.length === 0) return
  const overlay = document.createElement('div')
  overlay.className = 'confirm-overlay'
  const dialog = document.createElement('div')
  dialog.className = 'confirm-dialog forward-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')

  const heading = document.createElement('p')
  heading.className = 'audio-name-heading'
  heading.textContent = 'Weiterleiten an …'

  const snippet = document.createElement('div')
  snippet.className = 'forward-snippet'
  snippet.textContent = forwardPreviewText(msgs)

  const search = document.createElement('input')
  search.type = 'search'
  search.placeholder = 'Chat oder Person suchen'
  search.autocomplete = 'off'
  search.setAttribute('aria-label', 'Chat oder Person suchen')

  const list = document.createElement('div')
  list.className = 'forward-list'

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'confirm-cancel'
  cancelBtn.textContent = 'Abbrechen'

  dialog.append(heading, snippet, search, list, cancelBtn)
  overlay.appendChild(dialog)
  document.body.appendChild(overlay)

  const close = () => { document.removeEventListener('keydown', onKey); overlay.remove() }
  const onKey = (e) => { if (e.key === 'Escape') close() }
  document.addEventListener('keydown', onKey)
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close() })
  cancelBtn.addEventListener('click', close)

  const targets = forwardTargets()
  const render = () => {
    const needle = normalizeSearchText(search.value).trim()
    list.innerHTML = ''
    targets.filter(t => !needle || normalizeSearchText(t.label).includes(needle)).forEach(target => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'forward-target'
      btn.textContent = target.label
      btn.addEventListener('click', () => {
        close()
        startPendingForward(msgs, target)
      })
      list.appendChild(btn)
    })
    if (!list.children.length) {
      const empty = document.createElement('p')
      empty.className = 'chat-empty'
      empty.textContent = 'Nichts gefunden.'
      list.appendChild(empty)
    }
  }
  search.addEventListener('input', render)
  render()
  search.focus()
}

// Die Nachrichten, die gerade auf "Senden" warten (nur für den einen Chat, in dem die Leiste steht)
var pendingForward = null
var forwardSending = false

// Den Ziel-Chat öffnen (wie ein Tipp auf den Eintrag in der Chatliste)
function openForwardTargetChat(target) {
  const f = target.fields
  if (target.table === 'direct_messages') openDirectChat(f.recipient_id, target.label)
  else if (!f.group_key) openGroupChat()
  else if (f.group_key === 'junge') openGenderGroup('junge', 'Jungs')
  else if (f.group_key === 'maedchen') openGenderGroup('maedchen', 'Mädels')
  else openCustomGroup(String(f.group_key).slice(4))
}

function startPendingForward(msgs, target) {
  openForwardTargetChat(target) // openConversation verwirft dabei eine ältere Weiterleitung, darum erst danach merken
  pendingForward = { msgs: msgs.slice(), target, roomKey: chatKeyForRoom(currentRoom) }
  document.getElementById('forward-bar-target').textContent = target.label
  document.getElementById('forward-bar-snippet').textContent = forwardPreviewText(pendingForward.msgs)
  document.getElementById('forward-bar-send').disabled = false
  document.getElementById('forward-bar').style.display = 'flex'
}

function cancelPendingForward() {
  pendingForward = null
  const bar = document.getElementById('forward-bar')
  if (bar) bar.style.display = 'none'
}

async function confirmPendingForward() {
  const p = pendingForward
  if (!p || forwardSending) return
  if (chatKeyForRoom(currentRoom) !== p.roomKey) { cancelPendingForward(); return }
  forwardSending = true
  const sendBtn = document.getElementById('forward-bar-send')
  sendBtn.disabled = true
  const ok = await forwardMessagesTo(p.msgs, p.target)
  forwardSending = false
  if (ok) cancelPendingForward()
  else if (pendingForward === p) {
    // Teilweise geschickt: die Leiste zeigt nur noch, was noch fehlt, damit nichts doppelt rausgeht
    document.getElementById('forward-bar-snippet').textContent = forwardPreviewText(p.msgs)
    sendBtn.disabled = false
  }
}

// Schickt nacheinander (damit die Reihenfolge stimmt). Gesendete werden aus msgs entfernt. true = alles gesendet.
const FORWARD_COPY_FIELDS = ['photo_id', 'photo_thumb_id', 'photo_w', 'photo_h', 'audio_id', 'audio_mime', 'audio_name', 'audio_size', 'audio_duration']

async function forwardMessagesTo(msgs, target) {
  let sent = 0
  while (msgs.length > 0) {
    const msg = msgs[0]
    if ((msg.photo_id || msg.audio_id) && uploadsDisabled) {
      showToast(UPLOADS_PAUSED_TEXT)
      return false
    }
    if ((msg.photo_id || msg.audio_id) && isPhotoBlockedSelf()) {
      showToast('Du darfst im Moment keine Fotos, Audios und Dateien senden.')
      return false
    }
    const row = Object.assign({ sender_id: currentUser.id, text: msg.text || '', forwarded: true }, target.fields)
    FORWARD_COPY_FIELDS.forEach(key => {
      if (msg[key] !== null && msg[key] !== undefined) row[key] = msg[key]
    })
    const { data: inserted, error } = await supabaseClient
      .from(target.table)
      .insert([row])
      .select('*, profiles!sender_id(display_name)')
      .single()

    if (error) {
      const offline = /failed to fetch|networkerror|network request|load failed/i.test(String(error.message))
      const rest = sent > 0 ? ' (' + sent + ' wurde(n) schon gesendet)' : ''
      showToast((offline ? 'Keine Verbindung. Weiterleiten hat nicht geklappt.' : 'Weiterleiten hat nicht geklappt: ' + error.message) + rest)
      return false
    }
    msgs.shift()
    sent++
    // Ist das Ziel der Chat, der gerade offen ist (das ist es normalerweise), erscheint die Nachricht sofort
    if (target.table === currentTable() && belongsToCurrentRoom(inserted)) renderMessage(inserted)
  }
  showToast(sent === 1 ? 'Weitergeleitet an ' + target.label + '.' : sent + ' Nachrichten weitergeleitet an ' + target.label + '.', 'success')
  renderChatList()
  return true
}

// ===== Einladung hat nicht geklappt: Anfrage aus dem Login-Fenster =====
// Wer die Einladungs-Mail nicht benutzen konnte, hinterlässt seine E-Mail-Adresse (ohne angemeldet zu sein).
// Der Server nimmt sie über die Funktion request_invite an (begrenzt pro Stunde), der Admin sieht sie in den Einstellungen.
const INVITE_REQUEST_NOTE = 'An welche E-Mail-Adresse soll die Einladung gehen?'
const INVITE_EXPIRED_NOTE = 'Dein Link ist abgelaufen oder schon benutzt. An welche E-Mail-Adresse soll die neue Einladung gehen?'

// ===== Form der Login-Karte: zwei gespiegelt ausgeschnittene Karten hintereinander =====
// Jede Karte zeichnet ihren Hintergrund und Rand als SVG-Pfad, der bei jeder Größenänderung neu berechnet wird.
// Die vordere Karte hat immer den Ausschnitt oben rechts, die hintere ist ein ganzes Rechteck: durch den Ausschnitt
// schaut dann ihre Ecke als Zunge heraus. Die Zunge sitzt dadurch bei Login UND Einladung rechts oben.
const NOTCH_DEPTH = 38 // so tief ist der Ausschnitt (passt zur Höhe von .card-tongue im CSS)
const NOTCH_SLANT = 26 // so breit ist die schräge Kante
const TONGUE_W = 100 // so breit ist die sichtbare Zunge (passt zur Breite von .card-tongue im CSS)
const SHAPE_RADIUS = 16

function drawLoginShape() {
  const card = document.getElementById('login-bereich')
  const loginPath = document.querySelector('#shape-login path')
  const invitePath = document.querySelector('#shape-invite path')
  const loginTitle = document.getElementById('login-title')
  const inviteTitle = document.getElementById('invite-title')
  if (!card || !loginPath || !invitePath || !loginTitle || !inviteTitle) return
  const w = card.offsetWidth
  const h = card.offsetHeight
  if (!w || !h) return // Karte gerade nicht sichtbar
  const o = 0.5 // halbe Strichbreite, damit der Rand nicht abgeschnitten wird
  const r = SHAPE_RADIUS
  const d = NOTCH_DEPTH
  const sl = NOTCH_SLANT
  const n = TONGUE_W + sl // Breite des Ausschnitts samt schräger Kante

  // Auf schmalen Handys würde eine Überschrift an die schräge Kante stoßen: dann rutschen beide unter den Ausschnitt
  const cardLeft = card.getBoundingClientRect().left
  const loginRight = loginTitle.getBoundingClientRect().right - cardLeft
  const inviteRight = inviteTitle.getBoundingClientRect().right - cardLeft
  const low = Math.max(loginRight, inviteRight) > w - n - 4
  if (card.classList.contains('title-low') !== low) {
    card.classList.toggle('title-low', low)
    return // die Höhe ändert sich, der ResizeObserver zeichnet danach neu
  }

  const svgs = [document.getElementById('shape-login'), document.getElementById('shape-invite')]
  svgs.forEach(svg => svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h))

  // Vordere Karte: oben rechts ausgeschnitten
  const notched = [
    'M ' + (o + r) + ' ' + o,
    'H ' + (w - n),
    'C ' + (w - n + sl / 2) + ' ' + o + ' ' + (w - n + sl / 2) + ' ' + d + ' ' + (w - n + sl) + ' ' + d,
    'H ' + (w - o - r),
    'A ' + r + ' ' + r + ' 0 0 1 ' + (w - o) + ' ' + (d + r),
    'V ' + (h - o - r),
    'A ' + r + ' ' + r + ' 0 0 1 ' + (w - o - r) + ' ' + (h - o),
    'H ' + (o + r),
    'A ' + r + ' ' + r + ' 0 0 1 ' + o + ' ' + (h - o - r),
    'V ' + (o + r),
    'A ' + r + ' ' + r + ' 0 0 1 ' + (o + r) + ' ' + o,
    'Z'
  ].join(' ')

  // Hintere Karte: ganzes Rechteck, ihre rechte obere Ecke ist die Zunge im Ausschnitt der vorderen
  const full = [
    'M ' + (o + r) + ' ' + o,
    'H ' + (w - o - r),
    'A ' + r + ' ' + r + ' 0 0 1 ' + (w - o) + ' ' + (o + r),
    'V ' + (h - o - r),
    'A ' + r + ' ' + r + ' 0 0 1 ' + (w - o - r) + ' ' + (h - o),
    'H ' + (o + r),
    'A ' + r + ' ' + r + ' 0 0 1 ' + o + ' ' + (h - o - r),
    'V ' + (o + r),
    'A ' + r + ' ' + r + ' 0 0 1 ' + (o + r) + ' ' + o,
    'Z'
  ].join(' ')

  const inviteFront = card.classList.contains('invite-open')
  loginPath.setAttribute('d', inviteFront ? full : notched)
  invitePath.setAttribute('d', inviteFront ? notched : full)
}

if (typeof ResizeObserver !== 'undefined') {
  const loginCardEl = document.getElementById('login-bereich')
  if (loginCardEl) new ResizeObserver(drawLoginShape).observe(loginCardEl)
}
window.addEventListener('resize', drawLoginShape)

// Holt die Login-Karte oder die Einladungs-Karte nach vorne (gleiche Größe, nur Form und Inhalt tauschen)
function setInvitePane(open, note) {
  const card = document.getElementById('login-bereich')
  card.classList.toggle('invite-open', open)
  document.getElementById('invite-pane').setAttribute('aria-hidden', String(!open))
  document.getElementById('login-pane').setAttribute('aria-hidden', String(open))
  if (open) {
    document.getElementById('invite-request-note').textContent = note || INVITE_REQUEST_NOTE
    const aboutCard = document.getElementById('about-card')
    if (aboutCard) aboutCard.classList.remove('open')
  }
  drawLoginShape()
}

function toggleInvitePane() {
  const open = !document.getElementById('login-bereich').classList.contains('invite-open')
  setInvitePane(open)
  document.getElementById(open ? 'invite-request-email' : 'username').focus()
}

// Wird auch nach einem abgelaufenen/benutzten Link aufgerufen: dann gleich die Fläche "Einladung anfragen" zeigen
function showInviteRequestScreen(linkExpired) {
  showLogin()
  setInvitePane(true, linkExpired === true ? INVITE_EXPIRED_NOTE : INVITE_REQUEST_NOTE)
  document.getElementById('invite-request-email').focus()
}

async function sendInviteRequest() {
  const input = document.getElementById('invite-request-email')
  const messageInput = document.getElementById('invite-request-message')
  const btn = document.getElementById('invite-request-btn')
  const email = input.value.trim()
  const message = messageInput.value.trim()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    showToast('Bitte eine gültige E-Mail-Adresse eingeben.')
    return
  }
  btn.disabled = true
  const { error } = await supabaseClient.rpc('request_invite', { p_email: email, p_message: message || null })
  btn.disabled = false
  if (error) {
    const tooMany = /zu viele/i.test(error.message)
    showToast(tooMany ? 'Gerade sind zu viele Anfragen eingegangen. Bitte versuche es später nochmal.' : 'Das hat nicht geklappt. Bitte versuche es später nochmal.')
    return
  }
  showLogin()
  showToast('Danke! Der Admin sieht deine Anfrage und schickt dir eine Einladung.', 'success')
}

let inviteRequests = []

// Im Admin-Bereich erscheinen Meldungen, Rückmeldungen und Anfragen rechts im Inhalt (host) statt als Pop-up
function makeAdminDialog(host) {
  if (host) {
    host.innerHTML = ''
    host.classList.add('admin-embedded')
    return { overlay: null, dialog: host }
  }
  const overlay = document.createElement('div')
  overlay.className = 'confirm-overlay'
  const dialog = document.createElement('div')
  dialog.className = 'confirm-dialog reports-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  overlay.appendChild(dialog)
  document.body.appendChild(overlay)
  return { overlay, dialog }
}

async function loadInviteRequests() {
  const { data, error } = await supabaseClient
    .from('invite_requests')
    .select('*')
    .eq('handled', false)
    .order('created_at', { ascending: false })
    .limit(100)
  if (error) {
    inviteRequests = []
    return false
  }
  // Dazu kommen die Vorschläge aus "Vermisst du jemanden?" (kommen aus den Rückmeldungen)
  await loadFeedback()
  const fromFeedback = personFeedbackItems.map(f => ({
    id: f.id,
    email: f.person_email || f.person_name || '',
    message: f.message || '',
    created_at: f.created_at,
    fromFeedback: true,
    requesterName: (f.profiles && f.profiles.display_name) || (profileCache[f.user_id] && profileCache[f.user_id].name) || ''
  }))
  inviteRequests = [...(data || []), ...fromFeedback].sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
  return true
}

async function updateInviteRequestsBadge() {
  if (!isAdmin()) return
  await loadInviteRequests()
  updateAdminStats()
}

async function openInviteRequestsModal(host) {
  if (!isAdmin()) return
  const { overlay, dialog } = makeAdminDialog(host)

  const close = () => { document.removeEventListener('keydown', onKey); if (overlay) overlay.remove(); updateInviteRequestsBadge() }
  const onKey = (e) => { if (e.key === 'Escape' && overlay) close() }
  if (overlay) {
    document.addEventListener('keydown', onKey)
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close() })
  }

  const markHandled = async (request) => {
    const table = request.fromFeedback ? 'feedback' : 'invite_requests'
    const { error } = await supabaseClient.from(table).update({ handled: true }).eq('id', request.id)
    if (error) { showToast('Speichern hat nicht geklappt: ' + error.message); return false }
    inviteRequests = inviteRequests.filter(r => !(r.id === request.id && !!r.fromFeedback === !!request.fromFeedback))
    return true
  }

  const render = () => {
    dialog.innerHTML = ''
    const heading = document.createElement('p')
    heading.className = 'audio-name-heading'
    heading.textContent = inviteRequests.length === 0 ? 'Keine offenen Anfragen' : 'Einladungs-Anfragen (' + inviteRequests.length + ')'
    dialog.appendChild(heading)

    const list = document.createElement('div')
    list.className = 'reports-list'
    inviteRequests.forEach(request => {
      const item = document.createElement('div')
      item.className = 'report-item'
      const head = document.createElement('div')
      head.className = 'report-head'
      head.textContent = request.email
      const meta = document.createElement('div')
      meta.className = 'report-meta'
      meta.textContent = request.fromFeedback
        ? 'Vorgeschlagen' + (request.requesterName ? ' von ' + request.requesterName : '') + ' · ' + formatTime(request.created_at)
        : 'Angefragt ' + formatTime(request.created_at)
      let note = null
      if (request.message) {
        note = document.createElement('div')
        note.className = 'invite-request-message'
        note.textContent = request.message
      }

      const actions = document.createElement('div')
      actions.className = 'report-actions'
      const doneBtn = document.createElement('button')
      doneBtn.type = 'button'
      doneBtn.className = 'confirm-cancel'
      doneBtn.textContent = 'Erledigt'
      doneBtn.addEventListener('click', async () => { if (await markHandled(request)) render() })
      const inviteBtn = document.createElement('button')
      inviteBtn.type = 'button'
      inviteBtn.className = 'confirm-ok'
      inviteBtn.textContent = 'Einladen'
      inviteBtn.addEventListener('click', async () => {
        // Die Einladungsseite öffnet sich mit der E-Mail-Adresse schon eingetragen; es fehlen nur Junge/Mädchen
        close()
        openNewUser()
        document.getElementById('new-user-email').value = request.email
        updateInviteButton()
        await markHandled(request)
        updateInviteRequestsBadge()
      })
      actions.append(doneBtn, inviteBtn)

      item.append(head, meta)
      if (note) item.appendChild(note)
      item.appendChild(actions)
      list.appendChild(item)
    })
    dialog.appendChild(list)

    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'confirm-cancel'
    closeBtn.textContent = 'Schließen'
    closeBtn.addEventListener('click', close)
    dialog.appendChild(closeBtn)
  }

  if (!(await loadInviteRequests())) {
    const info = document.createElement('p')
    info.textContent = 'Die Anfragen konnten nicht geladen werden (ist das SQL schon ausgeführt?).'
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'confirm-cancel'
    closeBtn.textContent = 'Schließen'
    closeBtn.addEventListener('click', close)
    dialog.append(info, closeBtn)
    return
  }
  render()
}

// ===== Rückmeldungen an den Admin =====
// Mitglieder können dem Admin sagen, wen sie vermissen (E-Mail-Adresse), ein Problem melden oder einen Verbesserungsvorschlag schicken
// (Einstellungen > Rückmeldung, drei einzelne Einträge).
// Gespeichert wird über die Datenbankfunktion send_feedback (höchstens 3 pro Tag und Person). Der Admin sieht alles unter
// Einstellungen > Verwaltung > Rückmeldungen. Braucht rueckmeldungen.sql.
const FEEDBACK_KINDS = {
  person: { tag: 'Person' },
  problem: { tag: 'Problem' },
  idee: { tag: 'Idee' }
}

// Die drei Formulare (ein Eintrag "Rückmeldung senden" in den Einstellungen, der Rest wird dort gewählt)
const FEEDBACK_FORMS = {
  person: {
    title: 'Vermisst du jemanden?',
    hint: 'Schreib die E-Mail-Adresse der Person. Alles Weitere erledigt der Admin.',
    placeholder: 'Noch etwas dazu? (muss nicht)'
  },
  problem: {
    title: 'Hast du ein Problem?',
    hint: 'Was funktioniert bei dir nicht?',
    placeholder: 'Beschreib kurz, was passiert …'
  },
  idee: {
    title: 'Verbesserungsvorschlag',
    hint: 'Was kann man hier noch ändern oder besser machen?',
    placeholder: 'Deine Idee …'
  }
}

// Ein einziger Eintrag in den Einstellungen: erst wählen, worum es geht, dann kommt das passende Formular
async function openFeedbackChooser() {
  if (!currentUser || isAdmin()) return
  const kind = await askChoice('Worum geht es?', [
    { value: 'problem', label: FEEDBACK_FORMS.problem.title, kind: 'primary' },
    { value: 'idee', label: FEEDBACK_FORMS.idee.title, kind: 'primary' },
    { value: 'person', label: FEEDBACK_FORMS.person.title, kind: 'primary' },
    { value: null, label: 'Abbrechen', kind: 'cancel' }
  ])
  if (kind) openFeedbackModal(kind)
}

function openFeedbackModal(kind = 'problem') {
  if (!currentUser || isAdmin() || !FEEDBACK_FORMS[kind]) return
  const form = FEEDBACK_FORMS[kind]
  const person = kind === 'person'

  const overlay = document.createElement('div')
  overlay.className = 'confirm-overlay'
  const dialog = document.createElement('div')
  dialog.className = 'confirm-dialog feedback-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')

  const heading = document.createElement('p')
  heading.className = 'audio-name-heading'
  heading.textContent = form.title

  const hint = document.createElement('p')
  hint.className = 'feedback-hint'
  hint.textContent = form.hint

  const emailInput = document.createElement('input')
  emailInput.type = 'email'
  emailInput.className = 'feedback-input'
  emailInput.maxLength = 120
  emailInput.placeholder = 'E-Mail-Adresse der Person'
  emailInput.autocomplete = 'off'
  emailInput.inputMode = 'email'

  const textArea = document.createElement('textarea')
  textArea.className = 'feedback-input feedback-textarea'
  textArea.maxLength = 500
  textArea.rows = person ? 3 : 5
  textArea.placeholder = form.placeholder

  const buttons = document.createElement('div')
  buttons.className = 'confirm-buttons'
  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'confirm-cancel'
  cancelBtn.textContent = 'Abbrechen'
  const sendBtn = document.createElement('button')
  sendBtn.type = 'button'
  sendBtn.className = 'confirm-ok'
  sendBtn.textContent = 'Senden'
  buttons.append(cancelBtn, sendBtn)

  dialog.append(heading, hint)
  if (person) dialog.appendChild(emailInput)
  dialog.append(textArea, buttons)
  overlay.appendChild(dialog)
  document.body.appendChild(overlay)

  const isValid = () => person
    ? /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailInput.value.trim())
    : textArea.value.trim().length >= 3
  const refresh = () => { sendBtn.disabled = !isValid() }
  refresh()
  ;[emailInput, textArea].forEach(el => el.addEventListener('input', refresh))

  const close = () => { document.removeEventListener('keydown', onKey); overlay.remove() }
  const onKey = e => { if (e.key === 'Escape') close() }
  document.addEventListener('keydown', onKey)
  cancelBtn.addEventListener('click', close)
  overlay.addEventListener('click', e => { if (e.target === overlay) close() })

  sendBtn.addEventListener('click', async () => {
    if (!isValid()) return
    sendBtn.disabled = true
    const { error } = await supabaseClient.rpc('send_feedback', {
      p_kind: kind,
      p_person_name: null,
      p_person_email: person ? emailInput.value : null,
      p_message: textArea.value
    })
    if (error) {
      sendBtn.disabled = false
      showToast(error.message || 'Das hat nicht geklappt. Bitte versuche es später nochmal.')
      return
    }
    close()
    showToast('Danke! Der Admin sieht deine Rückmeldung. Antworten findest du unter "Meine Rückmeldungen".', 'success')
    updateMyFeedbackBadge()
  })

  setTimeout(() => (person ? emailInput : textArea).focus(), 50)
}

let feedbackItems = []
let personFeedbackItems = [] // "Vermisst du jemanden?": erscheint bei den Einladungs-Anfragen, nicht bei den Rückmeldungen

async function loadFeedback() {
  // Mit dem Namen der Person; klappt das nicht (Beziehung nicht gefunden), ohne
  let res = await supabaseClient
    .from('feedback')
    .select('*, profiles!user_id(display_name)')
    .eq('handled', false)
    .order('created_at', { ascending: false })
    .limit(100)
  if (res.error) {
    res = await supabaseClient.from('feedback').select('*').eq('handled', false).order('created_at', { ascending: false }).limit(100)
  }
  if (res.error) {
    feedbackItems = []
    personFeedbackItems = []
    return false
  }
  const all = res.data || []
  feedbackItems = all.filter(f => f.kind !== 'person')
  personFeedbackItems = all.filter(f => f.kind === 'person')
  return true
}

async function updateFeedbackBadge() {
  if (!isAdmin()) return
  await loadFeedback()
  updateAdminStats()
}

async function openFeedbackListModal(host) {
  if (!isAdmin()) return
  const { overlay, dialog } = makeAdminDialog(host)

  const close = () => { document.removeEventListener('keydown', onKey); if (overlay) overlay.remove(); updateFeedbackBadge() }
  const onKey = e => { if (e.key === 'Escape' && overlay) close() }
  if (overlay) {
    document.addEventListener('keydown', onKey)
    overlay.addEventListener('click', e => { if (e.target === overlay) close() })
  }

  const markHandled = async (item) => {
    // Erledigt: die Unterhaltung dazu wird komplett gelöscht
    const info = feedbackThreadInfo[item.id]
    if (info && info.count > 0 && !(await askConfirm('Erledigt? Die Unterhaltung zu dieser Rückmeldung wird dabei gelöscht.', { okText: 'Erledigt' }))) return false
    const del = await supabaseClient.from('feedback_messages').delete().eq('feedback_id', item.id)
    if (del.error) {
      console.error('Unterhaltung konnte nicht gelöscht werden:', del.error)
      if (info && info.count > 0) { showToast('Löschen hat nicht geklappt: ' + del.error.message); return false }
    }
    const { error } = await supabaseClient.from('feedback').update({ handled: true }).eq('id', item.id)
    if (error) { showToast('Speichern hat nicht geklappt: ' + error.message); return false }
    feedbackItems = feedbackItems.filter(f => f.id !== item.id)
    return true
  }

  const addCloseButton = () => {
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'confirm-cancel'
    closeBtn.textContent = 'Schließen'
    closeBtn.addEventListener('click', close)
    dialog.appendChild(closeBtn)
  }

  const render = () => {
    dialog.innerHTML = ''
    const heading = document.createElement('p')
    heading.className = 'audio-name-heading'
    heading.textContent = feedbackItems.length === 0 ? 'Keine offenen Rückmeldungen' : 'Rückmeldungen (' + feedbackItems.length + ')'
    dialog.appendChild(heading)

    const list = document.createElement('div')
    list.className = 'reports-list'
    feedbackItems.forEach(item => {
      const kindInfo = FEEDBACK_KINDS[item.kind] || { tag: item.kind }
      const box = document.createElement('div')
      box.className = 'report-item'

      const head = document.createElement('div')
      head.className = 'report-head'
      const tag = document.createElement('span')
      tag.className = 'feedback-kind-tag feedback-kind-' + item.kind
      tag.textContent = kindInfo.tag
      head.appendChild(tag)
      if (item.kind === 'person' && (item.person_name || item.person_email)) head.appendChild(document.createTextNode(' ' + (item.person_name || item.person_email)))
      if (fbIsUnread(item)) {
        const fresh = document.createElement('span')
        fresh.className = 'feedback-new-tag'
        fresh.textContent = 'Neu'
        head.appendChild(fresh)
      }

      const sender = (item.profiles && item.profiles.display_name) || (profileCache[item.user_id] && profileCache[item.user_id].name) || 'Jemand'
      const meta = document.createElement('div')
      meta.className = 'report-meta'
      meta.textContent = 'Von ' + sender + ' · ' + formatTime(item.created_at)
      box.append(head, meta)

      if (item.person_email && item.person_name) {
        const mail = document.createElement('div')
        mail.className = 'report-meta'
        mail.textContent = 'E-Mail: ' + item.person_email
        box.appendChild(mail)
      }
      if (item.message) {
        const note = document.createElement('div')
        note.className = 'invite-request-message'
        note.textContent = item.message
        box.appendChild(note)
      }

      const actions = document.createElement('div')
      actions.className = 'report-actions'
      const doneBtn = document.createElement('button')
      doneBtn.type = 'button'
      doneBtn.className = 'confirm-cancel'
      doneBtn.textContent = 'Erledigt'
      doneBtn.addEventListener('click', async () => { if (await markHandled(item)) render() })
      actions.appendChild(doneBtn)

      const chatInfo = feedbackThreadInfo[item.id]
      const chatBtn = document.createElement('button')
      chatBtn.type = 'button'
      chatBtn.className = 'confirm-ok'
      chatBtn.textContent = chatInfo && chatInfo.count > 0 ? 'Chat (' + chatInfo.count + ')' : 'Chat'
      chatBtn.addEventListener('click', async () => {
        await openFeedbackThread(item, host)
        await loadFeedbackThreadInfo(feedbackItems.map(f => f.id))
        render()
      })
      actions.appendChild(chatBtn)

      if (item.kind === 'person') {
        const inviteBtn = document.createElement('button')
        inviteBtn.type = 'button'
        inviteBtn.className = 'confirm-ok'
        inviteBtn.textContent = 'Einladen'
        inviteBtn.addEventListener('click', async () => {
          // Die Einladungsseite öffnet sich mit der E-Mail-Adresse schon eingetragen (falls angegeben)
          close()
          openNewUser()
          if (item.person_email) {
            document.getElementById('new-user-email').value = item.person_email
            updateInviteButton()
          } else {
            showToast('Keine E-Mail-Adresse angegeben. Trag sie ein, wenn du sie hast.')
          }
          await markHandled(item)
          updateFeedbackBadge()
        })
        actions.appendChild(inviteBtn)
      }

      box.appendChild(actions)
      list.appendChild(box)
    })
    dialog.appendChild(list)
    addCloseButton()
  }

  if (!(await loadFeedback())) {
    const info = document.createElement('p')
    info.textContent = 'Die Rückmeldungen konnten nicht geladen werden (ist rueckmeldungen.sql schon ausgeführt?).'
    dialog.appendChild(info)
    addCloseButton()
    return
  }
  await loadFeedbackThreadInfo(feedbackItems.map(f => f.id))
  render()
}

// ===== Unterhaltung zu einer Rückmeldung (wie ein Support-Chat) =====
// Zu jeder Rückmeldung gibt es eine kleine Unterhaltung zwischen der Person und dem Admin (Tabelle feedback_messages, braucht
// rueckmeldungen-chat.sql). Ist die Rückmeldung "Erledigt", wird die Unterhaltung komplett gelöscht. Hier schreibt der Admin
// ausnahmsweise selbst. Ob etwas neu ist, merkt sich jedes Gerät für sich (localStorage).
let feedbackThreadInfo = {} // Rückmeldungs-ID -> { count, last }
let openFeedbackThreadId = null
let feedbackListenChannel = null

function fbReadKey(id) {
  return 'fbRead:' + (currentUser ? currentUser.id : '') + ':' + id
}

function fbMarkRead(id) {
  try { localStorage.setItem(fbReadKey(id), new Date().toISOString()) } catch (e) { /* egal */ }
}

// Neu = die letzte Nachricht kam von der anderen Seite und ist jünger als der letzte Besuch (beim Admin zählt eine
// Rückmeldung ohne jede Antwort auch als neu)
function fbIsUnread(item) {
  if (!currentUser) return false
  const info = feedbackThreadInfo[item.id]
  let lastAt = null
  let fromOther = false
  if (info && info.last) {
    lastAt = info.last.created_at
    fromOther = info.last.sender_id !== currentUser.id
  } else if (isAdmin()) {
    lastAt = item.created_at
    fromOther = true
  }
  if (!lastAt || !fromOther) return false
  let seen = null
  try { seen = localStorage.getItem(fbReadKey(item.id)) } catch (e) { /* egal */ }
  return !seen || new Date(lastAt) > new Date(seen)
}

async function loadFeedbackThreadInfo(ids) {
  feedbackThreadInfo = {}
  if (!ids || ids.length === 0) return
  const { data, error } = await supabaseClient
    .from('feedback_messages')
    .select('id, feedback_id, sender_id, created_at')
    .in('feedback_id', ids)
    .order('created_at', { ascending: true })
    .limit(2000)
  if (error) {
    console.error('Unterhaltungen konnten nicht geladen werden:', error.message)
    return
  }
  ;(data || []).forEach(m => {
    const entry = feedbackThreadInfo[m.feedback_id] || (feedbackThreadInfo[m.feedback_id] = { count: 0, last: null })
    entry.count++
    entry.last = m
  })
}

// Öffnet die Unterhaltung; das Versprechen ist erfüllt, sobald sie wieder zu ist
function openFeedbackThread(item, host) {
  return new Promise(resolve => {
    if (!currentUser) { resolve(); return }
    const admin = isAdmin()
    const personName = (profileCache[item.user_id] && profileCache[item.user_id].name) || 'Jemand'
    const kindInfo = FEEDBACK_KINDS[item.kind] || { tag: 'Rückmeldung' }
    openFeedbackThreadId = item.id

    const overlay = host ? null : document.createElement('div')
    if (overlay) overlay.className = 'confirm-overlay'
    const dialog = document.createElement('div')
    dialog.className = 'confirm-dialog fb-thread-dialog' + (host ? ' fb-thread-embedded' : '')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')

    const heading = document.createElement('div')
    heading.className = 'fb-thread-head'
    const headAvatar = document.createElement('div')
    headAvatar.className = 'fb-thread-avatar'
    if (admin) {
      headAvatar.style.background = avatarColor(item.user_id); headAvatar.dataset.uid = item.user_id
      headAvatar.textContent = initialsOf(personName)
    } else {
      headAvatar.textContent = 'A'
    }
    const headText = document.createElement('div')
    headText.className = 'fb-thread-head-text'
    const headTitle = document.createElement('div')
    headTitle.className = 'fb-thread-title'
    headTitle.textContent = admin ? personName : 'Admin'
    const headSub = document.createElement('div')
    headSub.className = 'fb-thread-sub'
    headSub.textContent = kindInfo.tag + (admin ? '' : ' · Unterhaltung')
    headText.append(headTitle, headSub)
    heading.append(headAvatar, headText)

    const list = document.createElement('div')
    list.className = 'fb-thread-list'

    const form = document.createElement('div')
    form.className = 'fb-thread-send'
    const input = document.createElement('textarea')
    input.className = 'feedback-input fb-thread-input'
    input.rows = 2
    input.maxLength = 1000
    input.placeholder = 'Nachricht schreiben …'
    const sendBtn = document.createElement('button')
    sendBtn.type = 'button'
    sendBtn.textContent = 'Senden'
    sendBtn.disabled = true
    form.append(input, sendBtn)

    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'confirm-cancel'
    closeBtn.textContent = host ? '‹ Zurück zur Liste' : 'Schließen'

    dialog.append(heading, list, form, closeBtn)
    if (host) {
      host.innerHTML = ''
      host.appendChild(dialog)
    } else {
      overlay.appendChild(dialog)
      document.body.appendChild(overlay)
    }

    const shown = new Set()
    const addBubble = (id, senderId, text, createdAt) => {
      if (shown.has(id)) return
      shown.add(id)
      const mine = senderId === currentUser.id
      const bubble = document.createElement('div')
      bubble.className = 'fb-msg ' + (mine ? 'mine' : 'other')
      if (!mine) {
        const who = document.createElement('div')
        who.className = 'fb-msg-who'
        who.textContent = senderId === item.user_id ? personName : 'Admin'
        bubble.appendChild(who)
      }
      const body = document.createElement('div')
      body.textContent = text
      bubble.appendChild(body)
      const time = document.createElement('div')
      time.className = 'fb-msg-time'
      time.textContent = formatTime(createdAt)
      bubble.appendChild(time)
      list.appendChild(bubble)
      list.scrollTop = list.scrollHeight
    }

    // Die Rückmeldung selbst ist die erste Nachricht
    let first = item.message || ''
    if (item.kind === 'person' && (item.person_name || item.person_email)) {
      first = 'Gesucht: ' + (item.person_name || item.person_email) + (item.message ? '\n' + item.message : '')
    }
    addBubble('first', item.user_id, first, item.created_at)

    const channel = supabaseClient
      .channel('fbthread:' + item.id + ':' + Date.now())
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'feedback_messages', filter: 'feedback_id=eq.' + item.id }, (p) => {
        const m = p.new
        if (!m) return
        addBubble(m.id, m.sender_id, m.text, m.created_at)
        fbMarkRead(item.id)
      })
      .subscribe()

    const close = () => {
      document.removeEventListener('keydown', onKey)
      supabaseClient.removeChannel(channel)
      if (overlay) overlay.remove()
      openFeedbackThreadId = null
      fbMarkRead(item.id)
      if (admin) updateFeedbackBadge(); else updateMyFeedbackBadge()
      resolve()
    }
    const onKey = e => { if (e.key === 'Escape') close() }
    document.addEventListener('keydown', onKey)
    closeBtn.addEventListener('click', close)
    if (overlay) overlay.addEventListener('click', e => { if (e.target === overlay) close() })

    const refresh = () => { sendBtn.disabled = input.value.trim().length === 0 }
    input.addEventListener('input', refresh)
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendBtn.click() } })

    sendBtn.addEventListener('click', async () => {
      const text = input.value.trim()
      if (!text) return
      sendBtn.disabled = true
      const { data, error } = await supabaseClient
        .from('feedback_messages')
        .insert({ feedback_id: item.id, sender_id: currentUser.id, text: text })
        .select()
        .single()
      if (error) {
        sendBtn.disabled = false
        showToast('Senden hat nicht geklappt: ' + error.message)
        return
      }
      input.value = ''
      refresh()
      if (data) addBubble(data.id, data.sender_id, data.text, data.created_at)
      fbMarkRead(item.id)
    })

    // Bisherigen Verlauf laden
    supabaseClient
      .from('feedback_messages')
      .select('id, sender_id, text, created_at')
      .eq('feedback_id', item.id)
      .order('created_at', { ascending: true })
      .limit(500)
      .then(({ data, error }) => {
        if (error) { console.error('Unterhaltung konnte nicht geladen werden:', error.message); return }
        ;(data || []).forEach(m => addBubble(m.id, m.sender_id, m.text, m.created_at))
        fbMarkRead(item.id)
      })

    fbMarkRead(item.id)
    setTimeout(() => input.focus(), 50)
  })
}

// ===== Wer wurde noch eingeladen? (für alle Mitglieder) =====
// Zeigt die Namen von Leuten, die eingeladen wurden, die Einladung aber noch nicht angenommen haben.
// Nur Namen (und wie lange das her ist), keine E-Mail-Adressen. Der Admin hat dafür die Nutzerverwaltung.
function pendingInviteProfiles() {
  if (!currentUser) return []
  return Object.entries(profileCache)
    .filter(([id, p]) => p.active === false && !p.blocked && p.role !== 'admin' && id !== currentUser.id)
    .map(([id, p]) => ({ id: id, info: p, name: p.name || 'Ohne Namen' }))
    .sort((a, b) => a.name.localeCompare(b.name, 'de', { sensitivity: 'base' }))
}

// Menüpunkt in den Einstellungen: nur da, solange es jemanden gibt, der noch eingeladen ist (und nicht beim Admin)
function updatePendingInvitesEntry() {
  const section = document.getElementById('members-group')
  if (!section) return
  const count = isAdmin() ? 0 : pendingInviteProfiles().length
  // "Mitglieder" gibt es für alle (mit der Geburtstags-Liste); "Wer ist noch eingeladen?" nur, solange es jemanden gibt
  section.style.display = (currentUser && !isGuest()) ? '' : 'none'
  const entry = document.getElementById('menu-pending-invites')
  if (entry) entry.style.display = count > 0 ? '' : 'none'
  const badge = document.getElementById('pending-invites-badge')
  if (badge) badge.textContent = String(count)
}

// Nächster Geburtstag ab heute (heute zählt mit). Wer am 29. Februar geboren ist, feiert in Jahren ohne Schalttag am 28. Februar
// (wie bei isBirthdayToday). Gibt das Datum, die Tage bis dahin und das Alter an diesem Tag zurück.
function nextBirthdayInfo(iso, today) {
  const [y, m, d] = iso.split('-').map(Number)
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  const make = year => {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
    return new Date(year, m - 1, m === 2 && d === 29 && !leap ? 28 : d)
  }
  let next = make(start.getFullYear())
  if (next < start) next = make(start.getFullYear() + 1)
  return { date: next, days: Math.round((next - start) / 86400000), turning: next.getFullYear() - y }
}

// Liste aller Geburtstage, der nächste zuerst (für alle Mitglieder; das Geburtsdatum ist ohnehin für alle sichtbar)
async function openBirthdayList() {
  if (!currentUser) return
  await loadProfileCache() // frischer Stand: vielleicht hat jemand inzwischen sein Datum eingetragen

  const overlay = document.createElement('div')
  overlay.className = 'confirm-overlay'
  const dialog = document.createElement('div')
  dialog.className = 'confirm-dialog reports-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  overlay.appendChild(dialog)
  document.body.appendChild(overlay)

  const close = () => { document.removeEventListener('keydown', onKey); overlay.remove() }
  const onKey = e => { if (e.key === 'Escape') close() }
  document.addEventListener('keydown', onKey)
  overlay.addEventListener('click', e => { if (e.target === overlay) close() })

  const today = new Date()
  const people = Object.entries(profileCache)
    .filter(([, p]) => p.role !== 'admin' && !p.blocked && p.active !== false && p.birthdate)
    .map(([id, p]) => ({ id, info: p, name: p.name || 'Ohne Namen', ...nextBirthdayInfo(p.birthdate, today) }))
    .sort((a, b) => a.days - b.days || a.name.localeCompare(b.name, 'de', { sensitivity: 'base' }))

  const heading = document.createElement('p')
  heading.className = 'audio-name-heading'
  heading.textContent = people.length === 0 ? 'Noch keine Geburtstage eingetragen' : 'Geburtstage (' + people.length + ')'
  dialog.appendChild(heading)

  if (people.length > 0) {
    const list = document.createElement('div')
    list.className = 'pending-invites-list'
    people.forEach(person => {
      const row = document.createElement('div')
      row.className = 'pending-invite-row birthday-list-row' + (person.days === 0 ? ' today' : '')
      const avatar = document.createElement('div')
      avatar.className = 'chat-list-avatar'
      avatar.style.background = avatarColorOf(person.id, person.info); avatar.dataset.uid = person.id
      avatar.textContent = initialsOf(person.name)

      const text = document.createElement('div')
      text.className = 'pending-invite-text'
      const name = document.createElement('div')
      name.className = 'chat-list-name'
      name.textContent = person.name + (person.days === 0 ? ' ' + BIRTHDAY_EMOJI : '')
      const sub = document.createElement('div')
      sub.className = 'chat-list-preview'
      sub.textContent = person.date.toLocaleDateString('de-DE', { day: 'numeric', month: 'long' }) + ' · wird ' + person.turning
      text.append(name, sub)

      const inDays = document.createElement('div')
      inDays.className = 'birthday-row-in'
      inDays.textContent = person.days === 0 ? 'Heute' : person.days === 1 ? 'Morgen' : 'in ' + person.days + ' Tagen'

      row.append(avatar, text, inDays)
      list.appendChild(row)
    })
    dialog.appendChild(list)
  }

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'confirm-cancel'
  closeBtn.textContent = 'Schließen'
  closeBtn.addEventListener('click', close)
  dialog.appendChild(closeBtn)
}

async function openPendingInvites() {
  if (!currentUser || isAdmin()) return
  await loadProfileCache() // frischer Stand: vielleicht hat inzwischen jemand angenommen
  updatePendingInvitesEntry()

  const overlay = document.createElement('div')
  overlay.className = 'confirm-overlay'
  const dialog = document.createElement('div')
  dialog.className = 'confirm-dialog reports-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  overlay.appendChild(dialog)
  document.body.appendChild(overlay)

  const close = () => { document.removeEventListener('keydown', onKey); overlay.remove() }
  const onKey = e => { if (e.key === 'Escape') close() }
  document.addEventListener('keydown', onKey)
  overlay.addEventListener('click', e => { if (e.target === overlay) close() })

  const people = pendingInviteProfiles()
  const heading = document.createElement('p')
  heading.className = 'audio-name-heading'
  heading.textContent = people.length === 0 ? 'Alle haben die Einladung angenommen' : 'Noch eingeladen (' + people.length + ')'
  dialog.appendChild(heading)

  if (people.length > 0) {
    const hint = document.createElement('p')
    hint.className = 'pending-invites-hint'
    hint.textContent = 'Diese Leute wurden eingeladen, haben die Einladung aber noch nicht angenommen.'
    dialog.appendChild(hint)

    const list = document.createElement('div')
    list.className = 'pending-invites-list'
    people.forEach(person => {
      const row = document.createElement('div')
      row.className = 'pending-invite-row'
      const avatar = document.createElement('div')
      avatar.className = 'chat-list-avatar'
      avatar.style.background = avatarColorOf(person.id, person.info); avatar.dataset.uid = person.id
      avatar.textContent = initialsOf(person.name)
      const text = document.createElement('div')
      text.className = 'pending-invite-text'
      const name = document.createElement('div')
      name.className = 'chat-list-name'
      name.textContent = person.name
      text.appendChild(name)
      if (person.info.invitedAt) {
        const when = document.createElement('div')
        when.className = 'chat-list-preview'
        when.textContent = invitedAgoText(person.info.invitedAt)
        text.appendChild(when)
      }
      row.append(avatar, text)
      list.appendChild(row)
    })
    dialog.appendChild(list)
  }

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'confirm-cancel'
  closeBtn.textContent = 'Schließen'
  closeBtn.addEventListener('click', close)
  dialog.appendChild(closeBtn)
}

// Die eigenen offenen Rückmeldungen (Person) - von hier aus geht es in die jeweilige Unterhaltung
async function loadMyFeedback() {
  const { data, error } = await supabaseClient
    .from('feedback')
    .select('*')
    .eq('user_id', currentUser.id)
    .eq('handled', false)
    .order('created_at', { ascending: false })
    .limit(50)
  if (error) {
    console.error('Eigene Rückmeldungen konnten nicht geladen werden:', error.message)
    return null
  }
  await loadFeedbackThreadInfo((data || []).map(f => f.id))
  return data || []
}

async function updateMyFeedbackBadge() {
  const badge = document.getElementById('feedback-mine-badge')
  if (!badge || !currentUser || isAdmin()) return
  const items = await loadMyFeedback()
  const unread = items ? items.filter(fbIsUnread).length : 0
  badge.textContent = String(unread)
  badge.style.display = unread > 0 ? '' : 'none'
  // Dieselbe Zahl auch oben beim Knopf "Einstellungen" und an der Gruppe "Rückmeldung", damit man sie sieht, ohne zu suchen
  ;['settings-btn-badge', 'feedback-group-badge'].forEach(id => {
    const el = document.getElementById(id)
    if (!el) return
    el.textContent = String(unread)
    el.style.display = unread > 0 ? '' : 'none'
  })
}

async function openMyFeedbackList() {
  if (!currentUser || isAdmin()) return
  const overlay = document.createElement('div')
  overlay.className = 'confirm-overlay'
  const dialog = document.createElement('div')
  dialog.className = 'confirm-dialog reports-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  overlay.appendChild(dialog)
  document.body.appendChild(overlay)

  const close = () => { document.removeEventListener('keydown', onKey); overlay.remove(); updateMyFeedbackBadge() }
  const onKey = e => { if (e.key === 'Escape') close() }
  document.addEventListener('keydown', onKey)
  overlay.addEventListener('click', e => { if (e.target === overlay) close() })

  let items = null
  let loaded = false

  const render = () => {
    dialog.innerHTML = ''
    const heading = document.createElement('p')
    heading.className = 'audio-name-heading'
    heading.textContent = !loaded ? 'Meine Rückmeldungen' : !items ? 'Meine Rückmeldungen' : items.length === 0 ? 'Keine offenen Rückmeldungen' : 'Meine Rückmeldungen (' + items.length + ')'
    dialog.appendChild(heading)

    if (loaded && !items) {
      const info = document.createElement('p')
      info.textContent = 'Die Rückmeldungen konnten nicht geladen werden. Versuch es später nochmal.'
      dialog.appendChild(info)
    } else if (items) {
      const list = document.createElement('div')
      list.className = 'reports-list'
      items.forEach(item => {
        const kindInfo = FEEDBACK_KINDS[item.kind] || { tag: item.kind }
        const box = document.createElement('div')
        box.className = 'report-item fb-clickable'
        box.setAttribute('role', 'button')
        box.tabIndex = 0

        const head = document.createElement('div')
        head.className = 'report-head'
        const tag = document.createElement('span')
        tag.className = 'feedback-kind-tag feedback-kind-' + item.kind
        tag.textContent = kindInfo.tag
        head.appendChild(tag)
        if (fbIsUnread(item)) {
          const fresh = document.createElement('span')
          fresh.className = 'feedback-new-tag'
          fresh.textContent = 'Neu'
          head.appendChild(fresh)
        }
        box.appendChild(head)

        const note = document.createElement('div')
        note.className = 'report-text'
        const text = item.message || (item.person_email || '')
        note.textContent = text.length > 90 ? text.slice(0, 90) + ' …' : text
        box.appendChild(note)

        const info = feedbackThreadInfo[item.id]
        const meta = document.createElement('div')
        meta.className = 'report-meta'
        meta.textContent = info && info.last
          ? (info.last.sender_id === currentUser.id ? 'Du hast zuletzt geschrieben' : 'Der Admin hat geantwortet') + ' · ' + formatTime(info.last.created_at)
          : 'Noch keine Antwort · ' + formatTime(item.created_at)
        box.appendChild(meta)

        const open = async () => {
          await openFeedbackThread(item)
          items = await loadMyFeedback()
          render()
        }
        box.addEventListener('click', open)
        box.addEventListener('keydown', e => { if (e.key === 'Enter') open() })
        list.appendChild(box)
      })
      dialog.appendChild(list)
    }

    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'confirm-cancel'
    closeBtn.textContent = 'Schließen'
    closeBtn.addEventListener('click', close)
    dialog.appendChild(closeBtn)
  }

  render()
  items = await loadMyFeedback()
  loaded = true
  render()
}

// Kommt eine neue Nachricht in einer Unterhaltung an (und ist sie nicht von mir), gibt es einen Hinweis und der Zähler zieht nach
function startFeedbackListening() {
  if (feedbackListenChannel) {
    supabaseClient.removeChannel(feedbackListenChannel)
    feedbackListenChannel = null
  }
  if (!currentUser) return
  feedbackListenChannel = supabaseClient
    .channel('feedback-msgs')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'feedback_messages' }, (p) => {
      const m = p.new
      if (!m || !currentUser || m.sender_id === currentUser.id) return
      if (String(openFeedbackThreadId) === String(m.feedback_id)) return // die offene Unterhaltung zeigt es selbst
      showToast(isAdmin() ? 'Neue Nachricht zu einer Rückmeldung.' : 'Der Admin hat auf deine Rückmeldung geantwortet.', 'success')
      if (isAdmin()) updateFeedbackBadge(); else updateMyFeedbackBadge()
    })
    .subscribe()
}

// ===== Nachrichten melden =====
// Mitglieder melden eine Nachricht über das Menü der Nachricht. Der Server speichert dabei einen Auszug
// (Funktion report_message). Der Admin sieht die offenen Meldungen unter Einstellungen > Verwaltung > Meldungen.
async function reportMessage(msg) {
  if (!currentUser || isAdmin()) return
  const ok = await askConfirm('Diese Nachricht dem Admin melden?', { okText: 'Melden', danger: true })
  if (!ok) return
  const { error } = await supabaseClient.rpc('report_message', { p_table: currentTable(), p_message_id: String(msg.id) })
  if (error) {
    showToast('Melden hat nicht geklappt: ' + error.message)
    return
  }
  showToast('Danke, die Nachricht wurde dem Admin gemeldet.', 'success')
}

let openReports = []

async function loadOpenReports() {
  const { data, error } = await supabaseClient
    .from('message_reports')
    .select('*')
    .eq('resolved', false)
    .order('created_at', { ascending: false })
    .limit(100)
  if (error) {
    openReports = []
    return false
  }
  openReports = data || []
  return true
}

async function updateReportsBadge() {
  if (!isAdmin()) return
  await loadOpenReports()
  updateAdminStats()
}

function reportChatLabel(report) {
  const key = report.chat_key
  if (report.message_table === 'direct_messages') {
    const other = profileCache[report.recipient_id]
    return 'Einzelchat' + (other && other.name ? ' mit ' + other.name : '')
  }
  if (!key) return 'Hauptgruppe'
  if (key === 'junge') return 'Jungs'
  if (key === 'maedchen') return 'Mädels'
  if (key.startsWith('grp_')) {
    const group = chatGroups[key.slice(4)]
    return group ? group.name : 'Eigene Gruppe'
  }
  return key
}

// chat_previews meldet nur "letzte Nachricht hat Audio" - ob das eigentlich eine Datei (PDF, Word ...) oder eine Sprachnachricht ist, steht dort nicht.
// Deshalb werden die zuletzt gesendeten Audios/Dateien nachgeladen und mit den Vorschauen abgeglichen (gleicher Absender, gleiche Zeit),
// damit in der Chatliste "📄 PDF", "📎 Datei" oder "🎤 Sprachnachricht" statt "🎵 Audio" steht. Schlägt das fehl, bleibt es bei "Audio".
async function markFilePreviews(...previewMaps) {
  const rows = previewMaps.flatMap(map => Object.values(map)).filter(row => row.audio_id === true)
  if (rows.length === 0) return
  try {
    const results = await Promise.all(['messages', 'direct_messages'].map(table => supabaseClient
      .from(table)
      .select('audio_mime, audio_name, created_at, sender_id')
      .not('audio_id', 'is', null)
      .order('created_at', { ascending: false })
      .limit(50)))
    const files = results.flatMap(res => res.data || [])
    rows.forEach(row => {
      const time = new Date(row.created_at).getTime()
      const hit = files.find(f => f.sender_id === row.sender_id && new Date(f.created_at).getTime() === time)
      if (hit) { row.audio_mime = hit.audio_mime; row.audio_name = hit.audio_name }
    })
  } catch (e) {
    console.warn('Datei-Vorschauen nachladen:', e)
  }
}

function reportContentText(report) {
  const parts = []
  if (report.message_text) parts.push(report.message_text)
  if (report.has_photo && !report.photo_thumb_id) parts.push('[Foto]')
  if (report.has_audio) parts.push('[Audio oder Datei]')
  return parts.join(' ') || '(ohne Text)'
}

async function openReportsModal(host) {
  if (!isAdmin()) return
  const { overlay, dialog } = makeAdminDialog(host)

  const close = () => { document.removeEventListener('keydown', onKey); if (overlay) overlay.remove(); updateReportsBadge() }
  const onKey = (e) => { if (e.key === 'Escape' && overlay) close() }
  if (overlay) {
    document.addEventListener('keydown', onKey)
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close() })
  }

  // Die Unterhaltung vor der gemeldeten Nachricht: erst 3 Nachrichten, auf Wunsch bis zu 10 (die Datenbankfunktion
  // admin_report_context liefert sie nur für offene Meldungen). Sonst sieht der Admin keine Chats.
  const reportContext = {} // Meldungs-ID -> { rows, count, failed }
  const loadContext = async (report, count) => {
    const { data, error } = await supabaseClient.rpc('admin_report_context', { p_report_id: report.id, p_count: count })
    if (error) { console.error('Kontext der Meldung:', error.message); reportContext[report.id] = { rows: [], count: count, failed: true }; return }
    reportContext[report.id] = { rows: data || [], count: count, failed: false }
  }
  const contextLineText = (row) => {
    const parts = []
    if (row.msg_text) parts.push(row.msg_text)
    if (row.msg_has_photo) parts.push('[Foto]')
    if (row.msg_has_audio) parts.push('[Audio oder Datei]')
    return parts.join(' ') || '(ohne Text)'
  }

  const render = () => {
    dialog.innerHTML = ''
    const heading = document.createElement('p')
    heading.className = 'audio-name-heading'
    heading.textContent = openReports.length === 0 ? 'Keine offenen Meldungen' : 'Meldungen (' + openReports.length + ')'
    dialog.appendChild(heading)

    const list = document.createElement('div')
    list.className = 'reports-list'
    openReports.forEach(report => {
      const item = document.createElement('div')
      item.className = 'report-item'

      const sender = profileCache[report.sender_id]
      const reporter = profileCache[report.reporter_id]
      const head = document.createElement('div')
      head.className = 'report-head'
      head.textContent = (sender && sender.name ? sender.name : 'Unbekannt') + ' · ' + reportChatLabel(report)
      const context = document.createElement('div')
      context.className = 'report-context'
      const ctx = reportContext[report.id]
      if (!ctx) {
        context.textContent = 'Unterhaltung davor wird geladen …'
      } else if (ctx.failed) {
        context.textContent = 'Die Unterhaltung davor konnte nicht geladen werden.'
      } else if (ctx.rows.length > 0) {
        const label = document.createElement('div')
        label.className = 'report-context-label'
        label.textContent = 'Davor im Chat'
        context.appendChild(label)
        ctx.rows.forEach(row => {
          const line = document.createElement('div')
          line.className = 'report-context-line'
          const who = document.createElement('strong')
          who.textContent = ((profileCache[row.msg_sender_id] && profileCache[row.msg_sender_id].name) || 'Unbekannt') + ': '
          line.append(who, document.createTextNode(contextLineText(row)))
          context.appendChild(line)
        })
      } else {
        context.textContent = 'Davor gibt es keine Nachrichten.'
      }
      if (ctx && !ctx.failed && ctx.rows.length >= ctx.count && ctx.count < 10) {
        const more = document.createElement('button')
        more.type = 'button'
        more.className = 'report-more'
        more.textContent = 'Mehr anzeigen (bis 10)'
        more.addEventListener('click', async () => {
          more.disabled = true
          await loadContext(report, 10)
          render()
        })
        context.appendChild(more)
      }

      const text = document.createElement('div')
      text.className = 'report-text'
      const reportedLabel = document.createElement('div')
      reportedLabel.className = 'report-context-label'
      reportedLabel.textContent = 'Gemeldet'
      text.appendChild(reportedLabel)
      text.appendChild(document.createTextNode(reportContentText(report)))
      if (report.photo_thumb_id) {
        const photoWrap = document.createElement('div')
        photoWrap.className = 'report-photo'
        const img = document.createElement('img')
        img.alt = 'Gemeldetes Foto'
        photoWrap.appendChild(img)
        getThumbUrl(report.photo_thumb_id).then(url => { img.src = url }).catch(() => { photoWrap.textContent = '[Foto nicht mehr vorhanden]' })
        img.addEventListener('click', () => openPhotoViewer({ photo_id: report.photo_id, photo_thumb_id: report.photo_thumb_id, created_at: report.message_created_at }))
        text.appendChild(photoWrap)
      }
      const meta = document.createElement('div')
      meta.className = 'report-meta'
      meta.textContent = 'Gemeldet von ' + (reporter && reporter.name ? reporter.name : 'Unbekannt') + ', ' + formatTime(report.created_at)

      const actions = document.createElement('div')
      actions.className = 'report-actions'
      const doneBtn = document.createElement('button')
      doneBtn.type = 'button'
      doneBtn.className = 'confirm-cancel'
      doneBtn.textContent = 'Erledigt'
      doneBtn.addEventListener('click', () => resolveReport(report, false))
      const deleteBtn = document.createElement('button')
      deleteBtn.type = 'button'
      deleteBtn.className = 'confirm-ok danger'
      deleteBtn.textContent = 'Nachricht löschen'
      deleteBtn.addEventListener('click', () => resolveReport(report, true))
      actions.append(doneBtn, deleteBtn)

      item.append(head, context, text, meta, actions)
      list.appendChild(item)
    })
    dialog.appendChild(list)

    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'confirm-cancel'
    closeBtn.textContent = 'Schließen'
    closeBtn.addEventListener('click', close)
    dialog.appendChild(closeBtn)
  }

  const resolveReport = async (report, deleteMessage) => {
    if (deleteMessage) {
      const sure = await askConfirm('Die gemeldete Nachricht für alle löschen?', { okText: 'Löschen', danger: true })
      if (!sure) return
      // Der Admin darf Chats nicht lesen, deshalb löscht eine Datenbankfunktion genau die gemeldete Nachricht
      const { error } = await supabaseClient.rpc('admin_delete_reported_message', { p_report_id: report.id })
      if (error) { showToast('Löschen hat nicht geklappt: ' + error.message); return }
    }
    // Alle Meldungen zu derselben Nachricht gleich mit erledigen
    const { error } = await supabaseClient
      .from('message_reports')
      .update({ resolved: true })
      .eq('message_table', report.message_table)
      .eq('message_id', report.message_id)
    if (error) { showToast('Speichern hat nicht geklappt: ' + error.message); return }
    openReports = openReports.filter(r => !(r.message_table === report.message_table && r.message_id === report.message_id))
    render()
  }

  const loaded = await loadOpenReports()
  if (!loaded) {
    dialog.innerHTML = ''
    const info = document.createElement('p')
    info.textContent = '(ist das SQL schon ausgeführt?).'
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'confirm-cancel'
    closeBtn.textContent = 'Schließen'
    closeBtn.addEventListener('click', close)
    dialog.append(info, closeBtn)
    return
  }
  render()
  if (openReports.length > 0) {
    await Promise.all(openReports.map(report => loadContext(report, 3)))
    if (document.body.contains(overlay)) render()
  }
}

// ===== Nachrichten in der Chatliste suchen =====
// Tippt man in die Suchleiste der Chatliste, werden nicht nur Chat-Namen gefiltert, sondern auch Nachrichten aller
// Chats durchsucht, die man sehen darf (die Rechte prüft der Server). Ein Tipp auf ein Ergebnis öffnet den Chat und
// springt zur Nachricht. So findet man etwas, auch wenn man nicht weiß, wo es stand.
let messageSearchTimer = null
let messageSearchSeq = 0
let messageSearchResults = []
let messageSearchQuery = ''

function scheduleMessageSearch() {
  clearTimeout(messageSearchTimer)
  const input = document.getElementById('chat-search')
  const query = input ? input.value.trim() : ''
  if (query.length < 2) {
    messageSearchSeq++
    messageSearchResults = []
    messageSearchQuery = ''
    renderMessageResults()
    return
  }
  messageSearchTimer = setTimeout(() => runMessageSearch(query), 300)
}

async function runMessageSearch(query) {
  if (!currentUser) return
  const seq = ++messageSearchSeq
  const pattern = '%' + query.replace(/[\\%_]/g, ch => '\\' + ch) + '%'
  const [groupRes, dmRes] = await Promise.all([
    supabaseClient.from('messages').select('id, text, group_key, sender_id, created_at').ilike('text', pattern).order('created_at', { ascending: false }).limit(15),
    supabaseClient.from('direct_messages').select('id, text, sender_id, recipient_id, created_at').ilike('text', pattern).order('created_at', { ascending: false }).limit(15)
  ])
  if (seq !== messageSearchSeq || !currentUser) return // inzwischen etwas anderes getippt

  messageSearchResults = [
    ...(groupRes.data || []).map(r => Object.assign({ table: 'messages' }, r)),
    ...(dmRes.data || []).map(r => Object.assign({ table: 'direct_messages' }, r))
  ]
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, 20)
  messageSearchQuery = query
  renderMessageResults()
}

function nameOfUser(id) {
  const info = profileCache[id]
  return (info && info.name) || 'Unbekannt'
}

// In welchem Chat steht die Nachricht? (Name für die Anzeige)
function messageResultChatLabel(result) {
  if (result.table === 'direct_messages') {
    if (isAdmin()) return nameOfUser(result.sender_id) + ' ↔ ' + nameOfUser(result.recipient_id)
    return nameOfUser(result.sender_id === currentUser.id ? result.recipient_id : result.sender_id)
  }
  const key = result.group_key
  if (!key) return 'JungscharChat'
  if (key === 'junge') return 'Jungs'
  if (key === 'maedchen') return 'Mädels'
  const group = key.startsWith('grp_') ? chatGroups[key.slice(4)] : null
  return group ? group.name : 'Gruppe'
}

// Ausschnitt rund um den Treffer, der Treffer selbst fett
function buildMatchSnippet(text, query) {
  const frag = document.createDocumentFragment()
  const flat = String(text || '').replace(/\s+/g, ' ')
  const index = flat.toLowerCase().indexOf(query.toLowerCase())
  if (index < 0) {
    frag.appendChild(document.createTextNode(flat.slice(0, 90)))
    return frag
  }
  const start = Math.max(0, index - 28)
  const end = Math.min(flat.length, index + query.length + 50)
  if (start > 0) frag.appendChild(document.createTextNode('… '))
  frag.appendChild(document.createTextNode(flat.slice(start, index)))
  const mark = document.createElement('mark')
  mark.textContent = flat.slice(index, index + query.length)
  frag.appendChild(mark)
  frag.appendChild(document.createTextNode(flat.slice(index + query.length, end)))
  if (end < flat.length) frag.appendChild(document.createTextNode(' …'))
  return frag
}

function renderMessageResults() {
  const list = document.getElementById('chat-list')
  if (!list) return
  list.querySelectorAll('.message-results-heading, .message-result').forEach(el => el.remove())
  if (messageSearchResults.length === 0) return

  const emptyHint = document.getElementById('chat-tab-empty-hint')
  if (emptyHint) emptyHint.remove() // "Nichts gefunden" passt nicht, wenn es Nachrichten-Treffer gibt

  const heading = document.createElement('li')
  heading.className = 'message-results-heading'
  heading.textContent = 'Nachrichten'
  list.appendChild(heading)

  messageSearchResults.forEach(result => {
    const item = document.createElement('li')
    item.className = 'message-result'
    const top = document.createElement('div')
    top.className = 'message-result-top'
    const chatName = document.createElement('span')
    chatName.className = 'message-result-chat'
    chatName.textContent = messageResultChatLabel(result)
    const time = document.createElement('span')
    time.className = 'message-result-time'
    time.textContent = formatChatListTime(result.created_at)
    top.append(chatName, time)

    const text = document.createElement('div')
    text.className = 'message-result-text'
    const author = document.createElement('span')
    author.className = 'message-result-author'
    author.textContent = (result.sender_id === currentUser.id ? 'Du' : nameOfUser(result.sender_id)) + ': '
    text.appendChild(author)
    text.appendChild(buildMatchSnippet(result.text, messageSearchQuery))

    item.append(top, text)
    item.addEventListener('click', () => openMessageResult(result))
    list.appendChild(item)
  })
}

function openMessageResult(result) {
  const query = messageSearchQuery
  if (result.table === 'messages') {
    const key = result.group_key
    if (!key) openGroupChat()
    else if (key === 'junge') openGenderGroup('junge', 'Jungs')
    else if (key === 'maedchen') openGenderGroup('maedchen', 'Mädels')
    else if (key.startsWith('grp_')) openCustomGroup(key.slice(4))
  } else {
    const partner = result.sender_id === currentUser.id ? result.recipient_id : result.sender_id
    openDirectChat(partner, nameOfUser(partner))
  }
  jumpToMessageWhenLoaded(result.id, query)
}

// Wartet, bis der Chat geladen ist, öffnet dann die Chat-Suche mit demselben Begriff und springt zur Nachricht
function jumpToMessageWhenLoaded(messageId, query) {
  const startedAt = Date.now()
  const timer = setInterval(() => {
    const row = document.querySelector('#chat-box .msg-row[data-id="' + messageId + '"]')
    if (!row) {
      if (Date.now() - startedAt > 6000) clearInterval(timer) // Nachricht nicht mehr da (gelöscht oder aus den 300 gefallen)
      return
    }
    clearInterval(timer)
    const bar = document.getElementById('chat-search-bar')
    bar.style.display = ''
    document.getElementById('chat-search-input').value = query
    chatSearchMatches = findChatSearchMatches(query)
    const found = chatSearchMatches.indexOf(row)
    chatSearchIndex = found >= 0 ? found : chatSearchMatches.length - 1
    showChatSearchResult()
    if (found < 0) row.scrollIntoView({ block: 'center' })
  }, 150)
}

// ===== Suche im Chat =====
// Durchsucht die geladenen Nachrichten des geöffneten Chats (Text und Audio-Titel), ohne Groß-/Kleinschreibung und
// Umlaut-Unterschiede. Treffer werden markiert, mit den Pfeilen springt man von Treffer zu Treffer (zuerst der neueste).
let chatSearchMatches = []
let chatSearchIndex = -1
let chatSearchTimer = null

function normalizeSearchText(text) {
  return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}

// Text einer Nachricht ohne die Uhrzeit-Zeile
function searchableTextOf(row) {
  const parts = []
  const textEl = row.querySelector('.msg-text')
  if (textEl) {
    textEl.childNodes.forEach(node => {
      if (node.nodeType === 1 && node.classList.contains('msg-footer')) return
      if (node.nodeType === 1 && node.tagName !== 'IMG') {
        const copy = node.cloneNode(true)
        copy.querySelectorAll('.msg-footer').forEach(f => f.remove())
        parts.push(copy.textContent)
        return
      }
      parts.push(node.nodeType === 1 && node.tagName === 'IMG' ? node.alt || '' : node.textContent)
    })
  }
  const audioTitle = row.querySelector('.msg-audio-title')
  if (audioTitle) parts.push(audioTitle.textContent)
  return parts.join(' ')
}

function findChatSearchMatches(query) {
  const needle = normalizeSearchText(query).trim()
  if (!needle) return []
  return Array.from(document.querySelectorAll('#chat-box .msg-row')).filter(row => normalizeSearchText(searchableTextOf(row)).includes(needle))
}

function clearChatSearchMarks() {
  document.querySelectorAll('#chat-box .search-hit, #chat-box .search-current').forEach(el => el.classList.remove('search-hit', 'search-current'))
}

// Beim Wechsel von Treffer zu Treffer gleitet der Chat dorthin, statt zu springen (außer das Gerät hat Bewegung reduziert)
function glideBehavior() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
}

function showChatSearchResult() {
  const countEl = document.getElementById('chat-search-count')
  const query = document.getElementById('chat-search-input').value.trim()
  clearChatSearchMarks()
  chatSearchMatches.forEach(row => row.classList.add('search-hit'))

  if (chatSearchMatches.length === 0) {
    countEl.textContent = query ? 'Kein Treffer' : ''
    return
  }
  const current = chatSearchMatches[chatSearchIndex]
  current.classList.add('search-current')
  current.scrollIntoView({ behavior: glideBehavior(), block: 'center' })
  countEl.textContent = (chatSearchIndex + 1) + ' / ' + chatSearchMatches.length
}

function runChatSearch() {
  const query = document.getElementById('chat-search-input').value
  chatSearchMatches = findChatSearchMatches(query)
  chatSearchIndex = chatSearchMatches.length - 1 // neuester Treffer zuerst
  showChatSearchResult()
}

function onChatSearchInput() {
  clearTimeout(chatSearchTimer)
  chatSearchTimer = setTimeout(runChatSearch, 150)
}

// Richtung -1 = ältere Nachricht, +1 = neuere
function stepChatSearch(direction) {
  if (chatSearchMatches.length === 0) return
  chatSearchIndex = (chatSearchIndex + direction + chatSearchMatches.length) % chatSearchMatches.length
  showChatSearchResult()
}

function onChatSearchKey(event) {
  if (event.key === 'Escape') {
    toggleChatSearch()
  } else if (event.key === 'Enter') {
    event.preventDefault()
    if (document.getElementById('chat-search-input').value.trim() && chatSearchMatches.length === 0) runChatSearch()
    stepChatSearch(event.shiftKey ? 1 : -1)
  }
}

function closeChatSearch() {
  clearTimeout(chatSearchTimer)
  const bar = document.getElementById('chat-search-bar')
  if (!bar) return
  bar.style.display = 'none'
  document.getElementById('chat-search-input').value = ''
  document.getElementById('chat-search-count').textContent = ''
  chatSearchMatches = []
  chatSearchIndex = -1
  clearChatSearchMarks()
}

function toggleChatSearch() {
  const bar = document.getElementById('chat-search-bar')
  if (bar.style.display === 'none') {
    bar.style.display = ''
    document.getElementById('chat-search-input').focus()
  } else {
    closeChatSearch()
  }
}

// ===== Knopf "nach unten" =====
// Erscheint, sobald man im Chat ein Stück nach oben gescrollt hat. Kommen währenddessen neue Nachrichten, steht deren
// Anzahl am Knopf. Er hängt per "fixed" über dem Chatfenster und wird bei jedem Scrollen oder Drehen neu platziert.
let suppressMissedCount = false
let missedWhileScrolledUp = 0
let scrollDownBtn = null
let scrollDownBadge = null

function noteMissedMessage() {
  missedWhileScrolledUp++
  updateScrollDownButton()
}

function resetMissedCount() {
  missedWhileScrolledUp = 0
  updateScrollDownButton()
}

function updateScrollDownButton() {
  if (!scrollDownBtn) return
  const chatBox = document.getElementById('chat-box')
  const rect = chatBox.getBoundingClientRect()
  const distance = chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight
  const visible = rect.height > 0 && distance > 240

  if (distance < 80) missedWhileScrolledUp = 0 // wieder unten angekommen
  scrollDownBtn.classList.toggle('visible', visible)
  if (!visible) return

  scrollDownBtn.style.right = Math.max(8, window.innerWidth - rect.right + 12) + 'px'
  scrollDownBtn.style.bottom = Math.max(8, window.innerHeight - rect.bottom + 12) + 'px'
  scrollDownBadge.textContent = missedWhileScrolledUp > 99 ? '99+' : String(missedWhileScrolledUp)
  scrollDownBadge.style.display = missedWhileScrolledUp > 0 ? '' : 'none'
}

function initScrollDownButton() {
  const chatBox = document.getElementById('chat-box')
  scrollDownBtn = document.createElement('button')
  scrollDownBtn.type = 'button'
  scrollDownBtn.className = 'scroll-down-btn'
  scrollDownBtn.setAttribute('aria-label', 'Nach unten zu den neuesten Nachrichten')
  scrollDownBtn.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg><span class="scroll-down-badge" style="display: none;"></span>'
  scrollDownBadge = scrollDownBtn.querySelector('.scroll-down-badge')
  document.body.appendChild(scrollDownBtn)

  scrollDownBtn.addEventListener('click', () => {
    chatBox.scrollTo({ top: chatBox.scrollHeight, behavior: 'smooth' })
  })
  chatBox.addEventListener('scroll', updateScrollDownButton, { passive: true })
  window.addEventListener('resize', updateScrollDownButton)
  // Wird das Chatfenster ausgeblendet (zurück zur Liste), verschwindet auch der Knopf
  if (window.IntersectionObserver) new IntersectionObserver(updateScrollDownButton).observe(chatBox)
}

initScrollDownButton()

// ===== Stummschalten und Kontextmenü der Chatliste =====
// Stummgeschaltet werden können die Hauptgruppe, Jungs, Mädels und eigene Gruppen (Tabelle muted_chats, jede Person sieht
// und ändert nur ihre eigenen Zeilen). Der Server (send-push) schickt dann keine Push-Meldung mehr; hier im Browser
// bleiben Ton und Zahl auf dem App-Symbol aus. Der Admin bekommt ohnehin nie Ton oder Push und hat den Eintrag nicht.
let mutedChatKeys = new Set()
let mutedChatsLoadedAt = 0

const DM_KEY_PATTERN = /^dm:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isMutableChatKey(key) {
  return key === 'main' || key === 'junge' || key === 'maedchen' || (typeof key === 'string' && (key.startsWith('grp_') || DM_KEY_PATTERN.test(key)))
}

function isChatMuted(key) {
  return !!key && mutedChatKeys.has(key)
}

async function loadMutedChats(force) {
  if (!currentUser || isAdmin()) {
    mutedChatKeys = new Set()
    return
  }
  if (!force && Date.now() - mutedChatsLoadedAt < 30000) return
  const { data, error } = await supabaseClient.from('muted_chats').select('chat_key').eq('user_id', currentUser.id)
  if (!currentUser) return
  mutedChatsLoadedAt = Date.now()
  if (error) return // Tabelle gibt es noch nicht (SQL noch nicht ausgeführt): dann ist nichts stummgeschaltet
  mutedChatKeys = new Set((data || []).map(r => r.chat_key))
}

async function toggleChatMute(key) {
  if (!currentUser || isAdmin() || !isMutableChatKey(key)) return
  const muteNow = !mutedChatKeys.has(key)
  const { error } = muteNow
    ? await supabaseClient.from('muted_chats').insert({ user_id: currentUser.id, chat_key: key })
    : await supabaseClient.from('muted_chats').delete().eq('user_id', currentUser.id).eq('chat_key', key)

  if (error && !(muteNow && error.code === '23505')) { // 23505: war schon stummgeschaltet (anderes Gerät) - dann passt es ja
    showToast('Das hat nicht geklappt: ' + error.message)
    return
  }
  if (muteNow) mutedChatKeys.add(key)
  else mutedChatKeys.delete(key)
  mutedChatsLoadedAt = Date.now()
  renderChatList()
  showToast(muteNow ? (key.startsWith('dm:') ? 'Chat stummgeschaltet.' : 'Gruppe stummgeschaltet.') : 'Stummschaltung aufgehoben.', 'success')
}

// Welche Einträge das Menü für diesen Chat hat (leer = gar kein Menü)
function chatMenuItemsFor(key) {
  const items = []
  if (!currentUser || !isMutableChatKey(key)) return items
  if (!isAdmin()) {
    items.push({
      label: isChatMuted(key) ? 'Stummschaltung aufheben' : (key.startsWith('dm:') ? 'Chat stummschalten' : 'Gruppe stummschalten'),
      run: () => toggleChatMute(key)
    })
  }
  if (key.startsWith('grp_')) {
    const groupId = key.slice(4)
    const group = chatGroups[groupId]
    if (group) {
      items.push({ label: 'Gruppe verlassen', danger: true, run: () => leaveGroupFromList(groupId) })
      if (isGroupAdmin(group)) {
        items.push({ label: 'Gruppe löschen', danger: true, run: () => deleteGroupFromList(groupId) })
      }
    }
  }
  return items
}

let chatMenuEl = null
let chatMenuLi = null
let chatMenuOpenedAt = 0
let suppressChatClickUntil = 0

function closeChatMenu() {
  if (chatMenuEl) chatMenuEl.remove()
  if (chatMenuLi) chatMenuLi.classList.remove('menu-open')
  chatMenuEl = null
  chatMenuLi = null
}

function openChatMenu(li, x, y) {
  const key = li.dataset.chatKey
  const items = chatMenuItemsFor(key)
  if (items.length === 0) return false
  closeChatMenu()

  const menu = document.createElement('div')
  menu.className = 'msg-menu chat-menu'
  menu.setAttribute('role', 'menu')
  items.forEach(item => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'msg-menu-item' + (item.danger ? ' danger' : '')
    btn.setAttribute('role', 'menuitem')
    btn.textContent = item.label
    btn.addEventListener('click', (event) => {
      event.stopPropagation()
      if (Date.now() - chatMenuOpenedAt < 350) return // der Finger vom langen Drücken soll nichts auslösen
      closeChatMenu()
      item.run()
    })
    menu.appendChild(btn)
  })
  document.body.appendChild(menu)

  const margin = 8
  const size = menu.getBoundingClientRect()
  const left = Math.min(Math.max(x, margin), window.innerWidth - size.width - margin)
  const top = Math.min(Math.max(y, margin), window.innerHeight - size.height - margin)
  menu.style.left = left + 'px'
  menu.style.top = top + 'px'

  li.classList.add('menu-open')
  chatMenuEl = menu
  chatMenuLi = li
  chatMenuOpenedAt = Date.now()
  return true
}

function initChatListMenu() {
  const list = document.getElementById('chat-list')
  const LONG_PRESS_MS = 450
  let timer = null
  let pressLi = null
  let startX = 0
  let startY = 0
  let fired = false

  const cancelPress = () => {
    clearTimeout(timer)
    timer = null
    pressLi = null
  }
  const itemOf = (event) => event.target.closest ? event.target.closest('.chat-list-item') : null

  // Rechtsklick am PC (und die Menütaste der Tastatur)
  list.addEventListener('contextmenu', (event) => {
    const li = itemOf(event)
    if (!li) return
    if (chatMenuEl && chatMenuLi === li && Date.now() - chatMenuOpenedAt < 1000) { // Handy: kam gerade schon per langem Drücken
      event.preventDefault()
      return
    }
    cancelPress()
    const x = event.clientX || li.getBoundingClientRect().left + 24
    const y = event.clientY || li.getBoundingClientRect().top + 24
    if (openChatMenu(li, x, y)) event.preventDefault() // ohne Menü-Einträge bleibt das normale Browser-Menü
  })

  // Langes Gedrückthalten am Handy
  list.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse') return
    const li = itemOf(event)
    if (!li || chatMenuItemsFor(li.dataset.chatKey).length === 0) return
    cancelPress()
    pressLi = li
    startX = event.clientX
    startY = event.clientY
    fired = false
    timer = setTimeout(() => {
      timer = null
      if (!pressLi) return
      if (openChatMenu(pressLi, startX, startY + 12)) {
        fired = true
        if (navigator.vibrate) navigator.vibrate(15)
      }
    }, LONG_PRESS_MS)
  })
  list.addEventListener('pointermove', (event) => {
    if (timer && Math.hypot(event.clientX - startX, event.clientY - startY) > 10) cancelPress()
  })
  ;['pointerup', 'pointercancel'].forEach(name => list.addEventListener(name, () => {
    cancelPress()
    if (fired) {
      fired = false
      suppressChatClickUntil = Date.now() + 500 // das Loslassen nach dem langen Drücken soll den Chat nicht öffnen
    }
  }))

  // Klick abfangen, bevor ihn der Listeneintrag bekommt
  list.addEventListener('click', (event) => {
    if (Date.now() < suppressChatClickUntil) {
      event.stopPropagation()
      event.preventDefault()
    }
  }, true)

  // Menü schließen: Klick/Tipp daneben (der Klick selbst wird verschluckt), Scrollen, Escape, Fenster verlassen
  document.addEventListener('pointerdown', (event) => {
    if (!chatMenuEl || chatMenuEl.contains(event.target)) return
    closeChatMenu()
    suppressChatClickUntil = Date.now() + 400
  }, true)
  document.addEventListener('scroll', () => { if (chatMenuEl && Date.now() - chatMenuOpenedAt > 400) closeChatMenu() }, true)
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeChatMenu() })
  window.addEventListener('resize', closeChatMenu)
  window.addEventListener('blur', closeChatMenu)
}

initChatListMenu()

// ===== Scroll-Balken: nur beim Scrollen sichtbar, danach weich ausgeblendet =====
// Scroll-Ereignisse bubblen nicht, deshalb hört ein Listener in der Capture-Phase mit. Das scrollende Element bekommt
// --sb-alpha = 1 (das CSS zeichnet den Balken damit). Nach einer kurzen Pause wird der Wert in einer Animation auf 0
// heruntergeblendet, weil Browser Scrollbalken nicht selbst überblenden können.
const SCROLLBAR_HOLD_MS = 600  // so lange bleibt der Balken nach dem letzten Scrollen voll sichtbar
const SCROLLBAR_FADE_MS = 900  // so lange dauert das Ausblenden
const scrollbarFades = new WeakMap()

function startScrollbarFade(target, state) {
  const startedAt = performance.now()
  const step = (now) => {
    const progress = Math.min(1, (now - startedAt) / SCROLLBAR_FADE_MS)
    if (progress >= 1) {
      target.style.removeProperty('--sb-alpha')
      state.frame = 0
      return
    }
    const eased = progress * progress * (3 - 2 * progress) // weicher Anfang und weiches Ende
    target.style.setProperty('--sb-alpha', String((1 - eased).toFixed(3)))
    state.frame = requestAnimationFrame(step)
  }
  state.frame = requestAnimationFrame(step)
}

document.addEventListener('scroll', (event) => {
  const target = event.target === document ? document.documentElement : event.target
  if (!target || target.nodeType !== 1) return
  let state = scrollbarFades.get(target)
  if (!state) {
    state = { timer: null, frame: 0 }
    scrollbarFades.set(target, state)
  }
  clearTimeout(state.timer)
  cancelAnimationFrame(state.frame)
  target.style.setProperty('--sb-alpha', '1')
  state.timer = setTimeout(() => startScrollbarFade(target, state), SCROLLBAR_HOLD_MS)
}, { capture: true, passive: true })

// ===== Geburtsdatum, Profil und Mitgliederliste =====
// Das Geburtsdatum steht in profiles.birthdate und ist für alle Mitglieder sichtbar. Eingetragen wird es genau einmal:
// die Datenbankfunktion set_my_birthdate füllt nur eine leere Stelle, ein gespeichertes Datum kann man selbst nicht mehr
// ändern. Die E-Mail-Adresse steht in auth.users und kommt nur für den Admin über die Edge Function "get-user-email".
const BIRTH_MIN_AGE = 3    // jünger ist unrealistisch (meist ein Tippfehler im Jahr)
const BIRTH_MAX_AGE = 100  // älter ebenfalls
let birthdateSaving = false

function pad2(n) {
  return String(n).padStart(2, '0')
}

function toISODate(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
}

function isoDateYearsAgo(years) {
  const d = new Date()
  d.setFullYear(d.getFullYear() - years)
  return toISODate(d)
}

// "2013-05-12" -> "12.05.2013"
function formatBirthdate(iso) {
  const [y, m, d] = iso.split('-')
  return d + '.' + m + '.' + y
}

function ageFromBirthdate(iso) {
  const [y, m, d] = iso.split('-').map(Number)
  const now = new Date()
  let age = now.getFullYear() - y
  if (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d)) age--
  return age
}

// Gibt einen Fehlertext zurück, oder null wenn das Datum in Ordnung ist
function birthdateError(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return 'Bitte gib dein Geburtsdatum ein.'
  const [y, m, d] = value.split('-').map(Number)
  const check = new Date(y, m - 1, d)
  if (check.getFullYear() !== y || check.getMonth() !== m - 1 || check.getDate() !== d) return 'Dieses Datum gibt es nicht.'
  if (value > toISODate(new Date())) return 'Das Datum liegt in der Zukunft.'
  if (value > isoDateYearsAgo(BIRTH_MIN_AGE) || value < isoDateYearsAgo(BIRTH_MAX_AGE)) {
    return 'Dieses Datum ist nicht möglich. Bitte prüfe es noch einmal.'
  }
  return null
}

// Fehlt das Geburtsdatum? Der Admin muss keins eintragen. "'birthdate' in ..." sorgt dafür, dass niemand ausgesperrt
// wird, solange die Spalte in der Datenbank noch nicht angelegt ist.
function needsBirthdate() {
  return !!currentProfile && !isAdmin() && 'birthdate' in currentProfile && !currentProfile.birthdate
}

function ensureBirthdate() {
  if (!needsBirthdate()) return
  const modal = document.getElementById('birthdate-modal')
  if (modal.style.display === 'flex') return
  document.getElementById('birthdate-input').value = ''
  ;['day', 'month', 'year'].forEach(part => { document.getElementById('birthdate-' + part).value = '' })
  renderBirthYearChips()
  hideBirthdateError()
  document.getElementById('birthdate-save-btn').disabled = true
  modal.style.display = 'flex'
  setTimeout(() => document.getElementById('birthdate-day').focus(), 50) // Zahlentastatur sofort offen: Tag, Monat, Jahr
}

// Eingabe in drei Feldern (Tag, Monat, Jahr) mit Zahlentastatur. Nach Tag und Monat springt der Cursor von selbst weiter.
function onBirthdatePartInput(part) {
  const fields = {
    day: document.getElementById('birthdate-day'),
    month: document.getElementById('birthdate-month'),
    year: document.getElementById('birthdate-year')
  }
  const el = fields[part]
  el.value = el.value.replace(/\D/g, '')
  // Ist schon klar, dass es nur eine Ziffer sein kann (Tag ab 4, Monat ab 2), wird die Null davor ergänzt: "5" wird "05"
  if (part === 'day' && el.value.length === 1 && Number(el.value) > 3) el.value = '0' + el.value
  if (part === 'month' && el.value.length === 1 && Number(el.value) > 1) el.value = '0' + el.value
  if (part === 'day' && el.value.length >= 2) fields.month.focus()
  if (part === 'month' && el.value.length >= 2) fields.year.focus()
  updateBirthdateValue()
}

// Rück-Taste in einem leeren Feld: zurück ins vorherige Feld
function onBirthdateKey(event, part) {
  if (event.key !== 'Backspace' || event.target.value !== '') return
  document.getElementById(part === 'year' ? 'birthdate-month' : 'birthdate-day').focus()
}

// Setzt aus den drei Feldern das Datum zusammen (JJJJ-MM-TT) und prüft es wie vorher
function updateBirthdateValue() {
  const day = document.getElementById('birthdate-day').value
  const month = document.getElementById('birthdate-month').value
  const year = document.getElementById('birthdate-year').value
  const complete = day !== '' && month !== '' && year.length === 4
  document.getElementById('birthdate-input').value = complete ? year + '-' + pad2(month) + '-' + pad2(day) : ''
  onBirthdateInput()
}

// Schnellwahl für das Jahr: die Jahrgänge, die in der Jungschar am häufigsten sind (13 bis 16 Jahre alt)
function renderBirthYearChips() {
  const box = document.getElementById('birthdate-years')
  box.innerHTML = ''
  const label = document.createElement('span')
  label.textContent = 'Jahr antippen:'
  box.appendChild(label)
  const thisYear = new Date().getFullYear()
  for (let year = thisYear - 16; year <= thisYear - 13; year++) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'birthdate-year-chip'
    chip.textContent = String(year)
    chip.addEventListener('click', () => {
      document.getElementById('birthdate-year').value = String(year)
      updateBirthdateValue()
      const day = document.getElementById('birthdate-day')
      const month = document.getElementById('birthdate-month')
      if (day.value === '') day.focus()
      else if (month.value === '') month.focus()
    })
    box.appendChild(chip)
  }
}

function showBirthdateError(text) {
  const el = document.getElementById('birthdate-error')
  el.textContent = text
  el.style.display = ''
}

function hideBirthdateError() {
  const el = document.getElementById('birthdate-error')
  el.textContent = ''
  el.style.display = 'none'
}

// Bei jeder Eingabe: Fehler zeigen und "Speichern" erst freigeben, wenn das Datum gültig ist
function onBirthdateInput() {
  const value = document.getElementById('birthdate-input').value
  const problem = value ? birthdateError(value) : null
  if (problem) showBirthdateError(problem)
  else hideBirthdateError()
  document.getElementById('birthdate-save-btn').disabled = !value || !!problem || birthdateSaving
}

function closeBirthdateModal() {
  document.getElementById('birthdate-modal').style.display = 'none'
}

async function saveBirthdate() {
  if (birthdateSaving) return
  const value = document.getElementById('birthdate-input').value
  const problem = birthdateError(value)
  if (problem) {
    showBirthdateError(problem)
    return
  }
  hideBirthdateError()

  const ok = await askConfirm(
    'Dein Geburtsdatum ist der ' + formatBirthdate(value) + '. Das kannst du später nicht mehr selbst ändern. Stimmt das?',
    { okText: 'Ja, speichern', cancelText: 'Ändern' }
  )
  if (!ok) return

  birthdateSaving = true
  const btn = document.getElementById('birthdate-save-btn')
  btn.disabled = true
  const { error } = await supabaseClient.rpc('set_my_birthdate', { p_birthdate: value })
  birthdateSaving = false
  onBirthdateInput()

  if (error) {
    showBirthdateError(error.message || 'Speichern hat nicht geklappt. Bitte versuche es noch einmal.')
    return
  }

  currentProfile.birthdate = value
  if (currentUser && profileCache[currentUser.id]) profileCache[currentUser.id].birthdate = value
  closeBirthdateModal()
  showToast('Geburtsdatum gespeichert.', 'success')
  showBirthdayAnnouncement()
}

// ----- Profil einer Person (Einzelchat-Name oder Eintrag in der Mitgliederliste) -----
function addProfileRow(container, label) {
  const row = document.createElement('div')
  row.className = 'profile-row'
  const labelEl = document.createElement('span')
  labelEl.className = 'profile-row-label'
  labelEl.textContent = label
  const valueEl = document.createElement('span')
  valueEl.className = 'profile-row-value'
  row.append(labelEl, valueEl)
  container.appendChild(row)
  return valueEl
}

function setProfileValue(el, text, muted) {
  el.textContent = text
  el.classList.toggle('empty', !!muted)
}

// Zwei Zeilen im Profil: Geburtsdatum und Alter
function setBirthdateValue(birthEl, ageEl, iso) {
  if (iso) {
    setProfileValue(birthEl, formatBirthdate(iso), false)
    setProfileValue(ageEl, ageFromBirthdate(iso) + ' Jahre', false)
  } else {
    setProfileValue(birthEl, 'Noch nicht eingetragen', true)
    setProfileValue(ageEl, '–', true)
  }
}

// Füllt eine Info-Karte mit Geburtsdatum, Alter und (nur für den Admin) E-Mail-Adresse
function fillProfileInfo(rows, userId, myRequest) {
  const info = profileCache[userId] || {}
  rows.innerHTML = ''
  // Der Admin hat kein Geburtsdatum (und braucht keins): dann gibt es die Zeilen Geburtsdatum und Alter gar nicht
  const showBirth = info.role !== 'admin'
  const birthEl = showBirth ? addProfileRow(rows, 'Geburtsdatum') : null
  const ageEl = showBirth ? addProfileRow(rows, 'Alter') : null
  if (showBirth) setBirthdateValue(birthEl, ageEl, info.birthdate)

  // E-Mail-Adresse: die eigene steht direkt da, die der anderen wird vom Server geholt
  // (Admin über die Edge Function, alle anderen über die Datenbankfunktion get_member_email)
  if (currentUser && userId === currentUser.id && currentUser.email) {
    setProfileValue(addProfileRow(rows, 'E-Mail-Adresse'), currentUser.email, false)
  } else if (currentUser) {
    const emailEl = addProfileRow(rows, 'E-Mail-Adresse')
    setProfileValue(emailEl, 'Lädt …', true)
    loadProfileEmail(userId, myRequest, emailEl)
  }

  if (showBirth) refreshProfileBirthdate(userId, myRequest, birthEl, ageEl)
}

// Frisch nachladen: die Person könnte ihr Geburtsdatum erst nach dem Start dieser App eingetragen haben
async function refreshProfileBirthdate(userId, myRequest, birthEl, ageEl) {
  const { data } = await supabaseClient.from('profiles').select('birthdate').eq('id', userId).single()
  if (!data || myRequest !== profileRequestId) return
  const fresh = data.birthdate || null
  if (profileCache[userId]) profileCache[userId].birthdate = fresh
  setBirthdateValue(birthEl, ageEl, fresh)
}

function openProfile(userId) {
  if (!userId) return
  const myRequest = ++profileRequestId
  const info = profileCache[userId] || {}
  const name = info.name || 'Ohne Namen'

  const avatar = document.getElementById('profile-avatar')
  avatar.style.background = avatarColor(userId); avatar.dataset.uid = userId
  avatar.textContent = initialsOf(name)
  avatar.classList.toggle('birthday', hasBirthdayToday(userId))
  avatar.classList.add('avatar-clickable')
  avatar.title = 'Bild ansehen'
  avatar.onclick = () => openAvatarViewer(userId)
  document.getElementById('profile-name').textContent = name + birthdayMark(userId)
  const pill = document.getElementById('profile-birthday')
  pill.style.display = hasBirthdayToday(userId) ? '' : 'none'
  if (hasBirthdayToday(userId)) pill.textContent = '🎉 Hat heute Geburtstag'

  fillProfileInfo(document.getElementById('profile-rows'), userId, myRequest)
  // Profilbild melden: nur bei fremden Personen mit Bild, und nicht als Admin
  profileReportTarget = userId
  const reportBtn = document.getElementById('profile-report-btn')
  if (reportBtn) reportBtn.style.display = (!!avatarVersionOf(userId) && currentUser && userId !== currentUser.id && !isAdmin()) ? '' : 'none'
  document.getElementById('profile-modal').style.display = 'flex'
}

// Ein unpassendes Profilbild melden: landet bei der Verwaltung unter "Rückmeldungen", der Admin kann das Bild dort entfernen
let profileReportTarget = null
async function reportProfilePicture() {
  const id = profileReportTarget
  if (!id || !currentUser) return
  const name = (profileCache[id] && profileCache[id].name) || 'Unbekannt'
  if (!(await askConfirm('Das Profilbild von ' + name + ' dem Admin melden?', { okText: 'Melden', cancelText: 'Abbrechen' }))) return
  const { error } = await supabaseClient.rpc('send_feedback', {
    p_kind: 'problem',
    p_person_name: null,
    p_person_email: null,
    p_message: 'Profilbild gemeldet: ' + name + ' (Nutzer-ID ' + id + ')'
  })
  if (error) { showToast(error.message || 'Melden hat nicht geklappt.'); return }
  showToast('Danke, der Admin schaut sich das Bild an.', 'success')
  const btn = document.getElementById('profile-report-btn')
  if (btn) btn.style.display = 'none'
}

async function loadProfileEmail(userId, myRequest, el) {
  let email = profileEmailCache[userId]
  if (!email) {
    let found = null
    if (isAdmin()) {
      const { data, error } = await supabaseClient.functions.invoke('get-user-email', { body: { userId } })
      if (error) console.error('E-Mail konnte nicht geladen werden:', await readFunctionError(error))
      found = !error && data && data.email ? data.email : null
    } else {
      const { data, error } = await supabaseClient.rpc('get_member_email', { p_user_id: userId })
      if (error) console.error('E-Mail konnte nicht geladen werden:', error.message)
      found = !error && typeof data === 'string' && data ? data : null
    }
    if (myRequest !== profileRequestId) return
    if (!found) {
      setProfileValue(el, 'Nicht verfügbar', true)
      return
    }
    email = found
    profileEmailCache[userId] = email
  }
  if (myRequest !== profileRequestId) return
  setProfileValue(el, email, false)
}

function closeProfileModal() {
  profileRequestId++
  document.getElementById('profile-modal').style.display = 'none'
}

// ----- Mitgliederliste einer Gruppe -----
// Hauptgruppe: alle Mitglieder. Jungs / Mädels: nur die jeweilige Gruppe. Admin, Gesperrte und noch nicht
// angenommene Einladungen stehen nicht darin (genau wie bei den Empfängern einer Nachricht).
function memberIdsOfCurrentGroup() {
  if (currentRoom && currentRoom.groupId) return customGroupMemberIds(currentRoom.groupId)
  const key = (currentRoom && currentRoom.groupKey) || 'main'
  return Object.entries(profileCache)
    .filter(([, info]) => info.role !== 'admin' && !info.blocked && info.active !== false && (key === 'main' || info.gender === key))
    .map(([id]) => id)
}

function renderMembersList() {
  updateMembersModalButtons()
  const nameOf = id => (profileCache[id] && profileCache[id].name) || 'Ohne Namen'
  const ids = memberIdsOfCurrentGroup().sort((a, b) => nameOf(a).localeCompare(nameOf(b), 'de', { sensitivity: 'base' }))

  document.getElementById('members-count').textContent = ids.length
  const list = document.getElementById('members-list')
  list.innerHTML = ''

  if (ids.length === 0) {
    const empty = document.createElement('li')
    empty.className = 'info-empty'
    empty.textContent = 'Noch keine Mitglieder.'
    list.appendChild(empty)
    return
  }

  ids.forEach(id => {
    const name = nameOf(id)
    const li = document.createElement('li')
    li.className = 'reactions-item members-item'

    const avatar = document.createElement('div')
    avatar.className = 'reaction-avatar' + (hasBirthdayToday(id) ? ' birthday' : '')
    avatar.style.background = avatarColor(id); avatar.dataset.uid = id
    avatar.textContent = initialsOf(name)

    const text = document.createElement('div')
    text.className = 'reactions-item-text'
    const nameEl = document.createElement('span')
    nameEl.className = 'reactions-item-name'
    nameEl.textContent = name + birthdayMark(id)
    text.appendChild(nameEl)
    const labels = []
    if (currentUser && id === currentUser.id) labels.push('Du')
    const customGroup = currentRoom && currentRoom.groupId ? chatGroups[currentRoom.groupId] : null
    if (customGroup && (customGroup.admins || []).includes(id)) labels.push('Admin')
    if (labels.length > 0) {
      const hint = document.createElement('span')
      hint.className = 'reactions-item-hint'
      hint.textContent = labels.join(' · ')
      text.appendChild(hint)
    }

    li.append(avatar, text)
    li.addEventListener('click', () => openProfile(id))
    list.appendChild(li)
  })
}

function isMembersModalOpen() {
  return document.getElementById('members-modal').style.display === 'flex'
}

function openMembersModal() {
  if (!currentRoom || currentRoom.type !== 'group') return
  renderMembersList()
  document.getElementById('members-modal').style.display = 'flex'
  if (currentRoom.groupId) loadChatGroups(true).then(() => { if (isMembersModalOpen()) renderMembersList() })
  // Wer erst nach dem Start dieser App dazugekommen ist, soll auch schon drinstehen
  loadProfileCache().then(() => {
    if (isMembersModalOpen() && currentRoom && currentRoom.type === 'group') renderMembersList()
  })
}

function closeMembersModal() {
  document.getElementById('members-modal').style.display = 'none'
}

function closeProfileModals() {
  closeBirthdayModal()
  closeBirthdateModal()
  closeProfileModal()
  closeMembersModal()
}

// ----- Tipp auf den Namen oben im Chat -----
function updateConversationTitleTap() {
  const el = document.getElementById('conversation-title')
  const tappable = !!currentRoom && (currentRoom.type === 'group' || currentRoom.type === 'dm' || currentRoom.type === 'dm-view')
  el.classList.toggle('tappable', tappable)
  if (tappable) {
    el.setAttribute('role', 'button')
    el.tabIndex = 0
  } else {
    el.removeAttribute('role')
    el.removeAttribute('tabindex')
  }
}

// Admin im Einzelchat zweier anderer Personen: erst wählen, wessen Profil (Geburtsdatum, E-Mail ...) aufgehen soll
async function openAdminDmViewProfile() {
  const a = currentRoom.userA
  const b = currentRoom.userB
  const nameOf = id => (profileCache[id] && profileCache[id].name) || 'Ohne Namen'
  const picked = await askChoice('Wessen Profil möchtest du sehen?', [
    { value: a, label: nameOf(a), kind: 'primary' },
    { value: b, label: nameOf(b), kind: 'primary' },
    { value: null, label: 'Abbrechen', kind: 'cancel' }
  ])
  if (picked) openProfile(picked)
}

function onConversationTitleClick() {
  if (!currentRoom) return
  if (currentRoom.type === 'group') openMembersModal()
  else if (currentRoom.type === 'dm') openProfile(currentRoom.userId)
  else if (currentRoom.type === 'dm-view') openAdminDmViewProfile()
}

document.getElementById('conversation-title').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    onConversationTitleClick()
  }
})

// Escape schließt Profil bzw. Mitgliederliste (das Geburtsdatum-Fenster bewusst nicht)
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || document.querySelector('.confirm-overlay')) return
  if (document.getElementById('profile-modal').style.display === 'flex') closeProfileModal()
  else if (isMembersModalOpen()) closeMembersModal()
})

// ===== Klick auf eine Benachrichtigung: den passenden Chat öffnen =====
// Der Service Worker meldet den Klick (push-open) oder startet die App mit ?push=1&chat=SCHLÜSSEL. Kennt die
// Benachrichtigung ihren Chat (chatKey: "main", "junge", "maedchen", "dm:<Nutzer-ID>" oder "feedback:<ID>" für eine Admin-Antwort), wird genau er geöffnet;
// sonst der Chat mit der neuesten ungelesenen Nachricht.
let pendingPushOpen = null

;(function readPushParams() {
  const params = new URLSearchParams(window.location.search)
  if (params.get('push') !== '1') return
  pendingPushOpen = { chatKey: params.get('chat') || null }
  params.delete('push')
  params.delete('chat')
  const rest = params.toString()
  history.replaceState(null, '', window.location.pathname + (rest ? '?' + rest : '') + window.location.hash)
})()

function openChatByKey(key) {
  if (!key || !currentUser || !currentProfile || isAdmin()) return false
  if (key === 'main') {
    openGroupChat()
    return true
  }
  if (key === 'junge' && currentProfile.gender === 'junge') {
    openGenderGroup('junge', 'Jungs')
    return true
  }
  if (key === 'maedchen' && currentProfile.gender === 'maedchen') {
    openGenderGroup('maedchen', 'Mädels')
    return true
  }
  if (key.startsWith('grp_')) {
    const groupId = key.slice(4)
    if (!chatGroups[groupId]) return false
    openCustomGroup(groupId)
    return true
  }
  if (key.startsWith('dm:')) {
    const id = key.slice(3)
    const info = profileCache[id]
    if (!info || id === currentUser.id) return false
    openDirectChat(id, info.name)
    return true
  }
  return false
}

function newestUnreadChatKey() {
  let best = null
  let bestTime = -1
  const consider = (key, preview) => {
    if (!(unreadFor(key) > 0)) return
    const time = preview ? new Date(preview.created_at).getTime() : 0
    if (time > bestTime) {
      best = key
      bestTime = time
    }
  }
  ;['main', 'junge', 'maedchen'].forEach(key => consider(key, groupPreviews[key]))
  Object.keys(dmPreviews).forEach(id => consider('dm:' + id, dmPreviews[id]))
  Object.keys(chatGroups).forEach(id => consider(customGroupKey(id), groupPreviews[customGroupKey(id)]))
  return best
}

async function handlePushOpen(chatKey) {
  // App noch nicht fertig geladen oder noch nicht angemeldet: nach dem Anmelden erledigen
  if (!currentUser || !currentProfile) {
    pendingPushOpen = { chatKey: chatKey || null }
    return
  }
  if (isAdmin()) {
    // Benachrichtigung des Admins angetippt: den passenden Bereich in den Aufgaben öffnen
    const target = { 'admin:reports': 'reports', 'admin:feedback': 'feedback', 'admin:requests': 'requests' }[chatKey]
    if (target) openAdminSection('aufgaben', { item: target })
    return
  }
  if (chatKey && chatKey.startsWith('feedback:')) {
    openFeedbackFromPush(chatKey.slice('feedback:'.length))
    return
  }
  if (chatKey && openChatByKey(chatKey)) {
    syncAfterPushOpen()
    return
  }

  // Gruppe oder Person noch nicht bekannt (z. B. erst neu dazugekommen): Listen auffrischen und noch einmal versuchen
  if (chatKey) {
    try {
      if (chatKey.startsWith('grp_')) await loadChatGroups(true)
      else if (chatKey.startsWith('dm:')) await loadProfileCache()
    } catch (e) { /* dann geht es unten mit dem neuesten ungelesenen Chat weiter */ }
    if (openChatByKey(chatKey)) {
      syncAfterPushOpen()
      return
    }
  }

  // Chat unbekannt: frische Zähler holen (die App lag vielleicht im Hintergrund) und den neuesten ungelesenen öffnen
  await renderChatList()
  openChatByKey(newestUnreadChatKey())
}

// Die Antwort des Admins auf eine Rückmeldung wurde angetippt: die passende Unterhaltung öffnen
async function openFeedbackFromPush(feedbackId) {
  if (!/^[\w-]{1,64}$/.test(String(feedbackId))) return
  const { data, error } = await supabaseClient
    .from('feedback')
    .select('*')
    .eq('id', feedbackId)
    .eq('user_id', currentUser.id)
    .maybeSingle()
  if (error || !data) {
    showToast('Diese Rückmeldung gibt es nicht mehr.')
    return
  }
  await openFeedbackThread(data)
}

// Direkt nach dem Aufwachen ist das Netz oft noch nicht ganz da: kurz nach dem Öffnen nochmal nach neuen Nachrichten schauen
function syncAfterPushOpen() {
  setTimeout(() => {
    if (isConversationVisible()) fetchMissedMessages().catch(e => console.error('Nachholen nach dem Banner-Klick fehlgeschlagen:', e))
  }, 2500)
}

function consumePendingPushOpen() {
  if (!pendingPushOpen) return
  const pending = pendingPushOpen
  pendingPushOpen = null
  handlePushOpen(pending.chatKey)
}

// ===== Als App installieren =====
// Beim ersten Besuch auf jedem Gerät erscheint kurz nach dem Laden ein Pop-up. Wer nicht will, findet
// "Als App installieren" danach in den Einstellungen. Ist die App schon installiert (oder läuft die Seite
// bereits als App), kommt weder das Pop-up noch der Eintrag in den Einstellungen.
const INSTALL_DISMISSED_KEY = 'installPopupDismissed' // '1' = hier nicht mehr automatisch fragen
const INSTALLED_KEY = 'appInstalled'                   // '1' = auf diesem Gerät schon installiert
let deferredInstallPrompt = null                       // Chrome/Edge/Android: das echte Installations-Fenster

// Als installierte App gibt es keinen "Neu laden"-Knopf des Browsers: dieser Eintrag in den Einstellungen lädt die Seite neu
// (holt dabei auch eine neue Version der App, falls es eine gibt)
function reloadApp() {
  // Dasselbe wie "Neu laden" im Browser (Strg+R). Die richtige Fensterhöhe sorgt das CSS (Seite hängt fest am sichtbaren Bereich).
  location.reload()
}

function isStandaloneApp() {
  return window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: fullscreen)').matches ||
    window.navigator.standalone === true
}

function isIosDevice() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) // iPad mit "Desktop-Seite"
}

function isAndroidDevice() {
  return /android/i.test(navigator.userAgent)
}

function isAppInstalledHere() {
  if (isStandaloneApp()) {
    localStorage.setItem(INSTALLED_KEY, '1') // läuft schon als App -> merken
    return true
  }
  return localStorage.getItem(INSTALLED_KEY) === '1'
}

// Chrome/Edge melden, dass die Seite installierbar ist - das Fenster dazu heben wir uns für den Klick auf
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault()
  deferredInstallPrompt = e
})

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null
  localStorage.setItem(INSTALLED_KEY, '1')
  closeInstallPopup()
  updateInstallMenu()
})

// Der Eintrag in den Einstellungen ist immer da: ist die App schon installiert, steht dort "App installiert" mit Haken
function updateInstallMenu() {
  const label = document.getElementById('menu-install-label')
  const state = document.getElementById('menu-install-state')
  if (!label || !state) return
  const installed = isAppInstalledHere()
  label.textContent = installed ? 'App installiert' : 'Als App installieren'
  state.textContent = installed ? '✓' : '›'
}

function onInstallMenuClick() {
  if (isAppInstalledHere()) {
    showToast('Die App ist schon installiert.', 'success')
  } else {
    openInstallPopup()
  }
}

function installPopupAllowed() {
  return !isAppInstalledHere() && localStorage.getItem(INSTALL_DISMISSED_KEY) !== '1'
}

// Zeigt das Pop-up automatisch, kurz nachdem die Seite geladen ist - nur auf Geräten, auf denen
// Installieren überhaupt geht (Chrome/Edge mit Installations-Fenster, iPhone/iPad, Android)
let installPopupScheduled = false
function scheduleInstallPopup() {
  if (installPopupScheduled) return // nur einmal pro Seitenaufruf, nicht bei jedem Aufruf von enterApp
  installPopupScheduled = true
  setTimeout(() => {
    if (!currentUser) return // zwischenzeitlich abgemeldet
    const settingPassword = inviteMode || recoveryMode || /type=(invite|recovery)/.test(window.location.hash)
    if (settingPassword || !installPopupAllowed()) return
    if (deferredInstallPrompt || isIosDevice() || isAndroidDevice()) openInstallPopup()
  }, 2000)
}

function openInstallPopup() {
  const textEl = document.getElementById('install-modal-text')
  const stepsEl = document.getElementById('install-steps')
  const installBtn = document.getElementById('install-confirm-btn')
  const closeBtn = document.getElementById('install-close-btn')
  if (!textEl) return

  stepsEl.innerHTML = ''
  let steps = []

  if (deferredInstallPrompt) {
    textEl.textContent = 'Installiere den JungscharChat als App. Er startet dann direkt von deinem Startbildschirm, ohne Browser-Leiste.'
    installBtn.style.display = ''
    closeBtn.textContent = 'Nicht jetzt'
  } else {
    installBtn.style.display = 'none'
    closeBtn.textContent = 'Schließen'
    if (isIosDevice()) {
      textEl.textContent = 'So legst du den JungscharChat als App auf deinen Home-Bildschirm (in Safari):'
      steps = [
        'Tippe auf das Teilen-Symbol (Quadrat mit Pfeil nach oben).',
        'Wähle „Zum Home-Bildschirm“.',
        'Tippe oben rechts auf „Hinzufügen“.'
      ]
    } else if (isAndroidDevice()) {
      textEl.textContent = 'So legst du den JungscharChat als App auf deinen Startbildschirm:'
      steps = [
        'Tippe im Browser oben rechts auf das Menü (drei Punkte).',
        'Wähle „App installieren“ oder „Zum Startbildschirm hinzufügen“.'
      ]
    } else {
      textEl.textContent = 'Klicke im Browser in der Adressleiste oder im Menü auf „Installieren“ bzw. „App installieren“. Manche Browser bieten das nicht an - am besten klappt es in Chrome oder Edge.'
    }
  }

  steps.forEach(text => {
    const li = document.createElement('li')
    li.textContent = text
    stepsEl.appendChild(li)
  })
  stepsEl.style.display = steps.length ? '' : 'none'

  document.getElementById('install-modal').style.display = 'flex'
}

function closeInstallPopup() {
  const modal = document.getElementById('install-modal')
  if (modal) modal.style.display = 'none'
}

// "Nicht jetzt" / "Schließen": hier nicht mehr automatisch fragen (in den Einstellungen geht es jederzeit)
function dismissInstallPopup() {
  localStorage.setItem(INSTALL_DISMISSED_KEY, '1')
  closeInstallPopup()
}

async function confirmInstall() {
  const promptEvent = deferredInstallPrompt
  if (!promptEvent) return
  deferredInstallPrompt = null // ein Installations-Fenster lässt sich nur einmal benutzen
  closeInstallPopup()

  promptEvent.prompt()
  const { outcome } = await promptEvent.userChoice
  if (outcome === 'accepted') {
    localStorage.setItem(INSTALLED_KEY, '1')
  } else {
    localStorage.setItem(INSTALL_DISMISSED_KEY, '1')
  }
  updateInstallMenu()
}

// ===== Zurück aus dem Hintergrund: sofort wieder verbinden und Verpasstes nachladen =====
// Im Hintergrund hält das Handy die App (und damit die Live-Verbindung) an. Kommt sie zurück,
// wird die Verbindung sofort erneuert, ohne auf den normalen Wiederverbindungs-Timer zu warten.
let hiddenSince = null
let resumeSyncing = false

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') hiddenSince = Date.now()
  else resumeSync('visible')
})
window.addEventListener('pageshow', (e) => { if (e.persisted) resumeSync('pageshow') })
window.addEventListener('online', () => resumeSync('online'))

async function resumeSync(reason) {
  if (!currentUser || resumeSyncing) return
  resumeSyncing = true
  try {
    const awayMs = hiddenSince ? Date.now() - hiddenSince : 0
    hiddenSince = null

    // 1. Die Live-Verbindung sofort wieder aufbauen, falls sie weg ist
    try {
      if (!supabaseClient.realtime.isConnected()) supabaseClient.realtime.connect()
    } catch (e) { /* kein Problem: unten werden die Kanäle ohnehin neu aufgebaut */ }

    // 2. Nach längerer Pause oder verlorenem Netz die Live-Kanäle frisch aufbauen (eine "hängende" Verbindung
    //    sieht oft noch verbunden aus, bekommt aber nichts mehr)
    if (awayMs > 15000 || reason === 'online') resubscribeRealtime()

    // 3. Neue Nachrichten, die inzwischen angekommen sind, sofort aus der Datenbank holen
    if (isConversationVisible()) await fetchMissedMessages()
  } catch (e) {
    console.error('Nachladen nach dem Zurückkehren fehlgeschlagen:', e)
  } finally {
    resumeSyncing = false
  }
}

function resubscribeRealtime() {
  if (isConversationVisible()) {
    listenForNewMessages()
    startPollListening()
    startPinListening()
  }
  startInboxChannel()
  if (listChannel) {
    stopListListening()
    listenForListUpdates()
    listenForGroupUpdates()
  }
  if (presenceChannel) {
    stopPresence()
    startPresence()
  }
}

// Holt alles, was im offenen Chat neuer ist als die zuletzt angezeigte Nachricht (ohne den Chat neu aufzubauen)
async function fetchMissedMessages() {
  const newest = Object.values(messagesById).map(m => m.created_at).filter(Boolean).sort().pop()
  if (!newest) {
    await loadMessages() // leerer Chat: einfach alles laden
    return
  }

  const room = currentRoom
  // Zwei Minuten vor der neuesten bekannten Nachricht anfangen: Eine Nachricht kann eine etwas frühere Zeit haben als die letzte
  // angezeigte, aber erst später fertig gespeichert werden. Schon angezeigte werden unten übersprungen.
  const since = new Date(new Date(newest).getTime() - 2 * 60 * 1000).toISOString()
  let query = supabaseClient
    .from(currentTable())
    .select('*, profiles!sender_id(display_name)')
    .gte('created_at', since)
    .order('created_at', { ascending: true })

  if (currentRoom.type === 'dm') {
    const me = currentUser.id
    const other = currentRoom.userId
    query = query.or(`and(sender_id.eq.${me},recipient_id.eq.${other}),and(sender_id.eq.${other},recipient_id.eq.${me})`)
  } else if (currentRoom.type === 'dm-view') {
    const a = currentRoom.userA
    const b = currentRoom.userB
    query = query.or(`and(sender_id.eq.${a},recipient_id.eq.${b}),and(sender_id.eq.${b},recipient_id.eq.${a})`)
  } else if (currentRoom.groupKey) {
    query = query.eq('group_key', currentRoom.groupKey)
  } else {
    query = query.is('group_key', null)
  }

  const { data, error } = await query
  if (error || !data || currentRoom !== room) return

  let added = 0
  for (const msg of data) {
    if (messagesById[msg.id]) continue // schon angezeigt
    if (!profileCache[msg.sender_id]) await fetchProfileName(msg.sender_id)
    if (currentRoom !== room) return // währenddessen den Chat gewechselt
    renderMessage(msg)
    added++
  }
  if (added > 0 && document.visibilityState === 'visible') markCurrentRoomRead()
  scheduleReactionRefresh() // Reaktionen, die inzwischen dazugekommen sind
}

// ===== Ton bei neuen Nachrichten (statt Windows-Banner, solange die App offen und aktiv ist) =====
// Ist die App im Vordergrund, schickt der Service Worker kein Banner, sondern sagt der Seite, dass sie
// einen kurzen Ton spielen soll: ding.mp3 mit der eingestellten Lautstärke. Fehlt die Datei, spielt ein
// kurzer, im Browser erzeugter Ton als Ersatz.
const SOUND_OFF_KEY = 'messageSoundOff'
let audioCtx = null
let lastSoundAt = 0
const SOUND_FILE = 'ding.mp3'                   // liegt neben index.html
const SOUND_VOLUME_KEY = 'messageSoundVolume'   // 0 bis 1, steht dauerhaft im LocalStorage
let soundBuffer = null
let soundBufferLoading = null
let soundFileMissing = false

function soundEnabled() {
  return localStorage.getItem(SOUND_OFF_KEY) !== '1'
}

// Browser erlauben Ton erst nach einem Klick/Tastendruck auf der Seite - das wird hier einmal abgefangen
function unlockAudio() {
  try {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)()
      loadSoundBuffer() // ding.mp3 schon mal laden, damit der erste Ton nicht wartet
    }
    if (audioCtx.state === 'suspended') audioCtx.resume()
  } catch (e) { /* Ton nicht verfügbar */ }
}
;['pointerdown', 'keydown', 'touchstart'].forEach(evt => {
  document.addEventListener(evt, unlockAudio, { passive: true })
})

function soundVolume() {
  const v = parseFloat(localStorage.getItem(SOUND_VOLUME_KEY))
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.7
}

// Die Lautstärke wirkt "im Quadrat": so klingt 50 % auch wirklich etwa halb so laut
function soundGain() {
  const v = soundVolume()
  return v * v
}

function loadSoundBuffer() {
  if (soundBuffer || soundFileMissing || !audioCtx) return Promise.resolve(soundBuffer)
  if (!soundBufferLoading) {
    soundBufferLoading = fetch(SOUND_FILE)
      .then(res => {
        if (!res.ok) throw new Error('HTTP ' + res.status)
        return res.arrayBuffer()
      })
      .then(data => new Promise((resolve, reject) => audioCtx.decodeAudioData(data, resolve, reject)))
      .then(buffer => { soundBuffer = buffer; return buffer })
      .catch(() => { soundFileMissing = true; return null })
  }
  return soundBufferLoading
}

async function playMessageSound() {
  if (!soundEnabled() || !audioCtx || audioCtx.state !== 'running') return
  if (soundVolume() <= 0) return
  const now = Date.now()
  if (now - lastSoundAt < 1500) return // nicht doppelt (Push + Live-Nachricht) und nicht wie ein Maschinengewehr
  lastSoundAt = now

  const buffer = await loadSoundBuffer()
  try {
    if (buffer) {
      const source = audioCtx.createBufferSource()
      source.buffer = buffer
      const gain = audioCtx.createGain()
      gain.gain.value = soundGain()
      source.connect(gain)
      gain.connect(audioCtx.destination)
      source.start()
    } else {
      playFallbackSound()
    }
  } catch (e) { /* Ton nicht verfügbar */ }
}

// Ersatzton, falls ding.mp3 nicht geladen werden kann: kurzes, weiches "Plopp"
function playFallbackSound() {
  const t = audioCtx.currentTime
  const master = audioCtx.createGain()
  master.gain.setValueAtTime(0.0001, t)
  master.gain.exponentialRampToValueAtTime(Math.max(0.0002, 0.4 * soundGain()), t + 0.012)
  master.gain.exponentialRampToValueAtTime(0.0001, t + 0.2)

  const soften = audioCtx.createBiquadFilter() // nimmt dem Ton die Schärfe
  soften.type = 'lowpass'
  soften.frequency.value = 4000

  master.connect(soften)
  soften.connect(audioCtx.destination)

  ;[[1, 1], [2, 0.12]].forEach(([mult, level]) => { // Grundton + ganz leiser Oberton für etwas Wärme
    const osc = audioCtx.createOscillator()
    const gain = audioCtx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(640 * mult, t)
    osc.frequency.exponentialRampToValueAtTime(1100 * mult, t + 0.07)
    gain.gain.value = level
    osc.connect(gain)
    gain.connect(master)
    osc.start(t)
    osc.stop(t + 0.22)
  })
}

// Regler in den Einstellungen (0 bis 100 %)
function updateSoundVolumeUI() {
  const slider = document.getElementById('sound-volume')
  const pct = Math.round(soundVolume() * 100)
  slider.value = pct
  slider.style.setProperty('--fill', pct + '%')
  document.getElementById('sound-volume-value').textContent = pct + ' %'
  slider.disabled = !soundEnabled()
  document.getElementById('sound-volume-row').classList.toggle('disabled', !soundEnabled())
}

function onSoundVolumeInput() {
  const pct = Number(document.getElementById('sound-volume').value)
  localStorage.setItem(SOUND_VOLUME_KEY, String(pct / 100))
  updateSoundVolumeUI()
}

// Loslassen: kurze Hörprobe mit der neuen Lautstärke
function onSoundVolumeChange() {
  unlockAudio()
  lastSoundAt = 0
  setTimeout(playMessageSound, 50)
}

function onSoundToggleChanged() {
  const on = document.getElementById('sound-toggle').checked
  localStorage.setItem(SOUND_OFF_KEY, on ? '0' : '1')
  updateSoundVolumeUI()
  if (on) {
    unlockAudio()
    lastSoundAt = 0
    setTimeout(playMessageSound, 50) // kurze Hörprobe
  }
}

document.getElementById('sound-toggle').checked = soundEnabled()
updateSoundVolumeUI()

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (!event.data) return
    if (event.data.type === 'push-sound' && !isChatMuted(event.data.tag)) playMessageSound()
    if (event.data.type === 'push-open') handlePushOpen(event.data.chatKey)
  })
}

registerServiceWorker()

applyEmojiImages(document.body)
startEmojiObserver()
init()

// ===== Einstellungen: Gruppen ein- und ausklappen =====
// Ein Tipp auf die Überschrift einer Gruppe (z. B. "Darstellung") klappt sie zu oder auf. Was man zugeklappt hat, merkt sich
// das Gerät. Ohne Speicher (localStorage nicht erlaubt) klappt alles weiter, nur das Merken fehlt.
function initSettingsCollapse() {
  const KEY = 'settingsCollapsed'
  let saved = []
  try { saved = JSON.parse(localStorage.getItem(KEY) || '[]') } catch (e) { saved = [] }
  if (!Array.isArray(saved)) saved = []

  const groups = Array.from(document.querySelectorAll('.settings-group'))
  const persist = () => {
    const collapsed = groups.filter(g => g.classList.contains('collapsed')).map(g => g.querySelector('.settings-group-title').textContent.trim())
    try { localStorage.setItem(KEY, JSON.stringify(collapsed)) } catch (e) { /* egal */ }
  }

  groups.forEach(group => {
    const title = group.querySelector('.settings-group-title')
    if (!title) return
    const setCollapsed = (collapsed) => {
      group.classList.toggle('collapsed', collapsed)
      title.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
    }
    title.setAttribute('role', 'button')
    title.tabIndex = 0
    setCollapsed(saved.includes(title.textContent.trim()))
    const toggle = () => { setCollapsed(!group.classList.contains('collapsed')); persist() }
    title.addEventListener('click', toggle)
    title.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle() } })
  })
}

initSettingsCollapse()
// ===== Handy: Seitenhöhe messen (gegen das "unten abgeschnitten" nach dem Neuladen) =====
// Direkt nach dem Laden meldet 100dvh bei manchen Handys eine falsche Höhe (Adressleiste noch da oder schon weg). Deshalb wird
// die echte Höhe gemessen und als --app-height gesetzt, beim Start mehrfach nachgemessen und bei jeder Änderung neu.
// window.innerHeight ändert sich mit der Tastatur nicht, so bleibt die Eingabezeile wie bisher.
function updateAppHeight() {
  const h = window.innerHeight
  if (h > 0) document.documentElement.style.setProperty('--app-height', h + 'px')
}
updateAppHeight()
;[100, 400, 1000, 2500].forEach(ms => setTimeout(updateAppHeight, ms))
window.addEventListener('resize', updateAppHeight)
window.addEventListener('orientationchange', () => { updateAppHeight(); setTimeout(updateAppHeight, 300) })
window.addEventListener('pageshow', updateAppHeight)
document.addEventListener('visibilitychange', () => { if (!document.hidden) updateAppHeight() })

// ===== Chatliste: nach links/rechts wischen wechselt den Reiter (Alle Chats, Gruppen, Jungs, Mädels) =====
// Der nächste Reiter liegt schon direkt neben dem aktuellen (als Abbild der Liste). Beides folgt dem Finger. Lässt man los, gleitet
// der neue Reiter ganz herein; vor einem Drittel der Breite (und ohne schnellen Schwung) federt alles zurück. Am ersten/letzten
// Reiter gibt die Liste nur zäh nach.
;(function initChatTabSwipe() {
  const area = document.getElementById('list-scroll')
  const list = document.getElementById('chat-list')
  if (!area || !list) return
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const SLIDE_MS = reduceMotion ? 0 : 200
  const GAP = 22 // Abstand zwischen zwei Reitern beim Wischen (links und rechts gleich)
  let startX = 0, startY = 0, lastX = 0, lastT = 0, velocity = 0
  let state = 'idle' // idle | pending | drag | scroll | animating
  let preview = null, previewTab = null

  // Reiter, die man gerade sieht (Gäste haben keinen "Gruppen"-Reiter), in der Reihenfolge der Leiste
  const visibleTabs = () => Array.from(document.querySelectorAll('#chat-tabs .chat-tab'))
    .filter(btn => btn.offsetParent !== null)
    .map(btn => btn.dataset.tab)
  const neighbourOf = (dx) => {
    const order = visibleTabs()
    const idx = order.indexOf(activeChatTab)
    if (idx < 0) return null
    const next = dx < 0 ? idx + 1 : idx - 1
    return next >= 0 && next < order.length ? order[next] : null
  }
  const transitionOf = (animate) => animate && SLIDE_MS ? 'transform ' + SLIDE_MS + 'ms ease-out' : 'none'
  const setX = (el, x, animate) => {
    el.style.transition = transitionOf(animate)
    el.style.transform = 'translate3d(' + x + 'px,0,0)'
  }

  // Abbild der Liste, wie sie im Nachbar-Reiter aussähe
  const buildPreview = (tab) => {
    // Die Kennung (id) bleibt am Abbild, damit es genauso gestaltet wird wie die echte Liste; es lebt nur während des Wischens
    const el = list.cloneNode(true)
    el.querySelectorAll('[id]').forEach(n => n.removeAttribute('id'))
    el.classList.add('chat-list-swipe-ghost')
    el.style.transform = ''
    el.style.transition = 'none'
    const searchEl = document.getElementById('chat-search')
    const query = searchEl ? searchEl.value.trim().toLowerCase() : ''
    let visible = 0
    el.querySelectorAll('.chat-list-item').forEach(li => {
      const tabs = (li.dataset.tabs || 'alle').split(' ')
      const show = tabs.includes(tab) && (!query || (li.dataset.name || '').toLowerCase().includes(query))
      li.style.display = show ? '' : 'none'
      if (show) visible++
    })
    el.querySelectorAll('.chat-empty').forEach(p => { p.style.display = (tab === 'alle' && !query) ? '' : 'none' })
    if (visible === 0 && !(tab === 'alle' && !query)) {
      const p = document.createElement('p')
      p.className = 'chat-empty'
      p.textContent = query ? 'Nichts gefunden.' : 'Hier gibt es für dich nichts zu sehen.'
      el.appendChild(p)
    }
    // Genau über die echte Liste legen (über ihr kann noch anderes im Bereich stehen, z. B. der Geburtstags-Hinweis)
    el.style.top = list.offsetTop + 'px'
    el.style.left = list.offsetLeft + 'px'
    el.style.width = list.offsetWidth + 'px'
    el.style.height = list.offsetHeight + 'px'
    el.style.margin = '0'
    el.scrollTop = 0
    list.after(el)
    return el
  }
  const dropPreview = () => { if (preview) preview.remove(); preview = null; previewTab = null }
  const reset = () => { dropPreview(); list.style.transition = ''; list.style.transform = ''; state = 'idle' }

  area.addEventListener('touchstart', (e) => {
    if (state === 'animating') return
    if (e.touches.length !== 1) { state = 'idle'; return }
    startX = lastX = e.touches[0].clientX
    startY = e.touches[0].clientY
    lastT = Date.now()
    velocity = 0
    state = 'pending'
  }, { passive: true })

  area.addEventListener('touchmove', (e) => {
    if (state !== 'pending' && state !== 'drag') return
    const t = e.touches[0]
    const dx = t.clientX - startX
    const dy = t.clientY - startY
    if (state === 'pending') {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return
      state = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'drag' : 'scroll'
      if (state === 'scroll') return
    }
    const now = Date.now()
    if (now > lastT) velocity = (t.clientX - lastX) / (now - lastT)
    lastX = t.clientX
    lastT = now

    const width = list.offsetWidth || window.innerWidth
    const target = neighbourOf(dx)
    if (target !== previewTab) {
      dropPreview()
      if (target) { preview = buildPreview(target); previewTab = target }
    }
    if (!target) { setX(list, dx * 0.25, false); return } // kein weiterer Reiter: zäh
    setX(list, dx, false)
    if (preview) setX(preview, (dx < 0 ? width + GAP : -(width + GAP)) + dx, false)
  }, { passive: true })

  const finish = (e) => {
    if (state !== 'drag') { if (state !== 'animating') state = 'idle'; return }
    const t = (e.changedTouches && e.changedTouches[0]) || { clientX: lastX }
    const dx = t.clientX - startX
    const width = list.offsetWidth || window.innerWidth
    const target = neighbourOf(dx)
    const commit = !!target && target === previewTab && e.type !== 'touchcancel' &&
      (Math.abs(dx) > width * 0.33 || (Math.abs(velocity) > 0.5 && Math.abs(dx) > 40))
    state = 'animating'
    if (!commit) {
      setX(list, 0, true)
      if (preview) setX(preview, dx < 0 ? width + GAP : -(width + GAP), true)
      setTimeout(reset, SLIDE_MS + 20)
      return
    }
    const dir = dx < 0 ? -1 : 1
    setX(list, dir * (width + GAP), true) // aktuelle Liste ganz hinaus ...
    setX(preview, 0, true)        // ... und die nächste ganz herein
    setTimeout(() => {
      // Abbild und echte Liste sind gleich: im selben Augenblick tauschen, ohne dass etwas aufblitzt
      const btn = document.querySelector('.chat-tab[data-tab="' + target + '"]')
      dropPreview()
      if (btn) btn.click()
      list.scrollTop = 0
      list.style.transition = 'none'
      list.style.transform = ''
      state = 'idle'
    }, SLIDE_MS + 10)
  }
  area.addEventListener('touchend', finish, { passive: true })
  area.addEventListener('touchcancel', finish, { passive: true })
})()

// ===== Chatliste: dezenter Schatten unten, solange es weiter unten noch mehr gibt; am Ende verschwindet er =====
;(function initListEndHint() {
  const list = document.getElementById('chat-list')
  const wrap = document.getElementById('list-scroll')
  if (!list || !wrap) return
  const update = () => {
    const more = list.scrollHeight - list.scrollTop - list.clientHeight > 4
    wrap.classList.toggle('has-more', more)
    wrap.classList.toggle('has-above', list.scrollTop > 4)
  }
  list.addEventListener('scroll', update, { passive: true })
  window.addEventListener('resize', update)
  new MutationObserver(update).observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] })
  update()
})()


// ===== Gast-Konto =====
let guestRequests = []

// Gast: Eintrag am Ende der Chatliste
function buildGuestSuggestEntry() {
  const wrap = document.createElement('p')
  wrap.className = 'chat-empty guest-suggest-entry'
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'chat-retry-btn'
  btn.textContent = 'Kontakt vorschlagen'
  btn.addEventListener('click', openGuestSuggest)
  wrap.appendChild(btn)
  return wrap
}

// Gast: Pop-up, um dem Admin eine Person vorzuschlagen (auch jemand, der nicht in der Jungschar ist)
function openGuestSuggest() {
  if (!isGuest() || document.getElementById('guest-suggest-overlay')) return
  const overlay = document.createElement('div')
  overlay.className = 'confirm-overlay'
  overlay.id = 'guest-suggest-overlay'
  const dialog = document.createElement('div')
  dialog.className = 'confirm-dialog guest-suggest-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')

  const heading = document.createElement('p')
  heading.className = 'audio-name-heading'
  heading.textContent = 'Kontakt vorschlagen'
  const hint = document.createElement('p')
  hint.className = 'guest-suggest-hint'
  hint.textContent = 'Mit wem möchtest du schreiben? Sprich bitte vorher mit der Person ab, ob das für sie in Ordnung ist. Der Admin schaltet sie danach für dich frei.'

  const nameInput = document.createElement('input')
  nameInput.type = 'text'
  nameInput.className = 'guest-suggest-input'
  nameInput.maxLength = 80
  nameInput.placeholder = 'Name der Person'
  nameInput.autocomplete = 'off'
  const msgInput = document.createElement('textarea')
  msgInput.className = 'guest-suggest-input'
  msgInput.maxLength = 500
  msgInput.rows = 3
  msgInput.placeholder = 'Nachricht an den Admin (freiwillig)'

  const buttons = document.createElement('div')
  buttons.className = 'confirm-buttons'
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.className = 'confirm-cancel'
  cancel.textContent = 'Abbrechen'
  const send = document.createElement('button')
  send.type = 'button'
  send.className = 'confirm-ok'
  send.textContent = 'Senden'
  buttons.append(cancel, send)

  const close = () => overlay.remove()
  cancel.addEventListener('click', close)
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close() })
  send.addEventListener('click', async () => {
    const name = nameInput.value.trim()
    if (name.length < 2) { showToast('Bitte schreib den Namen der Person auf.'); return }
    send.disabled = true
    const { error } = await supabaseClient.rpc('request_guest_contact', { p_name: name, p_message: msgInput.value.trim() || null })
    send.disabled = false
    if (error) { showToast(error.message || 'Das hat nicht geklappt.'); return }
    close()
    showToast('Danke! Der Admin schaut sich deinen Vorschlag an.', 'success')
  })

  dialog.append(heading, hint, nameInput, msgInput, buttons)
  overlay.appendChild(dialog)
  document.body.appendChild(overlay)
  nameInput.focus()
}

// Admin: Gast-Konto ein-/ausschalten und freigegebene Kontakte wählen (im Bereich "Gast-Konto" der Nutzerseite)
async function setupGuestSection(user) {
  const box = document.getElementById('guest-box')
  if (!box || !isAdmin()) return
  box.innerHTML = ''

  const switchRow = document.createElement('div')
  switchRow.className = 'input-group'
  switchRow.innerHTML = `
    <div class="rights-row">
      <div class="rights-row-text">
        <span class="rights-row-title">Gast-Konto</span>
        <span class="rights-row-state">${user.is_guest ? 'Ja' : 'Nein'}</span>
      </div>
      <button type="button" class="rights-switch${user.is_guest ? ' on' : ''}" role="switch" aria-checked="${!!user.is_guest}" aria-label="Gast-Konto"></button>
    </div>`
  box.appendChild(switchRow)
  switchRow.querySelector('.rights-switch').addEventListener('click', () => setGuestMode(user, !user.is_guest))

  const intro = document.createElement('p')
  intro.className = 'settings-hint'
  intro.textContent = user.is_guest
    ? 'Ein Gast sieht keine Gruppen und kann nur mit den Personen schreiben, die du hier freigibst.'
    : 'Für Personen, die noch nicht in der Jungschar sind. Zum normalen Mitglied wird die Person, wenn du das hier wieder ausschaltest.'
  box.appendChild(intro)
  if (!user.is_guest) return

  const { data, error } = await supabaseClient.from('guest_contacts').select('contact_id').eq('guest_id', user.id)
  if (error) { showToast('Kontakte konnten nicht geladen werden: ' + error.message); return }
  const allowed = new Set((data || []).map(r => r.contact_id))

  const title = document.createElement('p')
  title.className = 'guest-contacts-title'
  box.appendChild(title)
  const filter = document.createElement('input')
  filter.type = 'text'
  filter.placeholder = 'Person suchen'
  filter.className = 'guest-suggest-input'
  box.appendChild(filter)
  const list = document.createElement('div')
  box.appendChild(list)

  const candidates = Object.entries(profileCache)
    .filter(([id, p]) => id !== user.id && p.role !== 'admin' && !p.guest && !p.blocked)
    .sort((a, b) => (a[1].name || '').localeCompare(b[1].name || '', 'de', { sensitivity: 'base' }))

  const render = () => {
    title.textContent = 'Darf schreiben mit (' + allowed.size + ')'
    list.innerHTML = ''
    const q = filter.value.trim().toLowerCase()
    candidates.filter(([, p]) => !q || (p.name || '').toLowerCase().includes(q)).forEach(([id, p]) => {
      const on = allowed.has(id)
      const row = document.createElement('div')
      row.className = 'input-group'
      row.innerHTML = `
        <div class="rights-row">
          <div class="rights-row-text"><span class="rights-row-title"></span><span class="rights-row-state">${on ? 'Ja' : 'Nein'}</span></div>
          <button type="button" class="rights-switch${on ? ' on' : ''}" role="switch" aria-checked="${on}"></button>
        </div>`
      row.querySelector('.rights-row-title').textContent = p.name || 'Ohne Namen'
      row.querySelector('.rights-switch').addEventListener('click', async () => {
        const res = on
          ? await supabaseClient.from('guest_contacts').delete().eq('guest_id', user.id).eq('contact_id', id)
          : await supabaseClient.from('guest_contacts').insert({ guest_id: user.id, contact_id: id })
        if (res.error) { showToast('Fehler: ' + res.error.message); return }
        if (on) allowed.delete(id)
        else allowed.add(id)
        render()
      })
      list.appendChild(row)
    })
  }
  filter.addEventListener('input', render)
  render()
}

async function setGuestMode(user, on) {
  if (!isAdmin()) return
  const question = on
    ? 'Diese Person zum Gast machen? Sie sieht dann keine Gruppen mehr und nur noch die Personen, die du freigibst.'
    : 'Diese Person zum normalen Mitglied machen? Die freigegebenen Kontakte und Vorschläge werden dabei gelöscht.'
  if (!(await askConfirm(question, { okText: on ? 'Zum Gast machen' : 'Zum Mitglied machen', cancelText: 'Abbrechen' }))) return
  const { error } = await supabaseClient.rpc('admin_set_guest', { p_user_id: user.id, p_guest: on })
  if (error) { showToast('Fehler: ' + error.message); return }
  user.is_guest = on
  if (profileCache[user.id]) profileCache[user.id].guest = on
  renderUserDetail(user)
  loadUsers()
  if (!on) loadGuestRequests().then(updateAdminStats)
}

async function loadGuestRequests() {
  if (!isAdmin()) return false
  const { data, error } = await supabaseClient
    .from('guest_requests')
    .select('*')
    .eq('handled', false)
    .order('created_at', { ascending: false })
    .limit(100)
  if (error) { guestRequests = []; return false }
  guestRequests = data || []
  return true
}

// Admin: Vorschläge der Gäste ("Mit wem möchte ich schreiben?")
async function openGuestRequestsPane(host) {
  if (!isAdmin()) return
  const { dialog } = makeAdminDialog(host)
  await loadGuestRequests()

  const render = () => {
    dialog.innerHTML = ''
    const heading = document.createElement('p')
    heading.className = 'audio-name-heading'
    heading.textContent = guestRequests.length === 0 ? 'Keine offenen Vorschläge' : 'Gast-Vorschläge (' + guestRequests.length + ')'
    dialog.appendChild(heading)

    const list = document.createElement('div')
    list.className = 'reports-list'
    guestRequests.forEach(request => {
      const guest = profileCache[request.guest_id]
      const item = document.createElement('div')
      item.className = 'report-item'
      const head = document.createElement('div')
      head.className = 'report-head'
      head.textContent = request.person_name
      const meta = document.createElement('div')
      meta.className = 'report-meta'
      meta.textContent = 'Vorgeschlagen von ' + ((guest && guest.name) || 'einem Gast') + ' · ' + formatTime(request.created_at)
      item.append(head, meta)
      if (request.message) {
        const note = document.createElement('div')
        note.className = 'invite-request-message'
        note.textContent = request.message
        item.appendChild(note)
      }
      const actions = document.createElement('div')
      actions.className = 'report-actions'
      const doneBtn = document.createElement('button')
      doneBtn.type = 'button'
      doneBtn.className = 'confirm-cancel'
      doneBtn.textContent = 'Erledigt'
      doneBtn.addEventListener('click', async () => {
        const { error } = await supabaseClient.from('guest_requests').update({ handled: true }).eq('id', request.id)
        if (error) { showToast('Speichern hat nicht geklappt: ' + error.message); return }
        guestRequests = guestRequests.filter(r => r.id !== request.id)
        updateAdminStats()
        render()
      })
      const openBtn = document.createElement('button')
      openBtn.type = 'button'
      openBtn.className = 'confirm-ok'
      openBtn.textContent = 'Gast öffnen'
      openBtn.addEventListener('click', async () => {
        let u = allUsers.find(x => x.id === request.guest_id)
        if (!u) { await loadUsers(); u = allUsers.find(x => x.id === request.guest_id) }
        if (!u) { showToast('Der Gast wurde nicht gefunden.'); return }
        userDetailOpenSections.add('guest')
        openUserDetail(u)
      })
      actions.append(doneBtn, openBtn)
      item.appendChild(actions)
      list.appendChild(item)
    })
    dialog.appendChild(list)
  }
  render()
}


// Frischer Start nach "Neu laden": den Zeitstempel wieder aus der Adresse nehmen, nicht an alte Scroll-Stellen springen
try { if ('scrollRestoration' in history) history.scrollRestoration = 'manual' } catch (e) { /* egal */ }
try {
  const cleanUrl = new URL(location.href)
  if (cleanUrl.searchParams.has('_r')) {
    cleanUrl.searchParams.delete('_r')
    history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash)
  }
} catch (e) { /* egal */ }
window.scrollTo(0, 0)
;[100, 600, 1500].forEach(ms => setTimeout(() => { window.scrollTo(0, 0); updateAppHeight() }, ms))


// ===== Profilbilder =====
// Jede Person hat höchstens ein Bild, quadratisch zugeschnitten und auf 512 x 512 Pixel verkleinert (meist 40 bis 90 KB). Es liegt in einem
// privaten Speicher ("avatars") unter der eigenen Nutzer-ID und wird beim Ändern überschrieben: der Speicher wächst also nicht.
// Wer ein Profil sehen darf, sieht auch sein Bild (gleiche Regel wie bei den Profilen, Gäste nur ihre freigegebenen Kontakte).
const AVATAR_BUCKET = 'avatars'
const AVATAR_URL_TTL = 60 * 60 * 24 * 365 // Sekunden: so lange gilt ein Bild-Link; derselbe Link lässt den Browser das Bild zwischenspeichern
let avatarUrlCache = {}        // id -> { u: Link, e: gültig bis }
let avatarCacheOwner = null
const avatarFailed = new Set() // Bilder, deren Link nicht zu bekommen war (nicht ständig neu versuchen)
const avatarPending = new Set()
let avatarTimer = null

function loadAvatarUrlCache() {
  if (!currentUser || avatarCacheOwner === currentUser.id) return
  avatarCacheOwner = currentUser.id
  try { avatarUrlCache = JSON.parse(localStorage.getItem('avatarUrls:' + currentUser.id) || '{}') || {} } catch (e) { avatarUrlCache = {} }
}

function saveAvatarUrlCache() {
  try { localStorage.setItem('avatarUrls:' + currentUser.id, JSON.stringify(avatarUrlCache)) } catch (e) { /* egal */ }
}

function avatarVersionOf(id) {
  const p = profileCache[id]
  return p && p.avatarV ? p.avatarV : null
}

function avatarSrcFor(id) {
  loadAvatarUrlCache()
  const v = avatarVersionOf(id)
  const c = avatarUrlCache[id]
  if (!v || !c || c.e < Date.now() + 7 * 86400000) return null
  return c.u + (c.u.includes('?') ? '&' : '?') + 'v=' + v // "v" sorgt dafür, dass ein neues Bild nicht aus dem Zwischenspeicher kommt
}

function applyAvatarImages(root) {
  if (!currentUser || !root || !root.querySelectorAll) return
  const els = []
  if (root.matches && root.matches('[data-uid]')) els.push(root)
  root.querySelectorAll('[data-uid]').forEach(e => els.push(e))
  els.forEach(el => {
    const id = el.dataset.uid
    if (!avatarVersionOf(id)) {
      if (el.classList.contains('has-photo')) {
        el.classList.remove('has-photo')
        el.style.backgroundImage = ''
        delete el.dataset.avatarSrc
      }
      return
    }
    const src = avatarSrcFor(id)
    if (src) {
      if (el.dataset.avatarSrc !== src) {
        el.style.backgroundImage = 'url("' + src + '")'
        el.classList.add('has-photo')
        el.dataset.avatarSrc = src
      }
    } else if (!avatarFailed.has(id)) {
      avatarPending.add(id)
      if (!avatarTimer) avatarTimer = setTimeout(fetchAvatarUrls, 60)
    }
  })
}

async function fetchAvatarUrls() {
  avatarTimer = null
  const ids = Array.from(avatarPending)
  avatarPending.clear()
  if (ids.length === 0 || !currentUser) return
  const { data, error } = await supabaseClient.storage.from(AVATAR_BUCKET).createSignedUrls(ids, AVATAR_URL_TTL)
  if (!error && data) {
    data.forEach(row => {
      if (row.signedUrl && !row.error) avatarUrlCache[row.path] = { u: row.signedUrl, e: Date.now() + AVATAR_URL_TTL * 1000 }
    })
    saveAvatarUrlCache()
  }
  ids.forEach(id => { if (!avatarUrlCache[id]) avatarFailed.add(id) })
  applyAvatarImages(document.body)
}

// Alles, was neu auf der Seite erscheint (oder dessen data-uid sich ändert), bekommt sein Bild
function startAvatarObserver() {
  if (!('MutationObserver' in window) || !document.body) return
  const pending = new Set()
  let scheduled = false
  new MutationObserver(mutations => {
    mutations.forEach(m => {
      if (m.type === 'attributes') pending.add(m.target)
      else m.addedNodes.forEach(n => { if (n.nodeType === 1) pending.add(n) })
    })
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      pending.forEach(n => { if (n.isConnected) applyAvatarImages(n) })
      pending.clear()
    })
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-uid'] })
}
startAvatarObserver()

// Einstellungen -> Profilbild: Foto wählen, Ausschnitt verschieben und vergrößern, speichern
function openAvatarEditor() {
  if (!currentUser || document.getElementById('avatar-overlay')) return
  const S = 260   // Größe des Ausschnitts auf dem Bildschirm
  const OUT = 512 // Größe des gespeicherten Bildes (scharf auch groß und auf Handys mit hoher Auflösung)
  const myId = currentUser.id
  const myName = (profileCache[myId] && profileCache[myId].name) || (currentProfile && currentProfile.display_name) || ''

  const overlay = document.createElement('div')
  overlay.className = 'confirm-overlay'
  overlay.id = 'avatar-overlay'
  const dialog = document.createElement('div')
  dialog.className = 'confirm-dialog avatar-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')

  const heading = document.createElement('p')
  heading.className = 'audio-name-heading'
  heading.textContent = 'Profilbild'

  const frame = document.createElement('div')
  frame.className = 'avatar-crop'
  frame.style.width = frame.style.height = S + 'px'
  const current = document.createElement('div')
  current.className = 'avatar-crop-current'
  current.dataset.uid = myId
  current.style.background = avatarColor(myId)
  current.textContent = initialsOf(myName)
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = S
  canvas.style.display = 'none'
  frame.append(current, canvas)

  const zoom = document.createElement('input')
  zoom.type = 'range'
  zoom.min = '1'
  zoom.max = '4'
  zoom.step = '0.01'
  zoom.value = '1'
  zoom.className = 'avatar-zoom'
  zoom.disabled = true
  zoom.setAttribute('aria-label', 'Vergrößern')
  const minusBtn = document.createElement('button')
  minusBtn.type = 'button'
  minusBtn.className = 'avatar-zoom-btn'
  minusBtn.textContent = '−'
  minusBtn.setAttribute('aria-label', 'Verkleinern')
  const plusBtn = document.createElement('button')
  plusBtn.type = 'button'
  plusBtn.className = 'avatar-zoom-btn'
  plusBtn.textContent = '+'
  plusBtn.setAttribute('aria-label', 'Vergrößern')
  const zoomRow = document.createElement('div')
  zoomRow.className = 'avatar-zoom-row'
  zoomRow.append(minusBtn, zoom, plusBtn)

  const hint = document.createElement('p')
  hint.className = 'guest-suggest-hint'
  hint.textContent = 'Wähle ein Foto. Verschiebe den Ausschnitt mit dem Finger und vergrößere mit dem Regler, mit + und − oder mit zwei Fingern.'

  const fileInput = document.createElement('input')
  fileInput.type = 'file'
  fileInput.accept = 'image/*'
  fileInput.style.display = 'none'

  const pickBtn = document.createElement('button')
  pickBtn.type = 'button'
  pickBtn.className = 'confirm-cancel'
  pickBtn.textContent = 'Foto wählen'
  const hasAvatar = !!avatarVersionOf(myId)
  const removeBtn = document.createElement('button')
  removeBtn.type = 'button'
  removeBtn.className = 'confirm-cancel'
  removeBtn.textContent = 'Bild entfernen'
  removeBtn.style.display = hasAvatar ? '' : 'none'

  const buttons = document.createElement('div')
  buttons.className = 'confirm-buttons'
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.className = 'confirm-cancel'
  cancel.textContent = 'Schließen'
  const save = document.createElement('button')
  save.type = 'button'
  save.className = 'confirm-ok'
  save.textContent = 'Speichern'
  save.disabled = true
  buttons.append(cancel, save)

  const topRow = document.createElement('div')
  topRow.className = 'avatar-actions'
  topRow.append(pickBtn, removeBtn)

  dialog.append(heading, frame, zoomRow, hint, topRow, buttons, fileInput)
  overlay.appendChild(dialog)
  document.body.appendChild(overlay)

  // Zuschnitt: img = gewähltes Foto; s = Maßstab; (ox, oy) = linke obere Ecke des Fotos im Ausschnitt
  let img = null, base = 1, ox = 0, oy = 0
  const ctx = canvas.getContext('2d')
  const scale = () => base * parseFloat(zoom.value)
  const clamp = () => {
    const s = scale()
    ox = Math.min(0, Math.max(S - img.naturalWidth * s, ox))
    oy = Math.min(0, Math.max(S - img.naturalHeight * s, oy))
  }
  const draw = () => {
    if (!img) return
    const s = scale()
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, S, S)
    ctx.drawImage(img, ox, oy, img.naturalWidth * s, img.naturalHeight * s)
  }

  const close = () => { overlay.remove(); if (img && img.src.startsWith('blob:')) URL.revokeObjectURL(img.src) }
  cancel.addEventListener('click', close)
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close() })
  pickBtn.addEventListener('click', () => fileInput.click())

  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0]
    if (!file) return
    const next = new Image()
    next.onload = () => {
      if (img && img.src.startsWith('blob:')) URL.revokeObjectURL(img.src)
      img = next
      base = Math.max(S / img.naturalWidth, S / img.naturalHeight)
      zoom.value = '1'
      ox = (S - img.naturalWidth * base) / 2
      oy = (S - img.naturalHeight * base) / 2
      current.style.display = 'none'
      canvas.style.display = ''
      zoom.disabled = false
      save.disabled = false
      draw()
    }
    next.onerror = () => showToast('Dieses Foto kann ich nicht öffnen. Nimm ein JPG- oder PNG-Foto.')
    next.src = URL.createObjectURL(file)
  })

  // Vergrößern: Regler, Plus/Minus, Mausrad oder mit zwei Fingern; die Mitte des Ausschnitts bleibt dabei an ihrer Stelle
  const setZoom = (z) => {
    if (!img) return
    z = Math.min(4, Math.max(1, z))
    const old = scale()
    const cx = (S / 2 - ox) / old
    const cy = (S / 2 - oy) / old
    zoom.value = String(z)
    const s2 = scale()
    ox = S / 2 - cx * s2
    oy = S / 2 - cy * s2
    clamp()
    draw()
  }
  zoom.addEventListener('input', () => setZoom(parseFloat(zoom.value)))
  minusBtn.addEventListener('click', () => setZoom(parseFloat(zoom.value) - 0.25))
  plusBtn.addEventListener('click', () => setZoom(parseFloat(zoom.value) + 0.25))
  frame.addEventListener('wheel', (e) => {
    if (!img) return
    e.preventDefault()
    setZoom(parseFloat(zoom.value) * (e.deltaY < 0 ? 1.08 : 1 / 1.08))
  }, { passive: false })

  // Verschieben mit einem Finger oder der Maus, Vergrößern mit zwei Fingern
  const pointers = new Map()
  let pinchStart = 0, pinchZoom = 1
  frame.addEventListener('pointerdown', (e) => {
    if (!img) return
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    frame.setPointerCapture(e.pointerId)
    if (pointers.size === 2) {
      const [p, q] = Array.from(pointers.values())
      pinchStart = Math.hypot(p.x - q.x, p.y - q.y) || 1
      pinchZoom = parseFloat(zoom.value)
    }
  })
  frame.addEventListener('pointermove', (e) => {
    const prev = pointers.get(e.pointerId)
    if (!prev || !img) return
    if (pointers.size >= 2) {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
      const [p, q] = Array.from(pointers.values())
      setZoom(pinchZoom * (Math.hypot(p.x - q.x, p.y - q.y) / pinchStart))
      return
    }
    ox += e.clientX - prev.x
    oy += e.clientY - prev.y
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    clamp()
    draw()
  })
  const endPointer = (e) => { pointers.delete(e.pointerId) }
  frame.addEventListener('pointerup', endPointer)
  frame.addEventListener('pointercancel', endPointer)

  save.addEventListener('click', async () => {
    if (!img) return
    save.disabled = true
    save.textContent = 'Speichert …'
    try {
      const out = document.createElement('canvas')
      out.width = out.height = OUT
      const k = OUT / S
      const s = scale()
      const octx = out.getContext('2d')
      octx.imageSmoothingEnabled = true
      octx.imageSmoothingQuality = 'high'
      octx.drawImage(img, ox * k, oy * k, img.naturalWidth * s * k, img.naturalHeight * s * k)
      const toBlob = (type, q) => new Promise(resolve => out.toBlob(resolve, type, q))
      let blob = await toBlob('image/webp', 0.93)
      if (!blob || blob.type !== 'image/webp') blob = await toBlob('image/jpeg', 0.93)
      if (!blob) throw new Error('Das Bild konnte nicht erstellt werden.')

      const up = await supabaseClient.storage.from(AVATAR_BUCKET).upload(myId, blob, { upsert: true, contentType: blob.type, cacheControl: '3600' })
      if (up.error) throw up.error
      const { data: version, error } = await supabaseClient.rpc('set_my_avatar', { p_has: true })
      if (error) throw error
      setMyAvatarVersion(version)
      showToast('Profilbild gespeichert.', 'success')
      close()
    } catch (e) {
      console.error('Profilbild speichern:', e)
      showToast('Speichern hat nicht geklappt: ' + ((e && e.message) || 'Unbekannter Fehler'))
      save.disabled = false
      save.textContent = 'Speichern'
    }
  })

  removeBtn.addEventListener('click', async () => {
    if (!(await askConfirm('Dein Profilbild entfernen?', { okText: 'Entfernen', cancelText: 'Abbrechen' }))) return
    await supabaseClient.storage.from(AVATAR_BUCKET).remove([myId])
    const { error } = await supabaseClient.rpc('set_my_avatar', { p_has: false })
    if (error) { showToast('Entfernen hat nicht geklappt: ' + error.message); return }
    setMyAvatarVersion(null)
    showToast('Profilbild entfernt.', 'success')
    close()
  })
}

function setMyAvatarVersion(version) {
  const id = currentUser.id
  if (profileCache[id]) profileCache[id].avatarV = version || null
  if (currentProfile) currentProfile.avatar_v = version || null
  delete avatarUrlCache[id]
  avatarFailed.delete(id)
  saveAvatarUrlCache()
  applyAvatarImages(document.body)
}

// Admin: ein unpassendes Profilbild entfernen (im Bereich "Profilbild" der Nutzerseite)
function setupAvatarAdmin(user) {
  const box = document.getElementById('avatar-admin-box')
  if (!box || !isAdmin()) return
  box.innerHTML = ''
  const info = document.createElement('p')
  info.className = 'settings-hint'
  info.textContent = user.avatar_v ? 'Diese Person hat ein Profilbild.' : 'Diese Person hat kein Profilbild.'
  box.appendChild(info)
  if (!user.avatar_v) return
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'confirm-cancel'
  btn.textContent = 'Profilbild entfernen'
  btn.addEventListener('click', async () => {
    if (!(await askConfirm('Das Profilbild dieser Person entfernen?', { okText: 'Entfernen', cancelText: 'Abbrechen' }))) return
    await supabaseClient.storage.from(AVATAR_BUCKET).remove([user.id])
    const { error } = await supabaseClient.rpc('admin_remove_avatar', { p_user_id: user.id })
    if (error) { showToast('Fehler: ' + error.message); return }
    user.avatar_v = null
    if (profileCache[user.id]) profileCache[user.id].avatarV = null
    applyAvatarImages(document.body)
    setupAvatarAdmin(user)
    showToast('Profilbild entfernt.', 'success')
  })
  box.appendChild(btn)
}


// Profilbild groß ansehen (von mir oder anderen); bei mir gleich mit "Bild ändern"
function openAvatarViewer(userId) {
  if (!userId || !currentUser || document.getElementById('avatar-viewer-overlay')) return
  const mine = userId === currentUser.id
  const info = profileCache[userId] || {}
  const name = info.name || (mine && currentProfile && currentProfile.display_name) || ''

  const overlay = document.createElement('div')
  overlay.className = 'confirm-overlay'
  overlay.id = 'avatar-viewer-overlay'
  const dialog = document.createElement('div')
  dialog.className = 'confirm-dialog avatar-viewer'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')

  const big = document.createElement('div')
  big.className = 'avatar-viewer-img'
  big.style.background = avatarColor(userId)
  big.dataset.uid = userId
  big.textContent = initialsOf(name)

  const label = document.createElement('p')
  label.className = 'avatar-viewer-name'
  label.textContent = name
  const noPhoto = document.createElement('p')
  noPhoto.className = 'guest-suggest-hint'
  noPhoto.style.textAlign = 'center'
  noPhoto.textContent = avatarVersionOf(userId) ? '' : (mine ? 'Du hast noch kein Profilbild.' : 'Diese Person hat kein Profilbild.')
  noPhoto.style.display = noPhoto.textContent ? '' : 'none'

  const buttons = document.createElement('div')
  buttons.className = 'confirm-buttons'
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'confirm-cancel'
  closeBtn.textContent = 'Schließen'
  buttons.appendChild(closeBtn)
  const close = () => overlay.remove()
  closeBtn.addEventListener('click', close)
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close() })
  if (avatarVersionOf(userId)) {
    const save = document.createElement('button')
    save.type = 'button'
    save.className = 'confirm-cancel'
    save.textContent = 'Foto speichern'
    save.addEventListener('click', () => downloadAvatarPhoto(userId, name))
    buttons.appendChild(save)
  }
  if (mine) {
    const edit = document.createElement('button')
    edit.type = 'button'
    edit.className = 'confirm-ok'
    edit.textContent = avatarVersionOf(userId) ? 'Bild ändern' : 'Bild hinzufügen'
    edit.addEventListener('click', () => { close(); openAvatarEditor() })
    buttons.appendChild(edit)
  }

  dialog.append(big, label, noPhoto, buttons)
  overlay.appendChild(dialog)
  document.body.appendChild(overlay)
}

// Speichert das ganze (quadratische) Profilbild als JPG - nicht nur den Kreis-Ausschnitt, den die App sonst überall zeigt.
// Wie beim Foto-Speichern im Chat: am Handy über das Teilen-Menü ("Bild speichern" -> Galerie), sonst normaler Download.
async function downloadAvatarPhoto(userId, name) {
  try {
    let src = avatarSrcFor(userId)
    if (!src) {
      const { data, error } = await supabaseClient.storage.from(AVATAR_BUCKET).createSignedUrls([userId], AVATAR_URL_TTL)
      if (error || !data || !data[0] || !data[0].signedUrl) throw error || new Error('kein Link')
      src = data[0].signedUrl
    }
    const res = await fetch(src)
    if (!res.ok) throw new Error('Download fehlgeschlagen')
    let blob = await res.blob()
    // Profilbilder liegen meist als WebP im Speicher; als JPG kann jede Galerie etwas damit anfangen
    if (blob.type !== 'image/jpeg') {
      try {
        const bitmap = await createImageBitmap(blob)
        const canvas = document.createElement('canvas')
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        canvas.getContext('2d').drawImage(bitmap, 0, 0)
        const jpg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.93))
        if (jpg) blob = jpg
      } catch (e) { /* dann eben im ursprünglichen Format */ }
    }
    const ext = blob.type === 'image/webp' ? '.webp' : '.jpg'
    const fileName = 'Profilbild_' + (String(name || '').replace(/[^\p{L}\p{N}]+/gu, '_') || 'Foto') + ext
    try {
      const file = new File([blob], fileName, { type: blob.type })
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file] })
        return
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return // Teilen-Menü wurde geschlossen
    }
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10000)
  } catch (e) {
    console.error('Profilbild herunterladen:', e)
    showToast('Foto konnte nicht heruntergeladen werden.')
  }
}