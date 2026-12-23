require("dotenv").config();
const express  = require("express");
const cors     = require("cors");
const path     = require("path");
const bcrypt   = require("bcrypt");
const jwt      = require("jsonwebtoken");
const crypto   = require("crypto");
const Anthropic = require("@anthropic-ai/sdk");
const {
  checkAvailability, createAppointment, cancelAppointment,
  findPatientByIdentifier, getPatientAppointments, getAppointmentsByDay,
  getRegisteredPatientsInRange, createBlockEvent, getAvailableSlotsInRange, validarHorarioAtencion,
  marcarACA, marcarASA, getEvento, listarTurnosDeMia, horariosLibres, listarAcaAsa,
} = require("./calendar");
const { google } = require("googleapis");
const { getSystemPrompt, TOOLS, config } = require("./agent");
const db = require("./db");

const app       = express();
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const JWT_SECRET  = process.env.JWT_SECRET || "dental_demo_secret_cambiar_en_produccion";
const SALT_ROUNDS = 10;
// Mientras no haya multitenancy completa, el webhook (que llega sin JWT) asume este consultorio.
const DEFAULT_CONSULTORIO_ID = process.env.DEFAULT_CONSULTORIO_ID || 1;

// ─────────────────────────────────────────────
//  PERFIL DE INTEGRACIÓN ACTIVO
// ─────────────────────────────────────────────
// Devuelve el perfil con las credenciales descifradas, o null si no hay.
// Nunca tira: si falla, se loggea y el caller decide con qué seguir.
async function getPerfilActivo(consultorio_id = DEFAULT_CONSULTORIO_ID) {
  try {
    const perfil = await db.getActiveProfile(consultorio_id);
    if (!perfil) console.error(`[perfil] no hay perfil de integración activo para el consultorio ${consultorio_id}`);
    return perfil;
  } catch (err) {
    console.error("[perfil] error leyendo el perfil activo:", err.message);
    return null;
  }
}

// Credenciales de Google que espera calendar.js
// Si hay env vars GOOGLE_SERVICE_ACCOUNT_JSON / CALENDAR_ID_DR_DIEGO, tienen prioridad (modo test)
function credsCalendar(perfil) {
  const sa  = process.env.GOOGLE_SERVICE_ACCOUNT_JSON || perfil?.google_service_account_json;
  const cal = process.env.CALENDAR_ID_DR_DIEGO        || perfil?.calendar_id;
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON || process.env.CALENDAR_ID_DR_DIEGO) {
    console.log(`[calendar-creds] usando env vars — calendar_id: ${cal}`);
  }
  return { google_service_account_json: sa, calendar_id: cal };
}

// ─────────────────────────────────────────────
//  VALIDACIÓN DE CREDENCIALES
// ─────────────────────────────────────────────
async function validarWhatsAppToken(token) {
  if (!token) return { ok: false, error: "Falta el token" };
  try {
    const resp = await fetch(
      `https://graph.facebook.com/v19.0/me?fields=id,name&access_token=${encodeURIComponent(token)}`
    );
    if (resp.ok) return { ok: true, error: null };
    const texto = await resp.text().catch(() => "");
    let codigo = null;
    try { codigo = JSON.parse(texto)?.error?.code; } catch {}
    if (resp.status === 401 || codigo === 190) return { ok: false, error: "Token inválido o vencido" };
    return { ok: false, error: `Meta respondió ${resp.status}${texto ? ": " + texto.slice(0, 120) : ""}` };
  } catch (err) {
    return { ok: false, error: `No se pudo conectar con Meta: ${err.message}` };
  }
}

async function validarWhatsApp({ whatsapp_phone_number_id, whatsapp_token }) {
  if (!whatsapp_phone_number_id || !whatsapp_token) {
    return { ok: false, error: "Faltan el Phone Number ID o el token" };
  }
  try {
    const resp = await fetch(
      `https://graph.facebook.com/v19.0/${encodeURIComponent(whatsapp_phone_number_id)}`,
      { headers: { Authorization: `Bearer ${whatsapp_token}` } }
    );
    if (resp.ok) return { ok: true, error: null };

    const texto = await resp.text().catch(() => "");
    let codigo = null;
    try { codigo = JSON.parse(texto)?.error?.code; } catch {}

    // Meta devuelve 401, pero también 400 con code 190, para un token vencido o inválido
    if (resp.status === 401 || codigo === 190) return { ok: false, error: "Token inválido" };
    if (resp.status === 404 || codigo === 803)  return { ok: false, error: "Phone Number ID no encontrado" };
    return { ok: false, error: `Meta respondió ${resp.status}${texto ? ": " + texto.slice(0, 160) : ""}` };
  } catch (err) {
    return { ok: false, error: `No se pudo conectar con Meta: ${err.message}` };
  }
}

async function validarCalendar({ google_service_account_json, calendar_id }) {
  if (!google_service_account_json || !calendar_id) {
    return { ok: false, error: "Faltan la Service Account o el Calendar ID" };
  }
  let credentials;
  try {
    credentials = JSON.parse(google_service_account_json);
  } catch {
    return { ok: false, error: "El JSON de la Service Account no es válido" };
  }
  if (!credentials.client_email || !credentials.private_key) {
    return { ok: false, error: "Al JSON le faltan client_email o private_key" };
  }
  console.log(`[calendar] validando — service account: ${credentials.client_email} | calendar_id: ${calendar_id} | project: ${credentials.project_id || "?"}`);
  try {
    const auth = new google.auth.GoogleAuth({
      credentials, scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    const calendar = google.calendar({ version: "v3", auth });
    await calendar.events.list({ calendarId: calendar_id, maxResults: 1 });
    console.log(`[calendar] OK — acceso confirmado a ${calendar_id} con ${credentials.client_email}`);
    return { ok: true, error: null };
  } catch (err) {
    const msg    = err.message || "";
    const status = err.code || err.response?.status;
    console.error(`[calendar] ERROR ${status} — service account: ${credentials.client_email} | calendar_id: ${calendar_id} | msg: ${msg.slice(0, 300)}`);
    if (msg.includes("invalid_grant")) return { ok: false, error: "Service account inválida o expirada" };
    if (msg.includes("has not been used in project") || msg.includes("it is disabled")) {
      const match = msg.match(/project[= ](\d+)/);
      const proj  = match ? match[1] : credentials.project_id || "?";
      return { ok: false, error: `La Google Calendar API no está habilitada en el proyecto ${proj}. Habilitala en: https://console.developers.google.com/apis/api/calendar-json.googleapis.com/overview?project=${proj}` };
    }
    if (status === 404) return { ok: false, error: `Calendar ID "${calendar_id}" no encontrado. Verificá que el ID sea correcto.` };
    if (status === 403) {
      return { ok: false, error: `Sin permisos. Compartí el calendario "${calendar_id}" con:\n${credentials.client_email}\n(permiso: Editor o superior)` };
    }
    return { ok: false, error: msg.slice(0, 300) || "Error desconocido al validar el calendario" };
  }
}

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ─────────────────────────────────────────────
//  MIDDLEWARE DE AUTENTICACIÓN
// ─────────────────────────────────────────────
function authMiddleware(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) return res.status(401).json({ error: "No autorizado" });
  try {
    req.user = jwt.verify(auth.slice(7), JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Token inválido o expirado" });
  }
}

// ─────────────────────────────────────────────
//  WHATSAPP — enviar mensaje
// ─────────────────────────────────────────────
function normalizarParaEnvioAR(numero) {
  // Cloud API v19+: enviar el número tal cual viene del webhook.
  // La normalización vieja (quitar el 9 de 5491xx→5411xx) era para la API
  // On-Premises y causa que los mensajes no lleguen con la Cloud API.
  return numero;
}

async function sendWhatsAppMessage(to, text, perfil = null) {
  const fuentePerfil = perfil ? "parámetro" : "getPerfilActivo()";
  const p       = perfil || await getPerfilActivo();
  const token   = p?.whatsapp_token           || process.env.WHATSAPP_TOKEN;
  const phoneId = p?.whatsapp_phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID;

  console.log(`[wa-send] perfil fuente: ${fuentePerfil} | perfilId: ${p?.id ?? "ninguno"} | perfilActivo: ${p?.activo ?? "-"}`);
  console.log(`[wa-send] phoneId: ${phoneId ? phoneId.slice(0,6)+"…" : "VACÍO"} | token: ${token ? token.slice(0,8)+"…"+token.slice(-4) : "VACÍO"}`);

  if (!token || !phoneId) {
    console.error("[wa-send] no hay credenciales de WhatsApp: ni perfil activo ni env vars. Mensaje no enviado.");
    return;
  }
  const destinatario = normalizarParaEnvioAR(to);
  console.log(`[wa-send] destinatario: ${to}${destinatario !== to ? " → normalizado: "+destinatario : " (sin cambios)"}`);
  console.log(`[wa-send] enviando a https://graph.facebook.com/v19.0/${phoneId.slice(0,6)}…/messages`);

  const resp = await fetch(`https://graph.facebook.com/v19.0/${phoneId}/messages`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: destinatario, type: "text", text: { body: text } }),
  });
  const body = await resp.text();
  if (!resp.ok) console.error(`[wa-send] Meta respondió ${resp.status}:`, body);
  else console.log(`[wa-send] OK (${resp.status}):`, body.slice(0, 200));
}

async function sendWhatsAppTemplate(to, templateName, params, perfil = null, idioma = "es_AR") {
  const p       = perfil || await getPerfilActivo();
  const token   = p?.whatsapp_token           || process.env.WHATSAPP_TOKEN;
  const phoneId = p?.whatsapp_phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneId) { console.error("[wa-template] sin credenciales"); return false; }
  const destinatario = normalizarParaEnvioAR(to);
  const body = {
    messaging_product: "whatsapp",
    to: destinatario,
    type: "template",
    template: {
      name: templateName,
      language: { code: idioma },
      components: [{
        type: "body",
        // Meta rechaza parámetros con saltos de línea, tabs o muchos espacios seguidos
        parameters: params.map(p => ({ type: "text", text: String(p ?? "").replace(/(\\[nrt])+/g, " ").replace(/[\r\n\t\v\f\u2028\u2029]+/g, " ").replace(/\s{2,}/g, " ").trim() })),
      }],
    },
  };
  const resp = await fetch(`https://graph.facebook.com/v19.0/${phoneId}/messages`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const respText = await resp.text();
  if (!resp.ok) {
    console.error(`[wa-template] Meta respondió ${resp.status} (template=${templateName}, idioma=${idioma}, params=${JSON.stringify(body.template.components[0].parameters.map(x => x.text))}):`, respText);
    return false;
  }
  console.log(`[wa-template] OK (${resp.status}) template=${templateName} → ${destinatario}`);
  // Devuelve el id del mensaje (sirve para asociar la respuesta a un botón); true si no vino
  try { return JSON.parse(respText)?.messages?.[0]?.id || true; } catch { return true; }
}

// ─────────────────────────────────────────────
//  CONTEXTO DEL PACIENTE PARA CLAUDE
// ─────────────────────────────────────────────
function buildPatientContext(patient, { coordinacionDoctor = false, familiares = [] } = {}) {
  return buildPatientContextTitular(patient, { coordinacionDoctor }) + contextoGrupoFamiliar(patient, familiares);
}

// Personas a cargo del titular: pueden tener turnos con este mismo teléfono
function contextoGrupoFamiliar(patient, familiares = []) {
  const titular = patient?.nombre && patient.nombre !== "Paciente" ? patient.nombre : "la persona que escribe";
  if (!familiares.length) return `\n\n[GRUPO FAMILIAR DE ${titular}]\nTodavía no tiene personas a cargo registradas.`;
  const lista = familiares.map(f => `- ${f.nombre} | DNI: ${f.dni ? "cargado" : "PENDIENTE (pedíselo antes de agendar)"} | obra social: ${f.obra_social || "pendiente"} | ${f.turnos > 0 ? "ya tuvo turnos (no es paciente nuevo)" : "nunca tuvo turnos (paciente nuevo: avisale que llegue unos minutos antes para completar la ficha)"}`).join("\n");
  return `\n\n[GRUPO FAMILIAR DE ${titular}] — personas a cargo que pueden tener turnos con este teléfono:\n${lista}`;
}

function buildPatientContextTitular(patient, { coordinacionDoctor = false } = {}) {
  const { nombre, obra_social, telefono, primer_turno_realizado } = patient;
  // "Paciente" es el nombre provisorio de los números nuevos: no cuenta como nombre cargado
  const tieneNombre = !!nombre && nombre !== "Paciente";
  // En la coordinación iniciada por el doctor el paciente ya está registrado: no se le piden datos
  const completo = coordinacionDoctor || (tieneNombre && obra_social);
  const tieneTurnosPrevios = !!primer_turno_realizado;
  const pedirNombre = `Su nombre todavía no está cargado: preguntale "¿Cuál es tu nombre completo?" (el de la persona que te escribe) y guardalo con save_patient_data. Si el turno es para otra persona, primero pedí el nombre de quien escribe; los datos de la otra persona se registran después con agregar_familiar.`;

  if (completo) {
    const estado = tieneNombre
      ? "paciente registrado — NO pedir ningún dato al paciente."
      : `paciente registrado por el consultorio — no le pidas otros datos. ${pedirNombre} Si no te lo da, igual podés agendar.`;
    return `[DATOS DEL PACIENTE]\nNombre: ${tieneNombre ? nombre : "pendiente"}\nObra social: ${obra_social || "no registrada"}\nTeléfono: ${telefono}\nEstado: ${estado}\nes_nuevo: false — NO decirle que llegue antes para completar ficha. Ya tiene datos registrados.\ntiene_turnos_previos: ${tieneTurnosPrevios} — ${tieneTurnosPrevios ? "ya tuvo consultas anteriores, NO aplicar descuentos que digan 'solo primera consulta'." : "nunca tuvo un turno confirmado, puede aplicar descuentos de primera consulta si corresponde."}`;
  }
  const faltantes = [!tieneNombre && "nombre", !obra_social && "obra social"].filter(Boolean).join(", ");
  return `[DATOS DEL PACIENTE]\nNombre: ${tieneNombre ? nombre : "pendiente"}\nObra social: ${obra_social || "pendiente"}\nTeléfono: ${telefono}\nEstado: paciente registrado con datos incompletos — seguí el flujo configurado para saber qué datos pedir. Los únicos que faltan según el flujo son: ${faltantes || "ninguno"}. No pedir datos que ya están cargados.${tieneNombre ? "" : " " + pedirNombre}\nes_nuevo: true — al confirmar el turno, avisarle que llegue unos minutos antes para completar la ficha (ver política del consultorio).\ntiene_turnos_previos: ${tieneTurnosPrevios} — ${tieneTurnosPrevios ? "ya tuvo consultas anteriores, NO aplicar descuentos que digan 'solo primera consulta'." : "nunca tuvo un turno confirmado, puede aplicar descuentos de primera consulta si corresponde."}`;
}

// ─────────────────────────────────────────────
//  EJECUTOR DE TOOLS
// ─────────────────────────────────────────────
// ─── Grupo familiar: ¿para quién es el turno? ─────────────────
const normNombre = s => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const PALABRAS_GENERICAS = new Set(["para", "paciente", "persona", "personas", "mismo", "misma", "quien", "escribe", "que", "del", "los", "las", "mio", "mia", "turno", "otra", "otro", "alguien", "familiar"]);
// Relaciones: "mi hijo", "mi mamá"… no son nombres
const PALABRAS_RELACION = new Set(["hijo", "hija", "hijos", "hijas", "nene", "nena", "nenes", "chico", "chica", "bebe", "mama", "papa", "madre", "padre", "esposo", "esposa", "marido", "mujer", "pareja", "novio", "novia", "abuelo", "abuela", "nieto", "nieta", "hermano", "hermana", "tio", "tia", "sobrino", "sobrina", "primo", "prima", "suegro", "suegra", "cunado", "cunada", "amigo", "amiga", "vecino", "vecina", "senora", "senor"]);
const tokensNombre = s => normNombre(s).split(/[^a-zñ]+/).filter(t => t.length >= 3 && !PALABRAS_GENERICAS.has(t) && !PALABRAS_RELACION.has(t));
// Cuántas palabras del nombre buscado coinciden (+0,5 si coincide el primer nombre)
function puntajeNombre(tokens, nombre) {
  const del = tokensNombre(nombre);
  if (!del.length) return 0;
  const coinciden = tokens.filter(t => del.includes(t)).length;
  return coinciden ? coinciden + (tokens.includes(del[0]) ? 0.5 : 0) : 0;
}

// Devuelve { titular } | { familiar } | { pedirNombre } | { ambiguo: [nombres] } | { desconocido }
function resolverDestinatario(paraQuien, patient, familiares = []) {
  const titularConNombre = !!patient?.nombre && patient.nombre !== "Paciente";
  const tokens = tokensNombre(paraQuien);
  if (!tokens.length) {
    const nombra = normNombre(paraQuien).split(/[^a-zñ]+/).some(t => PALABRAS_RELACION.has(t));
    return nombra ? { pedirNombre: true } : { titular: true };
  }
  const candidatos = [
    ...(titularConNombre ? [{ titular: true, nombre: patient.nombre, puntaje: puntajeNombre(tokens, patient.nombre) }] : []),
    ...familiares.map(f => ({ familiar: f, nombre: f.nombre, puntaje: puntajeNombre(tokens, f.nombre) })),
  ].filter(c => c.puntaje > 0).sort((a, b) => b.puntaje - a.puntaje);
  // Sin coincidencias: si quien escribe todavía no dio su nombre, puede ser el suyo
  if (!candidatos.length) return titularConNombre ? { desconocido: true } : { titular: true };
  const empatados = candidatos.filter(c => c.puntaje === candidatos[0].puntaje);
  if (empatados.length > 1) return { ambiguo: empatados.map(c => c.nombre) };
  return candidatos[0];
}

// Mismo nombre (ignorando tildes, mayúsculas y orden), o uno contenido en el otro ("Elena Gómez" ⊂ "Elena Gómez Ruiz")
function mismaPersona(a, b) {
  const ta = tokensNombre(a), tb = tokensNombre(b);
  if (!ta.length || !tb.length) return false;
  const [menor, mayor] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  return menor.length >= 2 && menor.every(t => mayor.includes(t));
}

const MAX_FAMILIARES = 12;

// ¿Quien escribe pidió un turno para sí mismo? Se mira su último mensaje que hable de para quién es:
// "para mí" → sí; si en cambio nombra a la persona de la coordinación del doctor → no.
const PARA_SI_MISMO_RE = /\bpara\s+m[ií](?![a-záéíóúñ])|\bm[ií]o(?![a-záéíóúñ])|\bmi\s+turno(?![a-záéíóúñ])|\ba\s+mi\s+nombre|\byo\s+(tambi[eé]n\s+)?(necesito|quiero|tengo\s+que)(?![a-záéíóúñ])/i;
function pidioParaSiMismo(mensajesUsuario = [], familiarCoord, titular) {
  const propios = new Set(tokensNombre(titular?.nombre || ""));
  const deFamiliar = familiarCoord ? tokensNombre(familiarCoord.nombre).filter(t => !propios.has(t)) : [];
  for (let i = mensajesUsuario.length - 1; i >= Math.max(0, mensajesUsuario.length - 6); i--) {
    const txt = String(mensajesUsuario[i] || "");
    if (PARA_SI_MISMO_RE.test(txt)) return true;
    const t = tokensNombre(txt);
    if (deFamiliar.some(x => t.includes(x))) return false;
  }
  return false;
}

// Durante una coordinación del doctor, ¿este pedido es para otra persona (turno aparte)?
// Devuelve { aparte: false } (es el turno de la coordinación) o { aparte: true, familiar } (familiar null = el titular).
function pedidoAparteDeCoordinacion(input, patient, familiares, familiarCoord, pideParaSiMismo) {
  if (!input?.para_quien) return { aparte: false };
  const dest = resolverDestinatario(input.para_quien, patient, familiares);
  if (dest.familiar && dest.familiar.id !== familiarCoord?.id) return { aparte: true, familiar: dest.familiar };
  // Coordinación para un familiar y el modelo puso al titular: solo vale si el paciente lo pidió para sí mismo
  // (si no, suele ser un error del modelo y el turno sigue siendo el de la coordinación)
  if (dest.titular && familiarCoord && pideParaSiMismo) return { aparte: true, familiar: null };
  return { aparte: false };
}

// ¿El último paso de reserva en el historial fue ofrecer horarios (check_availability) sin agendar después?
function ofrecioHorariosSinAgendar(hist = []) {
  for (let i = hist.length - 1; i >= Math.max(0, hist.length - 12); i--) {
    const m = hist[i];
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    const tools = m.content.filter(b => b.type === "tool_use").map(b => b.name);
    if (tools.includes("create_appointment")) return false;
    if (tools.includes("check_availability")) return true;
  }
  return false;
}

// ¿El texto nombra (por su primer nombre) a alguien del grupo familiar que no tiene ningún turno futuro?
// (El titular no cuenta: Mía lo saluda por su nombre todo el tiempo.)
async function nombraPersonaSinTurno(texto, telefono) {
  const palabras = new Set(normNombre(texto).split(/[^a-zñ]+/));
  const familiares = await db.getFamiliares(telefono);
  const turnos = db.pool && familiares.length ? (await db.pool.query(
    `SELECT familiar_id FROM turnos WHERE familiar_id = ANY($1::int[]) AND inicio > NOW()
       AND estado NOT IN ('cancelado', 'reprogramado', 'aca', 'asa')`, [familiares.map(f => f.id)])).rows : [];
  const conTurno = new Set(turnos.map(t => t.familiar_id).filter(Boolean));
  return familiares.some(f => !conTurno.has(f.id) && palabras.has(tokensNombre(f.nombre)[0]));
}

// Turnos que puede ver/cancelar quien escribe: los de su teléfono y los de las personas a su cargo
// (aunque los haya pedido otro titular, por ejemplo la madre)
async function turnosVisibles(telefono, creds) {
  const familiares = await db.getFamiliares(telefono).catch(() => []);
  const extra = await db.getEventosFuturosDeFamiliares(familiares.map(f => f.id)).catch(() => []);
  return getPatientAppointments(telefono, null, creds, extra);
}

// Alta de una persona en el grupo familiar de un titular, identificada por DNI (Mía y panel).
// Si el DNI ya existe en el consultorio (por ejemplo, la cargó el otro padre) y el nombre es compatible,
// se vincula a la misma persona en lugar de crear una copia.
async function registrarEnGrupo({ telefono, titular, nombre, dni, obra_social, creado_por, consultorio_id }) {
  nombre = String(nombre || "").trim().replace(/\s+/g, " ");
  const d = db.normDni(dni);
  if (tokensNombre(nombre).length < 2) return { estado: "nombre_incompleto" };
  if (!d || d.length < 7 || d.length > 8) return { estado: "dni_invalido" };
  if (mismaPersona(nombre, titular?.nombre) || (titular?.dni && db.normDni(titular.dni) === d)) return { estado: "es_titular" };
  const grupo = await db.getFamiliares(telefono);
  // Ya está en su grupo (por DNI)
  const enGrupo = grupo.find(f => f.dni === d);
  // El DNI es de otra persona de su mismo grupo (nombre que no coincide): probablemente un DNI mal dado
  if (enGrupo && !tokensNombre(enGrupo.nombre).some(t => tokensNombre(nombre).includes(t))) return { estado: "dni_de_otro_del_grupo", existente: enGrupo };
  if (enGrupo) {
    const act = obra_social ? await db.updateFamiliar(enGrupo.id, { obra_social }, { soloVacios: true }) : enGrupo;
    return { estado: "ya_estaba", familiar: act || enGrupo };
  }
  const existente = await db.getFamiliarPorDni(consultorio_id, d);
  // Persona de su grupo cargada antes sin DNI: se le completa
  const sinDni = !existente && grupo.find(f => !f.dni && mismaPersona(f.nombre, nombre));
  if (sinDni) return { estado: "ya_estaba", familiar: await db.updateFamiliar(sinDni.id, { dni: d, ...(obra_social ? { obra_social } : {}) }, { soloVacios: true }) };
  if (grupo.length >= MAX_FAMILIARES) return { estado: "grupo_lleno", cantidad: grupo.length };
  if (existente) {
    // Mismo DNI: tiene que coincidir al menos el nombre o el apellido
    const comunes = tokensNombre(existente.nombre).filter(t => tokensNombre(nombre).includes(t));
    if (!comunes.length) return { estado: "conflicto_dni", existente };
    const otros = await db.getTitularesDeFamiliar(existente.id);
    await db.vincularFamiliar(existente.id, telefono, creado_por);
    if (obra_social) await db.updateFamiliar(existente.id, { obra_social }, { soloVacios: true });
    return { estado: "vinculado", familiar: await db.getFamiliar(existente.id), otros_titulares: otros };
  }
  try {
    return { estado: "creado", familiar: await db.addFamiliar({ telefono_titular: telefono, consultorio_id, nombre, dni: d, obra_social: obra_social || null, creado_por }) };
  } catch (e) {
    // Carrera: otro titular lo creó en el mismo momento → se vincula
    if (e.code === "23505") return registrarEnGrupo({ telefono, titular, nombre, dni: d, obra_social, creado_por, consultorio_id });
    throw e;
  }
}

// Aviso por WhatsApp a todos los miembros del equipo con teléfono cargado
async function avisarEquipo(consultorio_id, texto, perfil) {
  const equipo = await db.getUsersByConsultorio(consultorio_id).catch(() => []);
  for (const m of equipo) {
    if (m.telefono) await sendWhatsAppMessage(m.telefono, texto, perfil).catch(e => console.error(`[aviso-equipo] error con ${m.telefono}:`, e.message));
  }
}

// ── Lista de espera ────────────────────────────────────────────
const HORARIOS_CFG = cfg => ({ manana_desde: cfg?.horario_manana_desde, manana_hasta: cfg?.horario_manana_hasta, tarde_desde: cfg?.horario_tarde_desde, tarde_hasta: cfg?.horario_tarde_hasta });
// "Jue 14/1 a las 10:30" (mismo formato que las opciones de las coordinaciones)
function labelTurno(inicio) {
  const d = new Date(new Date(inicio).getTime() - 3 * 3600 * 1000);
  const hm = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  return `${DIAS_OPC[d.getUTCDay()]} ${d.getUTCDate()}/${d.getUTCMonth() + 1} a las ${hm}`;
}
const ymdDe = inicio => new Date(new Date(inicio).getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10);
const isoAR = ms => { const d = new Date(ms - 3 * 3600 * 1000); return `${d.toISOString().slice(0, 16)}:00-03:00`; };

// Se liberó un turno (el paciente canceló, avisó ACA o lo movió, o se borró desde el panel): busca en la lista
// de espera quién entra en ese hueco y lo deja registrado. No le escribe a nadie.
async function revisarListaEspera({ consultorio_id, perfil, inicio, duracion_min, excluir = {}, origen = "cancelación" }) {
  if (!db.pool || !inicio) return [];
  const ini = new Date(inicio);
  if (isNaN(ini) || ini.getTime() < Date.now() + 60 * 60 * 1000) return []; // ya pasó o es en menos de una hora
  const entradas = (await db.getListaEsperaParaFecha(consultorio_id, ymdDe(ini)))
    .filter(e => !(variantesTelefono(excluir.telefono).includes(e.telefono) && (e.familiar_id || null) === (excluir.familiar_id || null)));
  if (!entradas.length) return [];
  const cfg = await db.getConfig().catch(() => ({}));
  const creds = credsCalendar(perfil);
  const PASO = 30 * 60000;
  const finLiberado = ini.getTime() + (parseInt(duracion_min) || 30) * 60000;
  const porDuracion = {};
  const candidatos = [];
  for (const e of entradas) {
    const dur = parseInt(e.duracion_min) || 30;
    if (!porDuracion[dur]) {
      // Inicios que usan el hueco liberado (puede sumarse tiempo libre de al lado): primero el del turno liberado
      const inicios = [];
      for (let t = ini.getTime() - dur * 60000 + PASO; t < finLiberado; t += PASO) {
        if (t >= Date.now() + 60 * 60 * 1000 && ymdDe(t) === ymdDe(ini) && !validarHorarioAtencion(isoAR(t), dur, HORARIOS_CFG(cfg))) inicios.push(isoAR(t));
      }
      const libres = inicios.length ? await horariosLibres({ inicios, duracion_minutos: dur, creds }) : [];
      porDuracion[dur] = libres.sort((a, b) => Math.abs(new Date(a) - ini) - Math.abs(new Date(b) - ini))[0] || null;
    }
    if (porDuracion[dur]) candidatos.push({ entrada: e, inicio: porDuracion[dur], label: labelTurno(porDuracion[dur]) });
  }
  if (!candidatos.length) { console.log(`[lista-espera] hueco ${labelTurno(ini)}: ${entradas.length} en espera para ese día, ninguno entra`); return []; }
  await db.marcarHuecoListaEspera(candidatos.map(c => ({ id: c.entrada.id, inicio: c.inicio, label: c.label })));
  // Por ahora no se avisa por WhatsApp: el equipo lo ve en el panel (Inicio → Requiere tu atención)
  console.log(`[lista-espera] hueco ${labelTurno(ini)} (${origen}): candidatos ${candidatos.map(c => `${c.entrada.id}:${c.entrada.nombre || c.entrada.telefono}`).join(", ")}`);
  return candidatos;
}
// Inicios posibles (cada 30 min, en horario de atención, desde dentro de 1 hora) en un rango de días. Máximo 62 días.
function iniciosEnRango(desde, hasta, dur, cfg) {
  const out = [], minimo = Date.now() + 60 * 60 * 1000;
  let dia = desde;
  for (let n = 0; dia <= hasta && n < 62; n++, dia = sumarDiasYMD(dia, 1)) {
    for (let m = 6 * 60; m < 22 * 60; m += 30) {
      const ini = `${dia}T${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00-03:00`;
      if (new Date(ini).getTime() >= minimo && !validarHorarioAtencion(ini, dur, HORARIOS_CFG(cfg))) out.push(ini);
    }
  }
  return out;
}
const claveInicio = i => new Date(i).toISOString();
// Primer horario libre de una entrada de la lista que NO estaba libre cuando se la anotó (o sea, que se liberó después)
async function turnoLiberadoPara(entrada, creds, cfg) {
  const hoy = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  if (entrada.fecha_hasta < hoy) return null;
  const dur = parseInt(entrada.duracion_min) || 30;
  const yaLibres = new Set((entrada.libres_al_anotar || []).map(claveInicio));
  const inicios = iniciosEnRango(entrada.fecha_desde > hoy ? entrada.fecha_desde : hoy, entrada.fecha_hasta, dur, cfg).filter(i => !yaLibres.has(claveInicio(i)));
  if (!inicios.length) return null;
  const libre = (await horariosLibres({ inicios, duracion_minutos: dur, creds }))[0];
  return libre ? { inicio: libre, label: labelTurno(libre) } : null;
}

// En segundo plano: la respuesta al paciente no espera la búsqueda
function revisarListaEsperaSinEsperar(args) {
  revisarListaEspera(args).catch(e => console.error("[lista-espera] error revisando hueco:", e.message));
}

// Instante del turno: si la fecha no trae zona horaria, es hora Argentina
function inicioTurno(fecha_hora) {
  const f = String(fecha_hora || "");
  return new Date(/Z|[+-]\d{2}:?\d{2}$/.test(f) ? f : f.replace(" ", "T") + "-03:00");
}

// Teléfonos a los que ya se les mostró la lista de sus turnos (para permitir cancelar uno de varios)
const turnosMostrados = new Map();
const VENTANA_LISTA_TURNOS_MS = 30 * 60 * 1000;

// ── Opciones de una coordinación del doctor ─────────────────────
// Las opciones se guardan como texto ("• Mar 5/1 a las 10:30 | • Mar 5/1 a las 11:00", o agrupadas:
// "Mar 5/1 a las 10:30, 11:00"). Se pasan a fechas para volver a verificarlas contra el calendario.
const MESES_OPC = ["enero","febrero","marzo","abril","mayo","junio","julio","agosto","septiembre","octubre","noviembre","diciembre"];
const DIAS_OPC = ["Dom","Lun","Mar","Mié","Jue","Vie","Sáb"];
function parsearOpciones(texto, referencia = new Date()) {
  if (!texto) return [];
  const ref = new Date(referencia);
  const refAR = new Date((isNaN(ref) ? Date.now() : ref.getTime()) - 3 * 3600 * 1000);
  const fechaRe = new RegExp(`(\\d{1,2})\\s*(?:\\/\\s*(\\d{1,2})(?:\\/(\\d{2,4}))?|de\\s+(${MESES_OPC.join("|")})(?:\\s+de\\s+(\\d{4}))?)`, "i");
  const horaRe = /(\d{1,2})(?:[:.](\d{2})|\s*(?:hs|h)(?![a-záéíóúñ]))\s*(p\.?\s*m\.?|a\.?\s*m\.?)?/gi;
  const out = [], vistos = new Set();
  let fecha = null;
  for (const seg of String(texto).split(/\s*(?:\||•|;|\n|\\n)\s*/)) {
    let resto = seg;
    const f = seg.match(fechaRe);
    if (f && (f[2] || f[4])) {
      const dia = parseInt(f[1]);
      const mes = f[2] ? parseInt(f[2]) - 1 : MESES_OPC.indexOf(f[4].toLowerCase());
      let anio = f[3] ? parseInt(f[3]) : (f[5] ? parseInt(f[5]) : refAR.getUTCFullYear());
      if (anio < 100) anio += 2000;
      // Sin año: es la próxima vez que cae esa fecha desde que se mandaron las opciones
      if (!f[3] && !f[5] && Date.UTC(anio, mes, dia) < Date.UTC(refAR.getUTCFullYear(), refAR.getUTCMonth(), refAR.getUTCDate()) - 2 * 86400000) anio++;
      if (dia >= 1 && dia <= 31 && mes >= 0 && mes <= 11) fecha = { anio, mes, dia };
      resto = seg.replace(f[0], " ");
    }
    if (!fecha) continue;
    for (const h of resto.matchAll(horaRe)) {
      let hh = parseInt(h[1]); const mm = h[2] ? parseInt(h[2]) : 0;
      if (h[3] && /^p/i.test(h[3]) && hh < 12) hh += 12;
      if (hh > 23 || mm > 59) continue;
      const ymd = `${fecha.anio}-${String(fecha.mes + 1).padStart(2, "0")}-${String(fecha.dia).padStart(2, "0")}`;
      const hm = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
      const inicio = `${ymd}T${hm}:00-03:00`;
      if (vistos.has(inicio)) continue;
      vistos.add(inicio);
      const dow = new Date(Date.UTC(fecha.anio, fecha.mes, fecha.dia)).getUTCDay();
      out.push({ inicio, label: `${DIAS_OPC[dow]} ${fecha.dia}/${fecha.mes + 1} a las ${hm}` });
    }
  }
  return out;
}
const textoOpciones = lista => lista.map(o => `• ${o.label}`).join(" | ");

const NOTA_ORDEN_SLOTS = "Los horarios están en orden cronológico: el primero es el más próximo. Si ofrecés varias fechas, nombralas de la más próxima a la más lejana. Nunca digas 'antes', 'más pronto' o 'más temprano' para una fecha que viene después de otra que ya nombraste.";

// ── Comparaciones de fechas en la respuesta ─────────────────────
// Detecta "si preferís antes, tengo el jueves 7/1" cuando la fecha anterior mencionada era el 5/1.
function fechasMencionadas(texto, referencia = new Date()) {
  const refAR = new Date(new Date(referencia).getTime() - 3 * 3600 * 1000);
  const hoy = Date.UTC(refAR.getUTCFullYear(), refAR.getUTCMonth(), refAR.getUTCDate());
  const re = new RegExp(`(\\d{1,2})\\s*(?:\\/\\s*(\\d{1,2})(?:\\/(\\d{2,4}))?(?![\\d:])|de\\s+(${MESES_OPC.join("|")})(?![a-záéíóúñ])(?:\\s+(?:de|del)\\s+(\\d{4}))?)`, "gi");
  const out = [];
  for (const m of String(texto).matchAll(re)) {
    const dia = parseInt(m[1]);
    const mes = m[2] ? parseInt(m[2]) - 1 : MESES_OPC.indexOf(m[4].toLowerCase());
    if (dia < 1 || dia > 31 || mes < 0 || mes > 11) continue;
    let anio = m[3] ? parseInt(m[3]) : (m[5] ? parseInt(m[5]) : refAR.getUTCFullYear());
    if (anio < 100) anio += 2000;
    if (!m[3] && !m[5] && Date.UTC(anio, mes, dia) < hoy - 2 * 86400000) anio++;
    out.push({ pos: m.index, fin: m.index + m[0].length, ts: Date.UTC(anio, mes, dia), txt: m[0] });
  }
  return out;
}
const ANTES_FECHA_RE = /(?<![a-záéíóúñ])(antes|m[aá]s\s+temprano|m[aá]s\s+pronto|anteriores?)(?![a-záéíóúñ])/gi;
const DESPUES_FECHA_RE = /(?<![a-záéíóúñ])(despu[eé]s|m[aá]s\s+adelante|posteriores?)(?![a-záéíóúñ])/gi;
// Devuelve la descripción del error, o null si las comparaciones entre fechas son coherentes
function comparacionFechasErronea(texto, referencia = new Date()) {
  const fechas = fechasMencionadas(texto, referencia);
  if (fechas.length < 2) return null;
  const revisar = (re, mal) => {
    for (const m of String(texto).matchAll(re)) {
      // "10 minutos antes", "24 hs antes": no comparan fechas
      if (/\d+\s*(minutos?|min|horas?|hs|h|d[ií]as?|semanas?)\s*$/i.test(String(texto).slice(Math.max(0, m.index - 20), m.index))) continue;
      const previa = fechas.filter(f => f.fin <= m.index).pop();
      // La fecha comparada tiene que estar en la misma oración que la palabra
      const siguiente = fechas.find(f => f.pos >= m.index + m[0].length && !/[.!?\n]/.test(String(texto).slice(m.index, f.pos)));
      if (previa && siguiente && previa.ts !== siguiente.ts && mal(siguiente.ts, previa.ts)) {
        return `dijiste "${m[0]}" para el ${siguiente.txt}, pero el ${siguiente.txt} es ${siguiente.ts > previa.ts ? "DESPUÉS" : "ANTES"} del ${previa.txt}`;
      }
    }
    return null;
  };
  return revisar(ANTES_FECHA_RE, (sig, prev) => sig > prev) || revisar(DESPUES_FECHA_RE, (sig, prev) => sig < prev);
}

// Vuelve a verificar contra el calendario las opciones que se le mandaron al paciente.
// Devuelve null si no se pudieron leer las opciones (en ese caso no se cambia nada).
async function opcionesVigentes(pendingTask, creds, cfg = {}) {
  const parsed = parsearOpciones(pendingTask?.opciones, pendingTask?.created_at || Date.now());
  if (!parsed.length) return null;
  const dur = parseInt(pendingTask.duracion_min) || 30;
  const horarios = { manana_desde: cfg.horario_manana_desde, manana_hasta: cfg.horario_manana_hasta, tarde_desde: cfg.horario_tarde_desde, tarde_hasta: cfg.horario_tarde_hasta };
  const futuras = parsed.filter(o => new Date(o.inicio) > new Date() && !validarHorarioAtencion(o.inicio, dur, horarios));
  const libresSet = new Set(await horariosLibres({ inicios: futuras.map(o => o.inicio), duracion_minutos: dur, creds }));
  const libres = futuras.filter(o => libresSet.has(o.inicio));
  const noDisponibles = parsed.filter(o => !libresSet.has(o.inicio));
  return { libres, noDisponibles, texto: textoOpciones(libres) };
}

// Opciones nuevas dentro del rango fijo del doctor (desde hoy si el rango ya empezó)
async function opcionesNuevasEnRango(pendingTask, creds, cfg = {}) {
  if (!pendingTask?.fecha_desde || !pendingTask?.fecha_hasta) return null;
  const hoy = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  const desde = pendingTask.fecha_desde > hoy ? pendingTask.fecha_desde : hoy;
  if (desde > pendingTask.fecha_hasta) return [];
  const horarios = { manana_desde: cfg.horario_manana_desde, manana_hasta: cfg.horario_manana_hasta, tarde_desde: cfg.horario_tarde_desde, tarde_hasta: cfg.horario_tarde_hasta };
  const slots = await getAvailableSlotsInRange({ fecha_desde: desde, fecha_hasta: pendingTask.fecha_hasta, duracion_min: parseInt(pendingTask.duracion_min) || 30, max_slots: 6, horarios, creds });
  return (slots || []).map(sl => {
    const d = new Date(new Date(sl.inicio).getTime() - 3 * 3600 * 1000);
    const hm = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
    return { inicio: sl.inicio, label: `${DIAS_OPC[d.getUTCDay()]} ${d.getUTCDate()}/${d.getUTCMonth() + 1} a las ${hm}` };
  });
}

async function executeTool(name, input, telefono, cfg = {}, perfil = null, consultorio_id = DEFAULT_CONSULTORIO_ID, opts = {}) {
  const creds = credsCalendar(perfil);
  console.log(`[tool] ${name}`, JSON.stringify(input, null, 2));
  const patient = await db.getPatient(telefono);
  // ¿Para quién es el turno? El titular (quien escribe) o alguien de su grupo familiar.
  // En la coordinación del doctor la persona ya la eligió el consultorio.
  let familiarDestino = null, turnoAparte = false;
  if (name === "check_availability" || name === "create_appointment") {
    if (opts.coordinacionDoctor) {
      familiarDestino = opts.familiarCoordinacion || null;
      // Pedido para otra persona en medio de la coordinación: es un turno aparte, la coordinación sigue pendiente
      const familiaresCoord = await db.getFamiliares(telefono).catch(() => []);
      const ap = pedidoAparteDeCoordinacion(input, patient, familiaresCoord, opts.familiarCoordinacion, opts.pideParaSiMismo);
      if (ap.aparte) {
        turnoAparte = true;
        console.log(`[agent] ${name} — ${telefono}: pedido aparte de la coordinación, para ${ap.familiar ? ap.familiar.nombre : "el titular"}`);
        opts = { ...opts, coordinacionDoctor: false, familiarCoordinacion: null, duracionCoordinacion: null, expandir: true, pendingTask: null };
      }
    }
    if (!opts.coordinacionDoctor) {
      const familiares = await db.getFamiliares(telefono).catch(() => []);
      const dest = resolverDestinatario(input.para_quien, patient, familiares);
      const titularNombre = patient?.nombre && patient.nombre !== "Paciente" ? patient.nombre : "la persona que escribe";
      if (dest.pedirNombre) {
        console.log(`[agent] ${name} en pausa — ${telefono}: falta el nombre de la persona ("${input.para_quien}")`);
        return { error: `Todavía no sé quién es "${input.para_quien}". Preguntale a quien escribe el nombre completo de la persona que va a venir. Si no está en su grupo familiar, pedile sus datos igual que a un paciente nuevo según el flujo, más su DNI, y registrala con agregar_familiar antes de buscar o agendar.` };
      }
      if (dest.ambiguo) {
        console.log(`[agent] ${name} en pausa — ${telefono}: "${input.para_quien}" es ambiguo (${dest.ambiguo.join(", ")})`);
        return { error: `"${input.para_quien}" puede ser ${dest.ambiguo.join(" o ")}. Preguntale para quién es el turno y usá su nombre completo en para_quien.` };
      }
      if (dest.desconocido) {
        console.log(`[agent] ${name} en pausa — ${telefono}: "${input.para_quien}" no está en el grupo familiar de ${titularNombre}`);
        return { error: `${input.para_quien} no es ${titularNombre} ni está en su grupo familiar. Si el turno es para otra persona, pedí sus datos igual que a un paciente nuevo según el flujo (nombre completo, DNI y, si el flujo la pide, obra social), de a uno, y registrala con agregar_familiar. Después buscá y agendá con su nombre en para_quien. No ofrezcas horarios todavía.` };
      }
      familiarDestino = dest.familiar || null;
      if (familiarDestino && !familiarDestino.dni) {
        console.log(`[agent] ${name} en pausa — ${telefono}: ${familiarDestino.nombre} no tiene DNI cargado`);
        return { error: `Antes de buscar o agendar para ${familiarDestino.nombre} necesito su DNI. Pedíselo y registralo con agregar_familiar (nombre "${familiarDestino.nombre}" y el DNI).` };
      }
    }
  }
  // En una coordinación del doctor se usa la duración con la que se buscaron las opciones enviadas
  if (opts.duracionCoordinacion && (name === "check_availability" || name === "create_appointment")) {
    if (parseInt(input.duracion_minutos) !== opts.duracionCoordinacion) {
      console.log(`[agent] ${name}: duración ${input.duracion_minutos} → ${opts.duracionCoordinacion} min (la de la coordinación)`);
    }
    input = { ...input, duracion_minutos: opts.duracionCoordinacion };
  }
  switch (name) {
    case "check_availability": {
      const resultado = await checkAvailability({
        ...input,
        creds,
        horarios: {
          manana_desde: cfg.horario_manana_desde,
          manana_hasta: cfg.horario_manana_hasta,
          tarde_desde:  cfg.horario_tarde_desde,
          tarde_hasta:  cfg.horario_tarde_hasta,
        },
      });

      // Respuesta estructurada cuando se buscó una hora específica
      if (input.hora_preferida && resultado && typeof resultado === "object" && !Array.isArray(resultado)) {
        const { hora_buscada, slots_en_horario, slots_alternativos } = resultado;
        if (slots_en_horario.length === 0 && slots_alternativos.length === 0) {
          return { disponible: false, mensaje: `No encontré turnos libres a las ${hora_buscada} ni horarios alternativos en los próximos 365 días.` };
        }
        return {
          disponible: true,
          hora_buscada,
          // Si hay exactos, el agente los ofrece primero como lo pedido
          slots_en_horario,
          // Si no hay exactos, el agente DEBE decir "no hay a las HH:MM, pero tengo:" antes de listar estos
          slots_alternativos,
          sin_horario_exacto: slots_en_horario.length === 0,
          orden: NOTA_ORDEN_SLOTS,
        };
      }

      // Respuesta plana para búsquedas sin hora preferida
      let slots = Array.isArray(resultado) ? resultado : [];
      // Sin rango fijo del doctor: avanzar de a 7 días hasta encontrar o cubrir 365 días
      if (slots.length === 0 && opts.expandir && input.fecha_desde && input.fecha_hasta) {
        const DIA = 24 * 60 * 60 * 1000;
        const limite = new Date(input.fecha_desde).getTime() + 365 * DIA;
        let desde = new Date(input.fecha_hasta).getTime();
        while (slots.length === 0 && desde < limite) {
          const hasta = desde + 7 * DIA;
          const r = await checkAvailability({
            ...input,
            fecha_desde: new Date(desde).toISOString(),
            fecha_hasta: new Date(hasta).toISOString(),
            creds,
            horarios: { manana_desde: cfg.horario_manana_desde, manana_hasta: cfg.horario_manana_hasta, tarde_desde: cfg.horario_tarde_desde, tarde_hasta: cfg.horario_tarde_hasta },
          });
          slots = Array.isArray(r) ? r : [];
          console.log(`[tool] check_availability expansión ${new Date(desde).toISOString().slice(0,10)} → ${new Date(hasta).toISOString().slice(0,10)}: ${slots.length} slots`);
          desde = hasta;
        }
        if (slots.length === 0) return { disponible: false, mensaje: "No encontré turnos libres en los próximos 365 días." };
      }
      if (slots.length === 0) {
        return { disponible: false, mensaje: "No encontré turnos libres en ese período." };
      }
      return { disponible: true, slots, orden: NOTA_ORDEN_SLOTS };
    }
    case "create_appointment": {
      // El turno siempre es para quien escribe: los datos salen de su ficha, nunca del modelo.
      // En la coordinación del doctor no se exige nombre: el consultorio ya registró al paciente.
      if (!opts.coordinacionDoctor && (!patient?.nombre || patient.nombre === "Paciente")) {
        return { error: "Falta el nombre del paciente que está escribiendo. Pedíselo y guardalo con save_patient_data antes de agendar. Solo podés agendar turnos para la persona que te escribe." };
      }
      // El turno tiene que caer dentro del horario de atención del panel (mismas reglas que la búsqueda)
      const fueraDeHorario = validarHorarioAtencion(input.fecha_hora, input.duracion_minutos, {
        manana_desde: cfg.horario_manana_desde, manana_hasta: cfg.horario_manana_hasta,
        tarde_desde:  cfg.horario_tarde_desde,  tarde_hasta:  cfg.horario_tarde_hasta,
      });
      if (fueraDeHorario) {
        console.warn(`[agent] create_appointment fuera de horario — ${telefono}: ${input.fecha_hora} (${fueraDeHorario})`);
        return { error: `${fueraDeHorario} No agendes este horario: buscá con check_availability y ofrecé solo los horarios que devuelve, usando su campo "label".` };
      }
      // A nombre de quién queda: el titular o la persona de su grupo familiar
      const nombreTurno = familiarDestino ? familiarDestino.nombre : (patient?.nombre || "Paciente");
      const titularNombre = patient?.nombre && patient.nombre !== "Paciente" ? patient.nombre : null;
      // Reprogramación: solo se puede reemplazar un turno propio del paciente (o de su grupo familiar)
      let turnoAReemplazar = null;
      if (input.reemplaza_event_id) {
        const propios = await turnosVisibles(telefono, creds);
        turnoAReemplazar = propios.find(t => t.event_id === input.reemplaza_event_id) || null;
        if (!turnoAReemplazar) return { error: "El turno indicado en reemplaza_event_id no es de este paciente. Usá get_patient_appointments para obtener el event_id correcto." };
        // El turno nuevo tiene que ser para la misma persona que el que se reemplaza
        const registrado = await db.getTurnoByEvent(turnoAReemplazar.event_id).catch(() => null);
        if (registrado && (registrado.familiar_id || null) !== (familiarDestino?.id || null)) {
          return { error: `Ese turno es de ${registrado.nombre || "otra persona"} y el nuevo sería para ${nombreTurno}. Usá en para_quien el nombre de la persona del turno que se mueve.` };
        }
      }
      const resultado = await createAppointment({
        fecha_hora:           input.fecha_hora,
        tipo_practica:        input.tipo_practica,
        duracion_minutos:     input.duracion_minutos,
        profesional_id:       input.profesional_id,
        creds,
        excluir_event_id:     turnoAReemplazar?.event_id,
        paciente_nombre:      nombreTurno,
        paciente_telefono:    telefono,
        paciente_dni:         familiarDestino ? familiarDestino.dni : patient.dni,
        paciente_obra_social: familiarDestino ? familiarDestino.obra_social : patient.obra_social,
        responsable:          familiarDestino ? (titularNombre || "titular del teléfono") : undefined,
      });
      // Marcar que el paciente ya realizó al menos un turno (desactiva descuento de primera consulta)
      if (resultado?.event_id && !familiarDestino && !patient?.primer_turno_realizado) {
        db.setPatientPrimerTurno(telefono).catch(e => console.error("[primer_turno] error:", e.message));
      }
      if (resultado?.event_id) {
        // Turno agendado: la coordinación del doctor, si había una, queda cerrada
        // (salvo que este turno sea un pedido aparte, para otra persona: la coordinación sigue pendiente)
        const task = turnoAparte ? null : await db.getPendingTask(telefono).catch(() => null);
        if (turnoAparte) console.log(`[agent] turno aparte ${resultado.event_id} — la coordinación del doctor sigue pendiente`);
        if (task) {
          await db.updatePendingTaskStatus(task.id, "completed").catch(e => console.error("[pending_task] error cerrando:", e.message));
          console.log(`[agent] pending_task ${task.id} → completed (turno ${resultado.event_id})`);
        }
        const aNombre = familiarDestino ? familiarDestino.nombre : (patient?.nombre || "el paciente");
        await db.registrarTurno({
          consultorio_id, event_id: resultado.event_id, telefono, familiar_id: familiarDestino?.id || null,
          nombre: nombreTurno, practica: input.tipo_practica,
          inicio: inicioTurno(input.fecha_hora), duracion_min: parseInt(input.duracion_minutos) || 30,
          origen: opts.coordinacionDoctor ? "coordinacion" : "paciente",
          detalle: turnoAReemplazar ? `reprogramado desde ${turnoAReemplazar.label}` : (opts.coordinacionDoctor ? "por coordinación del doctor" : "pedido por el paciente"),
        }).catch(e => console.error("[turnos] error registrando:", e.message));
        // Reprogramación: el turno nuevo ya existe, recién ahora se cancela el anterior
        let reemplazo = {};
        if (turnoAReemplazar) {
          try {
            await cancelAppointment({ event_id: turnoAReemplazar.event_id, creds });
            reemplazo = { turno_anterior_cancelado: turnoAReemplazar.label };
            const movidoReg = await db.cambiarEstadoTurno(turnoAReemplazar.event_id, "reprogramado", "el paciente lo movió a otro horario").catch(() => null);
            revisarListaEsperaSinEsperar({ consultorio_id, perfil, inicio: turnoAReemplazar.inicio, duracion_min: movidoReg?.duracion_min, excluir: { telefono: movidoReg?.telefono || telefono, familiar_id: movidoReg?.familiar_id }, origen: "el paciente movió su turno" });
            console.log(`[agent] reprogramación — ${telefono}: cancelado ${turnoAReemplazar.event_id} (${turnoAReemplazar.label})`);
          } catch (e) {
            console.error(`[agent] reprogramación — no se pudo cancelar ${turnoAReemplazar.event_id}:`, e.message);
            reemplazo = { aviso: `El turno nuevo quedó agendado, pero no se pudo cancelar el anterior (${turnoAReemplazar.label}). Avisale al paciente que el consultorio lo va a revisar.` };
          }
        }
        const nota = familiarDestino
          ? `El turno quedó a nombre de ${aNombre}, del grupo familiar de ${titularNombre || "quien escribe"}. Confirmale a quien te escribe que el turno es para ${aNombre}.`
          : `El turno quedó a nombre de ${aNombre}, la persona que te escribe. Confirmáselo a ella, no a otra persona.`;
        return { ...resultado, ...reemplazo, a_nombre_de: aNombre, es_familiar: !!familiarDestino, nota };
      }
      if (resultado?.ok === false && !resultado.conflicto_propio && opts.coordinacionDoctor && opts.pendingTask) {
        // Coordinación del doctor: las opciones enviadas pueden haberse ocupado después de mandarlas.
        // Se vuelven a verificar y se le dan al agente solo las que siguen libres (nunca la lista vieja).
        try {
          const pt = opts.pendingTask;
          const vig = await opcionesVigentes(pt, creds, cfg);
          if (vig && vig.libres.length) {
            console.log(`[agent] coordinación ${pt.id} — ${input.fecha_hora} ocupado; siguen libres ${vig.libres.length} de las opciones enviadas: ${vig.texto}`);
            return { ...resultado, opciones_que_siguen_libres: vig.texto, error: `Ese horario ya no está disponible. De las opciones que le habías enviado al paciente, las ÚNICAS que siguen libres son: ${vig.texto}. Decile que ese horario ya no está disponible y ofrecele solo estas. No repitas las otras opciones de la lista original: ya no están libres. No le digas que otro lo tomó.` };
          }
          // Opciones ilegibles (vig null): no se puede saber cuáles siguen libres → comportamiento anterior
          const nuevas = vig ? await opcionesNuevasEnRango(pt, creds, cfg) : null;
          if (nuevas && nuevas.length) {
            const texto = textoOpciones(nuevas);
            await db.updatePendingTaskOpciones(pt.id, texto).catch(e => console.error("[pending_task] error guardando opciones:", e.message));
            console.log(`[agent] coordinación ${pt.id} — ninguna opción enviada sigue libre; nuevas en el rango: ${texto}`);
            return { ...resultado, opciones_nuevas: texto, error: `Ese horario ya no está disponible y ninguna de las opciones que le habías enviado sigue libre. Estas son las opciones libres dentro de las fechas que indicó el doctor: ${texto}. Decile que esos horarios ya no están disponibles y ofrecele estas. No le digas que otro los tomó.` };
          }
          if (nuevas) {
            console.log(`[agent] coordinación ${pt.id} — no queda lugar en el rango del doctor`);
            return { ...resultado, error: "Ese horario ya no está disponible y no queda ningún horario libre en las fechas que indicó el doctor. Usá notificar_doctor_rechazo en este mismo mensaje y decile al paciente que le vas a consultar al doctor por otra fecha. No le ofrezcas otros horarios." };
          }
          if (vig) {
            // Sin rango fijo: se puede buscar libremente
            return { ...resultado, error: resultado.error + " Ninguna de las opciones que le habías enviado sigue libre: no las repitas. Buscá otro horario con check_availability y ofrecé solo lo que devuelva. No le digas al paciente que otro lo tomó." };
          }
        } catch (e) {
          console.error("[agent] error reverificando opciones de la coordinación:", e.message);
        }
      }
      if (resultado?.ok === false) {
        const guia = resultado.conflicto_propio
          ? " Si el paciente quiere mover ese turno, volvé a llamar a create_appointment con reemplaza_event_id (event_id de get_patient_appointments)."
          : " Buscá otro horario con check_availability. No le digas al paciente que otro lo tomó: decile simplemente que ese horario no está disponible.";
        return { ...resultado, error: resultado.error + guia };
      }
      return resultado;
    }
    case "cancel_appointment": {
      // Solo se pueden cancelar turnos agendados con el teléfono de quien escribe
      const propios = await turnosVisibles(telefono, creds);
      const turno = propios.find(t => t.event_id === input.event_id);
      if (!turno) {
        console.warn(`[agent] cancelación bloqueada — ${telefono} intentó cancelar ${input.event_id}, que no es suyo`);
        return { error: "Ese turno no pertenece a la persona que te escribe. Solo podés cancelar turnos propios del paciente." };
      }
      // Con más de un turno, el paciente tiene que haber visto la lista y elegido cuál
      const mostrada = turnosMostrados.get(telefono);
      if (propios.length > 1 && !(mostrada && Date.now() - mostrada < VENTANA_LISTA_TURNOS_MS)) {
        turnosMostrados.set(telefono, Date.now());
        console.log(`[agent] cancelación en pausa — ${telefono} tiene ${propios.length} turnos, hay que preguntar cuál`);
        return {
          error: "El paciente tiene más de un turno. NO canceles todavía: mostrale la lista y preguntale cuál quiere cancelar.",
          turnos: propios.map(t => ({ event_id: t.event_id, turno: t.label, titulo: t.titulo })),
        };
      }
      let res;
      try { res = await cancelAppointment({ event_id: input.event_id, creds }); }
      catch (e) {
        console.error(`[agent] error cancelando ${input.event_id} en Calendar:`, e.message);
        return { ok: false, error: `No se pudo cancelar el turno del ${turno.label} en el calendario. No le digas que se canceló.` };
      }
      // La marca de "ya vio la lista" se mantiene (30 min): el paciente puede pedir cancelar varios a la vez
      const canceladoReg = await db.cambiarEstadoTurno(input.event_id, "cancelado", "cancelado por el paciente por WhatsApp").catch(() => null);
      revisarListaEsperaSinEsperar({ consultorio_id, perfil, inicio: turno.inicio, duracion_min: canceladoReg?.duracion_min, excluir: { telefono: canceladoReg?.telefono || telefono, familiar_id: canceladoReg?.familiar_id }, origen: "el paciente canceló" });
      return { ...res, turno_cancelado: turno.label, paciente: turno.paciente || null, nota: `Confirmale al paciente que se canceló el turno${turno.responsable && turno.paciente ? ` de ${turno.paciente}` : ""} del ${turno.label}.` };
    }
    case "get_patient_appointments": {
      const turnos = await turnosVisibles(telefono, creds);
      if (turnos.length > 1) turnosMostrados.set(telefono, Date.now());
      return { turnos };
    }
    case "save_patient_data": {
      const updated = await db.updatePatientData(telefono, {
        nombre: input.nombre || null, obra_social: input.obra_social || null,
      });
      console.log(`[paciente actualizado]`, updated);
      return { ok: true, guardado: updated };
    }
    case "agregar_familiar": {
      if (!patient?.nombre || patient.nombre === "Paciente") {
        return { error: "Primero preguntale a la persona que escribe su propio nombre completo y guardalo con save_patient_data. Después registrá a la persona de su grupo familiar." };
      }
      const r = await registrarEnGrupo({
        telefono, titular: patient, nombre: input.nombre, dni: input.dni, obra_social: input.obra_social,
        creado_por: "Mía (WhatsApp)", consultorio_id: patient.consultorio_id || consultorio_id,
      });
      const nombre = r.familiar?.nombre || String(input.nombre || "").trim();
      switch (r.estado) {
        case "nombre_incompleto": return { error: "Necesito el nombre y el apellido de la persona que va a venir. Pedíselo." };
        case "dni_invalido":      return { error: "Necesito el DNI de la persona que va a venir (7 u 8 números, sin puntos). Pedíselo de nuevo." };
        case "es_titular":        return { error: `Esa es la persona que te escribe (${patient.nombre}): no hace falta registrarla ni pedirle el DNI. Para sus turnos usá su nombre en para_quien.` };
        case "grupo_lleno":       return { error: `El grupo familiar ya tiene ${r.cantidad} personas. Decile que para agregar a alguien más se comunique con el consultorio.` };
        case "dni_de_otro_del_grupo":
          return { error: `Ese DNI ya está registrado para ${r.existente.nombre}, de su grupo familiar. Confirmá con la persona el DNI correcto de ${input.nombre}.` };
        case "conflicto_dni": {
          console.warn(`[familiar] ${telefono}: DNI ${db.normDni(input.dni)} ya registrado como ${r.existente.nombre}, no coincide con "${input.nombre}"`);
          await avisarEquipo(consultorio_id, `⚠ ${patient.nombre} (${telefono}) quiso agregar a "${input.nombre}" con DNI ${db.normDni(input.dni)}, pero ese DNI ya está registrado como ${r.existente.nombre}. No se registró: revisalo en Grupos familiares.`, perfil);
          return { error: "No pude registrar a esa persona con ese DNI. Decile que el consultorio lo va a revisar y se va a comunicar. No busques ni agendes turnos para esa persona." };
        }
        case "ya_estaba":
          console.log(`[familiar] ${telefono}: ${nombre} ya estaba en el grupo (datos completados si faltaban)`);
          return { ok: true, ya_estaba_registrado: true, nombre, obra_social: r.familiar?.obra_social || null, nota: `${nombre} ya está en el grupo familiar. Usá "${nombre}" en para_quien.` };
        case "vinculado": {
          const otros = (r.otros_titulares || []).map(t => `${t.nombre || "sin nombre"} (${t.telefono})`).join(", ");
          console.log(`[familiar] ${telefono} (${patient.nombre}) vinculó a ${nombre} (DNI ${r.familiar.dni}), que ya estaba a cargo de ${otros}`);
          await avisarEquipo(consultorio_id, `👪 ${patient.nombre} (${telefono}) agregó a ${nombre} (DNI ${r.familiar.dni}). Ya estaba en el grupo de ${otros}: quedó vinculado a los dos, sin duplicar.`, perfil);
          // A quien escribe no se le dan datos del otro titular
          return { ok: true, registrado: nombre, obra_social: r.familiar?.obra_social || null, nota: `Listo, ${nombre} quedó en el grupo familiar. Usá "${nombre}" en para_quien para buscar y agendar.` };
        }
        default: {
          console.log(`[familiar] ${telefono} (${patient.nombre}) agregó a ${nombre} (DNI ${r.familiar.dni}) a su grupo familiar`);
          await avisarEquipo(consultorio_id, `👪 ${patient.nombre} (${telefono}) agregó a ${nombre}${r.familiar.obra_social ? ` (${r.familiar.obra_social})` : ""}, DNI ${r.familiar.dni}, a su grupo familiar por WhatsApp.`, perfil);
          return { ok: true, registrado: nombre, obra_social: r.familiar?.obra_social || null, nota: `Listo, ${nombre} quedó en el grupo familiar. Usá "${nombre}" en para_quien para buscar y agendar.` };
        }
      }
    }
    case "flag_critical_issue": {
      console.error("🚨 URGENCIA DENTAL 🚨", input.paciente_nombre || patient?.nombre, telefono, input.descripcion);
      const doctorTel = process.env.WHATSAPP_DOCTOR_TELEFONO;
      if (doctorTel) await sendWhatsAppMessage(doctorTel, `URGENCIA — ${input.paciente_nombre || patient?.nombre || "Paciente"} (${telefono})\n${input.descripcion}`, perfil);
      return { ok: true, accion: `Alerta enviada al ${config.profesionales[0].nombre}. El paciente será contactado a la brevedad.` };
    }
    case "notificar_doctor_rechazo": {
      const task = await db.getPendingTask(telefono);
      if (task) await db.updatePendingTaskStatus(task.id, "needs_doctor");
      console.log(`[agent] paciente ${telefono} rechazó opciones — pending_task marcado needs_doctor`);

      // Notificar por WhatsApp a todos los miembros del equipo con teléfono
      const patient = await db.getPatient(telefono);
      const pacienteNombre = patient?.nombre || telefono;
      const motivo = task?.motivo || "turno";
      const msgDoctor = `📌 ${pacienteNombre} no puede en las fechas ofrecidas para su ${motivo}. Podés darle nuevas opciones respondiendo acá.`;
      const teamMembers = await db.getUsersByConsultorio(consultorio_id).catch(() => []);
      for (const m of teamMembers) {
        if (m.telefono) {
          await sendWhatsAppMessage(m.telefono, msgDoctor, perfil).catch(e =>
            console.error(`[notif-doctor] error enviando a ${m.telefono}:`, e.message)
          );
        }
      }
      return { ok: true };
    }
    default: return { error: `Tool desconocida: ${name}` };
  }
}

// ─────────────────────────────────────────────
//  DELAY HUMANO
// ─────────────────────────────────────────────
function humanDelay(text) {
  const ms = Math.min(1200 + text.split(" ").length * 60, 3500);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─────────────────────────────────────────────
//  LOOP PRINCIPAL DEL AGENTE
//  Lee cfg y prácticas de DB en cada llamada
// ─────────────────────────────────────────────
const HORAS_PARA_REINICIAR_HISTORIAL = 48;

async function runAgent(userMessage, telefono, consultorio_id = DEFAULT_CONSULTORIO_ID) {
  console.log(`[agent] mensaje entrante: "${userMessage.slice(0, 100)}"`);
  const patient = await db.getPatient(telefono);
  console.log(`[agent] paciente: ${patient ? `${patient.nombre||"sin nombre"} | dni=${patient.dni||"-"} | os=${patient.obra_social||"-"}` : "nuevo (sin datos)"}`);
  let claudeHistory = await db.getClaudeHistory(telefono);

  // El perfil del paciente viaja en el system prompt, que se arma en cada
  // mensaje. Las conversaciones viejas lo tienen clavado como primer mensaje
  // del historial, con el estado que el paciente tenía al arrancar: lo sacamos
  // para que no contradiga al perfil actualizado.
  if (typeof claudeHistory[0]?.content === "string" &&
      claudeHistory[0].content.startsWith("[DATOS DEL PACIENTE]")) {
    claudeHistory = claudeHistory.slice(2);
  }

  // Si el paciente vuelve después de un tiempo, la conversación vieja no se retoma: los turnos y
  // fechas que se hablaron ya no valen. Una coordinación activa no se pierde (viene de la base).
  const previa = await db.getActividadPrevia(telefono).catch(() => null);
  if (previa && claudeHistory.length && Date.now() - previa.getTime() > HORAS_PARA_REINICIAR_HISTORIAL * 3600 * 1000) {
    const dias = Math.floor((Date.now() - previa.getTime()) / 86400000);
    console.log(`[agent] ${telefono} vuelve después de ${dias} días sin actividad — historial reiniciado`);
    claudeHistory = [];
  }

  // ¿Quedaron horarios ofrecidos sin agendar? (se usa para no aceptar confirmaciones sin create_appointment)
  const horariosOfrecidosSinAgendar = ofrecioHorariosSinAgendar(claudeHistory);
  claudeHistory.push({ role: "user", content: userMessage });

  // Leer config y prácticas (solo las marcadas para_agente=true) de DB
  const [cfg, practicas, coberturas, perfil, consultorioDb] = await Promise.all([
    db.getConfig(),
    db.getPracticas("agente"),
    db.getCoberturas(),
    getPerfilActivo(consultorio_id),
    db.getConsultorio(consultorio_id).catch(() => null),
  ]);
  const nombreConsultorio = consultorioDb?.nombre || "";
  console.log(`[agent] usando ${practicas.length} prácticas del catálogo`);

  // Si el paciente pregunta qué turnos YA tiene agendados, forzamos get_patient_appointments.
  // Si pregunta por disponibilidad para sacar un turno nuevo, forzamos check_availability.
  // "turno"/"turnos" puede significar cualquiera de las dos cosas, así que se detecta por contexto.
  const MIS_TURNOS_RE = /\b(mis turno|que turno|qué turno|cuáles? turno|cuando.*mi turno|tengo.*turno|turno.*tengo|turno.*agendado|próximo turno|cancelar.*turno|turno.*cancela)/i;
  const AVAILABILITY_RE = /\b(disponib|horario|agendar|reservar|sacar turno|cuándo hay|cuando hay|esta tarde|esta mañana|libre|semana)\b/i;
  const forcearMisTurnos     = MIS_TURNOS_RE.test(userMessage);
  const forcearDisponibilidad = !forcearMisTurnos && AVAILABILITY_RE.test(userMessage);
  const tool_choice = forcearMisTurnos
    ? { type: "tool", name: "get_patient_appointments" }
    : forcearDisponibilidad
      ? { type: "tool", name: "check_availability" }
      : { type: "auto" };
  if (forcearMisTurnos)      console.log("[agent] forzando get_patient_appointments por consulta de turnos propios");
  if (forcearDisponibilidad) console.log("[agent] forzando check_availability por consulta de disponibilidad");

  // Verificar si hay una coordinación pendiente iniciada por el doctor
  const pendingTask = await db.getPendingTask(telefono).catch(() => null);
  // Coordinación del doctor para una persona del grupo familiar del titular
  const familiarCoordinacion = pendingTask?.familiar_id ? await db.getFamiliar(pendingTask.familiar_id).catch(() => null) : null;
  // ¿Pidió un turno para sí mismo? (para no asignarle a la persona de la coordinación un turno que es del titular)
  // Solo cuentan los mensajes posteriores al último turno agendado: un "para mí" ya atendido no se arrastra
  const pideParaSiMismo = familiarCoordinacion ? (() => {
    let desde = 0;
    claudeHistory.forEach((m, i) => { if (m.role === "assistant" && Array.isArray(m.content) && m.content.some(b => b.type === "tool_use" && b.name === "create_appointment")) desde = i + 1; });
    const textos = claudeHistory.slice(desde).filter(m => m.role === "user" && typeof m.content === "string" && !m.content.startsWith("[")).map(m => m.content);
    return pidioParaSiMismo(textos, familiarCoordinacion, patient);
  })() : false;
  const familiaresTitular = pendingTask ? await db.getFamiliares(telefono).catch(() => []) : [];
  // Se relee en cada llamada: el agente puede haber guardado datos o agregado a alguien al grupo
  const contextoPaciente = async () => buildPatientContext(await db.getPatient(telefono).catch(() => null) || patient, {
    coordinacionDoctor: !!pendingTask,
    familiares: await db.getFamiliares(telefono).catch(() => []),
  });
  // Las opciones enviadas se vuelven a verificar contra el calendario: pudieron ocuparse después de mandarlas
  const vigentes = pendingTask?.opciones
    ? await opcionesVigentes(pendingTask, credsCalendar(perfil), cfg).catch(e => { console.error("[agent] error verificando opciones de la coordinación:", e.message); return null; })
    : null;
  if (vigentes && vigentes.noDisponibles.length) {
    console.log(`[agent] coordinación ${pendingTask.id} — opciones que ya no están libres: ${textoOpciones(vigentes.noDisponibles)} | siguen libres: ${vigentes.texto || "ninguna"}`);
  }
  const pendingCtx = (() => {
    if (!pendingTask) return "";
    const motivo = pendingTask.motivo || "práctica pendiente";
    // Solo fecha de inicio ("a partir del 14"): no hay fecha límite, solo un mínimo
    const soloDesde = !!pendingTask.fecha_desde && !pendingTask.fecha_hasta;
    const tieneRango = (pendingTask.fecha_desde || pendingTask.fecha_hasta) && !soloDesde;
    const rangoDesc = soloDesde
      ? ` a partir del ${pendingTask.fecha_desde}`
      : tieneRango
      ? ` dentro del rango ${pendingTask.fecha_desde || ""}–${pendingTask.fecha_hasta || ""}`
      : "";

    const sinOpcionesLibres = !!vigentes && !vigentes.libres.length;
    const instrRango = tieneRango && sinOpcionesLibres
      ? `RANGO FIJO ESPECIFICADO POR EL DOCTOR: el turno debe ser entre el ${pendingTask.fecha_desde || ""} y el ${pendingTask.fecha_hasta || ""}. PROHIBIDO ofrecer o buscar turnos fuera de esas fechas. Como ninguna de las opciones enviadas sigue libre, buscá con check_availability SOLO dentro de esas fechas y ofrecé lo que devuelva. Si no hay nada libre en esas fechas, o el paciente no puede en ninguna, usá notificar_doctor_rechazo.`
      : tieneRango
      ? `RANGO FIJO ESPECIFICADO POR EL DOCTOR: el doctor indicó explícitamente que el turno debe ser entre el ${pendingTask.fecha_desde || ""} y el ${pendingTask.fecha_hasta || ""}. PROHIBIDO ofrecer o buscar turnos fuera de esas fechas. Si el paciente dice que necesita antes, después o en otro momento, respondé EXACTAMENTE: "Las opciones que tengo disponibles son las que te mandé. ¿Alguna te queda bien?" NO llames a check_availability bajo ninguna circunstancia. Si ninguna fecha le sirve, usá notificar_doctor_rechazo.`
      : soloDesde
      ? `FECHA MÍNIMA INDICADA POR EL DOCTOR: el turno tiene que ser a partir del ${pendingTask.fecha_desde} (nunca antes). El doctor NO fijó una fecha límite: si el paciente no puede en las opciones enviadas o pide otra fecha posterior (otra semana, otro mes), buscá con check_availability desde la fecha que pida (nunca antes del ${pendingTask.fecha_desde}) y ofrecé lo que devuelva. Nunca le digas que el doctor fijó un rango o una fecha de fin. Solo si pide una fecha anterior al ${pendingTask.fecha_desde}, explicale que el doctor indicó que sea a partir de esa fecha y ofrecele lo más próximo desde ahí.`
      : `Si el paciente pide fechas diferentes, podés usar check_availability para buscar otras opciones y ofrecérselas. Si no hay lugar en el rango pedido, el sistema sigue buscando solo hasta 365 días.`;

    const opcionesEnviadas = (pendingTask.opciones
      ? `\nOPCIONES QUE YA LE ENVIASTE AL PACIENTE: ${pendingTask.opciones}` + (vigentes && vigentes.noDisponibles.length
        ? (vigentes.libres.length
          ? `\nATENCIÓN: después de enviarlas se ocuparon algunas. Ya NO están disponibles: ${textoOpciones(vigentes.noDisponibles)}. Las ÚNICAS que siguen libres son: ${vigentes.texto}. Cuando hables de las opciones, mencioná solo las que siguen libres. Si el paciente elige una que ya no está, decile que ese horario ya no está disponible y ofrecele las que siguen libres.`
          : `\nATENCIÓN: ninguna de esas opciones sigue libre (se ocuparon después de enviarlas). No las ofrezcas ni las repitas.`)
        : "")
      : "") + (pendingTask.duracion_definida
      ? `\nDURACIÓN DEL TURNO: ${pendingTask.duracion_min} minutos (la de la práctica que pidió el doctor). Usá esa duración al buscar y al agendar.`
      : "");

    const importanteCtx = tieneRango
      ? `IMPORTANTE: Si el paciente pregunta cuáles eran las opciones, repetí las que siguen disponibles según lo de arriba (nunca una que figure como no disponible). Solo son válidas esas opciones${sinOpcionesLibres ? " o las que encuentres con check_availability dentro de las fechas del doctor" : " — no ofrezcas ni busques otras"}. Si el paciente no puede en ninguna, usá notificar_doctor_rechazo y decile: "Perfecto, dejame consultarle al doctor si podemos hacerlo en otra fecha. ¡Gracias por avisarme!"`
      : `IMPORTANTE: Si el paciente pregunta cuáles eran las opciones iniciales, repetí las que siguen disponibles según lo de arriba (nunca una que figure como no disponible). Si el paciente pide otra fecha u horario diferente, buscá con check_availability y ofrece nuevas opciones (igual que en el flujo normal). Si el paciente confirma una fecha, agendá el turno normalmente. Si después de ofrecerle alternativas igual no puede en ninguna, usá notificar_doctor_rechazo. Nunca le digas que vas a avisar al doctor sin llamar a esa herramienta en el mismo mensaje.`;

    const paraFamiliar = (familiarCoordinacion
      ? `\nEL TURNO ES PARA ${familiarCoordinacion.nombre}, del grupo familiar de quien te escribe (no para el titular). Usá "${familiarCoordinacion.nombre}" en para_quien y al confirmar decí que el turno es para ${familiarCoordinacion.nombre}.`
      : "") + `\nSi quien te escribe pide un turno para OTRA persona (para sí mismo${familiarCoordinacion ? "" : " o para alguien de su grupo familiar"}${familiarCoordinacion ? ` o para alguien de su grupo que no sea ${familiarCoordinacion.nombre}` : ""}), es un pedido aparte: buscá y agendá normalmente, con el nombre de esa persona en para_quien; el rango y las opciones de la coordinación no se aplican a ese pedido. Si dice que deja la coordinación para después ("olvidate", "después vemos"), no insistas con ella.`;
    return `\n\nCOORDINACIÓN PENDIENTE (iniciada por el doctor): El doctor pidió coordinar un turno para "${motivo}"${rangoDesc}.${paraFamiliar} Ya le enviaste las opciones de fechas al paciente. NO uses get_patient_appointments — esta es una coordinación nueva, no una consulta de turnos existentes.
El paciente ya está registrado por el consultorio: NO le pidas datos (ni obra social ni ningún otro), aunque el flujo para pacientes nuevos diga lo contrario. La única excepción es el nombre, si en [DATOS DEL PACIENTE] figura como pendiente. Cuando elija una fecha, agendá directamente.${opcionesEnviadas}
${instrRango}
${importanteCtx}`;
  })();

  const claudeModel = perfil?.claude_model || "claude-haiku-4-5";
  console.log(`[agent] modelo: ${claudeModel}${pendingTask ? " | pending_task: " + pendingTask.id : ""}`);
  let response = await anthropic.messages.create({
    model: claudeModel, max_tokens: 1024,
    system: getSystemPrompt(cfg, practicas, coberturas, await contextoPaciente(), nombreConsultorio) + pendingCtx,
    tools: TOOLS, tool_choice, messages: claudeHistory,
  });

  // Qué pasó realmente en este mensaje: se usa para no confirmar turnos que no existen
  let intentosAgendar = 0, turnosCreados = 0, consultoTurnos = false, buscoDisponibilidad = false, registroFamiliar = false;
  let ultimosSlots = [], fechasMal = null; // horarios de la última búsqueda (para corregir comparaciones de fechas)
  // Cancelaciones de este mensaje: las que fallaron (event_id → error) y las que se hicieron
  const cancelFallidas = new Map(), canceladas = [];
  // Turnos creados en este mensaje y a nombre de quién (para que la confirmación nombre a la persona correcta)
  const creados = [];

  console.log(`[agent] stop_reason=${response.stop_reason} | tools_called=${response.content.filter(b=>b.type==="tool_use").map(b=>b.name).join(",") || "ninguno"}`);

  const CONFIRMA_TURNO_RE = /(turno|cita)[^.?!\n]{0,60}(confirmad|agendad|reservad|anotad|registrad)|(confirmad|agendad|reservad|anotad)[^.?!\n]{0,40}\b(turno|cita)\b|qued(ó|o|a)\s+(confirmad|agendad|reservad)|\b(te|le|lo|la)\s+(confirmo|confirmé|agendo|agendé|reservo|reservé|dejo agendad|dejé agendad)(?![a-záéíóúñ])|\b(acabo|acabamos)\s+de\s+(agendar|reservar|confirmar)|\b(agendamos|reservamos|confirmamos|agendé|reservé|confirmé)\s+(tu|su|el)\b|\b(te|lo|la)\s+(espero|esperamos)\b/i;
  // Solo cuentan las afirmaciones: "¿Te confirmo el turno del lunes?" es una pregunta, no una confirmación
  const afirmaConfirmacion = txt => String(txt).split(/(?<=[.!?\n])/).map(f => f.trim())
    .filter(f => f && !f.endsWith("?") && !f.startsWith("¿")).some(f => CONFIRMA_TURNO_RE.test(f) && !NIEGA_RE.test(f));
  const NIEGA_RE = /\bno\s+(pude|pudimos|se\s+pudo|logr|qued|est[aá]|fue\s+posible)|\b(todav[ií]a|a[uú]n)\s+no\b|\bno\s+(he|hemos|lo|la|te|le|les)?\s*(agend|confirm|reserv)|\bsin\s+(agendar|confirmar|reservar)|\bantes\s+de\s+(agendar|confirmar|reservar)/i;
  // Afirma una cancelación ("se canceló", "eliminé", "quedó anulado") sin admitir que alguna falló
  // (sin \b al final: en JS "\b" no reconoce letras con tilde como parte de la palabra)
  const CANCELA_RE = /cancel(é|ó|aron|amos|ado|ada|ados|adas)(?![a-záéíóúñ])|elimin(é|ó|aron|ado|ada|ados|adas)(?![a-záéíóúñ])|anul(é|ó|aron|ado|ada)(?![a-záéíóúñ])|dad[oa]s?\s+de\s+baja/i;
  const ADMITE_FALLA_RE = /\bno\s+(pude|pudimos|se\s+pudo|logr\w*|fue\s+posible)\b|\bno\s+se\s+(cancel|elimin|anul)|\b(todav[ií]a|a[uú]n)\s+(no|est[aá]|sigue)|\bsigue\s+(agendad|vigente|en\s+pie|estando)|\bqued[aó]\s+pendiente/i;
  const afirmaCancelacion = txt => String(txt).split(/(?<=[.!?\n])/).map(f => f.trim())
    .filter(f => f && !f.endsWith("?") && !f.startsWith("¿")).some(f => CANCELA_RE.test(f));
  let cancelacionFalsa = false, faltaNombre = [];
  // "Rafa" y "Rafael" cuentan como el mismo nombre
  const nombraA = (txt, nombre) => { const t = tokensNombre(txt); return tokensNombre(nombre).slice(0, 1).every(x => t.some(w => w.startsWith(x) || x.startsWith(w))); };
  let finalText = "", reescrito = false, afirmaTurno = false, turnoFalso = false, turnoExistente = null, casoTurnoExistente = false;
  let idxReintento = -1; // mensajes internos del reintento, que no se guardan en el historial

  // Ronda 0: respuesta normal. Ronda 1 (solo si confirmó sin agendar): se le pide que agende.
  for (let ronda = 0; ; ronda++) {
  while (response.stop_reason === "tool_use") {
    const toolResults = await Promise.all(
      response.content.filter(b => b.type === "tool_use").map(async block => {
        // Si hay rango fijo en el pending_task, bloquear check_availability fuera del rango
        if (block.name === "check_availability") {
          console.log(`[agent] check_availability interceptor — pendingTask: ${pendingTask?.id || "null"} | fecha_desde: ${pendingTask?.fecha_desde || "null"} | fecha_hasta: ${pendingTask?.fecha_hasta || "null"} | req_desde: ${block.input.fecha_desde?.slice(0,10)} | req_hasta: ${block.input.fecha_hasta?.slice(0,10)}`);
        }
        // Un pedido para otra persona (aparte de la coordinación) no está atado al rango del doctor
        const esAparte = !!pendingTask && pedidoAparteDeCoordinacion(block.input, patient, familiaresTitular, familiarCoordinacion, pideParaSiMismo).aparte;
        if (block.name === "check_availability" && pendingTask?.fecha_desde && !pendingTask?.fecha_hasta && !esAparte) {
          const minimo = pendingTask.fecha_desde; // YYYY-MM-DD
          const reqDesde = String(block.input.fecha_desde || "").slice(0, 10);
          if (!reqDesde || reqDesde < minimo) {
            const reqHasta = String(block.input.fecha_hasta || "").slice(0, 10);
            block.input = { ...block.input, fecha_desde: `${minimo}T00:00:00-03:00` };
            if (!reqHasta || reqHasta <= minimo) block.input.fecha_hasta = `${sumarDiasYMD(minimo, 7)}T23:59:59-03:00`;
            console.log(`[agent] check_availability — coordinación a partir del ${minimo}: búsqueda ajustada a ${block.input.fecha_desde.slice(0,10)} → ${String(block.input.fecha_hasta).slice(0,10)}`);
          }
        }
        if (block.name === "check_availability" && pendingTask?.fecha_desde && pendingTask?.fecha_hasta && !esAparte) {
          const rangoDesde = pendingTask.fecha_desde; // YYYY-MM-DD
          const rangoHasta = pendingTask.fecha_hasta;
          const reqDesde = block.input.fecha_desde?.slice(0, 10);
          const reqHasta = block.input.fecha_hasta?.slice(0, 10);
          const fueraDeRango = (reqDesde && reqDesde < rangoDesde) || (reqHasta && reqHasta > rangoHasta);
          console.log(`[agent] check_availability range check — rangoDesde: ${rangoDesde} | rangoHasta: ${rangoHasta} | fueraDeRango: ${fueraDeRango}`);
          if (fueraDeRango) {
            return {
              type: "tool_result", tool_use_id: block.id,
              content: JSON.stringify({ error: `Búsqueda bloqueada. El doctor fijó el rango ${rangoDesde} a ${rangoHasta}. No podés buscar fuera de esas fechas. Decile al paciente que las únicas opciones disponibles son las que ya le enviaste.` }),
            };
          }
        }
        const resultado = await executeTool(block.name, block.input, telefono, cfg, perfil, consultorio_id, {
          expandir: !(pendingTask?.fecha_desde && pendingTask?.fecha_hasta),
          coordinacionDoctor: !!pendingTask,
          pendingTask,
          familiarCoordinacion,
          pideParaSiMismo,
          // Solo coordinaciones nuevas: en las viejas la duración quedó fija en 30 y no es confiable
          duracionCoordinacion: pendingTask?.duracion_definida ? parseInt(pendingTask.duracion_min) || null : null,
        });
        if (block.name === "create_appointment") {
          intentosAgendar++;
          if (resultado?.event_id) { turnosCreados++; creados.push({ nombre: resultado.a_nombre_de, familiar: !!resultado.es_familiar }); }
        }
        if (block.name === "cancel_appointment") {
          if (resultado?.error || resultado?.ok === false) cancelFallidas.set(block.input.event_id, resultado?.error || "error");
          else { cancelFallidas.delete(block.input.event_id); canceladas.push(resultado?.paciente ? `el turno de ${resultado.paciente} del ${resultado.turno_cancelado}` : `el turno del ${resultado?.turno_cancelado}`); }
        }
        if (block.name === "get_patient_appointments") consultoTurnos = true;
        if (block.name === "check_availability") {
          buscoDisponibilidad = true;
          const ss = resultado?.slots || [...(resultado?.slots_en_horario || []), ...(resultado?.slots_alternativos || [])];
          if (ss.length) ultimosSlots = [...ss].sort((a, b) => new Date(a.inicio) - new Date(b.inicio));
        }
        if (block.name === "agregar_familiar") registroFamiliar = true;
        return { type: "tool_result", tool_use_id: block.id, content: JSON.stringify(resultado) };
      })
    );
    claudeHistory.push({ role: "assistant", content: response.content });
    claudeHistory.push({ role: "user", content: toolResults });
    response = await anthropic.messages.create({
      model: claudeModel, max_tokens: 1024,
      // Se relee el paciente: si el agente acaba de guardar datos con
      // save_patient_data, el perfil ya refleja el estado nuevo.
      system: getSystemPrompt(cfg, practicas, coberturas, await contextoPaciente(), nombreConsultorio) + pendingCtx,
      tools: TOOLS, messages: claudeHistory,
    });
    console.log(`[agent] (loop) stop_reason=${response.stop_reason} | tools_called=${response.content.filter(b=>b.type==="tool_use").map(b=>b.name).join(",") || "ninguno"}`);
  }

  finalText = response.content.find(b => b.type === "text")?.text?.trim() || "";
  reescrito = false;

  // El modelo a veces termina sin texto: se le pide la respuesta de nuevo, sin herramientas
  if (!finalText) {
    console.warn("[agent] respuesta sin texto — se reintenta");
    try {
      const retry = await anthropic.messages.create({
        model: claudeModel, max_tokens: 512,
        system: getSystemPrompt(cfg, practicas, coberturas, await contextoPaciente(), nombreConsultorio) + pendingCtx,
        tools: TOOLS, tool_choice: { type: "none" },
        messages: [...claudeHistory, { role: "assistant", content: response.content }, { role: "user", content: "[sistema] Respondele al paciente con un mensaje breve según lo que pasó." }],
      });
      finalText = retry.content.find(b => b.type === "text")?.text?.trim() || "";
    } catch (e) { console.error("[agent] error en reintento sin texto:", e.message); }
    if (!finalText) finalText = "Perdón, se me cortó. ¿Me lo repetís?";
    reescrito = true;
  }

  // Mía no puede confirmar un turno que no se creó en este mensaje
  // Un turno cuenta como creado solo si Google Calendar devolvió el evento en ESTE mensaje.
  afirmaTurno = afirmaConfirmacion(finalText) && turnosCreados === 0;
  // Es falso salvo que esté hablando de un turno que ya existía (consultó sus turnos, o ya tiene uno futuro registrado).
  if (afirmaTurno && turnoExistente === null) {
    turnoExistente = await db.tieneTurnoFuturo([...new Set(variantesTelefono(telefono))]).catch(() => false);
  }
  // Está reservando (no hablando de un turno que ya existe) si en este mensaje buscó horarios o registró a alguien,
  // si quedaron horarios ofrecidos sin agendar, o si confirma a alguien del grupo que no tiene ningún turno futuro.
  const enReserva = afirmaTurno && (buscoDisponibilidad || registroFamiliar || horariosOfrecidosSinAgendar ||
    await nombraPersonaSinTurno(finalText, telefono).catch(() => false));
  turnoFalso = afirmaTurno && (intentosAgendar > 0 || (!!pendingTask && !consultoTurnos) || (enReserva && !consultoTurnos) || (!consultoTurnos && !turnoExistente));

  // Dice que canceló, pero alguna cancelación de este mensaje no se hizo
  cancelacionFalsa = cancelFallidas.size > 0 && afirmaCancelacion(finalText) && !ADMITE_FALLA_RE.test(finalText);
  if (!turnoFalso && cancelacionFalsa && ronda === 0) {
    const fallas = [...cancelFallidas].map(([id, err]) => `event_id ${id}: ${String(err).slice(0, 160)}`).join(" | ");
    console.warn(`[agent] dijo que canceló pero ${cancelFallidas.size} cancelación(es) fallaron — se le pide corregir | ${telefono}: "${finalText.slice(0, 200)}"`);
    idxReintento = claudeHistory.length;
    claudeHistory.push({ role: "assistant", content: response.content });
    claudeHistory.push({ role: "user", content: `[sistema, el paciente no ve este mensaje] Le dijiste al paciente que se cancelaron turnos, pero estas cancelaciones NO se hicieron: ${fallas}.${canceladas.length ? ` Sí se cancelaron: ${canceladas.join("; ")}.` : ""} Si el paciente pidió cancelar esos turnos, volvé a llamar ahora a cancel_appointment con su event_id. Si no se puede, decile la verdad: qué se canceló y qué no. Nunca digas que se canceló un turno que cancel_appointment no canceló.` });
    response = await anthropic.messages.create({
      model: claudeModel, max_tokens: 1024,
      system: getSystemPrompt(cfg, practicas, coberturas, await contextoPaciente(), nombreConsultorio) + pendingCtx,
      tools: TOOLS, messages: claudeHistory,
    });
    console.log(`[agent] (reintento cancelación) stop_reason=${response.stop_reason} | tools_called=${response.content.filter(b=>b.type==="tool_use").map(b=>b.name).join(",") || "ninguno"}`);
    continue;
  }

  // Turno a nombre de alguien del grupo familiar: la confirmación tiene que nombrarlo (nunca "tu turno" a secas)
  faltaNombre = turnoFalso || cancelacionFalsa ? [] : creados.filter(c => c.familiar && !nombraA(finalText, c.nombre)).map(c => c.nombre);
  if (faltaNombre.length && ronda === 0) {
    console.warn(`[agent] confirmó sin nombrar a ${faltaNombre.join(", ")} — se le pide corregir | ${telefono}: "${finalText.slice(0, 200)}"`);
    idxReintento = claudeHistory.length;
    claudeHistory.push({ role: "assistant", content: response.content });
    claudeHistory.push({ role: "user", content: `[sistema, el paciente no ve este mensaje] El turno que agendaste quedó a nombre de ${faltaNombre.join(" y ")}, NO de quien te escribe. Reescribí tu respuesta diciendo claramente que el turno es para ${faltaNombre.join(" y ")}. No digas "tu turno".` });
    response = await anthropic.messages.create({
      model: claudeModel, max_tokens: 1024,
      system: getSystemPrompt(cfg, practicas, coberturas, await contextoPaciente(), nombreConsultorio) + pendingCtx,
      tools: TOOLS, tool_choice: { type: "none" }, messages: claudeHistory,
    });
    continue;
  }

  // Habla de un turno que "ya tiene" sin haberlo consultado (por ejemplo, de una conversación vieja): se consultan
  // los turnos reales y se le pasan para que corrija antes de responder
  // (Si está reservando —buscó u ofreció horarios—, sigue el control de siempre: "agendá antes de confirmar")
  if (turnoFalso && ronda === 0 && intentosAgendar === 0 && !consultoTurnos && !enReserva) {
    casoTurnoExistente = true;
    let reales = null;
    try { reales = await turnosVisibles(telefono, credsCalendar(perfil)); } catch (e) { console.error("[agent] no se pudieron consultar los turnos:", e.message); }
    console.warn(`[agent] mencionó un turno sin consultarlo — se le pasan los turnos reales (${reales ? reales.length : "error"}) | ${telefono}: "${finalText.slice(0, 200)}"`);
    if (reales?.length) { consultoTurnos = true; turnosMostrados.set(telefono, Date.now()); }
    const lista = reales === null
      ? "No se pudieron consultar. Llamá a get_patient_appointments antes de mencionar cualquier turno."
      : reales.length ? reales.map(t => `• ${t.label}${t.paciente ? ` (${t.paciente})` : ""} — event_id ${t.event_id}`).join("\n") : "NO TIENE NINGÚN TURNO FUTURO.";
    idxReintento = claudeHistory.length;
    claudeHistory.push({ role: "assistant", content: response.content });
    claudeHistory.push({ role: "user", content: `[sistema, el paciente no ve este mensaje] Le dijiste al paciente que tiene un turno agendado o confirmado, pero en este mensaje no agendaste ni consultaste ningún turno: la conversación anterior puede estar desactualizada (el consultorio pudo cancelarlo). Sus turnos reales, recién consultados en el calendario:\n${lista}\nReescribí tu respuesta con esta información: no menciones ningún turno que no esté en esta lista. Si el paciente ya eligió y confirmó un horario nuevo, llamá ahora a create_appointment con ese horario. Si pidió un turno nuevo y todavía no eligió, buscá disponibilidad con check_availability y ofrecele horarios.` });
    response = await anthropic.messages.create({
      model: claudeModel, max_tokens: 1024,
      system: getSystemPrompt(cfg, practicas, coberturas, await contextoPaciente(), nombreConsultorio) + pendingCtx,
      tools: TOOLS, messages: claudeHistory,
    });
    console.log(`[agent] (reintento turno existente) stop_reason=${response.stop_reason} | tools_called=${response.content.filter(b=>b.type==="tool_use").map(b=>b.name).join(",") || "ninguno"}`);
    continue;
  }

  // Primera vez: antes de responderle al paciente, se le pide al modelo que agende de verdad
  if (turnoFalso && ronda === 0) {
    console.warn(`[agent] confirmó sin agendar (intentos=${intentosAgendar}) — se le pide que agende antes de responder | ${telefono}: "${finalText.slice(0, 200)}"`);
    idxReintento = claudeHistory.length;
    claudeHistory.push({ role: "assistant", content: response.content });
    claudeHistory.push({ role: "user", content: "[sistema, el paciente no ve este mensaje] Le dijiste al paciente que el turno está confirmado, pero todavía no está agendado en el sistema. Si el paciente ya eligió y confirmó un horario, llamá ahora a create_appointment con ese horario. Si no está claro qué horario eligió, preguntáselo. Nunca confirmes un turno que create_appointment no haya creado." });
    response = await anthropic.messages.create({
      model: claudeModel, max_tokens: 1024,
      system: getSystemPrompt(cfg, practicas, coberturas, await contextoPaciente(), nombreConsultorio) + pendingCtx,
      tools: TOOLS, messages: claudeHistory,
    });
    console.log(`[agent] (reintento) stop_reason=${response.stop_reason} | tools_called=${response.content.filter(b=>b.type==="tool_use").map(b=>b.name).join(",") || "ninguno"}`);
    continue;
  }

  // Compara fechas al revés ("si preferís antes, el jueves 7" cuando lo anterior era el martes 5): se reescribe
  fechasMal = turnoFalso || cancelacionFalsa || faltaNombre.length ? null : comparacionFechasErronea(finalText);
  if (fechasMal && ronda === 0) {
    console.warn(`[agent] comparación de fechas errónea (${fechasMal}) — se le pide corregir | ${telefono}: "${finalText.slice(0, 200)}"`);
    idxReintento = claudeHistory.length;
    claudeHistory.push({ role: "assistant", content: response.content });
    claudeHistory.push({ role: "user", content: `[sistema, el paciente no ve este mensaje] Tu respuesta tiene un error con las fechas: ${fechasMal}. Reescribila nombrando las opciones en orden cronológico (de la más próxima a la más lejana) y sin decir "antes", "más pronto" ni "después" entre fechas. Mantené los mismos horarios.` });
    response = await anthropic.messages.create({
      model: claudeModel, max_tokens: 1024,
      system: getSystemPrompt(cfg, practicas, coberturas, await contextoPaciente(), nombreConsultorio) + pendingCtx,
      tools: TOOLS, tool_choice: { type: "none" }, messages: claudeHistory,
    });
    continue;
  }
  break;
  }
  // Si después del reintento sigue comparando mal las fechas, se manda la lista de horarios en orden
  if (fechasMal) {
    console.error(`[agent] comparación de fechas errónea tras reintento (${fechasMal}) — ${telefono}`);
    if (ultimosSlots.length) {
      finalText = `Estos son los horarios disponibles, del más próximo al más lejano:\n${ultimosSlots.slice(0, 6).map(sl => `• ${sl.label}`).join("\n")}\n\n¿Cuál te queda bien?`;
      reescrito = true;
    }
  }
  // El reintento es interno: se sacan del historial la confirmación falsa y el aviso del sistema
  if (idxReintento >= 0) claudeHistory.splice(idxReintento, 2);

  if (afirmaTurno && !turnoFalso) console.warn(`[agent] posible confirmación sin agendar (no bloqueada) — ${telefono}: "${finalText.slice(0, 120)}"`);
  if (turnoFalso) {
    console.error(`[agent] CONFIRMACIÓN FALSA BLOQUEADA — ${telefono} | intentos=${intentosAgendar} creados=0 | texto: "${finalText.slice(0, 160)}"`);
    finalText = casoTurnoExistente
      ? "Disculpá, tuve un problema técnico y no pude revisar tus turnos. Ya le avisé al consultorio para que te contacte a la brevedad."
      : "Disculpá, tuve un problema técnico y no pude dejar el turno agendado. Ya le avisé al consultorio para que te lo confirme a la brevedad.";
    await db.setPatientAlerta(telefono, true).catch(() => {});
    const nombre = (await db.getPatient(telefono).catch(() => null))?.nombre || telefono;
    const aviso = casoTurnoExistente
      ? `⚠ Mía no pudo revisar los turnos de ${nombre} (${telefono}). Revisá la conversación en el panel.`
      : `⚠ Mía no pudo agendar el turno de ${nombre} (${telefono}). Revisá la conversación en el panel y agendalo a mano.`;
    const equipo = await db.getUsersByConsultorio(consultorio_id).catch(() => []);
    for (const m of equipo) {
      if (m.telefono) await sendWhatsAppMessage(m.telefono, aviso, perfil).catch(e => console.error(`[aviso-equipo] error con ${m.telefono}:`, e.message));
    }
  }

  // Si después del reintento sigue sin decir para quién es el turno, se aclara al principio
  if (faltaNombre.length && !turnoFalso && !cancelacionFalsa) {
    console.error(`[agent] confirmación sin nombrar a ${faltaNombre.join(", ")} — se aclara | ${telefono}`);
    finalText = `Aclaración: el turno quedó a nombre de ${faltaNombre.join(" y ")}.\n\n${finalText}`;
    reescrito = true;
  }

  // Si después del reintento sigue diciendo que canceló algo que no se canceló: se le dice la verdad al paciente
  if (!turnoFalso && cancelacionFalsa) {
    const pendientes = [];
    for (const id of cancelFallidas.keys()) {
      const t = await db.getTurnoByEvent(id).catch(() => null);
      pendientes.push(t ? `el turno ${t.familiar_id && t.nombre ? `de ${t.nombre} ` : ""}${cuandoTurno(t.inicio)} a las ${horaTurno(t.inicio)}` : "uno de los turnos");
    }
    console.error(`[agent] CANCELACIÓN FALSA BLOQUEADA — ${telefono} | fallidas=${cancelFallidas.size} | texto: "${finalText.slice(0, 160)}"`);
    finalText = `${canceladas.length ? `Listo, cancelé ${canceladas.join(" y ")}. ` : ""}No pude cancelar ${pendientes.join(" ni ")}: ya le avisé al consultorio para que lo revise.`;
    await db.setPatientAlerta(telefono, true).catch(() => {});
    const nombre = (await db.getPatient(telefono).catch(() => null))?.nombre || telefono;
    await avisarEquipo(consultorio_id, `⚠ Mía no pudo cancelar ${pendientes.join(" ni ")} de ${nombre} (${telefono}). Revisá la conversación y cancelalo a mano si corresponde.`, perfil);
  }

  console.log(`[agent] respuesta: "${finalText.slice(0, 200)}${finalText.length > 200 ? "…" : ""}`);
  claudeHistory.push({ role: "assistant", content: (turnoFalso || reescrito || cancelacionFalsa) ? [{ type: "text", text: finalText }] : response.content });
  await db.saveClaudeHistory(telefono, claudeHistory);
  return finalText;
}

// ─────────────────────────────────────────────
//  AUTH ENDPOINTS
// ─────────────────────────────────────────────
app.get("/auth/needs-setup", async (req, res) => {
  try {
    if (!db.pool) return res.json({ needsSetup: true });
    const { rows } = await db.pool.query("SELECT COUNT(*) FROM users");
    res.json({ needsSetup: parseInt(rows[0].count) === 0 });
  } catch {
    res.json({ needsSetup: false });
  }
});

app.post("/auth/register", async (req, res) => {
  try {
    const { email, password, nombre } = req.body;
    if (!email || !password) return res.status(400).json({ error: "Email y password requeridos" });
    if (password.length < 8) return res.status(400).json({ error: "El password debe tener al menos 8 caracteres" });
    if (!/\d/.test(password)) return res.status(400).json({ error: "El password debe tener al menos un número" });
    if (await db.getUserByEmail(email.toLowerCase())) return res.status(409).json({ error: "Ya existe un usuario con ese email" });
    const password_hash = await bcrypt.hash(password, SALT_ROUNDS);
    const user = await db.createUser({ email: email.toLowerCase(), password_hash, nombre });
    const token = jwt.sign({ userId: user.id, email: user.email, consultorio_id: user.consultorio_id }, JWT_SECRET, { expiresIn: "7d" });
    res.json({ token, user: { id: user.id, email: user.email, nombre: user.nombre, consultorio_id: user.consultorio_id } });
  } catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});

app.post("/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: "Email y password requeridos" });
    const user = await db.getUserByEmail(email.toLowerCase());
    if (!user || !await bcrypt.compare(password, user.password_hash)) return res.status(401).json({ error: "Email o password incorrecto" });
    const token = jwt.sign({ userId: user.id, email: user.email, consultorio_id: user.consultorio_id }, JWT_SECRET, { expiresIn: "7d" });
    res.json({ token, user: { id: user.id, email: user.email, nombre: user.nombre, consultorio_id: user.consultorio_id } });
  } catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});

app.post("/auth/consultorio", authMiddleware, async (req, res) => {
  try {
    const { nombre } = req.body;
    if (!nombre) return res.status(400).json({ error: "Nombre del consultorio requerido" });
    const consultorio = await db.createConsultorio(nombre);
    const user = await db.updateUserConsultorio(req.user.userId, consultorio.id);
    const token = jwt.sign({ userId: user.id, email: user.email, consultorio_id: consultorio.id }, JWT_SECRET, { expiresIn: "7d" });
    res.json({ token, consultorio, user: { id: user.id, email: user.email, nombre: user.nombre, consultorio_id: consultorio.id } });
  } catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});

app.get("/auth/me", authMiddleware, async (req, res) => {
  try {
    const user = await db.getUserByEmail(req.user.email);
    if (!user) return res.status(404).json({ error: "Usuario no encontrado" });
    const consultorio = user.consultorio_id ? await db.getConsultorio(user.consultorio_id) : null;
    res.json({ user: { id: user.id, email: user.email, nombre: user.nombre, descripcion: user.descripcion, consultorio_id: user.consultorio_id }, consultorio });
  } catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});

app.post("/auth/invitar", authMiddleware, async (req, res) => {
  try {
    if (!req.user.consultorio_id) return res.status(400).json({ error: "No tenés un consultorio asignado" });
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: "Email requerido" });
    const token = crypto.randomBytes(32).toString("hex");
    await db.createInvitacion({ consultorio_id: req.user.consultorio_id, email: email.toLowerCase(), token });
    const link = `${process.env.APP_URL || "http://localhost:3000"}/register.html?token=${token}`;
    res.json({ ok: true, link, mensaje: `Compartí este link con ${email}` });
  } catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});

app.get("/auth/invitacion/:token", async (req, res) => {
  try {
    const inv = await db.getInvitacion(req.params.token);
    if (!inv) return res.status(400).json({ error: "Invitación inválida o expirada" });
    const consultorio = await db.getConsultorio(inv.consultorio_id);
    res.json({ email: inv.email, consultorio_nombre: consultorio?.nombre });
  } catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});

app.post("/auth/aceptar-invitacion", async (req, res) => {
  try {
    const { token, password, nombre } = req.body;
    if (!token || !password) return res.status(400).json({ error: "Token y password requeridos" });
    if (password.length < 8) return res.status(400).json({ error: "El password debe tener al menos 8 caracteres" });
    if (!/\d/.test(password)) return res.status(400).json({ error: "El password debe tener al menos un número" });
    const inv = await db.getInvitacion(token);
    if (!inv) return res.status(400).json({ error: "Invitación inválida o expirada" });
    const existe = await db.getUserByEmail(inv.email);
    if (existe) {
      await db.updateUserConsultorio(existe.id, inv.consultorio_id);
      await db.usarInvitacion(token);
      const jwtToken = jwt.sign({ userId: existe.id, email: existe.email, consultorio_id: inv.consultorio_id }, JWT_SECRET, { expiresIn: "7d" });
      return res.json({ token: jwtToken, user: { id: existe.id, email: existe.email, nombre: existe.nombre, consultorio_id: inv.consultorio_id } });
    }
    const password_hash = await bcrypt.hash(password, SALT_ROUNDS);
    const user = await db.createUser({ email: inv.email, password_hash, nombre, consultorio_id: inv.consultorio_id });
    await db.usarInvitacion(token);
    const jwtToken = jwt.sign({ userId: user.id, email: user.email, consultorio_id: user.consultorio_id }, JWT_SECRET, { expiresIn: "7d" });
    res.json({ token: jwtToken, user: { id: user.id, email: user.email, nombre: user.nombre, consultorio_id: user.consultorio_id } });
  } catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});

app.get("/admin/team", authMiddleware, async (req, res) => {
  try {
    if (!req.user.consultorio_id) return res.status(400).json({ error: "Sin consultorio asignado" });
    res.json(await db.getUsersByConsultorio(req.user.consultorio_id));
  } catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});

// ─────────────────────────────────────────────
//  WEBHOOK WHATSAPP
// ─────────────────────────────────────────────
// Commit que está corriendo (Render define RENDER_GIT_COMMIT en cada deploy)
app.get("/version", (req, res) => {
  res.json({ commit: process.env.RENDER_GIT_COMMIT ? process.env.RENDER_GIT_COMMIT.slice(0, 7) : "desconocido" });
});

app.get("/webhook", async (req, res) => {
  const { "hub.mode": mode, "hub.verify_token": token, "hub.challenge": challenge } = req.query;
  const perfil = await getPerfilActivo();
  const verifyToken = perfil?.whatsapp_verify_token || process.env.WHATSAPP_VERIFY_TOKEN;
  if (mode === "subscribe" && verifyToken && token === verifyToken) {
    console.log("[webhook] verificado por Meta");
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// Mismo celular de Buenos Aires agendado con "15" en lugar del área 11
function variantesTelefono(tel) {
  const d = String(tel || "").replace(/\D/g, "");
  const v = [d];
  if (/^54911\d{8}$/.test(d)) v.push("54915" + d.slice(5));
  if (/^54915\d{8}$/.test(d)) v.push("54911" + d.slice(5));
  return v;
}

// Devuelve el teléfono con el que el paciente está guardado. Si existen varias variantes:
// 1) la que tiene una coordinación activa, 2) la que tiene nombre real (no el provisorio "Paciente"),
// 3) la más antigua. Así un duplicado provisorio nunca le gana a la ficha real.
async function resolverTelefonoPaciente(from) {
  const existentes = [];
  for (const tel of variantesTelefono(from)) {
    const p = await db.getPatient(tel).catch(() => null);
    if (p) existentes.push(p);
  }
  if (existentes.length === 0) return from;
  if (existentes.length === 1) return existentes[0].telefono;
  for (const p of existentes) {
    const task = await db.getPendingTask(p.telefono).catch(() => null);
    if (task) return p.telefono;
  }
  const esReal = p => p.nombre && p.nombre !== "Paciente";
  const ordenados = [...existentes].sort((a, b) =>
    (esReal(b) - esReal(a)) || (new Date(a.created_at) - new Date(b.created_at)));
  console.warn(`[whatsapp] ${from} tiene fichas duplicadas (${existentes.map(p => `${p.telefono}:${p.nombre}`).join(", ")}) — se usa ${ordenados[0].telefono}`);
  return ordenados[0].telefono;
}

// Si el paciente tiene un recordatorio sin responder y contesta SI o NO (botón o texto exacto),
// registra la respuesta. Devuelve true si el mensaje quedó atendido (no pasa a Mía).
async function procesarRespuestaRecordatorio({ telefono, from, texto, esBoton, contextId, patient, perfil, consultorio_id }) {
  const norm = String(texto).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
  const respuesta = /^(si|si confirmo|confirmo)$/.test(norm) ? "SI" : /^no$/.test(norm) ? "NO" : null;
  if (!respuesta) return false;
  const pendientes = await db.getTurnosConRecordatorioPendiente([...new Set([...variantesTelefono(telefono), ...variantesTelefono(from)])]);
  // NO a un turno que ya estaba confirmado (cambió de idea, o el otro titular avisa que no va): se cancela igual
  let turnoYaConfirmado = null;
  if (!pendientes.length || (contextId && !pendientes.some(t => (t.recordatorio_wamid || "").split(",").includes(contextId)))) {
    // Tocó el botón de un recordatorio ya respondido (por él mismo o por otra persona, por ejemplo el otro padre)
    const yaRespondido = contextId ? await db.getTurnoPorWamid(contextId).catch(() => null) : null;
    if (yaRespondido?.respuesta && respuesta === "NO" && yaRespondido.estado === "confirmado" && new Date(yaRespondido.inicio) > new Date()) {
      turnoYaConfirmado = yaRespondido;
      console.log(`[recordatorio] ${telefono} respondió NO a un turno ya confirmado (${yaRespondido.event_id}) — se cancela`);
    } else if (yaRespondido?.respuesta) {
      const estado = yaRespondido.estado === "confirmado" ? "ya fue confirmado" : yaRespondido.estado === "aca" ? "ya fue cancelado" : "ya fue respondido";
      const reply = `Gracias. ${yaRespondido.familiar_id && yaRespondido.nombre ? `El turno de ${yaRespondido.nombre}` : "Ese turno"} de ${cuandoTurno(yaRespondido.inicio)} a las ${horaTurno(yaRespondido.inicio)} ${estado}. Si necesita cambiar algo, escríbanos por acá.`;
      console.log(`[recordatorio] ${telefono} respondió ${respuesta} a un recordatorio ya respondido (turno ${yaRespondido.event_id}, ${yaRespondido.estado})`);
      await agregarAlHistorialMia(telefono, texto, reply);
      if (patient?.modo === "humano") return true;
      await db.addMessage(telefono, "assistant", reply, new Date().toISOString());
      await sendWhatsAppMessage(telefono, reply, perfil);
      return true;
    }
    // "no" escrito (sin citar el mensaje) después de un recordatorio que se reenvió sobre un turno ya confirmado
    if (!turnoYaConfirmado && !pendientes.length && !contextId && respuesta === "NO") {
      const reenviados = await db.getTurnosConfirmadosReRecordados([...new Set([...variantesTelefono(telefono), ...variantesTelefono(from)])]).catch(() => []);
      if (reenviados.length === 1) {
        turnoYaConfirmado = reenviados[0];
        console.log(`[recordatorio] ${telefono} escribió NO tras un recordatorio reenviado de un turno confirmado (${turnoYaConfirmado.event_id}) — se cancela`);
      }
    }
    if (!pendientes.length && !turnoYaConfirmado) return false;
  }
  const origen = esBoton ? "botón" : "texto";
  // "el turno de Elena Gómez de MAÑANA 15/12 a las 09:30 hs" / "su turno de MAÑANA 15/12 a las 09:30 hs"
  const describir = t => `${t.familiar_id && t.nombre ? `el turno de ${t.nombre}` : "su turno"} de ${cuandoTurno(t.inicio)} a las ${horaTurno(t.inicio)}`;

  // El botón trae el id del recordatorio al que responde; si no, y hay uno solo pendiente, es ese
  let turno = turnoYaConfirmado || (contextId && pendientes.find(t => (t.recordatorio_wamid || "").split(",").includes(contextId))) || (pendientes.length === 1 ? pendientes[0] : null);
  if (!turno) {
    // Varios recordatorios pendientes en este teléfono (grupo familiar) y no se sabe a cuál responde
    if (respuesta === "SI") {
      for (const t of pendientes) await db.registrarRespuestaTurno(t.event_id, "SI", "confirmado", `confirmó por ${origen} (respuesta para todos los recordatorios pendientes)`);
      const reply = `¡Gracias! Quedaron confirmados: ${pendientes.map(describir).join("; ")}. Los esperamos.`;
      console.log(`[recordatorio] ${telefono} confirmó ${pendientes.length} turnos con un solo SI`);
      await agregarAlHistorialMia(telefono, texto, reply);
      if (patient?.modo === "humano") return true;
      await db.addMessage(telefono, "assistant", reply, new Date().toISOString());
      await sendWhatsAppMessage(telefono, reply, perfil);
      return true;
    }
    // Un NO ambiguo no cancela nada: lo atiende Mía, que pregunta cuál
    console.log(`[recordatorio] ${telefono} respondió NO con ${pendientes.length} recordatorios pendientes — lo atiende Mía`);
    return false;
  }

  const cuando = `${cuandoTurno(turno.inicio)} a las ${horaTurno(turno.inicio)}`;
  let reply;
  if (respuesta === "SI") {
    await db.registrarRespuestaTurno(turno.event_id, "SI", "confirmado", `confirmó por ${origen}`);
    reply = `¡Gracias! ${describir(turno).replace(/^./, c => c.toUpperCase())} quedó confirmado. Lo esperamos.`;
    console.log(`[recordatorio] ${telefono} confirmó el turno ${turno.event_id}`);
  } else {
    // ACA: el evento queda en Calendar como "ACA — Nombre", gris y como Disponible (libera el horario)
    let calendarOk = true;
    try { await marcarACA({ event_id: turno.event_id, creds: credsCalendar(perfil) }); }
    catch (e) { calendarOk = false; console.error(`[recordatorio] no se pudo marcar ACA en Calendar (${turno.event_id}):`, e.message); }
    await db.registrarRespuestaTurno(turno.event_id, "NO", "aca", `canceló por ${origen}${calendarOk ? "" : " (no se pudo actualizar Calendar)"}`);
    reply = `Gracias por avisar. ${describir(turno).replace(/^./, c => c.toUpperCase())} quedó cancelado. Si quiere coordinar uno nuevo, escríbanos por acá.`;
    console.log(`[recordatorio] ${telefono} canceló el turno ${turno.event_id} (ACA)`);
    const titular = (patient?.nombre && patient.nombre !== "Paciente") ? patient.nombre : telefono;
    const quien = turno.familiar_id && turno.nombre ? `${titular} avisó que ${turno.nombre} NO asiste a su turno` : `${(patient?.nombre && patient.nombre !== "Paciente") ? patient.nombre : (turno.nombre || telefono)} avisó que NO asiste a su turno`;
    const aviso = `❌ ${quien} de ${cuando}${turno.practica ? ` (${turno.practica})` : ""}${turnoYaConfirmado ? " (lo había confirmado antes)" : ""}. Quedó como ACA y el horario se liberó${calendarOk ? "" : " — ⚠ no se pudo actualizar Calendar, revisalo a mano"}.`;
    await avisarEquipo(consultorio_id, aviso, perfil);
    if (calendarOk) revisarListaEsperaSinEsperar({ consultorio_id, perfil, inicio: turno.inicio, duracion_min: turno.duracion_min, excluir: { telefono: turno.telefono, familiar_id: turno.familiar_id }, origen: "avisó que no viene (ACA)" });
    // Los otros titulares de la persona (por ejemplo, el otro padre) se enteran de la cancelación
    if (turno.familiar_id) {
      const otros = (await db.getTitularesDeFamiliar(turno.familiar_id).catch(() => []))
        .filter(t => !variantesTelefono(telefono).includes(t.telefono) && !variantesTelefono(from).includes(t.telefono));
      for (const o of otros) {
        const msg = `Le avisamos que ${titular} canceló el turno de ${turno.nombre} de ${cuando}.`;
        await sendWhatsAppMessage(o.telefono, msg, perfil).catch(e => console.error(`[recordatorio] no se pudo avisar a ${o.telefono}:`, e.message));
        await db.addMessage(o.telefono, "assistant", msg, new Date().toISOString(), true, "recordatorio").catch(() => {});
      }
    }
  }
  await agregarAlHistorialMia(telefono, texto, reply);
  if (patient?.modo === "humano") { console.log(`[recordatorio] conversación pausada: se registró la respuesta sin contestar`); return true; }
  await db.addMessage(telefono, "assistant", reply, new Date().toISOString());
  await sendWhatsAppMessage(telefono, reply, perfil);
  return true;
}

app.post("/webhook", async (req, res) => {
  res.sendStatus(200);
  try {
    const message = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!message) return;
    // Texto, o toque de un botón de respuesta rápida (template → "button", mensaje interactivo → "interactive")
    const esBoton = message.type === "button" || message.type === "interactive";
    const texto = message.type === "text" ? message.text?.body
      : message.type === "button" ? message.button?.text
      : message.type === "interactive" ? (message.interactive?.button_reply?.title || message.interactive?.list_reply?.title)
      : null;
    if (!texto) return;
    let telefono = message.from;
    console.log(`[whatsapp] mensaje de ${telefono}: ${texto}`);
    const perfil = await getPerfilActivo();

    // Detectar si es un miembro del equipo
    const consultorio_id = DEFAULT_CONSULTORIO_ID;
    const teamMember = await db.getUserByTelefono(telefono, consultorio_id).catch(() => null);
    if (teamMember) {
      console.log(`[whatsapp] mensaje de miembro del equipo: ${teamMember.nombre || teamMember.email}`);
      const historia = await db.getClaudeHistory(telefono) || [];
      const config   = await db.getConfig();
      const { respuestaFinal, histActualizada } = await runAdminMia({ mensaje: texto, historia, senderUser: teamMember, consultorio_id, perfil, config, canal: "whatsapp" });
      await db.saveClaudeHistory(telefono, histActualizada);
      if (respuestaFinal) await sendWhatsAppMessage(telefono, respuestaFinal, perfil);
      return;
    }

    // El paciente puede estar guardado con otra variante del número (54915 vs 54911, con/sin 9)
    const telefonoResuelto = await resolverTelefonoPaciente(telefono);
    if (telefonoResuelto !== telefono) {
      console.log(`[whatsapp] ${telefono} resuelto como ${telefonoResuelto} (variante guardada)`);
      telefono = telefonoResuelto;
    }

    let patient = await db.getPatient(telefono);
    if (!patient) {
      let datosPrevios = null;
      try {
        datosPrevios = await Promise.race([
          findPatientByIdentifier(telefono, null, credsCalendar(perfil)),
          new Promise((_, reject) => setTimeout(() => reject(new Error("timeout Google Calendar (8s)")), 8000)),
        ]);
      } catch(e) { console.error("[wh] error/timeout Calendar:", e.message); }
      patient = await db.upsertPatient({ telefono, nombre: datosPrevios?.nombre || "Paciente", obra_social: datosPrevios?.obra_social || null, consultorio_id: DEFAULT_CONSULTORIO_ID });
    }
    await db.addMessage(telefono, "user", texto, new Date().toISOString());

    // Detectar palabras de alarma en el mensaje del paciente
    try {
      const cfg = await db.getConfig();
      const palabrasAlarma = (cfg.palabras_alarma || "").split(",").map(p => p.trim().toLowerCase()).filter(Boolean);
      if (palabrasAlarma.length && palabrasAlarma.some(p => texto.toLowerCase().includes(p))) {
        await db.setPatientAlerta(telefono, true);
        console.log(`[alerta] palabra de alarma detectada para ${telefono}`);
      }
    } catch(e) { console.error("[alerta] error detectando alarma:", e.message); }

    // Respuesta SI / NO a un recordatorio de turno
    try {
      if (await procesarRespuestaRecordatorio({ telefono, from: message.from, texto, esBoton, contextId: message.context?.id, patient, perfil, consultorio_id })) return;
    } catch (e) { console.error("[recordatorio] error procesando respuesta:", e.message); }

    if (patient.modo === "humano") { console.log(`[whatsapp] conversación pausada para ${telefono}`); return; }
    const reply = await runAgent(texto, telefono);
    await humanDelay(reply);
    await db.addMessage(telefono, "assistant", reply, new Date().toISOString());
    await sendWhatsAppMessage(telefono, reply, perfil);
  } catch(err) { console.error("[webhook error]", err.message, err.stack); }
});

// ─────────────────────────────────────────────
//  ENDPOINTS WEB
// ─────────────────────────────────────────────
app.get("/session/:telefono", async (req, res) => {
  const { telefono } = req.params;
  const patient = await db.getPatient(telefono);
  if (patient) {
    return res.json({ existe: true, nombre: patient.nombre, dni: patient.dni, obra_social: patient.obra_social, displayHistory: await db.getMessages(telefono), fuente: "db" });
  }
  try {
    const encontrado = await findPatientByIdentifier(telefono, null, credsCalendar(await getPerfilActivo()));
    if (encontrado) return res.json({ existe: true, nombre: encontrado.nombre, dni: encontrado.dni, obra_social: encontrado.obra_social, displayHistory: [], fuente: "calendar" });
  } catch(err) { console.error("[calendar lookup error]", err.message); }
  res.json({ existe: false });
});

app.post("/session", async (req, res) => {
  const { telefono, nombre } = req.body;
  if (!telefono) return res.status(400).json({ error: "Falta el teléfono" });
  let patient = await db.getPatient(telefono);
  if (patient) {
    if (nombre && nombre !== patient.nombre) { await db.updatePatientData(telefono, { nombre }); patient = await db.getPatient(telefono); }
    return res.json({ nueva: false, nombre: patient.nombre, dni: patient.dni, obra_social: patient.obra_social, displayHistory: await db.getMessages(telefono) });
  }
  let datosPrevios = null;
  try { datosPrevios = await findPatientByIdentifier(telefono, null, credsCalendar(await getPerfilActivo())); } catch(err) {}
  patient = await db.upsertPatient({ telefono, nombre: datosPrevios?.nombre || nombre || "Paciente", obra_social: datosPrevios?.obra_social || null, consultorio_id: DEFAULT_CONSULTORIO_ID });
  res.json({ nueva: !datosPrevios, recuperado: !!datosPrevios, nombre: patient.nombre, dni: patient.dni, obra_social: patient.obra_social, displayHistory: [] });
});

app.post("/chat", async (req, res) => {
  const { mensaje, telefono } = req.body;
  if (!mensaje || !telefono) return res.status(400).json({ error: "Faltan campos: mensaje y telefono" });
  const patient = await db.getPatient(telefono);
  if (!patient) return res.status(404).json({ error: "Sesión no encontrada." });
  await db.addMessage(telefono, "user", mensaje, new Date().toISOString());
  if (patient.modo === "humano") return res.json({ reply: null, pausado: true });
  try {
    const reply = await runAgent(mensaje, telefono);
    await humanDelay(reply);
    const tsReply = new Date().toISOString();
    await db.addMessage(telefono, "assistant", reply, tsReply);
    res.json({ reply, ts: tsReply });
  } catch(err) { console.error("[error]", err); res.status(500).json({ error: "Error interno del agente" }); }
});

app.delete("/session/:telefono", async (req, res) => {
  await db.clearMessages(req.params.telefono);
  await db.clearClaudeHistory(req.params.telefono);
  res.json({ ok: true });
});

app.get("/patients", authMiddleware, async (req, res) => { res.json(await db.getAllPatients(consultorioDe(req))); });

app.get("/patients/list", authMiddleware, async (req, res) => {
  const { status, q, page = 1, limit = 50 } = req.query;
  const consultorio_id = consultorioDe(req);
  if (!db.pool) return res.json({ patients: [], total: 0 });
  let where = "p.consultorio_id = $1";
  const vals = [consultorio_id];
  let i = 2;
  if (status === "active")   { where += ` AND p.is_active = true`;  }
  if (status === "inactive") { where += ` AND p.is_active = false`; }
  if (q && q.trim().length >= 2) {
    where += ` AND (p.nombre ILIKE $${i} OR p.telefono ILIKE $${i})`;
    vals.push(`%${q.trim()}%`); i++;
  }
  const offset = (parseInt(page) - 1) * parseInt(limit);
  const [{ rows }, { rows: cnt }] = await Promise.all([
    db.pool.query(
      `SELECT p.*, COUNT(m.id)::int AS total_mensajes,
              (SELECT COUNT(*)::int FROM familiar_titulares l WHERE l.telefono_titular = p.telefono) AS familiares
       FROM patients p LEFT JOIN messages m ON m.telefono = p.telefono
       WHERE ${where} GROUP BY p.telefono ORDER BY p.is_active ASC, p.nombre ASC
       LIMIT $${i} OFFSET $${i+1}`,
      [...vals, parseInt(limit), offset]
    ),
    db.pool.query(`SELECT COUNT(*)::int AS total FROM patients p WHERE ${where}`, vals),
  ]);
  res.json({ patients: rows, total: cnt[0].total });
});

app.get("/patients/search", authMiddleware, async (req, res) => {
  const q = (req.query.q || "").trim();
  if (q.length < 2) return res.json([]);
  const pacientes = await db.searchPatients(q, consultorioDe(req));
  if (req.query.incluir_familiares !== "1") return res.json(pacientes);
  const familiares = await db.searchFamiliares(q, consultorioDe(req)).catch(() => []);
  res.json([...pacientes, ...familiares.map(f => ({ ...f, tipo: "familiar" }))]);
});

// ─── Grupo familiar (panel) ─────────────────────────────────
async function titularDelConsultorio(telefono, consultorio_id) {
  const p = await db.getPatient(telefono);
  return p && String(p.consultorio_id || DEFAULT_CONSULTORIO_ID) === String(consultorio_id) ? p : null;
}
async function familiarDelConsultorio(id, consultorio_id) {
  const f = await db.getFamiliar(parseInt(id));
  return f && String(f.consultorio_id || DEFAULT_CONSULTORIO_ID) === String(consultorio_id) ? f : null;
}

app.get("/admin/grupos-familiares", authMiddleware, async (req, res) => {
  try { res.json(await db.getGruposFamiliares(consultorioDe(req))); }
  catch (err) { console.error("[GET /admin/grupos-familiares]", err.message); res.status(500).json({ error: err.message }); }
});

app.get("/patients/:telefono/familiares", authMiddleware, async (req, res) => {
  try {
    if (!(await titularDelConsultorio(req.params.telefono, consultorioDe(req)))) return res.status(404).json({ error: "Paciente no encontrado" });
    res.json(await db.getFamiliares(req.params.telefono));
  } catch (err) { console.error("[GET familiares]", err.message); res.status(500).json({ error: err.message }); }
});

app.post("/patients/:telefono/familiares", authMiddleware, async (req, res) => {
  try {
    const consultorio_id = consultorioDe(req);
    const titular = await titularDelConsultorio(req.params.telefono, consultorio_id);
    if (!titular) return res.status(404).json({ ok: false, error: "Titular no encontrado" });
    const sender = await db.getUserByEmail(req.user.email).catch(() => null);
    const r = await registrarEnGrupo({
      telefono: titular.telefono, titular, nombre: req.body.nombre, dni: req.body.dni, obra_social: req.body.obra_social,
      creado_por: sender?.nombre || req.user.email, consultorio_id,
    });
    const errores = {
      nombre_incompleto: [400, "Ingresá nombre y apellido"],
      dni_invalido: [400, "El DNI es obligatorio (7 u 8 números)"],
      es_titular: [400, "Esa persona es el titular"],
      grupo_lleno: [400, `El grupo ya tiene ${r.cantidad} personas`],
      ya_estaba: [409, `${r.familiar?.nombre} ya está en este grupo familiar`],
      conflicto_dni: [409, `Ese DNI ya está registrado como ${r.existente?.nombre}. Revisá el DNI o editá esa persona.`],
      dni_de_otro_del_grupo: [409, `Ese DNI es de ${r.existente?.nombre}, que ya está en este grupo familiar.`],
    };
    if (errores[r.estado]) return res.status(errores[r.estado][0]).json({ ok: false, error: errores[r.estado][1] });
    const vinculado = r.estado === "vinculado";
    console.log(`[familiar] ${req.user.email} ${vinculado ? "vinculó" : "agregó"} a ${r.familiar.nombre} (DNI ${r.familiar.dni}) al grupo de ${titular.nombre} (${titular.telefono})`);
    res.json({ ok: true, familiar: r.familiar, vinculado, otros_titulares: r.otros_titulares || [] });
  } catch (err) { console.error("[POST familiares]", err.message); res.status(500).json({ ok: false, error: err.message }); }
});

app.put("/familiares/:id", authMiddleware, async (req, res) => {
  try {
    const f = await familiarDelConsultorio(req.params.id, consultorioDe(req));
    if (!f) return res.status(404).json({ ok: false, error: "Persona no encontrada" });
    const { nombre, dni, obra_social } = req.body;
    if (nombre !== undefined && !String(nombre).trim()) return res.status(400).json({ ok: false, error: "El nombre no puede quedar vacío" });
    if (dni !== undefined) {
      const d = db.normDni(dni);
      if (!d || d.length < 7 || d.length > 8) return res.status(400).json({ ok: false, error: "El DNI es obligatorio (7 u 8 números)" });
      const otro = await db.getFamiliarPorDni(f.consultorio_id || DEFAULT_CONSULTORIO_ID, d);
      if (otro && otro.id !== f.id) return res.status(409).json({ ok: false, error: `Ese DNI ya está registrado como ${otro.nombre}` });
    }
    res.json({ ok: true, familiar: await db.updateFamiliar(f.id, { nombre, dni, obra_social }) });
  } catch (err) { console.error("[PUT familiares]", err.message); res.status(500).json({ ok: false, error: err.message }); }
});

// Quita a la persona del grupo de un titular (?telefono=). Si era su único titular, la persona se elimina.
app.delete("/familiares/:id", authMiddleware, async (req, res) => {
  try {
    const f = await familiarDelConsultorio(req.params.id, consultorioDe(req));
    if (!f) return res.status(404).json({ ok: false, error: "Persona no encontrada" });
    const telefono = String(req.query.telefono || "");
    const titulares = await db.getTitularesDeFamiliar(f.id);
    if (!titulares.some(t => t.telefono === telefono)) return res.status(400).json({ ok: false, error: "Indicá de qué titular se quita" });
    // Si es su único titular y tiene turnos futuros, no se elimina: el recordatorio no tendría a quién llegar
    if (titulares.length === 1) {
      const { rows } = await db.pool.query(
        "SELECT COUNT(*)::int AS n FROM turnos WHERE familiar_id = $1 AND inicio > NOW() AND estado NOT IN ('cancelado', 'reprogramado', 'aca', 'asa')", [f.id]);
      if (rows[0].n > 0) return res.status(409).json({ ok: false, error: `${f.nombre} tiene ${rows[0].n} turno(s) futuro(s). Cancelalos antes de quitarla del grupo.` });
    }
    const r = await db.desvincularFamiliar(f.id, telefono);
    console.log(`[familiar] ${req.user.email} quitó a ${f.nombre} del grupo de ${telefono}${r.eliminada ? " (no quedó a cargo de nadie: eliminada)" : ""}`);
    res.json({ ok: true, eliminada: !!r.eliminada });
  } catch (err) { console.error("[DELETE familiares]", err.message); res.status(500).json({ ok: false, error: err.message }); }
});

// Parsea VCF e importa pacientes (una o más veces — idempotente por ON CONFLICT DO NOTHING)
app.post("/patients/import-vcf", authMiddleware, express.text({ type: "*/*", limit: "5mb" }), async (req, res) => {
  try {
    const vcf = req.body || "";
    if (!vcf.includes("BEGIN:VCARD")) return res.status(400).json({ ok: false, error: "Archivo VCF inválido" });

    const BUSINESS_RE = /\b(lab|laboratorio|dental|clinica|farmacia|seguro|mutual|contable|estudio|empresa|s\.r\.l|s\.a\.|srl|distribu|drogueria|transporte|inmobiliaria|medicina|centro|instituto|consultorio|hospital|sanatorio|escuela|colegio|banco|financiera)\b/i;

    function normalizePhone(raw) {
      const digits = raw.replace(/\D/g, "");
      if (!digits || digits.length < 7 || digits.length > 15) return null;
      if (digits.startsWith("549") && digits.length === 13) return digits;
      if (digits.startsWith("549") && digits.length >= 11 && digits.length <= 14) return digits;
      if (digits.startsWith("54") && !digits.startsWith("549") && digits.length >= 12 && digits.length <= 13) return "549" + digits.slice(2);
      if (digits.length === 10) return "549" + digits;
      if (digits.length === 11 && digits.startsWith("11")) return "549" + digits;
      if (digits.length === 11 && !digits.startsWith("54")) return "549" + digits;
      if (digits.length >= 10) return digits; // internacional no-AR, guardar igual
      return null;
    }

    function isValidArPhone(normalized) {
      if (!normalized) return false;
      const d = normalized.replace(/\D/g, "");
      return d.startsWith("549") && d.length === 13;
    }

    const vcards = vcf.split(/(?=BEGIN:VCARD)/g).filter(v => v.includes("BEGIN:VCARD"));
    const contacts = [];
    const seenPhones = new Set();

    for (const vcard of vcards) {
      const lines = vcard.split(/\r?\n/);
      let fn = "";
      const tels = [];
      for (const line of lines) {
        if (line.startsWith("FN:")) fn = line.slice(3).trim();
        else if (line.includes("TEL") && line.includes(":")) {
          const type = line.includes("CELL") ? 0 : line.includes("HOME") ? 1 : 2;
          tels.push({ type, val: line.split(":").slice(1).join(":").trim() });
        }
      }
      if (!fn || fn.replace(/;/g, "").trim() === "") continue;
      if (BUSINESS_RE.test(fn)) continue;
      if (!tels.length) continue;
      tels.sort((a, b) => a.type - b.type);
      let phone = null;
      let active = false;
      for (const t of tels) {
        const norm = normalizePhone(t.val);
        if (norm) { phone = norm; active = isValidArPhone(norm); break; }
      }
      if (!phone) continue;
      if (seenPhones.has(phone)) continue;
      seenPhones.add(phone);
      contacts.push({ nombre: fn, telefono: phone, is_active: active });
    }

    const { imported, skipped } = await db.bulkImportPatients(contacts, consultorioDe(req));
    const activos   = contacts.filter(c => c.is_active).length;
    const inactivos = contacts.filter(c => !c.is_active).length;
    res.json({ ok: true, total: contacts.length, imported, skipped, activos, inactivos });
  } catch (err) {
    console.error("[import-vcf]", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/patients", authMiddleware, async (req, res) => {
  try {
    const { nombre, telefono, dni, obra_social } = req.body;
    if (!nombre?.trim()) return res.status(400).json({ ok: false, error: "El nombre es requerido" });
    if (!telefono?.trim()) return res.status(400).json({ ok: false, error: "El teléfono es requerido" });
    const existing = await db.getPatient(telefono.trim());
    if (existing) return res.status(409).json({ ok: false, error: "Ya existe un paciente con ese teléfono" });
    const patient = await db.upsertPatient({
      telefono: telefono.trim(),
      nombre: nombre.trim(),
      dni: dni?.trim() || null,
      obra_social: obra_social?.trim() || null,
      consultorio_id: consultorioDe(req),
    });
    res.json({ ok: true, patient });
  } catch (err) {
    console.error("[POST /patients]", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete("/patients/:telefono", authMiddleware, async (req, res) => {
  try {
    const borrado = await db.deletePatientCascade(req.params.telefono, consultorioDe(req));
    if (!borrado) return res.status(404).json({ ok: false, error: "Paciente no encontrado" });
    console.log(`[pacientes] ${req.params.telefono} eliminado por ${req.user.email}`);
    res.json({ ok: true });
  } catch (err) {
    console.error("[DELETE /patients]", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Elimina un turno de Google Calendar (el paciente no recibe aviso)
app.delete("/appointments/:eventId", authMiddleware, async (req, res) => {
  try {
    const perfil = await getPerfilActivo(consultorioDe(req));
    // Qué hueco deja (para la lista de espera): se lee antes de borrarlo
    const evento = await getEvento({ event_id: req.params.eventId, creds: credsCalendar(perfil) }).catch(() => null);
    await cancelAppointment({ event_id: req.params.eventId, creds: credsCalendar(perfil) });
    console.log(`[turnos] evento ${req.params.eventId} eliminado por ${req.user.email}`);
    const borradoReg = await db.cambiarEstadoTurno(req.params.eventId, "cancelado", `eliminado desde el panel por ${req.user.email}`).catch(() => null);
    const telBorrado = borradoReg?.telefono || evento?.telefono;
    if (evento?.inicio && telBorrado) {
      const de = borradoReg?.familiar_id && borradoReg?.nombre ? ` de ${borradoReg.nombre}` : "";
      await notaHistorialMia(telBorrado, `El consultorio eliminó el turno${de} del ${labelTurno(evento.inicio)}. Ese turno ya NO existe.`).catch(e => console.error("[turnos] nota en historial:", e.message));
    }
    // Si ocupaba el horario (no era un ACA ni un evento "Disponible"), puede servirle a alguien de la lista de espera
    if (evento?.ocupaba) revisarListaEsperaSinEsperar({ consultorio_id: consultorioDe(req), perfil, inicio: evento.inicio, duracion_min: borradoReg?.duracion_min || evento.duracion_min, excluir: { telefono: borradoReg?.telefono || evento.telefono, familiar_id: borradoReg?.familiar_id }, origen: "se eliminó desde el panel" });
    res.json({ ok: true });
  } catch (err) {
    console.error("[DELETE /appointments]", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.put("/patients/:telefono", authMiddleware, async (req, res) => {
  try {
    const { nombre, telefono: newTel, obra_social, dni, is_active } = req.body;
    const updated = await db.updatePatientFull(req.params.telefono, { nombre, telefono: newTel, obra_social, dni, is_active });
    if (!updated) return res.status(404).json({ ok: false, error: "Paciente no encontrado" });
    res.json({ ok: true, patient: updated });
  } catch (err) {
    console.error("[PUT /patients]", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/patients/:telefono/messages", authMiddleware, async (req, res) => { res.json(await db.getMessages(req.params.telefono)); });
app.post("/admin/pause/:telefono",      authMiddleware, async (req, res) => { await db.setPatientMode(req.params.telefono, "humano"); res.json({ ok: true }); });
app.post("/admin/resume/:telefono",     authMiddleware, async (req, res) => { await db.setPatientMode(req.params.telefono, "bot"); res.json({ ok: true }); });
app.post("/admin/alerta/:telefono/clear", authMiddleware, async (req, res) => { await db.setPatientAlerta(req.params.telefono, false); res.json({ ok: true }); });
app.post("/admin/alerta/:telefono/set",   authMiddleware, async (req, res) => { await db.setPatientAlerta(req.params.telefono, true);  res.json({ ok: true }); });

app.post("/admin/send/:telefono", authMiddleware, async (req, res) => {
  try {
    const { telefono } = req.params;
    const { mensaje } = req.body;
    if (!mensaje || !mensaje.trim()) return res.status(400).json({ ok: false, error: "Mensaje vacío" });
    const patient = await db.getPatient(telefono);
    if (!patient) return res.status(404).json({ ok: false, error: "Paciente no encontrado" });
    const perfil = await db.getActiveProfile(consultorioDe(req));
    await sendWhatsAppMessage(telefono, mensaje.trim(), perfil);
    const sender = await db.getUserByEmail(req.user.email);
    const sent_by = sender?.nombre || sender?.email || req.user.email;
    const ts = new Date().toISOString();
    await db.addMessage(telefono, "assistant", mensaje.trim(), ts, true, sent_by);
    // Inyectar en claude_history para que Mía tenga contexto de intervenciones manuales
    let hist = await db.getClaudeHistory(telefono);
    const ultimoRol = hist.length ? hist[hist.length - 1].role : null;
    if (ultimoRol === "assistant" || !ultimoRol) {
      hist.push({ role: "user",      content: `[${sent_by} envió un mensaje manual al paciente]` });
      hist.push({ role: "assistant", content: mensaje.trim() });
    } else {
      hist.push({ role: "assistant", content: mensaje.trim() });
    }
    await db.saveClaudeHistory(telefono, hist);
    res.json({ ok: true, ts });
  } catch (err) {
    console.error("[POST /admin/send]", err.message);
    res.status(500).json({ ok: false, error: "Error interno" });
  }
});

// ─────────────────────────────────────────────
//  CHAT ADMIN → MÍA (modo doctor)
// ─────────────────────────────────────────────
const ADMIN_MIA_TOOLS = [
  {
    name: "buscar_paciente",
    description: "Busca pacientes en la base de datos por nombre o apellido.",
    input_schema: {
      type: "object",
      properties: {
        nombre: { type: "string", description: "Nombre y/o apellido a buscar, tal como lo dijo el doctor (en cualquier orden: 'Cecilia Campetella' o 'Campetella Cecilia')" }
      },
      required: ["nombre"]
    }
  },
  {
    name: "ver_disponibilidad_rango",
    description: "Consulta horarios disponibles en el calendario dentro de un rango de fechas. Devuelve los primeros turnos libres.",
    input_schema: {
      type: "object",
      properties: {
        fecha_desde: { type: "string", description: "Fecha inicio YYYY-MM-DD" },
        fecha_hasta: { type: "string", description: "Fecha fin YYYY-MM-DD" },
        duracion_min: { type: "integer", description: "Duración de la práctica en minutos, según el catálogo de prácticas.", default: 30 },
        sin_rango_explicito: { type: "boolean", description: "true si el doctor NO especificó fechas (dijo 'lo antes posible' o nada). El sistema sigue buscando de a 7 días hasta encontrar disponibilidad, hasta 365 días." },
        horario: { type: "string", description: "Solo para verificar UN horario puntual que pidió el doctor (ej: ofrecer el turno que se liberó): hora HH:MM del día fecha_desde. Devuelve si ese horario está libre." }
      },
      required: ["fecha_desde", "fecha_hasta"]
    }
  },
  {
    name: "preparar_mensaje_paciente",
    description: "Envía el template de WhatsApp al paciente y registra el mensaje en el panel de Chats. Usar solo cuando el doctor confirme que quiere proceder.",
    input_schema: {
      type: "object",
      properties: {
        telefono:        { type: "string", description: "Teléfono del paciente copiado EXACTAMENTE como lo devolvió buscar_paciente. Nunca lo escribas de memoria ni lo reformatees. Si no está registrado, el envío se rechaza." },
        nombre_paciente: { type: "string", description: "Nombre del paciente (para {{1}} del template)" },
        motivo:          { type: "string", description: "Práctica o razón clínica del turno (para el template, ej: 'control de implante'). 'Urgente' no es un motivo: en ese caso usá la práctica que indicó el doctor o 'consulta'." },
        opciones:        { type: "string", description: "Lista de opciones de horario (para {{3}} del template, ej: '• Jue 14/8 a las 10:00\n• Vie 15/8 a las 09:30')" },
        mensaje:         { type: "string", description: "Texto completo del mensaje (para mostrar en el panel)" },
        duracion_min:    { type: "integer", description: "Duración del turno en minutos: la misma que usaste en ver_disponibilidad_rango (la de la práctica)." },
        fecha_desde:     { type: "string", description: "Fecha inicio del rango ofrecido (YYYY-MM-DD), si el doctor especificó un rango" },
        fecha_hasta:     { type: "string", description: "Fecha fin (YYYY-MM-DD) SOLO si el doctor dijo hasta cuándo. Si dio solo una fecha de inicio ('a partir del 14'), dejalo vacío." },
        familiar_id:     { type: "integer", description: "Solo si el turno es para una persona de un grupo familiar: el familiar_id que devolvió buscar_paciente. En ese caso 'telefono' es el del titular de esa misma línea." }
      },
      required: ["telefono", "nombre_paciente", "motivo", "opciones", "mensaje"]
    }
  },
  {
    name: "agregar_lista_espera",
    description: "Pone a un paciente en lista de espera para un rango de fechas. ANTES de anotarlo, el sistema se fija si ya hay lugar en ese rango: si hay, NO lo anota y te devuelve los horarios libres. Cuando se libera un turno dentro del rango, aparece en el panel para ofrecérselo. No le envía ningún mensaje al paciente.",
    input_schema: {
      type: "object",
      properties: {
        telefono:      { type: "string", description: "Teléfono copiado EXACTAMENTE como lo devolvió buscar_paciente (si es de un grupo familiar, el del titular de esa línea)." },
        familiar_id:   { type: "integer", description: "Solo si es para una persona de un grupo familiar: el familiar_id de buscar_paciente." },
        motivo:        { type: "string", description: "Práctica o motivo del turno (ej: 'control')." },
        duracion_min:  { type: "integer", description: "Duración de la práctica según el catálogo." },
        fecha_desde:   { type: "string", description: "Primer día del rango (YYYY-MM-DD)." },
        fecha_hasta:   { type: "string", description: "Último día del rango (YYYY-MM-DD). Si el doctor dijo un solo día, es el mismo que fecha_desde." },
        nota:          { type: "string", description: "Preferencias que dijo el doctor y no son fechas (ej: 'solo a la tarde'). Opcional." },
        aunque_haya_lugar: { type: "boolean", description: "true SOLO si ya le dijiste al doctor que hay lugar y él igual pidió anotarlo en la lista." }
      },
      required: ["telefono", "motivo", "duracion_min", "fecha_desde", "fecha_hasta"]
    }
  },
  {
    name: "ver_lista_espera",
    description: "Muestra quiénes están en lista de espera (con su id, rango y motivo).",
    input_schema: { type: "object", properties: {} }
  },
  {
    name: "quitar_lista_espera",
    description: "Saca a alguien de la lista de espera. Usá el id que devuelve ver_lista_espera.",
    input_schema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] }
  }
];

function adminMiaSystemPrompt(doctorNombre, fechaHoy, catalogo = "") {
  return `Sos Mía, la asistente del consultorio dental. Ahora estás hablando con ${doctorNombre || "el doctor"} desde el panel de administración.

Fecha de hoy: ${fechaHoy}

PRÁCTICAS DEL CONSULTORIO Y SU DURACIÓN:
${catalogo}

Cuando te pidan coordinar un turno para un paciente:
1. Buscá al paciente con buscar_paciente
2. Si encontró una sola persona, confirmá brevemente al doctor cuál es (nombre + teléfono). Si encontró más de una, listáselas por nombre completo y preguntale cuál es antes de seguir (ej: "¿Qué Carolina querés: Carolina Pérez o Carolina Peres?"). Si no encontró a nadie con nombre y apellido, probá una vez con solo el apellido antes de decirle al doctor que no está.
3. Consultá disponibilidad con ver_disponibilidad_rango, siempre con duracion_min = la duración de la práctica:
   - Elegí del catálogo de arriba la práctica que corresponda al motivo que dijo el doctor y usá su duración.
   - Si el doctor no mencionó ninguna práctica (por ejemplo "un turno lo antes posible"), usá la duración de "Control de rutina".
   - Si mencionó algo que no está claro a qué práctica del catálogo corresponde, preguntale cuál es antes de buscar.
   - Si el doctor especificó fechas con inicio y fin (ej: "entre el 20 y el 30", "la semana del 10", "en enero") → usá ese rango exacto
   - Si el doctor dio SOLO una fecha de inicio (ej: "a partir del 14 de enero", "desde febrero", "después del 10") → buscá desde esa fecha hasta 7 días después con sin_rango_explicito=true. Esa fecha de fin la ponés vos solo para buscar: NO es una restricción del doctor.
   - Si NO especificó fechas (dijo "lo antes posible", "cuanto antes", "urgente", o no dijo nada) → buscá desde hoy hasta 7 días adelante con sin_rango_explicito=true, SIN preguntarle al doctor. El sistema sigue buscando solo hasta encontrar turnos. NUNCA preguntes por el rango si no se especificó uno.
4. Si hay opciones disponibles → usá preparar_mensaje_paciente de inmediato y avisale al doctor que ya le enviaste las opciones al paciente. NO le mostrés las opciones al doctor ni esperés su confirmación.
5. Si NO hay opciones disponibles → avisale al doctor que no encontraste turnos (en el rango que pidió, o en los próximos 365 días si no especificó rango) para que indique otro.

En preparar_mensaje_paciente usá estos campos:
- motivo: la práctica o razón clínica del turno (ej: "control", "limpieza", "control de implante"). Palabras como "urgente", "urgencia", "lo antes posible" o "cuanto antes" indican PRIORIDAD, no son el motivo: buscá desde hoy sin preguntar y, si el doctor no dijo una práctica, usá "consulta". Nunca pongas "urgencia" como motivo.
- duracion_min: la misma duración que usaste en ver_disponibilidad_rango.
- opciones: solo la lista de horarios con bullets (ej: "• Jue 14/8 a las 10:00 | • Vie 15/8 a las 09:30") — es el {{3}} del template, sin saltos de línea
- mensaje: el texto completo del mensaje tal como lo verá el doctor en el panel
- fecha_desde / fecha_hasta: SOLO si el doctor explícitamente indicó un rango de fechas como restricción (ej: "entre el 20 y el 30 de noviembre"). NO los pases si el doctor dijo "lo antes posible" o no especificó fechas — en ese caso dejá esos campos vacíos para que el paciente pueda pedir otras fechas libremente.
- Si el doctor dio SOLO una fecha de inicio ("a partir del 14 de enero"), pasá SOLO fecha_desde y dejá fecha_hasta vacío: el paciente puede elegir cualquier fecha desde ahí en adelante.

El template que se envía al paciente es exactamente:
"Hola [nombre]! Te escribe Mía, la asistente del [consultorio]. El doctor me pidió coordinarte un turno para tu [motivo]. Tengo estas opciones disponibles:\n\n[opciones]\n\nAlguna te queda bien?. Comentame asi lo agendamos. Muchas gracias."
El nombre del consultorio lo completa el sistema; no hace falta pasarlo.

LISTA DE ESPERA:
- Si el doctor pide poner a alguien en lista de espera ("poné a Juan en lista de espera para un control la semana que viene"): buscá al paciente (mismos pasos 1 y 2), elegí la duración del catálogo, convertí las fechas a un rango concreto ("la semana que viene" = de lunes a viernes de esa semana; un día puntual = ese día) y usá agregar_lista_espera. No uses ver_disponibilidad_rango antes: agregar_lista_espera ya se fija si hay lugar.
- Si agregar_lista_espera responde que HAY LUGAR, no quedó anotado: decile al doctor qué horarios hay y preguntale si se los mandás al paciente (preparar_mensaje_paciente, con fecha_desde y fecha_hasta = ese rango) o si igual lo anotás en la lista (agregar_lista_espera con aunque_haya_lugar=true). No hagas ninguna de las dos cosas sin que te conteste.
- Si en una coordinación con fechas del doctor no hay lugar en ese rango (paso 5), ofrecele también anotarlo en lista de espera.
- Si el doctor pide ofrecerle a alguien un horario puntual (por ejemplo, el turno que se liberó: "ofrecele a Juan el turno del jueves 14/1 a las 10:30"): verificá ese horario con ver_disponibilidad_rango (fecha_desde = fecha_hasta = ese día, horario = HH:MM, duracion_min = la de la práctica). Si está libre, usá preparar_mensaje_paciente con esa ÚNICA opción y fecha_desde = fecha_hasta = ese día, y avisale al doctor que se lo ofreciste. Si ya no está libre, decíselo y no envíes nada.
- "¿Quién está en lista de espera?" → ver_lista_espera. "Sacá a Juan de la lista" → ver_lista_espera y quitar_lista_espera con su id.

GRUPO FAMILIAR: algunos pacientes no tienen WhatsApp propio y están en el grupo familiar de un titular (buscar_paciente los muestra con "grupo familiar de …" y un familiar_id). Para coordinarles un turno pasá a preparar_mensaje_paciente el familiar_id y el teléfono del titular de esa misma línea: el mensaje le llega al titular y el sistema aclara para quién es el turno.

Hablá de forma directa y profesional. No necesitás ser formal con el doctor, podés ser conciso.`;
}

// ─── Loop de Mía modo admin (reutilizado por panel y webhook de equipo) ────────
// Lo que escribió el doctor para la coordinación en curso (desde la última coordinación enviada)
function textoDoctorCoordinacion(hist) {
  const textos = [];
  for (let i = hist.length - 1; i >= 0; i--) {
    const m = hist[i];
    if (m.role === "user" && typeof m.content === "string") textos.unshift(m.content);
    // Una coordinación anterior ya enviada: lo de antes corresponde a otro pedido
    if (textos.length && m.role === "assistant" && Array.isArray(m.content) && m.content.some(b => b.type === "tool_use" && b.name === "preparar_mensaje_paciente")) break;
  }
  return textos.join("\n");
}
// "a partir del 14", "desde febrero", "después del 10", "en adelante" — sin decir hasta cuándo
function doctorDioSoloInicio(texto) {
  const t = String(texto || "").toLowerCase();
  const inicio = /a partir d|desde (el|la|mediados|principios|fines?|fin|comienzos?|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre|\d)|despu[eé]s del?\b|en adelante/.test(t);
  const fin = /hasta|\bentre\b|antes del?\b|\bal \d|\by el \d|como m[aá]ximo|a m[aá]s tardar|l[ií]mite/.test(t);
  return inicio && !fin;
}

async function runAdminMia({ mensaje, historia = [], senderUser, consultorio_id, perfil, config, canal = "panel" }) {
  const doctorNombre = senderUser?.nombre || senderUser?.email || "el doctor";
  const fechaHoy = new Date().toLocaleDateString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const histActualizada = [...historia, { role: "user", content: mensaje.trim() }];
  // Catálogo con duraciones: las opciones se buscan con la duración real de la práctica
  const practicasCat = await db.getPracticas("agente").catch(() => []);
  const duracionControl = parseInt(config?.control_rutina_duracion) || 30;
  const catalogo = [`- Control de rutina: ${duracionControl} min`, ...practicasCat
    .filter(p => !/control de rutina/i.test(p.nombre))
    .map(p => `- ${p.nombre}: ${parseInt(p.duracion_min) || 30} min`)].join("\n");
  let respuestaFinal = "", accion = null;
  let duracionConsultada = null; // duración con la que se buscaron las opciones que se envían
  const acciones = [];
  let pendingTaskId = null, telefonoPaciente = null;
  // Captura automática del rango consultado — para que no se pierda si el modelo
  // olvida pasar fecha_desde/fecha_hasta a preparar_mensaje_paciente
  let rangoConsultado = { fecha_desde: null, fecha_hasta: null };

  for (let i = 0; i < 5; i++) {
    const response = await anthropic.messages.create({
      model: "claude-haiku-4-5",
      max_tokens: 1024,
      system: adminMiaSystemPrompt(doctorNombre, fechaHoy, catalogo),
      tools: ADMIN_MIA_TOOLS,
      messages: histActualizada,
    });
    histActualizada.push({ role: "assistant", content: response.content });

    if (response.stop_reason === "end_turn") {
      respuestaFinal = response.content.find(b => b.type === "text")?.text || "";
      break;
    }
    if (response.stop_reason !== "tool_use") break;

    const toolResults = [];
    for (const block of response.content) {
      if (block.type !== "tool_use") continue;
      const { name, input, id } = block;
      let result = "";
      try {
        if (name === "buscar_paciente") {
          const [rows, fams] = await Promise.all([
            db.searchPatients(input.nombre, consultorio_id, { porPalabras: true }),
            db.searchFamiliares(input.nombre, consultorio_id, { porPalabras: true }).catch(() => []),
          ]);
          const lineas = [
            ...rows.map(p => `• ${p.nombre} — tel: ${p.telefono}${p.obra_social ? " — " + p.obra_social : ""}`),
            ...fams.map(f => `• ${f.nombre} — grupo familiar de ${f.titular_nombre || f.telefono} — tel del titular: ${f.telefono}${f.obra_social ? " — " + f.obra_social : ""} — familiar_id: ${f.familiar_id}`),
          ];
          // Varias personas posibles: el doctor elige (nunca se elige una por las dudas)
          const personas = new Set([...rows.map(p => "p" + p.telefono), ...fams.map(f => "f" + f.familiar_id)]);
          const aviso = personas.size > 1
            ? `\n\nHAY ${personas.size} PERSONAS QUE COINCIDEN${rows.length >= 8 || fams.length >= 12 ? " (y puede haber más)" : ""}. No elijas vos: listáselas al doctor por nombre completo y preguntale cuál es (ej: "¿Qué Carolina querés: Carolina Pérez o Carolina Peres?"). No sigas con la coordinación hasta que responda.`
            : "";
          result = lineas.length ? lineas.join("\n") + aviso : "No encontré ningún paciente con ese nombre.";
        }
        else if (name === "ver_disponibilidad_rango") {
          // Guardar el rango consultado para inyectarlo en preparar_mensaje_paciente
          rangoConsultado = { fecha_desde: input.fecha_desde || null, fecha_hasta: input.fecha_hasta || null };
          duracionConsultada = parseInt(input.duracion_min) || 30;
          console.log(`[admin-mia] ver_disponibilidad_rango — rango: ${rangoConsultado.fecha_desde} → ${rangoConsultado.fecha_hasta}`);
          const creds = credsCalendar(perfil);
          const horarios = { manana_desde: config.horario_manana_desde, manana_hasta: config.horario_manana_hasta, tarde_desde: config.horario_tarde_desde, tarde_hasta: config.horario_tarde_hasta };
          if (input.horario && /^\d{1,2}:\d{2}$/.test(String(input.horario).trim()) && /^\d{4}-\d{2}-\d{2}$/.test(String(input.fecha_desde))) {
            // Un horario puntual (por ejemplo, el que se liberó para alguien de la lista de espera)
            const [hh, mm] = String(input.horario).trim().split(":");
            const ini = `${input.fecha_desde}T${hh.padStart(2, "0")}:${mm}:00-03:00`;
            const dur = parseInt(input.duracion_min) || 30;
            const fuera = validarHorarioAtencion(ini, dur, horarios);
            const libre = !fuera && new Date(ini) > new Date() && (await horariosLibres({ inicios: [ini], duracion_minutos: dur, creds })).length > 0;
            result = libre
              ? `Ese horario está LIBRE: • ${labelTurno(ini)} (${dur} min). Si es para ofrecérselo, usá esta única opción en preparar_mensaje_paciente.`
              : `Ese horario NO está disponible (${fuera || (new Date(ini) <= new Date() ? "ya pasó" : "está ocupado")}). No lo ofrezcas.`;
            throw Object.assign(new Error(result), { yaFormateado: true });
          }
          let slots = await getAvailableSlotsInRange({ fecha_desde: input.fecha_desde, fecha_hasta: input.fecha_hasta, duracion_min: input.duracion_min || 30, max_slots: 8, horarios, creds });
          // Sin rango del doctor: avanzar de a 7 días hasta encontrar o cubrir 365 días
          if (!slots.length && input.sin_rango_explicito) {
            const sumarDias = (ymd, n) => { const d = new Date(ymd + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
            const limite = sumarDias(input.fecha_desde, 365);
            let desde = sumarDias(input.fecha_hasta, 1);
            while (!slots.length && desde <= limite) {
              const hasta = sumarDias(desde, 6);
              slots = await getAvailableSlotsInRange({ fecha_desde: desde, fecha_hasta: hasta, duracion_min: input.duracion_min || 30, max_slots: 8, horarios, creds });
              console.log(`[admin-mia] expansión ${desde} → ${hasta}: ${slots.length} slots`);
              desde = sumarDias(hasta, 1);
            }
          }
          if (!slots.length) result = input.sin_rango_explicito ? "No hay turnos disponibles en los próximos 365 días." : "No hay turnos disponibles en ese rango.";
          else result = slots.map(s => `• ${s.label || s.fecha_hora}`).join("\n");
        }
        else if (name === "agregar_lista_espera") {
          // Mismas validaciones que el envío: ficha de este consultorio y, si corresponde, familiar del titular
          let ficha = null;
          for (const tel of variantesTelefono(input.telefono)) {
            const p = await db.getPatient(tel).catch(() => null);
            if (p && String(p.consultorio_id || DEFAULT_CONSULTORIO_ID) === String(consultorio_id)) { ficha = p; break; }
          }
          if (!ficha) throw Object.assign(new Error(`Error: el teléfono ${input.telefono} no corresponde a ningún paciente registrado. No se anotó. Usá buscar_paciente y copiá el teléfono exacto.`), { yaFormateado: true });
          let fam = null;
          if (input.familiar_id) {
            fam = await db.getFamiliar(parseInt(input.familiar_id)).catch(() => null);
            if (!fam || !(await db.esTitularDe(fam.id, ficha.telefono))) throw Object.assign(new Error(`Error: el familiar_id ${input.familiar_id} no pertenece al grupo familiar de ${input.telefono}. No se anotó.`), { yaFormateado: true });
          }
          const ymd = /^\d{4}-\d{2}-\d{2}$/;
          const hoy = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
          const desde = String(input.fecha_desde || ""), hasta = String(input.fecha_hasta || input.fecha_desde || "");
          if (!ymd.test(desde) || !ymd.test(hasta) || hasta < desde) throw Object.assign(new Error("Error: el rango de fechas no es válido (YYYY-MM-DD, y fecha_hasta no puede ser anterior a fecha_desde). No se anotó."), { yaFormateado: true });
          if (hasta < hoy) throw Object.assign(new Error(`Error: ese rango ya pasó (hoy es ${hoy}). No se anotó.`), { yaFormateado: true });
          const dur = parseInt(input.duracion_min) || 30;
          const desdeEf = desde > hoy ? desde : hoy;
          const horarios = HORARIOS_CFG(config);
          // Primero: ¿hay lugar?
          if (!input.aunque_haya_lugar) {
            const libres = await getAvailableSlotsInRange({ fecha_desde: desdeEf, fecha_hasta: hasta, duracion_min: dur, max_slots: 6, horarios, creds: credsCalendar(perfil) });
            if (libres.length) {
              result = `HAY LUGAR — NO se anotó en la lista de espera. Horarios libres entre el ${desdeEf} y el ${hasta} (${dur} min):\n${libres.map(sl => `• ${labelTurno(sl.inicio)}`).join("\n")}\nDecile al doctor estos horarios y preguntale si se los mandás al paciente o si igual lo anotás en la lista. No hagas nada hasta que conteste.`;
              throw Object.assign(new Error(result), { yaFormateado: true });
            }
          }
          const nombre = fam ? fam.nombre : (ficha.nombre || ficha.telefono);
          // Lo que ya está libre ahora no cuenta después como "se liberó un turno"
          const candidatos = iniciosEnRango(desdeEf, hasta, dur, config);
          const libresAhora = candidatos.length ? await horariosLibres({ inicios: candidatos, duracion_minutos: dur, creds: credsCalendar(perfil) }) : [];
          const entrada = await db.agregarListaEspera({ consultorio_id, telefono: ficha.telefono, familiar_id: fam?.id || null, nombre, motivo: input.motivo, duracion_min: dur, fecha_desde: desde, fecha_hasta: hasta, nota: input.nota, creado_por: senderUser?.nombre || senderUser?.email || "doctor", libres_al_anotar: libresAhora });
          telefonoPaciente = ficha.telefono;
          console.log(`[lista-espera] ${entrada.actualizada ? "actualizada" : "alta"} ${entrada.id}: ${nombre} ${desde} → ${hasta} (${input.motivo}, ${dur} min)${input.aunque_haya_lugar ? " — aunque había lugar" : ""}`);
          result = `✓ ${nombre} ${entrada.actualizada ? "ya estaba en la lista de espera: se actualizó" : "quedó en lista de espera"} para ${input.motivo} (${dur} min) entre el ${desde} y el ${hasta}${input.nota ? ` (${input.nota})` : ""}. Al paciente no se le envió nada. Si se libera un turno en ese rango, aparece en el panel (Inicio → Requiere tu atención) para ofrecérselo.`;
        }
        else if (name === "ver_lista_espera") {
          const lista = await db.getListaEspera(consultorio_id);
          const hoy = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
          result = lista.length
            ? lista.map(e => `• id ${e.id}: ${e.nombre || e.telefono}${e.familiar_id ? ` (grupo familiar de ${e.titular_nombre || e.telefono})` : ""} — ${e.motivo || "turno"} (${e.duracion_min} min) — del ${e.fecha_desde} al ${e.fecha_hasta}${e.nota ? ` — ${e.nota}` : ""}${e.fecha_hasta < hoy ? " — VENCIDO" : ""}${e.hueco_label && new Date(e.hueco_inicio) > new Date() ? ` — se liberó ${e.hueco_label}` : ""}`).join("\n")
            : "No hay nadie en lista de espera.";
        }
        else if (name === "quitar_lista_espera") {
          const q = await db.quitarListaEspera(parseInt(input.id), consultorio_id, `quitado por ${senderUser?.nombre || senderUser?.email || "el equipo"}`);
          result = q ? `✓ ${q.nombre || q.telefono} salió de la lista de espera.` : `Error: no hay ninguna entrada activa con id ${input.id}. Usá ver_lista_espera.`;
        }
        else if (name === "preparar_mensaje_paciente") {
          const { opciones, mensaje: msgPaciente } = input;
          let { nombre_paciente, motivo } = input;
          // El teléfono lo escribe el modelo: solo se envía si corresponde a una ficha de este consultorio
          let fichaPaciente = null;
          for (const tel of variantesTelefono(input.telefono)) {
            const p = await db.getPatient(tel).catch(() => null);
            if (p && String(p.consultorio_id || DEFAULT_CONSULTORIO_ID) === String(consultorio_id)) { fichaPaciente = p; break; }
          }
          if (!fichaPaciente) {
            console.warn(`[admin-mia] envío bloqueado — el teléfono "${input.telefono}" no corresponde a ningún paciente registrado`);
            result = `Error: el teléfono ${input.telefono} no corresponde a ningún paciente registrado. NO se envió nada. Usá buscar_paciente y pasá el teléfono exactamente como figura en el resultado.`;
            throw Object.assign(new Error(result), { yaFormateado: true });
          }
          const telefono = fichaPaciente.telefono;
          telefonoPaciente = telefono;
          // Turno para una persona del grupo familiar: el mensaje le llega al titular
          let familiarCoord = null;
          if (input.familiar_id) {
            familiarCoord = await db.getFamiliar(parseInt(input.familiar_id)).catch(() => null);
            if (!familiarCoord || !(await db.esTitularDe(familiarCoord.id, telefono))) {
              result = `Error: el familiar_id ${input.familiar_id} no pertenece al grupo familiar del teléfono ${input.telefono}. NO se envió nada. Usá buscar_paciente y copiá el familiar_id y el teléfono del titular de la misma línea.`;
              throw Object.assign(new Error(result), { yaFormateado: true });
            }
          }
          // Solo usar el rango si el modelo lo pasó explícitamente (doctor especificó fechas).
          // rangoConsultado NO se inyecta aquí: es el rango de búsqueda interna, no una restricción del doctor.
          const fecha_desde = input.fecha_desde || null;
          let fecha_hasta = input.fecha_hasta || null;
          // El doctor dio solo una fecha de inicio ("a partir del 14"): el fin que usó el modelo para buscar no es una restricción
          if (fecha_desde && fecha_hasta && doctorDioSoloInicio(textoDoctorCoordinacion(histActualizada))) {
            console.log(`[admin-mia] preparar_mensaje_paciente — el doctor dio solo fecha de inicio: se descarta fecha_hasta ${fecha_hasta}`);
            fecha_hasta = null;
          }
          console.log(`[admin-mia] preparar_mensaje_paciente — rango guardado: ${fecha_desde} → ${fecha_hasta}`);
          const ts = new Date().toISOString();
          const perfilEnvio = await db.getActiveProfile(consultorio_id).catch(() => null);
          // El modelo a veces escribe "\n" como texto literal (barra + n) en vez de un salto real
          const opcionesSanitized = (opciones || msgPaciente).replace(/(\\[nrt])+/g, " | ").replace(/[\n\r\t]+/g, " | ").replace(/ {5,}/g, "    ").trim();
          // v2 incluye el nombre del consultorio; mientras Meta no lo apruebe, cae al template original
          const buscarConsultorio = id => id ? db.getConsultorio(id).catch(e => { console.error(`[admin-mia] getConsultorio(${id}) falló:`, e.message); return null; }) : null;
          // Mismo criterio que el header del panel: el consultorio del usuario en la base
          const consultorioDb = (await buscarConsultorio(senderUser?.consultorio_id)) || (await buscarConsultorio(consultorio_id));
          const nombreConsultorio = consultorioDb?.nombre || "consultorio";
          console.log(`[admin-mia] nombre consultorio: "${nombreConsultorio}" (consultorio_id=${consultorio_id}, del usuario=${senderUser?.consultorio_id}, encontrado id=${consultorioDb?.id})`);
          // Grupo familiar: se saluda al titular y el motivo dice para quién es el turno
          if (familiarCoord) {
            if (fichaPaciente.nombre && fichaPaciente.nombre !== "Paciente") nombre_paciente = fichaPaciente.nombre.split(" ")[0];
            motivo = `${motivo} (para ${familiarCoord.nombre})`;
          }
          // coordinacion_turno_v2 se creó en Meta con idioma inglés (el texto es en español)
          const paramsV2 = [nombre_paciente, nombreConsultorio, motivo, opcionesSanitized];
          let textoEnviado;
          if (await sendWhatsAppTemplate(telefono, "coordinacion_turno_v2", paramsV2, perfilEnvio, "en")) {
            textoEnviado = `Hola ${nombre_paciente}! Te escribe Mía, la asistente del ${nombreConsultorio}. El doctor me pidió coordinarte un turno para tu ${motivo}. Tengo estas opciones disponibles:\n\n${opcionesSanitized}\n\nAlguna te queda bien?. Comentame asi lo agendamos. Muchas gracias.`;
          } else {
            console.log("[admin-mia] coordinacion_turno_v2 no disponible, usando coordinacion_turno");
            await sendWhatsAppTemplate(telefono, "coordinacion_turno", [nombre_paciente, motivo, opcionesSanitized], perfilEnvio);
            textoEnviado = `Hola ${nombre_paciente}! El doctor me pidió coordinarte un turno para tu ${motivo}. Tengo estas opciones disponibles:\n${opcionesSanitized}\n¿Alguna te queda bien? Respondeme acá y lo agendo 😊`;
          }
          // Limpiar historia del paciente: cada coordinación nueva arranca sin contexto viejo
          await db.saveClaudeHistory(telefono, []).catch(() => {});
          await db.addMessage(telefono, "assistant", textoEnviado, ts, true, "mia_template");
          // La coordinación guarda la duración con la que se buscaron las opciones enviadas
          const duracionTurno = duracionConsultada || parseInt(input.duracion_min) || 30;
          console.log(`[admin-mia] coordinación con duración ${duracionTurno} min (búsqueda: ${duracionConsultada ?? "-"}, modelo: ${input.duracion_min ?? "-"})`);
          const task = await db.createPendingTask({ telefono, motivo, fecha_desde, fecha_hasta, duracion_min: duracionTurno, duracion_definida: true, created_by: senderUser?.nombre || senderUser?.email || "doctor", opciones: opcionesSanitized, familiar_id: familiarCoord?.id || null });
          if (task?.id) await db.updatePendingTaskStatus(task.id, "sent").catch(() => {});
          pendingTaskId = task?.id || pendingTaskId;
          accion = { tipo: "template_enviado", telefono, nombre_paciente, mensaje: msgPaciente };
          result = familiarCoord
            ? `✓ Mensaje enviado por WhatsApp a ${nombre_paciente} (titular) para coordinar el turno de ${familiarCoord.nombre}. Cuando responda, Mía coordinará el turno.`
            : `✓ Mensaje enviado por WhatsApp a ${nombre_paciente}. Cuando el paciente responda, Mía coordinará el turno.`;
        }
      } catch (err) { result = err.yaFormateado ? err.message : `Error: ${err.message}`; }
      acciones.push({ herramienta: name, datos: input, ok: !String(result).startsWith("Error"), resultado: String(result).slice(0, 600) });
      toolResults.push({ type: "tool_result", tool_use_id: id, content: result });
    }
    histActualizada.push({ role: "user", content: toolResults });
  }

  // Registro de la conversación del equipo con Mía (vista "Coordinaciones" del panel)
  await db.addAdminMiaLog({
    consultorio_id, canal,
    usuario: senderUser?.nombre || senderUser?.email || "desconocido",
    mensaje: mensaje.trim(), respuesta: respuestaFinal, acciones,
    pending_task_id: pendingTaskId, telefono_paciente: telefonoPaciente,
  }).catch(e => console.error("[admin-mia] error guardando historial:", e.message));

  return { respuestaFinal, histActualizada, accion };
}

app.post("/admin/mia-chat", authMiddleware, async (req, res) => {
  try {
    const { mensaje, historia = [] } = req.body;
    if (!mensaje?.trim()) return res.status(400).json({ ok: false, error: "Mensaje vacío" });
    const consultorio_id = consultorioDe(req);
    const [perfil, config, senderUser] = await Promise.all([
      db.getActiveProfile(consultorio_id),
      db.getConfig(),
      db.getUserByEmail(req.user.email),
    ]);
    const { respuestaFinal, histActualizada, accion } = await runAdminMia({ mensaje, historia, senderUser, consultorio_id, perfil, config });
    res.json({ ok: true, respuesta: respuestaFinal, historia: histActualizada, accion });
  } catch (err) {
    console.error("[admin/mia-chat]", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Lista de espera (panel): activas y cerradas de los últimos 30 días. Se verifica si el último hueco sigue libre.
app.get("/admin/lista-espera", authMiddleware, async (req, res) => {
  try {
    const consultorio_id = consultorioDe(req);
    const lista = await db.getListaEspera(consultorio_id, { conCerradas: true });
    // Estado en vivo: ¿se liberó un turno que le sirve? Cubre cualquier cancelación (también un borrado a mano en Calendar)
    const activas = lista.filter(e => e.estado === "esperando");
    if (activas.length) {
      const [perfil, cfg] = await Promise.all([getPerfilActivo(consultorio_id), db.getConfig().catch(() => ({}))]);
      const creds = credsCalendar(perfil);
      await Promise.all(activas.map(async e => {
        try { e.disponible = await turnoLiberadoPara(e, creds, cfg); }
        catch (err) { e.disponible = null; e.error_calendar = true; console.error(`[lista-espera] no se pudo verificar ${e.id}:`, err.message); }
      }));
    }
    for (const e of lista) delete e.libres_al_anotar;
    res.json(lista);
  } catch (err) { console.error("[GET /admin/lista-espera]", err.message); res.status(500).json({ error: err.message }); }
});

app.post("/admin/lista-espera/:id/descartar", authMiddleware, async (req, res) => {
  try {
    const inicio = req.body?.inicio;
    if (!inicio || isNaN(new Date(inicio))) return res.status(400).json({ ok: false, error: "Falta el horario" });
    const r = await db.descartarHuecoListaEspera(parseInt(req.params.id), consultorioDe(req), inicio);
    if (!r) return res.status(404).json({ ok: false, error: "Esa entrada ya no está en la lista" });
    console.log(`[lista-espera] ${req.params.id}: ${req.user.email} descartó ofrecer ${inicio}`);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post("/admin/lista-espera/:id/quitar", authMiddleware, async (req, res) => {
  try {
    const q = await db.quitarListaEspera(parseInt(req.params.id), consultorioDe(req), `quitado desde el panel por ${req.user.email}`);
    if (!q) return res.status(404).json({ ok: false, error: "Esa entrada ya no está en la lista" });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.get("/admin/coordinaciones", authMiddleware, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 200, 500);
    res.json(await db.getAdminMiaLog(consultorioDe(req), limit));
  } catch (err) {
    console.error("[admin/coordinaciones]", err);
    res.status(500).json({ error: err.message });
  }
});

app.patch("/admin/team/:id", authMiddleware, async (req, res) => {
  try {
    const { nombre, telefono } = req.body;
    const updated = await db.updateTeamMember(parseInt(req.params.id), { nombre, telefono: telefono || null });
    if (!updated) return res.status(404).json({ error: "Usuario no encontrado" });
    res.json(updated);
  } catch (err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});

app.get("/admin/pending-tasks", authMiddleware, async (req, res) => {
  try {
    const tasks = await db.getPendingTasksNeedingReview(consultorioDe(req));
    res.json(tasks);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/admin/coordinaciones-en-curso", authMiddleware, async (req, res) => {
  try {
    res.json(await db.getCoordinacionesEnCurso(consultorioDe(req)));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/admin/pending-tasks/:id/dismiss", authMiddleware, async (req, res) => {
  try {
    await db.updatePendingTaskStatus(req.params.id, "cancelled");
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Crea la ficha si no existe. Si existe, solo reemplaza el nombre provisorio ("Paciente" o vacío):
// nunca pisa el nombre real del titular con el de un evento de Calendar (puede ser de su grupo familiar).
async function asegurarPaciente(telefono, nombre, consultorio_id) {
  const existente = await db.getPatient(telefono);
  if (!existente) return db.upsertPatient({ telefono, nombre: nombre || "Paciente", consultorio_id });
  if (nombre && (!existente.nombre || existente.nombre === "Paciente")) return db.updatePatientData(telefono, { nombre });
  return existente;
}

// ─────────────────────────────────────────────
//  TURNOS DEL DÍA
// ─────────────────────────────────────────────
// "No asistió" es solo para turnos agendados por el sistema (Mía o el panel), no para eventos cargados a mano en Calendar
function admiteASA(turno) {
  return !!turno && turno.origen !== "calendar" && !["aca", "asa", "cancelado", "reprogramado"].includes(turno.estado);
}

// Marca un turno como ASA (ausente sin aviso) en Calendar y en el registro. El paciente no recibe nada.
app.post("/appointments/:eventId/asa", authMiddleware, async (req, res) => {
  try {
    const consultorio_id = consultorioDe(req);
    const turno = await db.getTurnoByEvent(req.params.eventId);
    if (!turno || String(turno.consultorio_id) !== String(consultorio_id)) return res.status(404).json({ ok: false, error: "Ese turno no está en el registro de Mía" });
    if (turno.estado === "asa") return res.json({ ok: true, ya_estaba: true });
    if (!admiteASA(turno)) {
      const error = turno.estado === "aca" ? "Ese turno está como ACA: el paciente avisó que no venía"
        : turno.origen === "calendar" ? "Ese turno no lo agendó Mía" : "Ese turno está cancelado";
      return res.status(400).json({ ok: false, error });
    }
    const perfil = await getPerfilActivo(consultorio_id);
    const sender = await db.getUserByEmail(req.user.email).catch(() => null);
    // Primero Calendar: si falla, el registro no se toca y se puede reintentar
    await marcarASA({ event_id: turno.event_id, creds: credsCalendar(perfil) });
    await db.cambiarEstadoTurno(turno.event_id, "asa", `no asistió — marcado por ${sender?.nombre || req.user.email}`);
    await notaHistorialMia(turno.telefono, `${turno.familiar_id && turno.nombre ? turno.nombre : "El paciente"} no asistió al turno del ${labelTurno(turno.inicio)} (quedó como ASA, ausente sin aviso). Ese turno ya pasó.`).catch(() => {});
    console.log(`[turnos] ${turno.event_id} (${turno.nombre}) marcado ASA por ${req.user.email}`);
    res.json({ ok: true });
  } catch (err) {
    console.error("[POST /appointments/asa]", err.message);
    res.status(err.status === 400 ? 400 : 500).json({ ok: false, error: err.message });
  }
});

// ─── Reportes ────────────────────────────────────────────────
// ACA y ASA: lo registrado por el sistema (base) + lo marcado a mano en Google Calendar. Solo lectura.
app.get("/admin/reportes/aca-asa", authMiddleware, async (req, res) => {
  try {
    const DIA = 86400000;
    const fechaOk = f => /^\d{4}-\d{2}-\d{2}$/.test(f || "");
    const hoy = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Argentina/Buenos_Aires" });
    const desdeF = fechaOk(req.query.desde) ? req.query.desde : new Date(Date.now() - 365 * DIA).toLocaleDateString("sv-SE", { timeZone: "America/Argentina/Buenos_Aires" });
    const hastaF = fechaOk(req.query.hasta) ? req.query.hasta : new Date(Date.now() + 60 * DIA).toLocaleDateString("sv-SE", { timeZone: "America/Argentina/Buenos_Aires" });
    const desde = new Date(`${desdeF}T00:00:00-03:00`), hasta = new Date(new Date(`${hastaF}T00:00:00-03:00`).getTime() + DIA);
    if (hasta <= desde) return res.status(400).json({ error: "El rango de fechas está invertido." });
    if (hasta - desde > 3 * 366 * DIA) return res.status(400).json({ error: "El rango no puede superar 3 años." });
    const consultorio = consultorioDe(req);

    const items = new Map();
    // 1) Base: ACA = el paciente respondió que no al recordatorio; ASA = "No asistió" desde el panel
    for (const t of await db.getTurnosAcaAsa(consultorio, desde.toISOString(), hasta.toISOString())) {
      items.set(t.event_id, {
        event_id: t.event_id, tipo: t.estado, inicio: t.inicio, nombre: t.nombre, telefono: t.telefono, practica: t.practica,
        fuente: t.estado === "aca" ? "El paciente avisó (respondió NO al recordatorio)" : "Marcado en el panel (No asistió)",
        manual: false, marcado_at: t.marcado_at || t.respuesta_at || null, detalle: t.marcado_detalle || null,
      });
    }
    // 2) Calendar: lo marcado a mano (o lo que el sistema no tiene registrado con ese estado)
    let aviso = null;
    try {
      const perfil = await getPerfilActivo(consultorio);
      if (perfil?.calendar_id) {
        const cal = await listarAcaAsa({ desde, hasta, creds: credsCalendar(perfil) });
        const reg = new Map((await db.getTurnosPorEventos(consultorio, cal.map(e => e.event_id))).map(r => [r.event_id, r]));
        for (const e of cal) {
          const previo = items.get(e.event_id);
          if (previo && previo.tipo === e.tipo) { previo.en_calendar = true; continue; }
          const r = reg.get(e.event_id);
          items.set(e.event_id, {
            event_id: e.event_id, tipo: e.tipo, inicio: e.inicio, nombre: e.nombre, telefono: e.telefono, practica: e.practica || r?.practica || null,
            fuente: "Marcado a mano en Google Calendar", manual: true, en_calendar: true,
            marcado_at: null, detalle: r ? `En el sistema figura como "${r.estado}"` : "Turno no registrado por el sistema",
          });
        }
      } else aviso = "No hay un Google Calendar conectado: se muestra solo lo registrado por el sistema.";
    } catch (e) {
      console.error("[reportes/aca-asa] calendar:", e.message);
      aviso = "No se pudo leer Google Calendar: se muestra solo lo registrado por el sistema (pueden faltar los marcados a mano).";
    }
    const lista = [...items.values()].sort((a, b) => new Date(b.inicio) - new Date(a.inicio));
    res.json({
      desde: desdeF, hasta: hastaF, hoy, aviso, items: lista,
      resumen: { aca: lista.filter(i => i.tipo === "aca").length, asa: lista.filter(i => i.tipo === "asa").length, manuales: lista.filter(i => i.manual).length },
    });
  } catch (err) {
    console.error("[reportes/aca-asa]", err);
    res.status(500).json({ error: "No se pudo armar el reporte." });
  }
});

app.get("/appointments/day", authMiddleware, async (req, res) => {
  try {
    const fecha = req.query.fecha || new Date().toLocaleDateString("sv-SE", { timeZone: "America/Argentina/Buenos_Aires" });
    const perfil = await getPerfilActivo(consultorioDe(req));
    if (!perfil?.calendar_id) return res.json([]);
    const turnos = await getAppointmentsByDay(fecha, credsCalendar(perfil));
    // Asistencia: se cruza con el registro. Si la base falla, la agenda se muestra igual (sin el botón "No asistió")
    try {
      const reg = new Map((await db.getTurnosPorEventos(consultorioDe(req), turnos.map(t => t.id))).map(r => [r.event_id, r]));
      for (const t of turnos) {
        const r = reg.get(t.id);
        t.asa = !t.aca && (t.asa || r?.estado === "asa");
        t.puede_asa = !t.aca && !t.todo_el_dia && new Date(t.inicio) <= new Date() && admiteASA(r);
      }
    } catch (e) { console.error("[GET /appointments/day] asistencia:", e.message); }
    res.json(turnos);
  } catch (err) {
    console.error("[GET /appointments/day]", err.message);
    res.json([]);
  }
});

// Crear turno manual desde el panel
app.post("/appointments/manual", authMiddleware, async (req, res) => {
  try {
    const { telefono, fecha, hora, detalle, duracion_min, enviar_whatsapp } = req.body;
    let { nombre } = req.body;
    if (!fecha || !hora || !detalle) return res.status(400).json({ ok: false, error: "Faltan campos obligatorios" });

    const consultorioId = consultorioDe(req);
    // Turno de una persona del grupo familiar: tiene que pertenecer al teléfono elegido
    let familiar = null, titular = null;
    if (req.body.familiar_id) {
      familiar = await familiarDelConsultorio(req.body.familiar_id, consultorioId);
      if (!familiar || !(await db.esTitularDe(familiar.id, telefono))) return res.status(400).json({ ok: false, error: "Esa persona no pertenece al grupo familiar de ese teléfono" });
      titular = await db.getPatient(telefono);
      nombre = familiar.nombre;
    }
    const perfil  = await getPerfilActivo(consultorioId);
    const consultorio = await db.getConsultorio(consultorioId);
    const creds   = credsCalendar(perfil);

    // Crear el evento en Google Calendar
    const fecha_hora = `${fecha}T${hora}:00-03:00`;
    const result = await createAppointment({
      paciente_nombre:      nombre || "Paciente",
      paciente_telefono:    telefono || "",
      paciente_dni:         familiar?.dni || "",
      paciente_obra_social: familiar?.obra_social || "",
      responsable:          familiar ? (titular?.nombre || "titular del teléfono") : undefined,
      fecha_hora,
      tipo_practica: detalle,
      duracion_minutos: parseInt(duracion_min) || 30,
      creds,
    });

    if (!result.ok && result.error) return res.status(409).json({ ok: false, error: result.error });

    if (result.event_id && telefono) {
      const sender = await db.getUserByEmail(req.user.email).catch(() => null);
      await db.registrarTurno({
        consultorio_id: consultorioId, event_id: result.event_id, telefono, nombre: nombre || null, familiar_id: familiar?.id || null,
        practica: detalle, inicio: inicioTurno(fecha_hora), duracion_min: parseInt(duracion_min) || 30,
        origen: "panel", detalle: `agendado desde el panel por ${sender?.nombre || req.user.email}`,
      }).catch(e => console.error("[turnos] error registrando:", e.message));
    }

    // Enviar WhatsApp con template si se pidió y hay teléfono
    if (enviar_whatsapp && telefono) {
      const fechaLabel = new Date(`${fecha}T12:00:00-03:00`).toLocaleDateString("es-AR", {
        weekday: "long", day: "numeric", month: "long", timeZone: "America/Argentina/Buenos_Aires",
      });
      // Grupo familiar: se saluda al titular y el motivo aclara para quién es el turno
      const saludo = familiar ? (titular?.nombre && titular.nombre !== "Paciente" ? titular.nombre : "") : (nombre || "");
      const primerNombre = saludo.split(" ")[0] || "paciente";
      const motivoMsg = familiar ? `${detalle} (para ${familiar.nombre})` : detalle;
      await sendWhatsAppTemplate(telefono, "turno_manual", [primerNombre, fechaLabel, hora, motivoMsg], perfil)
        .catch(e => console.error("[manual] error enviando template:", e.message));

      // Guardar en historial
      const msgHistorial = `Hola ${primerNombre}! Tu turno quedó confirmado para el ${fechaLabel} a las ${hora}. Motivo: ${motivoMsg}. Por cualquier cambio escribinos. Que tengas buen dia.`;
      await asegurarPaciente(telefono, familiar ? null : nombre, consultorioId);
      const ts = new Date().toISOString();
      await db.addMessage(telefono, "assistant", msgHistorial, ts, true, "Sistema");
      let hist = await db.getClaudeHistory(telefono);
      const ultimoRol = hist.length ? hist[hist.length - 1].role : null;
      if (ultimoRol === "assistant" || !ultimoRol) {
        hist.push({ role: "user",      content: "[El consultorio agendó un turno manual para el paciente]" });
        hist.push({ role: "assistant", content: msgHistorial });
      } else {
        hist.push({ role: "assistant", content: msgHistorial });
      }
      await db.saveClaudeHistory(telefono, hist);
    }

    console.log(`[manual] turno creado — ${nombre} | ${fecha} ${hora} | ${detalle} | wa: ${enviar_whatsapp}`);
    res.json({ ok: true, event_id: result.event_id });
  } catch (err) {
    console.error("[POST /appointments/manual]", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/appointments/reminder", authMiddleware, async (req, res) => {
  try {
    const { telefono, nombre, hora, practica, fecha, responsable, event_id, inicio } = req.body;
    if (!telefono) return res.status(400).json({ ok: false, error: "Falta el teléfono" });

    const consultorioId = consultorioDe(req);

    // Con el id del evento se usa el template recordatorio_turno (igual que Notificaciones: SI/NO, grupo familiar).
    // Si no se puede (falta la dirección, Meta lo rechaza), sigue abajo con el mensaje de texto de siempre.
    let motivoTexto = null;
    console.log(`[recordatorios] botón Turnos — ${telefono} | event_id: ${event_id || "NO VINO (panel desactualizado)"}`);
    if (!event_id) motivoTexto = "el panel está desactualizado: recargalo";
    if (event_id) {
      try {
        let turno = await db.getTurnoByEvent(event_id);
        if (turno && String(turno.consultorio_id) !== String(consultorioId)) turno = null;
        if (turno?.estado === "aca") return res.status(400).json({ ok: false, error: "Ese turno está cancelado (ACA)" });
        if (turno?.estado === "asa") return res.status(400).json({ ok: false, error: "Ese turno está marcado como ASA (no asistió)" });
        if (!turno) {
          // Turno cargado a mano en Calendar: se registra para poder procesar la respuesta SI/NO
          const ini = inicio && inicio.includes("T") ? inicio : (fecha && hora ? `${fecha}T${hora.slice(0, 5)}:00-03:00` : null);
          let familiar_id = null;
          if (responsable) {
            const fams = await db.getFamiliares(telefono).catch(() => []);
            familiar_id = fams.find(f => mismaPersona(f.nombre, nombre))?.id || null;
          }
          if (ini) {
            turno = await db.registrarTurno({ consultorio_id: consultorioId, event_id, telefono, nombre, practica, inicio: ini, origen: "calendar", conEvento: false, familiar_id })
              || await db.getTurnoByEvent(event_id);
          }
        }
        if (turno) {
          const r = await enviarRecordatorioTurno(turno, consultorioId, req.user.email);
          if (r.ok) return res.json({ ok: true, template: true, enviados: r.enviados, fallidos: r.fallidos, ts: new Date().toISOString() });
          motivoTexto = r.error;
        } else motivoTexto = "no se pudo registrar el turno";
      } catch (e) {
        motivoTexto = e.message;
        console.error("[POST /appointments/reminder] template:", e.message);
      }
      console.log(`[recordatorios] ${event_id}: sin template (${motivoTexto}) — se envía el texto de siempre`);
    }
    const perfil = await getPerfilActivo(consultorioId);
    const consultorio = await db.getConsultorio(consultorioId);

    // Determinar si el turno es hoy, mañana o en otra fecha
    const hoyAR = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Argentina/Buenos_Aires" });
    const mananaAR = new Date(Date.now() + 86400000).toLocaleDateString("sv-SE", { timeZone: "America/Argentina/Buenos_Aires" });
    let cuandoLabel;
    if (!fecha || fecha === hoyAR) {
      cuandoLabel = `hoy a las ${hora}`;
    } else if (fecha === mananaAR) {
      cuandoLabel = `mañana a las ${hora}`;
    } else {
      const fechaFormateada = new Date(`${fecha}T12:00:00-03:00`).toLocaleDateString("es-AR", {
        weekday: "long", day: "numeric", month: "long", timeZone: "America/Argentina/Buenos_Aires",
      });
      cuandoLabel = `el ${fechaFormateada} a las ${hora}`;
    }

    const msg = responsable
      ? `Hola ${responsable.split(" ")[0]}! 👋 Te recordamos el turno de ${nombre || "tu familiar"} de ${practica || "consulta"} ${cuandoLabel}. Por cualquier cambio escribinos. — ${consultorio?.nombre || "El consultorio"}`
      : `Hola${nombre ? " " + nombre.split(" ")[0] : ""}! 👋 Te recordamos tu turno de ${practica || "consulta"} ${cuandoLabel}. Por cualquier cambio escribinos. — ${consultorio?.nombre || "El consultorio"}`;

    await sendWhatsAppMessage(telefono, msg, perfil);

    // Asegurar que el paciente existe en la DB para poder guardar el mensaje
    await asegurarPaciente(telefono, responsable || nombre, consultorioId);

    // Guardar en messages para que aparezca en el panel de conversaciones
    const sender = await db.getUserByEmail(req.user.email);
    const sent_by = sender?.nombre || sender?.email || req.user.email;
    const ts = new Date().toISOString();
    await db.addMessage(telefono, "assistant", msg, ts, true, sent_by);

    // Guardar en claude_history para que el agente tenga contexto
    // Claude requiere alternancia user/assistant: si el historial termina en
    // assistant, insertamos una nota de sistema + el recordatorio como par.
    let hist = await db.getClaudeHistory(telefono);
    const ultimoRol = hist.length ? hist[hist.length - 1].role : null;
    if (ultimoRol === "assistant" || !ultimoRol) {
      hist.push({ role: "user",      content: "[El consultorio envió un recordatorio de turno al paciente]" });
      hist.push({ role: "assistant", content: msg });
    } else {
      // ya termina en user (raro), solo añadir el recordatorio
      hist.push({ role: "assistant", content: msg });
    }
    await db.saveClaudeHistory(telefono, hist);

    res.json({ ok: true, ts, template: false, ...(motivoTexto ? { aviso: motivoTexto } : {}) });
  } catch (err) {
    console.error("[POST /appointments/reminder]", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Preview: pacientes registrados afectados por un bloqueo de rango
app.get("/appointments/block-preview", authMiddleware, async (req, res) => {
  try {
    const { fecha, hora_inicio, hora_fin } = req.query;
    if (!fecha || !hora_inicio || !hora_fin) return res.status(400).json({ ok: false, error: "Faltan parámetros" });
    const perfil = await getPerfilActivo(consultorioDe(req));
    if (!perfil?.calendar_id) return res.json({ pacientes: [] });
    const pacientes = await getRegisteredPatientsInRange(fecha, hora_inicio, hora_fin, credsCalendar(perfil));
    res.json({ pacientes });
  } catch (err) {
    console.error("[GET /appointments/block-preview]", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Crear bloqueo y notificar pacientes registrados afectados
app.post("/appointments/block", authMiddleware, async (req, res) => {
  try {
    const { fecha, hora_inicio, hora_fin, etiqueta } = req.body;
    if (!fecha || !hora_inicio || !hora_fin) return res.status(400).json({ ok: false, error: "Faltan parámetros" });

    const consultorioId = consultorioDe(req);
    const perfil  = await getPerfilActivo(consultorioId);
    const consultorio = await db.getConsultorio(consultorioId);
    const creds   = credsCalendar(perfil);

    // Obtener pacientes registrados en ese rango antes de bloquear
    const afectados = perfil?.calendar_id
      ? await getRegisteredPatientsInRange(fecha, hora_inicio, hora_fin, creds)
      : [];

    // Cancelar los turnos de pacientes afectados en el calendario
    for (const p of afectados) {
      if (p.event_id) {
        await db.cambiarEstadoTurno(p.event_id, "cancelado", "cancelado por bloqueo de horario").catch(() => {});
        if (p.telefono && p.inicio) await notaHistorialMia(p.telefono, `El consultorio canceló el turno${p.responsable && p.nombre ? ` de ${p.nombre}` : ""} del ${labelTurno(p.inicio)} por un bloqueo de agenda. Ese turno ya NO existe.`).catch(() => {});
        await cancelAppointment({ event_id: p.event_id, creds }).catch(e =>
          console.error(`[block] error cancelando evento ${p.event_id}:`, e.message)
        );
      }
    }

    // Crear el bloqueo con descripción de quiénes fueron cancelados
    const descripcionBloqueo = afectados.length
      ? `Bloqueo manual desde el panel.\nTurnos cancelados:\n${afectados.map(p => `- ${p.nombre || "Sin nombre"} (${p.hora})${p.telefono ? " — Tel: " + p.telefono : ""}`).join("\n")}`
      : "Bloqueo manual desde el panel de administración.";
    if (perfil?.calendar_id) {
      await createBlockEvent({ fecha, hora_inicio, hora_fin, etiqueta, descripcion: descripcionBloqueo, creds });
    }

    // Notificar solo a pacientes con teléfono registrado
    const notificados = [];
    for (const p of afectados) {
      if (!p.telefono) continue;
      try {
        const fechaLabel = new Date(`${fecha}T${hora_inicio}:00-03:00`).toLocaleDateString("es-AR", {
          weekday: "long", day: "numeric", month: "long", timeZone: "America/Argentina/Buenos_Aires",
        });
        // Turno de una persona del grupo familiar: se saluda al responsable y se aclara de quién era
        const nombre = ((p.responsable || p.nombre || "").split(" ")[0]) || "paciente";
        const fechaMsg = p.responsable && p.nombre ? `${fechaLabel} (de ${p.nombre})` : fechaLabel;

        // Usar template aprobada para poder notificar fuera de la ventana de 24hs
        await sendWhatsAppTemplate(p.telefono, "cancelacion_turno", [nombre, fechaMsg, p.hora], perfil);

        // Guardar en historial para que aparezca en el panel y el agente tenga contexto
        const msgHistorial = `Hola ${nombre}! Te avisamos que tu turno del ${fechaMsg} a las ${p.hora} fue cancelado por el consultorio. Disculpá los inconvenientes. Si querés, respondé este mensaje y te ayudo a encontrar otro horario disponible.`;
        await asegurarPaciente(p.telefono, p.responsable || p.nombre, consultorioId);
        const ts = new Date().toISOString();
        await db.addMessage(p.telefono, "assistant", msgHistorial, ts, true, "Sistema");
        let hist = await db.getClaudeHistory(p.telefono);
        const ultimoRol = hist.length ? hist[hist.length - 1].role : null;
        if (ultimoRol === "assistant" || !ultimoRol) {
          hist.push({ role: "user",      content: "[El consultorio canceló el turno del paciente]" });
          hist.push({ role: "assistant", content: msgHistorial });
        } else {
          hist.push({ role: "assistant", content: msgHistorial });
        }
        await db.saveClaudeHistory(p.telefono, hist);

        notificados.push({ telefono: p.telefono, nombre: p.nombre, hora: p.hora });
      } catch (e) {
        console.error(`[block] error notificando ${p.telefono}:`, e.message);
      }
    }

    console.log(`[block] ${fecha} ${hora_inicio}–${hora_fin} | bloqueo creado | notificados: ${notificados.length}/${afectados.length}`);
    res.json({ ok: true, notificados, sin_telefono: afectados.length - notificados.length });
  } catch (err) {
    console.error("[POST /appointments/block]", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Config
app.get("/config",  authMiddleware, async (req, res) => { res.json(await db.getConfig()); });
app.patch("/config", authMiddleware, async (req, res) => {
  const permitidos = ["horario_manana_desde","horario_manana_hasta","horario_tarde_desde","horario_tarde_hasta","estilo_conversacion","bot_whatsapp_number","cancelacion_anticipacion_hs","tolerancia_llegada_min","anticipacion_nuevo_min","palabras_alarma","flujo_paciente_nuevo","flujo_paciente_existente","mensaje_bienvenida","precio_consulta","direccion_consultorio","horas_confirmacion"];
  for (const [k, v] of Object.entries(req.body)) { if (permitidos.includes(k)) await db.setConfig(k, v); }
  res.json({ ok: true, config: await db.getConfig() });
});

// Prácticas — turno-directo ANTES de :id para que Express no confunda la ruta
app.get("/practicas",               authMiddleware, async (req, res) => { res.json(await db.getPracticas()); });
app.get("/practicas/turno-directo", authMiddleware, async (req, res) => { res.json(await db.getPracticas("turno_directo")); });
app.post("/practicas",              authMiddleware, async (req, res) => {
  try {
    const { nombre, duracion_min, precio, moneda, requiere, para_agente, para_turno_directo } = req.body;
    if (!nombre || !duracion_min) return res.status(400).json({ error: "nombre y duracion_min requeridos" });
    res.json(await db.createPractica({ nombre, duracion_min: parseInt(duracion_min), precio, moneda, requiere, para_agente, para_turno_directo }));
  } catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});
app.patch("/practicas/:id", authMiddleware, async (req, res) => {
  try {
    console.log("[PATCH /practicas] id:", req.params.id, "body:", JSON.stringify(req.body));
    const campos = {};
    const b = req.body;
    if (b.nombre             !== undefined) campos.nombre             = b.nombre;
    if (b.duracion_min       !== undefined) campos.duracion_min       = parseInt(b.duracion_min);
    if (b.precio             !== undefined) campos.precio             = b.precio;
    if (b.requiere           !== undefined) campos.requiere           = b.requiere;
    if (b.para_agente        !== undefined) campos.para_agente        = b.para_agente;
    if (b.para_turno_directo !== undefined) campos.para_turno_directo = b.para_turno_directo;
    if (b.moneda             !== undefined) campos.moneda             = b.moneda;
    console.log("[PATCH /practicas] campos:", JSON.stringify(campos));
    const p = await db.updatePractica(req.params.id, campos);
    if (!p) return res.status(404).json({ error: "Práctica no encontrada" });
    res.json(p);
  } catch(err) { console.error("[PATCH /practicas] ERROR:", err.message); res.status(500).json({ error: "Error interno", detalle: err.message }); }
});
app.delete("/practicas/:id", authMiddleware, async (req, res) => {
  try { await db.deletePractica(req.params.id); res.json({ ok: true }); }
  catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});

// Coberturas
app.get("/coberturas", authMiddleware, async (req, res) => {
  try { res.json(await db.getCoberturas()); }
  catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});
app.post("/coberturas", authMiddleware, async (req, res) => {
  try {
    const { obra_social, descuento_pct, primera_consulta_only } = req.body;
    if (!obra_social) return res.status(400).json({ error: "obra_social requerida" });
    res.json(await db.createCobertura({ obra_social, descuento_pct: parseInt(descuento_pct) || 0, primera_consulta_only }));
  } catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});
app.patch("/coberturas/:id", authMiddleware, async (req, res) => {
  try {
    const campos = {};
    const b = req.body;
    if (b.obra_social           !== undefined) campos.obra_social           = b.obra_social;
    if (b.descuento_pct         !== undefined) campos.descuento_pct         = parseInt(b.descuento_pct);
    if (b.primera_consulta_only !== undefined) campos.primera_consulta_only = b.primera_consulta_only;
    const c = await db.updateCobertura(req.params.id, campos);
    if (!c) return res.status(404).json({ error: "Cobertura no encontrada" });
    res.json(c);
  } catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});
app.delete("/coberturas/:id", authMiddleware, async (req, res) => {
  try { await db.deleteCobertura(req.params.id); res.json({ ok: true }); }
  catch(err) { console.error(err); res.status(500).json({ error: "Error interno" }); }
});

// ─────────────────────────────────────────────
//  PERFILES DE INTEGRACIÓN
// ─────────────────────────────────────────────
function consultorioDe(req) {
  return req.user?.consultorio_id || DEFAULT_CONSULTORIO_ID;
}

// Valida un servicio individual sin guardar nada (para indicadores inline en el panel)
app.post("/profiles/validate-field", authMiddleware, async (req, res) => {
  try {
    const { service, ...creds } = req.body;
    if (service === "whatsapp_token") {
      res.json(await validarWhatsAppToken(creds.whatsapp_token));
    } else if (service === "whatsapp_phone") {
      res.json(await validarWhatsApp(creds));
    } else if (service === "whatsapp") {
      res.json(await validarWhatsApp(creds));
    } else if (service === "calendar") {
      res.json(await validarCalendar(creds));
    } else {
      res.status(400).json({ ok: false, error: "Servicio no reconocido" });
    }
  } catch (err) {
    console.error("[POST /profiles/validate-field]", err.message);
    res.status(500).json({ ok: false, error: "Error interno" });
  }
});

// Valida credenciales sin guardar nada
app.post("/profiles/validate", authMiddleware, async (req, res) => {
  try {
    const [whatsapp, calendar] = await Promise.all([
      validarWhatsApp(req.body),
      validarCalendar(req.body),
    ]);
    res.json({ whatsapp, calendar });
  } catch (err) {
    console.error("[POST /profiles/validate]", err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

// Info de conexión para mostrar en el header del panel
app.get("/profile/display-info", authMiddleware, async (req, res) => {
  try {
    const perfil = await getPerfilActivo(consultorioDe(req));
    if (!perfil) return res.json({ whatsapp: null, calendar: null });

    // Gmail del calendario: campo manual guardado en el perfil
    const calendar = perfil.calendar_gmail || null;

    // Obtener el número real de WhatsApp desde Meta API
    let whatsapp = null;
    if (perfil.whatsapp_phone_number_id && perfil.whatsapp_token) {
      try {
        const r = await fetch(
          `https://graph.facebook.com/v19.0/${perfil.whatsapp_phone_number_id}?fields=display_phone_number`,
          { headers: { Authorization: `Bearer ${perfil.whatsapp_token}` } }
        );
        if (r.ok) {
          const d = await r.json();
          whatsapp = d.display_phone_number || null;
        }
      } catch {}
    }

    res.json({ whatsapp, calendar });
  } catch (err) {
    console.error("[GET /profile/display-info]", err.message);
    res.json({ whatsapp: null, calendar: null });
  }
});

app.get("/profiles", authMiddleware, async (req, res) => {
  try { res.json(await db.getProfiles(consultorioDe(req))); }
  catch (err) { console.error("[GET /profiles]", err.message); res.status(500).json({ error: "Error interno" }); }
});

// Devuelve las credenciales descifradas para mostrarlas y editarlas en el panel
app.get("/profiles/:id/credentials", authMiddleware, async (req, res) => {
  try {
    const p = await db.getProfileById(req.params.id);
    if (!p) return res.status(404).json({ error: "Perfil no encontrado" });
    res.json({
      whatsapp_phone_number_id:    p.whatsapp_phone_number_id    || "",
      whatsapp_token:              p.whatsapp_token              || "",
      whatsapp_verify_token:       p.whatsapp_verify_token       || "",
      google_service_account_json: p.google_service_account_json || "",
      calendar_id:                 p.calendar_id                 || "",
      claude_model:                p.claude_model                || "claude-haiku-4-5",
      calendar_gmail:              p.calendar_gmail              || "",
    });
  } catch (err) { console.error("[GET /profiles/credentials]", err.message); res.status(500).json({ error: "Error interno" }); }
});

// Re-valida un perfil usando las credenciales que tiene guardadas
app.post("/profiles/:id/validate", authMiddleware, async (req, res) => {
  try {
    const p = await db.getProfileById(req.params.id);
    if (!p) return res.status(404).json({ error: "Perfil no encontrado" });
    const [whatsapp, calendar] = await Promise.all([
      validarWhatsApp(p),
      validarCalendar(p),
    ]);
    res.json({ whatsapp, calendar });
  } catch (err) { console.error("[POST /profiles/:id/validate]", err.message); res.status(500).json({ error: "Error interno" }); }
});

app.post("/profiles", authMiddleware, async (req, res) => {
  try {
    const { nombre } = req.body;
    if (!nombre || !nombre.trim()) return res.status(400).json({ error: "El nombre del perfil es obligatorio" });

    const [whatsapp, calendar] = await Promise.all([
      validarWhatsApp(req.body),
      validarCalendar(req.body),
    ]);
    if (!whatsapp.ok || !calendar.ok) {
      return res.status(400).json({ error: "Las credenciales no son válidas", whatsapp, calendar });
    }

    const perfil = await db.createProfile({
      consultorio_id:              consultorioDe(req),
      nombre:                      nombre.trim(),
      activo:                      !!req.body.activo,
      whatsapp_phone_number_id:    req.body.whatsapp_phone_number_id,
      whatsapp_token:              req.body.whatsapp_token,
      whatsapp_verify_token:       req.body.whatsapp_verify_token,
      google_service_account_json: req.body.google_service_account_json,
      calendar_id:                 req.body.calendar_id,
      claude_model:                req.body.claude_model || "claude-haiku-4-5",
    });
    res.json({ ok: true, perfil, whatsapp, calendar });
  } catch (err) {
    console.error("[POST /profiles]", err.message);
    res.status(500).json({ error: "Error interno", detalle: err.message });
  }
});

app.patch("/profiles/:id", authMiddleware, async (req, res) => {
  try {
    const actual = await db.getProfileById(req.params.id);
    if (!actual) return res.status(404).json({ error: "Perfil no encontrado" });

    const b = req.body;
    const campos = {};
    for (const c of ["nombre", "claude_model", "calendar_gmail", "whatsapp_phone_number_id", "whatsapp_token",
                     "whatsapp_verify_token", "google_service_account_json", "calendar_id"]) {
      if (b[c] !== undefined) campos[c] = b[c];
    }
    if (!Object.keys(campos).length) return res.status(400).json({ error: "No hay nada para actualizar" });

    // Revalidar solo el bloque que cambió, usando los valores que ya están guardados
    // para los campos que el usuario no tocó.
    const merged = { ...actual, ...campos };
    const tocoWhatsapp = b.whatsapp_phone_number_id !== undefined || b.whatsapp_token !== undefined;
    const tocoCalendar = b.google_service_account_json !== undefined || b.calendar_id !== undefined;

    const whatsapp = tocoWhatsapp ? await validarWhatsApp(merged) : { ok: true, error: null, sinCambios: true };
    const calendar = tocoCalendar ? await validarCalendar(merged) : { ok: true, error: null, sinCambios: true };
    if (!whatsapp.ok || !calendar.ok) {
      return res.status(400).json({ error: "Las credenciales no son válidas", whatsapp, calendar });
    }

    const perfil = await db.updateProfile(req.params.id, campos);
    res.json({ ok: true, perfil, whatsapp, calendar });
  } catch (err) {
    console.error("[PATCH /profiles]", err.message);
    res.status(500).json({ error: "Error interno", detalle: err.message });
  }
});

app.post("/profiles/:id/activate", authMiddleware, async (req, res) => {
  try {
    const perfil = await db.activateProfile(req.params.id, consultorioDe(req));
    if (!perfil) return res.status(404).json({ error: "Perfil no encontrado" });
    console.log(`[perfil] activado "${perfil.nombre}" (id ${perfil.id})`);
    res.json({ ok: true, perfil });
  } catch (err) {
    console.error("[POST /profiles/activate]", err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

app.delete("/profiles/:id", authMiddleware, async (req, res) => {
  try {
    const perfil = await db.getProfileById(req.params.id);
    if (!perfil) return res.status(404).json({ error: "Perfil no encontrado" });
    if (perfil.activo) {
      return res.status(400).json({ error: "No se puede eliminar el perfil activo. Activá otro primero." });
    }
    await db.deleteProfile(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    console.error("[DELETE /profiles]", err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

app.get("/health", (_, res) => res.json({ status: "ok" }));

// ─────────────────────────────────────────────
//  ARRANQUE
// ─────────────────────────────────────────────
async function logStartupState() {
  try {
    const perfiles = await db.getProfiles(DEFAULT_CONSULTORIO_ID);
    const envSA  = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
    const envCal = process.env.CALENDAR_ID_DR_DIEGO;
    const envWAToken = process.env.WHATSAPP_TOKEN;
    const envWAPhone = process.env.WHATSAPP_PHONE_NUMBER_ID;

    console.log(`\n${"=".repeat(60)}`);
    console.log(`[startup] Perfiles en DB: ${perfiles.length}`);

    for (const p of perfiles) {
      const raw = await db.getProfileById(p.id);
      let saEmailDB = "—";
      try {
        const sa = JSON.parse(raw.google_service_account_json || "{}");
        saEmailDB = sa.client_email || "JSON sin client_email";
      } catch { saEmailDB = "JSON inválido"; }

      // Calcular lo que realmente se usa en runtime
      let saEmailRuntime = saEmailDB;
      if (envSA) {
        try { saEmailRuntime = JSON.parse(envSA).client_email || "JSON sin client_email (env)"; }
        catch { saEmailRuntime = "JSON inválido (env)"; }
      }
      const calRuntime = envCal || raw.calendar_id || "—";

      console.log(`[startup] Perfil #${p.id} "${p.nombre}" | activo=${p.activo}`);
      console.log(`  WA phone_number_id : ${envWAPhone ? envWAPhone+" (env)" : raw.whatsapp_phone_number_id || "—"}`);
      console.log(`  WA token (12)      : ${envWAToken ? envWAToken.slice(0,12)+"... (env)" : raw.whatsapp_token ? raw.whatsapp_token.slice(0,12)+"..." : "—"}`);
      console.log(`  Calendar ID        : ${calRuntime}${envCal ? " ← ENV VAR (sobreescribe DB: "+raw.calendar_id+")" : ""}`);
      console.log(`  Service Account    : ${saEmailRuntime}${envSA ? " ← ENV VAR (sobreescribe DB: "+saEmailDB+")" : ""}`);
      console.log(`  calendar_gmail     : ${raw.calendar_gmail || "—"}`);
      console.log(`  claude_model       : ${raw.claude_model || "—"}`);
    }
    if (!perfiles.length) console.log("[startup] Sin perfiles — necesitás crear uno en Config → Integraciones");
    if (envWAToken || envWAPhone) console.log(`[startup] ⚠ WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID en env vars son ignoradas — se usa la DB.`);
    console.log(`${"=".repeat(60)}\n`);
  } catch (e) {
    console.error("[startup] Error leyendo perfiles:", e.message);
  }
}

// ─── Recordatorios de turnos (envío manual desde la sección Notificaciones) ───
const DIAS_SEMANA = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const hoyAR = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Argentina/Buenos_Aires" });
function sumarDiasYMD(ymd, n) { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
// Próximo día hábil desde hoy (viernes, sábado y domingo → lunes). No contempla feriados.
function proximoDiaHabil() {
  let f = sumarDiasYMD(hoyAR(), 1);
  while ([0, 6].includes(new Date(`${f}T12:00:00Z`).getUTCDay())) f = sumarDiasYMD(f, 1);
  return f;
}
// "MAÑANA 11/12" o "el lunes 14/12"
function cuandoTurno(inicio) {
  const ymd = new Date(inicio).toLocaleDateString("sv-SE", { timeZone: "America/Argentina/Buenos_Aires" });
  const [, m, d] = ymd.split("-").map(Number);
  if (ymd === hoyAR()) return `HOY ${d}/${m}`;
  if (ymd === sumarDiasYMD(hoyAR(), 1)) return `MAÑANA ${d}/${m}`;
  return `el ${DIAS_SEMANA[new Date(`${ymd}T12:00:00Z`).getUTCDay()]} ${d}/${m}`;
}
const horaTurno = inicio => new Date(inicio).toLocaleTimeString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", hour: "2-digit", minute: "2-digit", hour12: false }) + " hs";

// Deja un intercambio en el historial de Mía respetando la alternancia usuario/asistente
// Deja asentado en la memoria de Mía un cambio que hizo el consultorio (el paciente no lo ve).
// Solo si ya hay conversación: así Mía no sigue dando por existente un turno que ya no está.
async function notaHistorialMia(telefono, nota) {
  if (!telefono) return;
  const hist = await db.getClaudeHistory(telefono).catch(() => null);
  if (!hist?.length) return;
  await agregarAlHistorialMia(telefono, `[sistema, el paciente no ve este mensaje] ${nota}`, "(Entendido.)");
}

async function agregarAlHistorialMia(telefono, textoUsuario, textoAsistente) {
  const hist = await db.getClaudeHistory(telefono).catch(() => []) || [];
  const ultimo = hist[hist.length - 1];
  if (ultimo?.role === "user" && typeof ultimo.content === "string") ultimo.content += `\n${textoUsuario}`;
  else if (ultimo?.role === "user") hist.push({ role: "assistant", content: "(sin respuesta)" }, { role: "user", content: textoUsuario });
  else hist.push({ role: "user", content: textoUsuario });
  hist.push({ role: "assistant", content: textoAsistente });
  await db.saveClaudeHistory(telefono, hist).catch(() => {});
}

function estadoRecordatorio(t, horasConfirmacion) {
  if (t.estado === "confirmado") return "confirmado";
  if (t.estado === "aca") return "aca";
  if (t.estado === "asa") return "asa";
  if (t.recordatorio_enviado_at) {
    return Date.now() - new Date(t.recordatorio_enviado_at).getTime() > horasConfirmacion * 3600 * 1000 ? "sin_confirmar" : "enviado";
  }
  return "pendiente";
}

app.get("/admin/recordatorios", authMiddleware, async (req, res) => {
  try {
    const consultorio_id = consultorioDe(req);
    const fecha = req.query.fecha || proximoDiaHabil();
    const cfg = await db.getConfig();
    const horas = parseInt(cfg.horas_confirmacion) || 4;
    let turnos = await db.getTurnosDelDia(consultorio_id, fecha);
    // Solo los que siguen en Calendar (si se borraron a mano, no se recuerdan)
    try {
      const perfil = await getPerfilActivo(consultorio_id);
      const enCalendar = new Set((await getAppointmentsByDay(fecha, credsCalendar(perfil))).map(e => e.id));
      turnos = turnos.filter(t => enCalendar.has(t.event_id) || t.estado === "aca");
    } catch (e) { console.error("[recordatorios] no se pudo verificar contra Calendar:", e.message); }
    res.json({
      fecha, horas_confirmacion: horas, direccion_cargada: !!(cfg.direccion_consultorio || "").trim(),
      turnos: turnos.map(t => ({ ...t, hora: horaTurno(t.inicio), estado_recordatorio: estadoRecordatorio(t, horas) })),
    });
  } catch (err) {
    console.error("[GET /admin/recordatorios]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// Envía el template recordatorio_turno de un turno del registro (lo usan Notificaciones y el botón de Turnos).
// Devuelve { ok, status, error, enviados, fallidos }; no responde HTTP.
async function enviarRecordatorioTurno(turno, consultorio_id, userEmail) {
  if (!turno.telefono) return { ok: false, status: 400, error: "El turno no tiene teléfono" };
  const cfg = await db.getConfig();
  const direccion = (cfg.direccion_consultorio || "").trim();
  if (!direccion) return { ok: false, status: 400, error: "Falta la dirección del consultorio: cargala en Config → Flujos." };
  const [perfil, consultorio, sender] = await Promise.all([
    getPerfilActivo(consultorio_id), db.getConsultorio(consultorio_id), db.getUserByEmail(userEmail).catch(() => null),
  ]);
  // Turno de una persona del grupo familiar: "tiene turno para Elena Gómez MAÑANA 15/12" (mismo template)
  const params = [
    consultorio?.nombre || "consultorio", `${turno.familiar_id && turno.nombre ? `para ${turno.nombre} ` : ""}${cuandoTurno(turno.inicio)}`, horaTurno(turno.inicio),
    String(parseInt(cfg.horas_confirmacion) || 4), String(parseInt(cfg.tolerancia_llegada_min) || 15),
    String(parseInt(cfg.cancelacion_anticipacion_hs) || 24), direccion,
  ];
  // Persona del grupo familiar: el recordatorio les llega a todos sus titulares (padre y madre)
  let destinos = [turno.telefono];
  if (turno.familiar_id) {
    const titulares = (await db.getTitularesDeFamiliar(turno.familiar_id).catch(() => [])).map(t => t.telefono);
    destinos = [...new Set([turno.telefono, ...titulares])];
  }
  const enviadosA = [], wamids = [];
  for (const tel of destinos) {
    const ok = await sendWhatsAppTemplate(tel, "recordatorio_turno", params, perfil, "es_AR");
    if (ok) { enviadosA.push(tel); wamids.push(ok); }
  }
  if (!enviadosA.length) return { ok: false, status: 502, error: "Meta rechazó el envío. Revisá que el template recordatorio_turno esté aprobado (ver log)." };

  const quien = sender?.nombre || userEmail;
  // El id de cada mensaje permite saber a qué recordatorio responde el paciente cuando toca un botón
  await db.marcarRecordatorioEnviado(turno.event_id, `enviado por ${quien}${enviadosA.length > 1 ? ` a ${enviadosA.length} titulares` : ""}`, wamids);
  const texto = `Hola! Le escribimos del consultorio ${params[0]} para recordarle que tiene turno ${params[1]} a las ${params[2]}.\n\n👉 Por favor responda SI para confirmar o NO para cancelar.\n\n⏱️ De no recibir confirmación en las próximas ${params[3]} horas, el turno podrá ser anulado y reasignado a otro paciente.\n\n‼️ Recuerde que la tolerancia máxima de espera es de ${params[4]} minutos, pasado ese tiempo NO será atendido/a.\n\n⛔ En caso de no poder asistir, le pedimos avisar con al menos ${params[5]} hs de anticipación. De lo contrario, deberá abonar la consulta.\n\n📍 ${params[6]}\n\nMuchas gracias.`;
  for (const tel of enviadosA) {
    if (!(await db.getPatient(tel))) {
      await db.upsertPatient({ telefono: tel, nombre: (!turno.familiar_id && turno.nombre) || "Paciente", consultorio_id });
    }
    await db.addMessage(tel, "assistant", texto, new Date().toISOString(), true, "recordatorio");
    await agregarAlHistorialMia(tel, "[El consultorio envió el recordatorio del turno]", texto);
  }
  const fallidos = destinos.filter(t => !enviadosA.includes(t));
  console.log(`[recordatorios] enviado a ${enviadosA.join(", ")} (${turno.nombre}) por ${quien} — turno ${turno.event_id}${fallidos.length ? ` | falló: ${fallidos.join(", ")}` : ""}`);
  return { ok: true, enviados: enviadosA.length, fallidos };
}

app.post("/admin/recordatorios/:eventId/enviar", authMiddleware, async (req, res) => {
  try {
    const consultorio_id = consultorioDe(req);
    const turno = await db.getTurnoByEvent(req.params.eventId);
    if (!turno || String(turno.consultorio_id) !== String(consultorio_id)) return res.status(404).json({ ok: false, error: "Turno no encontrado" });
    const r = await enviarRecordatorioTurno(turno, consultorio_id, req.user.email);
    if (!r.ok) return res.status(r.status || 500).json({ ok: false, error: r.error });
    res.json({ ok: true, enviados: r.enviados, fallidos: r.fallidos });
  } catch (err) {
    console.error("[POST /admin/recordatorios/enviar]", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/admin/novedades", authMiddleware, async (req, res) => {
  try { res.json(await db.getNovedadesDelDia(consultorioDe(req), req.query.fecha || hoyAR())); }
  catch (err) { console.error("[GET /admin/novedades]", err.message); res.status(500).json({ error: err.message }); }
});

// Carga en el registro los turnos futuros de Mía que todavía no están (no duplica, no genera notificaciones)
async function importarTurnosDeMia(consultorio_id = DEFAULT_CONSULTORIO_ID) {
  if (!db.pool) return { importados: 0, total: 0 };
  const perfil = await getPerfilActivo(consultorio_id);
  if (!perfil) return { importados: 0, total: 0 };
  const turnos = await listarTurnosDeMia({ creds: credsCalendar(perfil) });
  let importados = 0;
  for (const t of turnos) {
    let familiar_id = null;
    if (t.responsable) {
      const fams = await db.getFamiliares(t.telefono).catch(() => []);
      familiar_id = fams.find(f => mismaPersona(f.nombre, t.nombre))?.id || null;
    }
    const r = await db.registrarTurno({ ...t, familiar_id, consultorio_id, origen: "importado", conEvento: false }).catch(() => null);
    if (r) importados++;
  }
  console.log(`[turnos] importación: ${importados} nuevos de ${turnos.length} turnos futuros de Mía en Calendar`);
  return { importados, total: turnos.length };
}

app.post("/admin/turnos/importar", authMiddleware, async (req, res) => {
  try { res.json({ ok: true, ...(await importarTurnosDeMia(consultorioDe(req))) }); }
  catch (err) { console.error("[turnos/importar]", err.message); res.status(500).json({ ok: false, error: err.message }); }
});

db.initDB()
  .then(async () => {
    const PORT = process.env.PORT || 3000;
    app.listen(PORT, () => console.log(`Backend corriendo en http://localhost:${PORT}`));
    await logStartupState();
    importarTurnosDeMia().catch(e => console.error("[turnos] error en la importación inicial:", e.message));
  })
  .catch((err) => { console.error("[db] Error al inicializar:", err); process.exit(1); });
